import QtQuick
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
    readonly property int showMs: 9000        // dictionary card hides itself after this long (not while the pointer is on it)
    readonly property int cardWidth: 380
    readonly property int webWidth: 760       // card size with a web page in it (Search tab, link preview), shrunk to fit the screen
    readonly property int webHeight: 560
    readonly property int headerH: 82         // title + tabs above the web page
    readonly property string searchUrl: "https://duckduckgo.com/?q="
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
    property string tab: "dict"               // "dict" | "search" | "link"
    readonly property var tabs: !shownEntry || !shownEntry.query ? []
        : shownEntry.kind === "link" ? [{ id: "link", label: "Preview" }]
        : [{ id: "dict", label: "Dictionary" }, { id: "search", label: "Search" }]
    readonly property bool webMode: shownEntry !== null && tab !== "dict"
    readonly property string webUrl: !shown || !webMode ? ""
        : tab === "link" ? (shownEntry.url || "") : searchUrl + encodeURIComponent(shownEntry.query)
    property rect cardRect: Qt.rect(0, 0, 0, 0)   // where the card is, global coordinates (set by the window showing it)
    property bool hovered: false

    function dismiss() { shown = false; entry = null; mark = null; committed = false; progress = 0; tab = "dict"; failedKey = "" }
    function handle(line) {
        let m
        try { m = JSON.parse(line) } catch (e) { return }
        if (m.type === "press") {
            // any physical click dismisses, except one on the open card or its web page
            const r = cardRect
            if (shown && committed && m.x >= r.x && m.x <= r.x + r.width && m.y >= r.y && m.y <= r.y + r.height) return
            dismiss()
        }
        else if (m.type === "force") { px = m.x; py = m.y; progress = m.p; shown = true }
        else if (m.type === "lookup") {
            if (!shown) return                    // a late answer for a card that is already gone
            px = m.x; py = m.y; entry = m
            if (m.kind === "link") tab = "link"; else if (tab === "link") tab = "dict"
        }
        else if (m.type === "commit") { committed = true; progress = 1 }
        else if (m.type === "mark") { mark = m.hl }
        else if (m.type === "cancel") { dismiss() }
    }
    Timer { interval: root.showMs; running: root.shown && root.committed && root.tab === "dict" && !root.hovered; onTriggered: root.dismiss() }

    Process {
        running: true
        command: ["python3", Qt.resolvedUrl("force-lookup.py").toString().replace("file://", "")]
        stdout: SplitParser { onRead: line => root.handle(line) }
        stderr: SplitParser { onRead: line => console.log(line) }   // helper diagnostics into the shell log
    }

    // ---- web page (Search tab, link preview): a separate window right under the card, which shrinks to a header ----
    // (the card is on the overlay layer, above every window: anything it drew there would cover the page)
    function screenAt(x, y) {
        const all = Quickshell.screens
        for (let i = 0; i < all.length; i++)
            if (x >= all[i].x && x < all[i].x + all[i].width && y >= all[i].y && y < all[i].y + all[i].height) return all[i]
        return null
    }
    // the web card on a screen, in that screen's coordinates: below the pointer, above it, or wherever it fits
    function webGeom(s) {
        const w = Math.min(webWidth, s.width - 16), h = Math.min(webHeight, s.height - 16)
        const lx = px - s.x, ly = py - s.y
        const x = Math.max(8, Math.min(s.width - w - 8, lx - w / 2))
        const y = ly + 22 + h <= s.height - 8 ? ly + 22 : ly - 16 - h >= 8 ? ly - 16 - h : Math.max(8, s.height - h - 8)
        return { x: Math.round(x), y: Math.round(y), w: w, h: h }
    }
    readonly property var webArgs: {
        const s = webUrl !== "" ? screenAt(px, py) : null
        if (!s) return []
        const g = webGeom(s)
        return [s.name, String(g.x), String(g.y + headerH), String(g.w), String(g.h - headerH), webUrl]
    }
    readonly property string webKey: webArgs.join(" ")
    property string liveKey: ""               // what the running web window shows
    property string failedKey: ""             // a page whose window died by itself: not restarted
    onWebKeyChanged: syncWeb()
    function syncWeb() {
        if (webProc.running) { if (liveKey !== webKey) webProc.running = false; return }
        if (webKey === "" || webKey === failedKey) return
        webProc.command = ["python3", Qt.resolvedUrl("web-pane.py").toString().replace("file://", "")].concat(webArgs)
        liveKey = webKey
        webProc.running = true
    }
    Process {
        id: webProc
        stderr: SplitParser { onRead: line => console.log(line) }
        onExited: { if (root.liveKey === root.webKey) root.failedKey = root.liveKey; root.liveKey = ""; Qt.callLater(root.syncWeb) }
    }

    // Scripted demo, no touchpad needed:  omarchy-shell quokecola.force-lookup demo
    Process {
        id: demoProc
        command: ["sh", "-c", "sleep 1; echo '{\"type\":\"mark\",\"hl\":{\"x\":672,\"y\":388,\"w\":58,\"h\":22}}'; echo '{\"type\":\"force\",\"p\":0.1,\"x\":700,\"y\":400}'; sleep 0.15; echo '{\"type\":\"force\",\"p\":0.2,\"x\":700,\"y\":400}'; sleep 0.15; echo '{\"type\":\"force\",\"p\":0.3,\"x\":700,\"y\":400}'; sleep 0.15; echo '{\"type\":\"lookup\",\"kind\":\"word\",\"query\":\"hinge\",\"found\":true,\"x\":700,\"y\":400,\"hl\":{\"x\":672,\"y\":388,\"w\":58,\"h\":22},\"word\":\"hinge\",\"phonetic\":\"hindʒ\",\"definition\":\"n. a joint that holds two parts together so that one can swing relative to the other\\nv. attach with a hinge\",\"translation\":\"n. 铰链, 关键, 枢纽\\nvt. 装铰链\\nvi. 靠铰链移动\",\"lemma\":\"\"}'; sleep 0.15; echo '{\"type\":\"force\",\"p\":0.45,\"x\":700,\"y\":400}'; sleep 0.15; echo '{\"type\":\"force\",\"p\":0.6,\"x\":700,\"y\":400}'; sleep 0.15; echo '{\"type\":\"force\",\"p\":0.7,\"x\":700,\"y\":400}'; sleep 1.2; echo '{\"type\":\"force\",\"p\":1,\"x\":700,\"y\":400}'; echo '{\"type\":\"commit\"}'; sleep 1"]
        stdout: SplitParser { onRead: line => root.handle(line) }
    }
    IpcHandler {
        target: "quokecola.force-lookup"
        function demo(): void { root.dismiss(); demoProc.running = true }
        function feed(line: string): void { root.handle(line) }      // one helper JSON line, for trying things out
        function selectTab(name: string): void { root.tab = name }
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
            // click-through until the card is open; then the card takes clicks
            mask: Region { item: maskItem }
            Item {
                id: maskItem
                x: card.x; y: card.y
                width: root.committed ? card.width : 0
                height: card.height
            }
            Binding { target: root; property: "cardRect"; when: win.visible
                value: Qt.rect(win.modelData.x + card.x, win.modelData.y + card.y, card.width, root.webMode ? card.web.h : card.height) }
            Binding { target: root; property: "hovered"; when: win.visible; value: hover.hovered }

            Rectangle {   // yellow marker over the word that was found
                readonly property var hl: root.mark || (root.entry ? (root.entry.hl || null) : null)   // from the moment force-touch mode starts
                visible: hl !== null && !root.webMode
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
                readonly property var web: root.webGeom(win.modelData)
                readonly property bool below: py + 22 + height <= win.height - 8
                width: root.webMode ? web.w : root.cardWidth
                height: root.webMode ? root.headerH : body.implicitHeight + 28
                // grows out of the pointer with the force of the press, then pops to full size on commit
                transformOrigin: below ? Item.Top : Item.Bottom
                scale: root.phase === "peek" ? 0.3 + 0.5 * root.progress : 1
                opacity: root.phase === "peek" ? 0.2 + 0.45 * root.progress : 1    // translucent until it solidifies
                // follows the finger tightly while peeking, then bounces open on commit
                Behavior on scale { SpringAnimation { spring: root.phase === "peek" ? 9 : 5; damping: root.phase === "peek" ? 0.9 : 0.26; epsilon: 0.002 } }
                Behavior on opacity { NumberAnimation { duration: 90 } }
                Behavior on height { enabled: !root.webMode; SpringAnimation { spring: 5; damping: 0.32; epsilon: 0.5 } }
                clip: true
                x: root.webMode ? web.x : Math.max(8, Math.min(win.width - width - 8, px - width / 2))
                y: root.webMode ? web.y : below ? py + 22 : py - 16 - height   // below the pointer, or above if no room
                color: "#f01a1d21"
                border { color: "#40ffffff"; width: 1 }
                radius: 0
                HoverHandler { id: hover }

                Column {
                    id: body
                    x: 14; y: 14
                    width: parent.width - 28
                    spacing: 8
                    Row {
                        id: titleRow
                        spacing: 10
                        height: 26
                        Text {
                            id: title
                            textFormat: Text.PlainText
                            anchors.verticalCenter: parent.verticalCenter
                            width: Math.min(implicitWidth, body.width - (phon.visible ? phon.implicitWidth + 10 : 0))
                            elide: Text.ElideRight; maximumLineCount: 1
                            text: root.shownEntry ? (root.shownEntry.word || "—").replace(/\s+/g, " ") : "Look up"
                            color: "#ffffff"; font.pixelSize: root.shownEntry && root.shownEntry.kind !== "word" ? 15 : 20; font.bold: true
                        }
                        Text {
                            id: phon
                            textFormat: Text.PlainText
                            anchors.baseline: title.baseline
                            visible: text !== ""
                            text: root.shownEntry && root.shownEntry.phonetic ? "/" + root.shownEntry.phonetic + "/" : ""
                            color: "#9aa4af"; font.pixelSize: 14
                        }
                    }
                    Item {   // tabs
                        visible: root.tabs.length > 0
                        width: parent.width; height: 26
                        Row {
                            Repeater {
                                model: root.tabs
                                Item {
                                    id: tabItem
                                    required property var modelData
                                    readonly property bool current: root.tab === modelData.id
                                    width: tabLabel.implicitWidth + 20; height: 26
                                    Text {
                                        id: tabLabel
                                        textFormat: Text.PlainText
                                        anchors.centerIn: parent
                                        text: tabItem.modelData.label
                                        color: tabItem.current ? "#ffffff" : "#9aa4af"; font.pixelSize: 13; font.bold: tabItem.current
                                    }
                                    Rectangle { anchors.bottom: parent.bottom; width: parent.width; height: 2; color: "#ffd60a"; visible: tabItem.current }
                                    MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: root.tab = tabItem.modelData.id }
                                }
                            }
                        }
                        Text {
                            textFormat: Text.PlainText
                            visible: root.webMode
                            anchors { right: parent.right; verticalCenter: parent.verticalCenter }
                            text: (root.failedKey !== "" && root.failedKey === root.webKey ? "Could not show the page here · " : "") + "Open in browser ↗"
                            color: "#7dc4ff"; font.pixelSize: 13
                            MouseArea {
                                anchors.fill: parent; cursorShape: Qt.PointingHandCursor
                                onClicked: { Quickshell.execDetached(["xdg-open", root.webUrl]); root.dismiss() }
                            }
                        }
                        Rectangle { anchors.bottom: parent.bottom; width: parent.width; height: 1; color: "#30ffffff" }
                    }
                    Text {
                        textFormat: Text.PlainText
                        visible: root.shownEntry === null
                        width: parent.width; wrapMode: Text.Wrap
                        text: root.phase === "pending" ? "Looking up…" : "Press harder…"
                        color: "#9aa4af"; font.pixelSize: 14
                    }
                    Text {
                        textFormat: Text.PlainText
                        visible: !root.webMode && root.shownEntry !== null && (root.shownEntry.pending === true || !root.shownEntry.found)
                        width: parent.width; wrapMode: Text.Wrap
                        text: !root.shownEntry ? "" : root.shownEntry.pending ? "Translating…"
                            : root.shownEntry.kind === "text" ? (root.shownEntry.error || "")
                            : root.shownEntry.word ? "Not in the dictionary." : "No word here."
                        color: "#9aa4af"; font.pixelSize: 14
                    }
                    Text {
                        textFormat: Text.PlainText
                        visible: !root.webMode && text !== ""
                        width: parent.width; wrapMode: Text.Wrap
                        text: root.shownEntry && root.shownEntry.found && root.shownEntry.lemma ? "form of " + root.shownEntry.lemma : ""
                        color: "#7dc4ff"; font.pixelSize: 13
                    }
                    Text {
                        textFormat: Text.PlainText
                        visible: !root.webMode && text !== ""
                        width: parent.width; wrapMode: Text.Wrap; elide: Text.ElideRight
                        maximumLineCount: root.shownEntry && root.shownEntry.kind === "text" ? 14 : 6
                        text: root.shownEntry && root.shownEntry.found && !root.shownEntry.pending ? (root.shownEntry.translation || "") : ""
                        color: "#e8ecf0"; font.pixelSize: 15; lineHeight: 1.25
                    }
                    Rectangle { visible: enDef.visible; width: parent.width; height: 1; color: "#30ffffff" }
                    Text {
                        textFormat: Text.PlainText
                        id: enDef
                        visible: !root.webMode && text !== ""
                        width: parent.width; wrapMode: Text.Wrap; maximumLineCount: 6; elide: Text.ElideRight
                        text: root.shownEntry && root.shownEntry.found ? (root.shownEntry.definition || "") : ""
                        color: "#b8c0c9"; font.pixelSize: 13; lineHeight: 1.25
                    }
                }
            }
        }
    }
}
