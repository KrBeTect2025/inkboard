#pragma once

#include <QHash>
#include <QJsonArray>
#include <QJsonObject>
#include <QList>
#include <QObject>
#include <QUrl>

#include <functional>

class FilePicker;
class QLocalServer;

// Everything the page can't do from inside the web engine: which PDFs are open
// and where they live on disk, reading and saving them, the open dialog, and
// being the one Inkboard that a second launch hands its files to.
class Backend : public QObject {
    Q_OBJECT

public:
    explicit Backend(FilePicker *picker = nullptr, QObject *parent = nullptr);

    // Arguments as a launcher or a shell passes them (paths, relative paths,
    // file:// URIs) as absolute local paths; options and other URIs are left out.
    static QStringList pathsFromArguments(const QStringList &arguments, const QString &workingDirectory);

    // The running Inkboard listens here: $INKBOARD_SOCKET when set (tests use
    // it), otherwise inkboard.sock in $XDG_RUNTIME_DIR.
    static QString socketPath();
    // Hands the paths to the Inkboard already running and asks it to come to
    // the front; false when no Inkboard is running.
    static bool forwardToRunning(const QStringList &paths, const QString &socket = socketPath());
    // Becomes the Inkboard that later launches hand their files to.
    bool listen(const QString &socket = socketPath());

    // A PDF the page may read and write, by id: {id, path, name}. The same
    // file always gets the same id, so the page can tell it is already open.
    QJsonObject addDocument(const QString &path);
    QString pathOf(const QString &id) const;
    void addStartupPaths(const QStringList &paths);
    // The PDFs named on the command line, once: the page asks when it loads.
    QJsonArray takeStartupDocuments();

    // The file's bytes, or an error, read on a worker thread; done runs here.
    void readDocument(const QString &id, const std::function<void(const QByteArray &, const QString &)> &done);
    // Replaces the file atomically on a worker thread; done gets "" or an error.
    void saveDocument(const QString &id, const QByteArray &bytes, const std::function<void(const QString &)> &done);

    static QByteArray readFile(const QString &path, QString *error);
    // Writes through a temporary file renamed over the old one, so a failed
    // save never leaves half a PDF; returns "" or what went wrong.
    static QString writeFileAtomically(const QString &path, const QByteArray &bytes);

    // Shows the open dialog; done gets the chosen PDFs, or none when cancelled.
    void chooseDocuments(const std::function<void(const QJsonArray &)> &done);

    // Files dropped on the window.
    Q_INVOKABLE void openUrls(const QList<QUrl> &urls);

signals:
    // A JSON array of documents for the page to open in tabs.
    void openRequested(const QString &documentsJson);
    void activateRequested();
    // Something the page should tell the user.
    void message(const QString &text);

private:
    void openPaths(const QStringList &paths);
    void focusWindow();

    FilePicker *m_picker;
    QLocalServer *m_server = nullptr;
    QHash<QString, QString> m_pathById;
    QHash<QString, QString> m_idByPath;
    QJsonArray m_startup;
    QList<std::function<void(const QJsonArray &)>> m_choosing;
    int m_nextId = 1;
};
