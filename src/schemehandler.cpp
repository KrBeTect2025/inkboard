#include "schemehandler.h"

#include <QBuffer>
#include <QFile>
#include <QJsonDocument>
#include <QJsonObject>
#include <QPointer>
#include <QUrlQuery>
#include <QWebEngineUrlRequestJob>
#include <QWebEngineUrlScheme>

#include "backend.h"

namespace {
void replyWith(QWebEngineUrlRequestJob *job, const QByteArray &type, const QByteArray &bytes) {
    // The job reads the buffer after this returns, so the job owns it.
    auto *buffer = new QBuffer(job);
    buffer->setData(bytes);
    job->reply(type, buffer);
}

void replyJson(QWebEngineUrlRequestJob *job, const QJsonValue &value) {
    const QByteArray bytes = value.isArray() ? QJsonDocument(value.toArray()).toJson(QJsonDocument::Compact)
                                             : QJsonDocument(value.toObject()).toJson(QJsonDocument::Compact);
    replyWith(job, "application/json", bytes);
}

// The posted bytes, or nothing if they didn't all arrive. Never readAll()
// here: Qt's request body starts over at every read and never reports an end,
// so readAll() fills the memory until the system kills the app. One unbuffered
// read of the size the page gave gets it all.
QByteArray readBody(QIODevice *body, qint64 size) {
    constexpr qint64 largest = 1024LL * 1024 * 1024;
    if (!body || size <= 0 || size > largest)
        return {};
    if (!body->isOpen() && !body->open(QIODevice::ReadOnly | QIODevice::Unbuffered))
        return {};
    QByteArray bytes(size, Qt::Uninitialized);
    return body->read(bytes.data(), size) == size ? bytes : QByteArray();
}
}

SchemeHandler::SchemeHandler(Backend *backend, QObject *parent)
    : QWebEngineUrlSchemeHandler(parent), m_backend(backend) {}

void SchemeHandler::registerScheme() {
    QWebEngineUrlScheme inkboard(scheme);
    inkboard.setSyntax(QWebEngineUrlScheme::Syntax::Host);
    // Secure, so the page may call the handwriting recognizer over https and
    // run pdf.js's module worker; CORS and fetch, so it can POST a saved PDF.
    // Not LocalScheme: the web engine keeps local pages off the internet, so
    // the recognizer would fail as if offline.
    inkboard.setFlags(QWebEngineUrlScheme::SecureScheme
                      | QWebEngineUrlScheme::CorsEnabled | QWebEngineUrlScheme::FetchApiAllowed
                      | QWebEngineUrlScheme::ContentSecurityPolicyIgnored);
    QWebEngineUrlScheme::registerScheme(inkboard);
}

QByteArray SchemeHandler::mimeTypeFor(const QString &path) {
    const QString ext = path.section(QLatin1Char('.'), -1).toLower();
    if (ext == QLatin1String("html"))
        return "text/html";
    if (ext == QLatin1String("js") || ext == QLatin1String("mjs"))
        return "text/javascript";
    if (ext == QLatin1String("css"))
        return "text/css";
    if (ext == QLatin1String("svg"))
        return "image/svg+xml";
    if (ext == QLatin1String("png"))
        return "image/png";
    if (ext == QLatin1String("json"))
        return "application/json";
    if (ext == QLatin1String("wasm"))
        return "application/wasm";
    if (ext == QLatin1String("ttf"))
        return "font/ttf";
    return "application/octet-stream";
}

void SchemeHandler::requestStarted(QWebEngineUrlRequestJob *job) {
    const QUrl url = job->requestUrl();
    if (url.host() != QLatin1String("app")) {
        job->fail(QWebEngineUrlRequestJob::UrlNotFound);
        return;
    }
    const QString path = url.path();
    const bool post = job->requestMethod() == "POST";
    QPointer<QWebEngineUrlRequestJob> pending(job);

    if (path.startsWith(QLatin1String("/doc/"))) {
        const QString id = path.mid(5);
        if (post) {
            const qint64 size = QUrlQuery(url).queryItemValue(QStringLiteral("size")).toLongLong();
            const QByteArray bytes = readBody(job->requestBody(), size);
            if (bytes.isEmpty()) {
                replyJson(job, QJsonObject{{QStringLiteral("error"), tr("The PDF didn't arrive whole, so the file was left as it was.")}});
                return;
            }
            m_backend->saveDocument(id, bytes, [pending](const QString &error) {
                if (!pending)
                    return;
                if (error.isEmpty())
                    replyJson(pending, QJsonObject{{QStringLiteral("ok"), true}});
                else
                    replyJson(pending, QJsonObject{{QStringLiteral("error"), error}});
            });
        } else {
            m_backend->readDocument(id, [pending](const QByteArray &bytes, const QString &error) {
                if (!pending)
                    return;
                if (!error.isEmpty()) {
                    // The page shows the reason, so it travels in a header.
                    pending->setAdditionalResponseHeaders({{"X-Inkboard-Error", error.toUtf8().toPercentEncoding()}});
                    replyWith(pending, "text/plain", QByteArray());
                    return;
                }
                replyWith(pending, "application/pdf", bytes);
            });
        }
        return;
    }

    if (path == QLatin1String("/api/startup")) {
        replyJson(job, m_backend->takeStartupDocuments());
        return;
    }
    if (path == QLatin1String("/api/open") && post) {
        m_backend->chooseDocuments([pending](const QJsonArray &documents) {
            if (pending)
                replyJson(pending, documents);
        });
        return;
    }

    const QString file = path == QLatin1String("/") ? QStringLiteral("/index.html") : path;
    QFile resource(QStringLiteral(":/web") + file);
    if (file.contains(QLatin1String("..")) || !resource.open(QIODevice::ReadOnly)) {
        job->fail(QWebEngineUrlRequestJob::UrlNotFound);
        return;
    }
    replyWith(job, mimeTypeFor(file), resource.readAll());
}
