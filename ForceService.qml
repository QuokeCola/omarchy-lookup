import QtQuick
import Quickshell.Io

// Omarchy shell service plugin: keeps the force-press service running.
// force-service.py reads the touchpad and answers apps on 127.0.0.1; nothing is drawn here.
Item {
    id: root
    width: 0
    height: 0
    visible: false

    property var shell: null
    readonly property int restartMs: 3000     // wait this long before starting the service again after it exits

    Process {
        id: service
        running: true
        command: ["python3", Qt.resolvedUrl("force-service.py").toString().replace("file://", "")]
        stderr: SplitParser { onRead: line => console.log(line) }   // service diagnostics into the shell log
        onExited: restart.start()
    }
    Timer { id: restart; interval: root.restartMs; onTriggered: service.running = true }
}
