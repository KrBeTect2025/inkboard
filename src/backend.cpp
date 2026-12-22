#include "backend.h"

#include <QCoreApplication>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QFuture>
#include <QJsonDocument>
#include <QLocalServer>
#include <QLocalSocket>
#include <QPointer>
#include <QProcess>
#include <QSaveFile>
#include <QStandardPaths>
#include <QtConcurrent/QtConcurrentRun>

#include "filepicker.h"

namespace {
struct ReadResult {
    QByteArray bytes;
    QString error;
};
}

Backend::Backend(FilePicker *picker, QObject *parent) : QObject(parent), m_picker(picker) {
    if (!m_picker)
        return;
    connect(m_picker, &FilePicker::openSelected, this, [this](const QList<QUrl> &urls) {
        QJsonArray documents;
        for (const QString &path : pathsFromArguments(QUrl::toStringList(urls), QDir::currentPath()))
            documents.append(addDocument(path));
        const auto waiting = std::exchange(m_choosing, {});
        for (const auto &done : waiting)
            done(documents);
    });
    connect(m_picker, &FilePicker::failed, this, [this](const QString &text) {
        const auto waiting = std::exchange(m_choosing, {});
        for (const auto &done : waiting)
            done({});
        emit message(text);
    });
}

QStringList Backend::pathsFromArguments(const QStringList &arguments, const QString &workingDirectory) {
    QStringList paths;
    for (const QString &argument : arguments) {
        if (argument.isEmpty() || argument.startsWith(QLatin1Char('-')))
            continue;
        QString path;
        if (argument.contains(QLatin1String("://"))) {
            const QUrl url(argument);
            // Only files on this machine can be written back to.
            if (!url.isLocalFile())
                continue;
            path = url.toLocalFile();
        } else {
            path = QDir(workingDirectory).absoluteFilePath(argument);
        }
        path = QDir::cleanPath(path);
        if (!paths.contains(path))
            paths.append(path);
    }
    return paths;
}

QString Backend::socketPath() {
    const QString custom = qEnvironmentVariable("INKBOARD_SOCKET");
    if (!custom.isEmpty())
        return custom;
    QString dir = QStandardPaths::writableLocation(QStandardPaths::RuntimeLocation);
    if (dir.isEmpty())
        dir = QDir::tempPath();
    return dir + QStringLiteral("/inkboard.sock");
}

bool Backend::forwardToRunning(const QStringList &paths, const QString &socket) {
    QLocalSocket client;
    client.connectToServer(socket);
    if (!client.waitForConnected(500))
        return false;
    client.write(QJsonDocument(QJsonArray::fromStringList(paths)).toJson(QJsonDocument::Compact) + '\n');
    client.flush();
    // The running Inkboard answers once it has the list, so this launch only
    // quits when the files are safely over there.
    if (!client.waitForReadyRead(3000))
        return false;
    client.disconnectFromServer();
    return true;
}

bool Backend::listen(const QString &socket) {
    m_server = new QLocalServer(this);
    m_server->setSocketOptions(QLocalServer::UserAccessOption);
    if (!m_server->listen(socket)) {
        // Left over from an Inkboard that crashed: forwardToRunning already
        // found nobody answering on it.
        QLocalServer::removeServer(socket);
        if (!m_server->listen(socket))
            return false;
    }
    connect(m_server, &QLocalServer::newConnection, this, [this] {
        while (QLocalSocket *client = m_server->nextPendingConnection()) {
            connect(client, &QLocalSocket::disconnected, client, &QObject::deleteLater);
            connect(client, &QLocalSocket::readyRead, client, [this, client] {
                if (!client->canReadLine())
                    return;
                const QJsonArray list = QJsonDocument::fromJson(client->readLine()).array();
                client->write("ok\n");
                client->flush();
                QStringList paths;
                for (const QJsonValue &value : list)
                    paths.append(value.toString());
                openPaths(paths);
                emit activateRequested();
                focusWindow();
            });
        }
    });
    return true;
}

QJsonObject Backend::addDocument(const QString &path) {
    const QString clean = QDir::cleanPath(QFileInfo(path).absoluteFilePath());
    // A symlink and its target are the same document.
    const QString canonical = QFileInfo(clean).canonicalFilePath();
    const QString key = canonical.isEmpty() ? clean : canonical;
    QString id = m_idByPath.value(key);
    if (id.isEmpty()) {
        id = QString::number(m_nextId++);
        m_idByPath.insert(key, id);
        m_pathById.insert(id, clean);
    }
    return {
        {QStringLiteral("id"), id},
        {QStringLiteral("path"), m_pathById.value(id)},
        {QStringLiteral("name"), QFileInfo(clean).fileName()},
    };
}

QString Backend::pathOf(const QString &id) const {
    return m_pathById.value(id);
}

void Backend::addStartupPaths(const QStringList &paths) {
    for (const QString &path : paths)
        m_startup.append(addDocument(path));
}

QJsonArray Backend::takeStartupDocuments() {
    return std::exchange(m_startup, {});
}

QByteArray Backend::readFile(const QString &path, QString *error) {
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) {
        *error = file.exists() ? file.errorString() : tr("There's no such file any more.");
        return {};
    }
    return file.readAll();
}

QString Backend::writeFileAtomically(const QString &path, const QByteArray &bytes) {
    QSaveFile file(path);
    // Fail rather than truncate and rewrite in place when the folder can't
    // take a temporary file.
    file.setDirectWriteFallback(false);
    if (!file.open(QIODevice::WriteOnly))
        return file.errorString();
    if (file.write(bytes) != bytes.size()) {
        const QString error = file.errorString();
        file.cancelWriting();
        return error;
    }
    if (!file.commit())
        return file.errorString();
    return {};
}

void Backend::readDocument(const QString &id, const std::function<void(const QByteArray &, const QString &)> &done) {
    const QString path = pathOf(id);
    if (path.isEmpty()) {
        done({}, tr("That document isn't open."));
        return;
    }
    QtConcurrent::run([path] {
        ReadResult result;
        result.bytes = readFile(path, &result.error);
        return result;
    }).then(this, [done](const ReadResult &result) { done(result.bytes, result.error); });
}

void Backend::saveDocument(const QString &id, const QByteArray &bytes, const std::function<void(const QString &)> &done) {
    const QString path = pathOf(id);
    if (path.isEmpty()) {
        done(tr("That document isn't open."));
        return;
    }
    QtConcurrent::run([path, bytes] { return writeFileAtomically(path, bytes); })
        .then(this, [done](const QString &error) { done(error); });
}

void Backend::chooseDocuments(const std::function<void(const QJsonArray &)> &done) {
    if (!m_picker) {
        done({});
        return;
    }
    m_choosing.append(done);
    // One dialog at a time: a second Ctrl+O while it is up just waits for it.
    if (m_choosing.size() == 1)
        m_picker->openPdfs();
}

void Backend::openUrls(const QList<QUrl> &urls) {
    openPaths(pathsFromArguments(QUrl::toStringList(urls), QDir::currentPath()));
}

void Backend::openPaths(const QStringList &paths) {
    if (paths.isEmpty())
        return;
    QJsonArray documents;
    for (const QString &path : paths)
        documents.append(addDocument(path));
    emit openRequested(QString::fromUtf8(QJsonDocument(documents).toJson(QJsonDocument::Compact)));
}

void Backend::focusWindow() {
    // A Wayland window can't put itself in front; Hyprland can, the same way
    // omarchy-launch-or-focus does it (Lua dispatch first, then the old form).
    if (qEnvironmentVariableIsEmpty("HYPRLAND_INSTANCE_SIGNATURE"))
        return;
    const QString pid = QString::number(QCoreApplication::applicationPid());
    const QString command = QStringLiteral(
        "hyprctl dispatch 'hl.dsp.focus({ window = \"pid:%1\" })' >/dev/null 2>&1"
        " || hyprctl dispatch focuswindow pid:%1 >/dev/null 2>&1").arg(pid);
    QProcess::startDetached(QStringLiteral("sh"), {QStringLiteral("-c"), command});
}
