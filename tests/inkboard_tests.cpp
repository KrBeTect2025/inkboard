#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QSignalSpy>
#include <QTemporaryDir>
#include <QTest>
#include <QThread>

#include "backend.h"
#include "filepicker.h"
#include "schemehandler.h"

#include <sys/stat.h>
#include <unistd.h>

namespace {
// Answers the open dialog with whatever the test set, without D-Bus.
class FakePicker : public FilePicker {
public:
    QList<QUrl> answer;
    int asked = 0;
    void openPdfs() override {
        ++asked;
        emit openSelected(answer);
    }
};

QByteArray readAll(const QString &path) {
    QFile file(path);
    return file.open(QIODevice::ReadOnly) ? file.readAll() : QByteArray();
}

void writeAll(const QString &path, const QByteArray &bytes) {
    QFile file(path);
    QVERIFY(file.open(QIODevice::WriteOnly));
    file.write(bytes);
}
}

class InkboardTests : public QObject {
    Q_OBJECT

private slots:
    void argumentsBecomeAbsolutePaths() {
        const QStringList paths = Backend::pathsFromArguments(
            {"notes.pdf", "/tmp/a b.pdf", "file:///home/x/c%20d.pdf", "--flag", "https://example.com/e.pdf", "../f.pdf", "notes.pdf"},
            "/home/kr/docs");
        QCOMPARE(paths, QStringList({"/home/kr/docs/notes.pdf", "/tmp/a b.pdf", "/home/x/c d.pdf", "/home/kr/f.pdf"}));
    }

    void sameFileGetsSameId() {
        QTemporaryDir dir;
        writeAll(dir.filePath("a.pdf"), "%PDF-1.4");
        QFile::link(dir.filePath("a.pdf"), dir.filePath("link.pdf"));
        Backend backend;
        const QJsonObject first = backend.addDocument(dir.filePath("a.pdf"));
        const QJsonObject again = backend.addDocument(dir.filePath("sub/../a.pdf"));
        const QJsonObject viaLink = backend.addDocument(dir.filePath("link.pdf"));
        const QJsonObject other = backend.addDocument(dir.filePath("b.pdf"));
        QCOMPARE(first["name"].toString(), QString("a.pdf"));
        QCOMPARE(again["id"], first["id"]);
        QCOMPARE(viaLink["id"], first["id"]);
        QVERIFY(other["id"] != first["id"]);
        QCOMPARE(backend.pathOf(first["id"].toString()), dir.filePath("a.pdf"));
    }

    void startupDocumentsAreHandedOutOnce() {
        Backend backend;
        backend.addStartupPaths({"/tmp/x.pdf", "/tmp/y.pdf"});
        QCOMPARE(backend.takeStartupDocuments().size(), 2);
        QCOMPARE(backend.takeStartupDocuments().size(), 0);
    }

    void saveReplacesTheFileAndKeepsItsPermissions() {
        QTemporaryDir dir;
        const QString path = dir.filePath("doc.pdf");
        writeAll(path, "old contents that are longer than the new ones");
        QVERIFY(::chmod(QFile::encodeName(path).constData(), 0640) == 0);
        Backend backend;
        const QString id = backend.addDocument(path)["id"].toString();

        QString result = "not called";
        backend.saveDocument(id, "%PDF new", [&](const QString &error) { result = error; });
        QTRY_COMPARE(result, QString());
        QCOMPARE(readAll(path), QByteArray("%PDF new"));
        QCOMPARE(QFile::permissions(path) & 0x0777,
                 QFile::ReadUser | QFile::WriteUser | QFile::ReadGroup);
        // Nothing left behind next to it.
        QCOMPARE(QDir(dir.path()).entryList(QDir::Files), QStringList({"doc.pdf"}));
    }

    void failedSaveLeavesTheFileAlone() {
        if (::geteuid() == 0)
            QSKIP("root can write into a read-only folder");
        QTemporaryDir dir;
        const QString folder = dir.filePath("locked");
        QVERIFY(QDir().mkdir(folder));
        const QString path = folder + "/doc.pdf";
        writeAll(path, "original");
        QVERIFY(::chmod(QFile::encodeName(folder).constData(), 0555) == 0);

        const QString error = Backend::writeFileAtomically(path, "replacement");
        ::chmod(QFile::encodeName(folder).constData(), 0755);
        QVERIFY(!error.isEmpty());
        QCOMPARE(readAll(path), QByteArray("original"));
    }

    void readingAMissingFileSaysSo() {
        Backend backend;
        const QString id = backend.addDocument("/nonexistent/inkboard-test.pdf")["id"].toString();
        QString error;
        bool called = false;
        backend.readDocument(id, [&](const QByteArray &bytes, const QString &e) {
            called = true;
            error = e;
            QVERIFY(bytes.isEmpty());
        });
        QTRY_VERIFY(called);
        QVERIFY(!error.isEmpty());
    }

    void unknownIdsAreRefused() {
        Backend backend;
        QString error;
        backend.saveDocument("42", "x", [&](const QString &e) { error = e; });
        QVERIFY(!error.isEmpty());
    }

    void secondLaunchHandsItsFilesOver() {
        QTemporaryDir dir;
        const QString socket = dir.filePath("inkboard.sock");
        QVERIFY(!Backend::forwardToRunning({"/tmp/a.pdf"}, socket));

        Backend running;
        QVERIFY(running.listen(socket));
        QSignalSpy opened(&running, &Backend::openRequested);
        QSignalSpy activated(&running, &Backend::activateRequested);

        // The second launch blocks while it waits for the answer, so it runs
        // on a thread of its own while this one serves it.
        bool forwarded = false;
        QThread *launch = QThread::create([&] { forwarded = Backend::forwardToRunning({"/tmp/a.pdf", "/tmp/b c.pdf"}, socket); });
        launch->start();
        QTRY_VERIFY(launch->isFinished());
        delete launch;
        QVERIFY(forwarded);
        QCOMPARE(opened.count(), 1);
        QCOMPARE(activated.count(), 1);
        const QJsonArray docs = QJsonDocument::fromJson(opened.first().first().toString().toUtf8()).array();
        QCOMPARE(docs.size(), 2);
        QCOMPARE(docs[1].toObject()["path"].toString(), QString("/tmp/b c.pdf"));
        QCOMPARE(docs[1].toObject()["name"].toString(), QString("b c.pdf"));
    }

    void staleSocketIsTakenOver() {
        QTemporaryDir dir;
        const QString socket = dir.filePath("inkboard.sock");
        writeAll(socket, "");
        Backend backend;
        QVERIFY(backend.listen(socket));
    }

    void openDialogAnswersWithDocuments() {
        FakePicker picker;
        picker.answer = {QUrl::fromLocalFile("/tmp/one.pdf"), QUrl("https://example.com/no.pdf")};
        Backend backend(&picker);
        QJsonArray chosen;
        backend.chooseDocuments([&](const QJsonArray &docs) { chosen = docs; });
        QCOMPARE(picker.asked, 1);
        QCOMPARE(chosen.size(), 1);
        QCOMPARE(chosen[0].toObject()["path"].toString(), QString("/tmp/one.pdf"));
    }

    void droppedFilesOpen() {
        Backend backend;
        QSignalSpy opened(&backend, &Backend::openRequested);
        backend.openUrls({QUrl::fromLocalFile("/tmp/dropped.pdf")});
        QCOMPARE(opened.count(), 1);
        backend.openUrls({});
        QCOMPARE(opened.count(), 1);
    }

    void pageFilesAreServedWithTheirTypes() {
        QCOMPARE(SchemeHandler::mimeTypeFor("/vendor/pdfjs/pdf.worker.min.mjs"), QByteArray("text/javascript"));
        QCOMPARE(SchemeHandler::mimeTypeFor("/index.html"), QByteArray("text/html"));
        QCOMPARE(SchemeHandler::mimeTypeFor("/vendor/pdfjs/wasm/openjpeg.wasm"), QByteArray("application/wasm"));
        QCOMPARE(SchemeHandler::mimeTypeFor("/vendor/pdfjs/cmaps/78-H.bcmap"), QByteArray("application/octet-stream"));
        for (const char *file : {":/web/index.html", ":/web/app.js", ":/web/pdfdoc.js", ":/web/vendor/pdfjs/pdf.min.mjs",
                                 ":/web/vendor/pdfjs/pdf.worker.min.mjs", ":/web/vendor/pdf-lib/pdf-lib.min.js",
                                 ":/web/vendor/fontkit/fontkit.umd.min.js", ":/web/fonts/Excalifont-latin.ttf"})
            QVERIFY2(QFile::exists(file), file);
    }
};

QTEST_GUILESS_MAIN(InkboardTests)
#include "inkboard_tests.moc"
