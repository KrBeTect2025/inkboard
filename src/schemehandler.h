#pragma once

#include <QWebEngineUrlSchemeHandler>

class Backend;

// Serves the page at inkboard://app/ from the files compiled into the binary,
// and gives it what a web page can't do by itself:
//
//   GET  /doc/<id>      the PDF's bytes
//   POST /doc/<id>?size=<n>  write these n bytes over the PDF (Ctrl+S)
//   GET  /api/startup   the PDFs named on the command line
//   POST /api/open      the open dialog; answers with the chosen PDFs
class SchemeHandler : public QWebEngineUrlSchemeHandler {
    Q_OBJECT

public:
    static constexpr const char *scheme = "inkboard";

    explicit SchemeHandler(Backend *backend, QObject *parent = nullptr);
    // Call before the web engine starts.
    static void registerScheme();
    static QByteArray mimeTypeFor(const QString &path);

    void requestStarted(QWebEngineUrlRequestJob *job) override;

private:
    Backend *m_backend;
};
