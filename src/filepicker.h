#pragma once

#include <QList>
#include <QObject>
#include <QUrl>

// The open dialog behind an interface, so tests can put a fake in its place.
class FilePicker : public QObject {
    Q_OBJECT

public:
    explicit FilePicker(QObject *parent = nullptr) : QObject(parent) {}
    virtual ~FilePicker() = default;

    // Asks for one or more PDFs; answers with openSelected, or with an empty
    // list when the dialog is cancelled.
    virtual void openPdfs() = 0;

signals:
    void openSelected(const QList<QUrl> &urls);
    void failed(const QString &message);
};
