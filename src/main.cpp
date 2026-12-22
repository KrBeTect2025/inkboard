// Inkboard: a whiteboard where mouse handwriting turns into Excalifont text,
// that also opens PDFs in tabs to write on them, on the pages and around them.

#include <QDir>
#include <QGuiApplication>
#include <QIcon>
#include <QQmlApplicationEngine>
#include <QQmlContext>
#include <QQuickWindow>
#include <QStandardPaths>
#include <QTimer>
#include <QUrl>
#include <QtWebEngineQuick/QQuickWebEngineDownloadRequest>
#include <QtWebEngineQuick/QQuickWebEngineProfile>
#include <QtWebEngineQuick/QtWebEngineQuick>

#include <cstdio>

#include "backend.h"
#include "portalfilepicker.h"
#include "schemehandler.h"

static const char *version = "0.2.0";

int main(int argc, char *argv[]) {
    QStringList arguments;
    for (int i = 1; i < argc; ++i)
        arguments.append(QString::fromLocal8Bit(argv[i]));
    if (arguments.contains(QLatin1String("--version"))) {
        std::printf("inkboard %s\n", version);
        return 0;
    }
    if (arguments.contains(QLatin1String("--help")) || arguments.contains(QLatin1String("-h"))) {
        std::printf("Usage: inkboard [PDF...]\n\n"
                    "Opens the whiteboard, or the PDFs in tabs to write on them.\n"
                    "With Inkboard already running, the PDFs open there as new tabs.\n");
        return 0;
    }

    // A second launch (a PDF double-clicked in the file manager) hands its
    // files to the Inkboard already open and quits before starting a window.
    const QStringList paths = Backend::pathsFromArguments(arguments, QDir::currentPath());
    if (Backend::forwardToRunning(paths))
        return 0;

    SchemeHandler::registerScheme();
    QtWebEngineQuick::initialize();

    QGuiApplication app(argc, argv);
    app.setApplicationName("inkboard");
    app.setApplicationVersion(version);
    // Matches the window to inkboard.desktop, so the compositor (Wayland app_id)
    // and the launcher pick up the installed icon.
    app.setDesktopFileName("inkboard");
    app.setWindowIcon(QIcon::fromTheme("inkboard", QIcon(":/inkboard.svg")));

    PortalFilePicker picker;
    Backend backend(&picker);
    if (!backend.listen())
        qWarning("inkboard: couldn't listen on %s; a second launch opens a second window", qPrintable(Backend::socketPath()));
    backend.addStartupPaths(paths);

    // A profile of its own keeps the whiteboard (localStorage and IndexedDB)
    // in ~/.local/share/inkboard between runs.
    QQuickWebEngineProfile profile(QStringLiteral("inkboard"));
    SchemeHandler handler(&backend);
    profile.installUrlSchemeHandler(SchemeHandler::scheme, &handler);
    // "Export PNG" downloads the picture, straight into ~/Downloads.
    QObject::connect(&profile, &QQuickWebEngineProfile::downloadRequested, &app,
                     [](QQuickWebEngineDownloadRequest *download) {
                         download->setDownloadDirectory(QStandardPaths::writableLocation(QStandardPaths::DownloadLocation));
                         download->accept();
                     });

    QQmlApplicationEngine engine;
    engine.rootContext()->setContextProperty("backend", &backend);
    engine.rootContext()->setContextProperty("inkboardProfile", &profile);
    engine.load(QUrl("qrc:/Main.qml"));
    if (engine.rootObjects().isEmpty())
        return 1;

    // `omarchy agent look app` runs the app with these set, to see the window
    // without a display: size it to OMARCHY_LOOK_SIZE when given, save it once
    // it has settled, and quit.
    if (const QString shot = qEnvironmentVariable("OMARCHY_LOOK_SCREENSHOT"); !shot.isEmpty()) {
        const QStringList size = qEnvironmentVariable("OMARCHY_LOOK_SIZE").split('x');
        if (auto *window = qobject_cast<QQuickWindow *>(engine.rootObjects().constFirst()); window && size.size() == 2)
            window->resize(size[0].toInt(), size[1].toInt());
        const int delay = qEnvironmentVariableIsSet("OMARCHY_LOOK_DELAY_MS") ? qEnvironmentVariableIntValue("OMARCHY_LOOK_DELAY_MS") : 3000;
        QTimer::singleShot(delay, &app, [&engine, shot] {
            if (auto *window = qobject_cast<QQuickWindow *>(engine.rootObjects().constFirst()))
                window->grabWindow().save(shot);
            QCoreApplication::quit();
        });
    }

    return app.exec();
}
