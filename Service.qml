import QtQuick
import QtMultimedia
import Quickshell
import Quickshell.Io
import Quickshell.Wayland

// Omarchy shell service plugin: force-press lookup card.
// force-lookup.py does the sensing and the dictionary; this only draws.
Item {
    id: root
    width: 0
    height: 0
    visible: false

    property var shell: null
    readonly property int showMs: 9000        // card hides itself after this long
    readonly property int cardWidth: 380
    property var entry: null                  // the lookup being shown
    property bool shown: false
    property var mark: null                   // word outline found when force-touch mode starts
    property bool committed: false            // the press went deep: open the card
    // peek: growing with force (word may already be marked) -> pending: deep, word not known yet -> result
    readonly property string phase: !committed ? "peek" : entry ? "result" : "pending"
    readonly property var shownEntry: phase === "result" ? entry : null   // what the card displays
    property real progress: 0                 // 0..1 toward the deep-press threshold
    property real px: 0                       // pointer position the card hangs from
    property real py: 0

    SoundEffect { id: thock; source: Qt.resolvedUrl("thock.wav"); volume: 0.7 }   // speaker "second click" when the card opens

    function handle(line) {
        let m
        try { m = JSON.parse(line) } catch (e) { return }
        if (m.type === "press") { shown = false; entry = null; mark = null; committed = false; progress = 0 }   // any physical click dismisses
        else if (m.type === "force") { px = m.x; py = m.y; progress = m.p; shown = true; if (!committed) hideTimer.stop() }
        else if (m.type === "lookup") { px = m.x; py = m.y; entry = m; shown = true; if (committed) hideTimer.restart() }
        else if (m.type === "commit") { thock.play(); committed = true; progress = 1; hideTimer.restart() }
        else if (m.type === "mark") { mark = m.hl }
        else if (m.type === "cancel") { shown = false; entry = null; mark = null; committed = false }
    }
    Timer { id: hideTimer; interval: root.showMs; onTriggered: root.shown = false }

    Process {
        running: true
        command: ["python3", Qt.resolvedUrl("force-lookup.py").toString().replace("file://", "")]
        stdout: SplitParser { onRead: line => root.handle(line) }
        stderr: SplitParser { onRead: line => console.log(line) }   // helper diagnostics into the shell log
    }

    // Scripted demo, no touchpad needed:  omarchy-shell quokecola.force-lookup demo
    Process {
        id: demoProc
        command: ["sh", "-c", "sleep 1; echo '{\"type\":\"mark\",\"hl\":{\"x\":672,\"y\":388,\"w\":58,\"h\":22}}'; echo '{\"type\":\"force\",\"p\":0.1,\"x\":700,\"y\":400}'; sleep 0.15; echo '{\"type\":\"force\",\"p\":0.2,\"x\":700,\"y\":400}'; sleep 0.15; echo '{\"type\":\"force\",\"p\":0.3,\"x\":700,\"y\":400}'; sleep 0.15; echo '{\"type\":\"lookup\",\"found\":true,\"x\":700,\"y\":400,\"hl\":{\"x\":672,\"y\":388,\"w\":58,\"h\":22},\"word\":\"hinge\",\"phonetic\":\"hindʒ\",\"definition\":\"n. a joint that holds two parts together so that one can swing relative to the other\\nv. attach with a hinge\",\"translation\":\"n. 铰链, 关键, 枢纽\\nvt. 装铰链\\nvi. 靠铰链移动\",\"lemma\":\"\"}'; sleep 0.15; echo '{\"type\":\"force\",\"p\":0.45,\"x\":700,\"y\":400}'; sleep 0.15; echo '{\"type\":\"force\",\"p\":0.6,\"x\":700,\"y\":400}'; sleep 0.15; echo '{\"type\":\"force\",\"p\":0.7,\"x\":700,\"y\":400}'; sleep 1.2; echo '{\"type\":\"force\",\"p\":1,\"x\":700,\"y\":400}'; echo '{\"type\":\"commit\"}'; sleep 1"]
        stdout: SplitParser { onRead: line => root.handle(line) }
    }
    IpcHandler {
        target: "quokecola.force-lookup"
        function demo(): void { root.handle('{"type":"press"}'); demoProc.running = true }
    }

    Variants {
        model: Quickshell.screens
        PanelWindow {
            id: win
            required property var modelData
            screen: modelData
            // show only on the screen the pointer is on
            readonly property bool mine: root.px >= modelData.x && root.px < modelData.x + modelData.width
                && root.py >= modelData.y && root.py < modelData.y + modelData.height
            visible: root.shown && mine
            anchors { top: true; bottom: true; left: true; right: true }
            exclusionMode: ExclusionMode.Ignore
            WlrLayershell.layer: WlrLayer.Overlay
            WlrLayershell.namespace: "force-lookup"
            color: "transparent"
            mask: Region {}        // click-through; the next physical click dismisses it anyway

            Rectangle {   // yellow marker over the word that was selected
                readonly property var hl: root.mark || (root.entry ? (root.entry.hl || null) : null)   // from the moment force-touch mode starts
                visible: hl !== null
                scale: visible ? 1 : 0.6
                Behavior on scale { SpringAnimation { spring: 6; damping: 0.3 } }
                x: hl ? hl.x - win.modelData.x - 3 : 0
                y: hl ? hl.y - win.modelData.y - 2 : 0
                width: hl ? hl.w + 6 : 0
                height: hl ? hl.h + 4 : 0
                color: "#73ffd60a"
                border { color: "#ccffd60a"; width: 1 }
                radius: 0
            }

            Rectangle {
                id: card
                readonly property real px: root.px - win.modelData.x
                readonly property real py: root.py - win.modelData.y
                readonly property bool below: py + 22 + height <= win.height - 8
                width: root.cardWidth
                height: body.implicitHeight + 28
                // grows out of the pointer with the force of the press, then pops to full size on commit
                transformOrigin: below ? Item.Top : Item.Bottom
                scale: root.phase === "peek" ? 0.3 + 0.5 * root.progress : 1
                opacity: root.phase === "peek" ? 0.2 + 0.45 * root.progress : 1    // translucent until it solidifies
                // follows the finger tightly while peeking, then bounces open on commit
                Behavior on scale { SpringAnimation { spring: root.phase === "peek" ? 9 : 5; damping: root.phase === "peek" ? 0.9 : 0.26; epsilon: 0.002 } }
                Behavior on opacity { NumberAnimation { duration: 90 } }
                Behavior on height { SpringAnimation { spring: 5; damping: 0.32; epsilon: 0.5 } }
                clip: true
                x: Math.max(8, Math.min(win.width - width - 8, px - width / 2))
                y: below ? py + 22 : py - 16 - height   // below the pointer, or above if no room
                color: "#f01a1d21"
                border { color: "#40ffffff"; width: 1 }
                radius: 0

                Column {
                    id: body
                    x: 14; y: 14
                    width: parent.width - 28
                    spacing: 8
                    Row {
                        spacing: 10
                        Text { textFormat: Text.PlainText; text: root.shownEntry ? (root.shownEntry.word || "—") : "Look up"; color: "#ffffff"; font.pixelSize: 20; font.bold: true }
                        Text {
                            textFormat: Text.PlainText
                            anchors.baseline: parent.children[0].baseline
                            visible: text !== ""
                            text: root.shownEntry && root.shownEntry.phonetic ? "/" + root.shownEntry.phonetic + "/" : ""
                            color: "#9aa4af"; font.pixelSize: 14
                        }
                    }
                    Text {
                        textFormat: Text.PlainText
                        visible: root.shownEntry === null
                        width: parent.width; wrapMode: Text.Wrap
                        text: root.phase === "pending" ? "Release to look up" : "Press harder…"
                        color: "#9aa4af"; font.pixelSize: 14
                    }
                    Text {
                        textFormat: Text.PlainText
                        visible: root.shownEntry !== null && !root.shownEntry.found
                        width: parent.width; wrapMode: Text.Wrap
                        text: root.shownEntry && root.shownEntry.word ? "Not in the dictionary." : "No word here."
                        color: "#9aa4af"; font.pixelSize: 14
                    }
                    Text {
                        textFormat: Text.PlainText
                        visible: text !== ""
                        width: parent.width; wrapMode: Text.Wrap
                        text: root.shownEntry && root.shownEntry.found && root.shownEntry.lemma ? "form of " + root.shownEntry.lemma : ""
                        color: "#7dc4ff"; font.pixelSize: 13
                    }
                    Text {
                        textFormat: Text.PlainText
                        visible: text !== ""
                        width: parent.width; wrapMode: Text.Wrap; maximumLineCount: 6; elide: Text.ElideRight
                        text: root.shownEntry && root.shownEntry.found ? root.shownEntry.translation : ""
                        color: "#e8ecf0"; font.pixelSize: 15; lineHeight: 1.25
                    }
                    Rectangle { visible: enDef.visible && enDef.text !== ""; width: parent.width; height: 1; color: "#30ffffff" }
                    Text {
                        textFormat: Text.PlainText
                        id: enDef
                        visible: text !== ""
                        width: parent.width; wrapMode: Text.Wrap; maximumLineCount: 6; elide: Text.ElideRight
                        text: root.shownEntry && root.shownEntry.found ? root.shownEntry.definition : ""
                        color: "#b8c0c9"; font.pixelSize: 13; lineHeight: 1.25
                    }
                }
            }
        }
    }
}
