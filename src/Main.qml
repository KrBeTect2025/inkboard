import QtQuick
import QtQuick.Window
import QtWebEngine

// The window is the page: everything you see is web/index.html, drawn by the
// web engine. This file only frames it, hands it files, and closes it.
Window {
    id: win

    property bool flushed: false

    width: 1280
    height: 860
    visible: true
    color: "#ffffff"
    title: view.title || "Inkboard"

    function send(call) {
        view.runJavaScript("window.inkboard && inkboard." + call)
    }

    WebEngineView {
        id: view

        anchors.fill: parent
        profile: inkboardProfile
        url: "inkboard://app/index.html"
        settings.javascriptCanAccessClipboard: true
        settings.javascriptCanPaste: true

        // The page never goes anywhere else: a link or a file dropped on it
        // would otherwise replace the board.
        onNavigationRequested: request => {
            if (!request.url.toString().startsWith("inkboard://app/"))
                request.reject()
        }
        onNewWindowRequested: request => {}
        onJavaScriptConsoleMessage: (level, message, lineNumber, sourceID) => {
            if (level > WebEngineView.InfoMessageLevel)
                console.warn(sourceID + ":" + lineNumber + ": " + message)
        }
        onRenderProcessTerminated: (status, exitCode) => {
            if (status !== WebEngineView.NormalTerminationStatus)
                view.reload()
        }
    }

    // PDFs dragged in from a file manager open as tabs.
    DropArea {
        anchors.fill: parent
        keys: ["text/uri-list"]
        onDropped: drop => {
            if (drop.hasUrls) {
                backend.openUrls(drop.urls)
                drop.acceptProposedAction()
            }
        }
    }

    Connections {
        target: backend
        function onOpenRequested(documentsJson) { win.send("open(" + documentsJson + ")") }
        function onMessage(text) { win.send("toast(" + JSON.stringify(text) + ")") }
        function onActivateRequested() {
            win.raise()
            win.requestActivate()
        }
    }

    // No question on closing: unsaved writing on a PDF goes with the window.
    // The whiteboard saves itself, so give it a moment to write its last change.
    onClosing: close => {
        if (flushed)
            return
        close.accepted = false
        view.runJavaScript("window.inkboard ? inkboard.flush() : 0", () => {
            win.flushed = true
            win.close()
        })
    }
}
