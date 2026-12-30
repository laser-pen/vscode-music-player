import Foundation
import CoreAudio
import SQLite3
import ApplicationServices
import AppKit

// Persistent native Mach-O helper for macOS Music.app.
// Speaks NDJSON over stdin/stdout so extension control & state reads take ~2-5ms
// with zero per-call osascript/defaults/sqlite3 process spawn overhead.

let stdoutLock = NSLock()

func emitJson(_ dict: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
          var str = String(data: data, encoding: .utf8) else {
        return
    }
    str.append("\n")
    stdoutLock.lock()
    if let out = str.data(using: .utf8) {
        FileHandle.standardOutput.write(out)
    }
    stdoutLock.unlock()
}

// MARK: - DistributedNotificationCenter Observer

final class PlayerInfoObserver: NSObject {
    @objc func onPlayerInfo(_ notification: Notification) {
        var info: [String: Any] = [:]
        if let userInfo = notification.userInfo {
            for (k, v) in userInfo {
                let key = String(describing: k)
                if let s = v as? String {
                    info[key] = s
                } else if let n = v as? NSNumber {
                    info[key] = n
                } else {
                    info[key] = String(describing: v)
                }
            }
        }
        emitJson(["event": "playerInfo", "info": info])
    }
}

// MARK: - Precompiled AppleScript Runner

var scriptCache: [String: NSAppleScript] = [:]

func runAppleScript(key: String, source: String) -> (ok: Bool, value: String?, error: String?, errNum: Int) {
    let script: NSAppleScript
    if let cached = scriptCache[key] {
        script = cached
    } else if let created = NSAppleScript(source: source) {
        created.compileAndReturnError(nil)
        scriptCache[key] = created
        script = created
    } else {
        return (false, nil, "failed to create script", -1)
    }
    var errDict: NSDictionary?
    let res = script.executeAndReturnError(&errDict)
    if let err = errDict {
        let msg = (err[NSAppleScript.errorMessage] as? String) ?? "AppleScript error"
        let num = (err[NSAppleScript.errorNumber] as? Int) ?? -1
        return (false, nil, msg, num)
    }
    return (true, res.stringValue ?? "", nil, 0)
}

func runDynamicAppleScript(_ source: String) -> (ok: Bool, value: String?, error: String?, errNum: Int) {
    guard let script = NSAppleScript(source: source) else {
        return (false, nil, "failed to create script", -1)
    }
    var errDict: NSDictionary?
    let res = script.executeAndReturnError(&errDict)
    if let err = errDict {
        let msg = (err[NSAppleScript.errorMessage] as? String) ?? "AppleScript error"
        let num = (err[NSAppleScript.errorNumber] as? Int) ?? -1
        return (false, nil, msg, num)
    }
    return (true, res.stringValue ?? "", nil, 0)
}

func escapeAS(_ s: String) -> String {
    return s
        .replacingOccurrences(of: "\\", with: "\\\\")
        .replacingOccurrences(of: "\"", with: "\\\"")
}

// MARK: - Catalog Track Playback via openLocation + Accessibility (AXUIElement)

let catalogPlayQueue = DispatchQueue(label: "com.vscode-music-player.catalog-play", qos: .userInteractive)
let catalogPlayLock = NSLock()
var catalogPlayGen: Int = 0
var lastOpenedAlbumKey: String = ""
var lastOpenedAlbumAt: Date = .distantPast

func albumKeyFromUrl(_ url: String) -> String {
    guard let range = url.range(of: "/album/\\d+", options: .regularExpression) else {
        return ""
    }
    return String(url[range])
}

func bumpCatalogPlayGen() -> Int {
    catalogPlayLock.lock()
    catalogPlayGen += 1
    let g = catalogPlayGen
    catalogPlayLock.unlock()
    return g
}

func isCatalogPlayGenCurrent(_ g: Int) -> Bool {
    catalogPlayLock.lock()
    let cur = catalogPlayGen
    catalogPlayLock.unlock()
    return cur == g
}

func normMatchText(_ raw: String) -> String {
    let nfkc = raw.precomposedStringWithCompatibilityMapping.lowercased()
    let stripped = nfkc.replacingOccurrences(of: "[\\u{2018}\\u{2019}'\"`]", with: "", options: .regularExpression)
    return stripped
        .components(separatedBy: .whitespacesAndNewlines)
        .filter { !$0.isEmpty }
        .joined(separator: " ")
}

func stripFeaturingSuffix(_ raw: String) -> String {
    return raw.replacingOccurrences(
        of: "\\s*[\\(\\[](?:feat\\.?|ft\\.?|featuring|with)\\s+[^\\)\\]]+[\\)\\]]",
        with: "",
        options: [.regularExpression, .caseInsensitive]
    ).trimmingCharacters(in: .whitespacesAndNewlines)
}

func buildTargetTitles(title: String, nativeTitle: String) -> [String] {
    var set: [String] = []
    func add(_ s: String) {
        let n = normMatchText(s)
        if !n.isEmpty && !set.contains(n) {
            set.append(n)
        }
    }
    add(nativeTitle)
    add(title)
    add(stripFeaturingSuffix(nativeTitle))
    add(stripFeaturingSuffix(title))
    return set
}

struct MusicPlaybackSnapshot {
    var running: Bool = false
    var state: String = "stopped"
    var id: String = ""
    var name: String = ""
    var artist: String = ""
    var pos: Double = 0
}

func readMusicStateSyncOnMain() -> MusicPlaybackSnapshot {
    var snap = MusicPlaybackSnapshot()
    let runRead = {
        let r = runAppleScript(key: "state", source: AS_STATE)
        guard r.ok, let raw = r.value else { return }
        let parts = raw.components(separatedBy: "\t")
        snap.running = parts.count > 0 && parts[0] == "1"
        snap.state = parts.count > 1 ? parts[1] : "stopped"
        snap.pos = parts.count > 2 ? (Double(parts[2]) ?? 0) : 0
        if parts.count >= 8 {
            snap.id = parts[4]
            snap.name = parts[5]
            snap.artist = parts[6]
        }
    }
    if Thread.isMainThread {
        runRead()
    } else {
        DispatchQueue.main.sync { runRead() }
    }
    return snap
}

func runDynamicAppleScriptOnMain(_ src: String) -> (ok: Bool, value: String?, error: String?, errNum: Int) {
    if Thread.isMainThread {
        return runDynamicAppleScript(src)
    }
    var out: (ok: Bool, value: String?, error: String?, errNum: Int) = (false, nil, nil, -1)
    DispatchQueue.main.sync {
        out = runDynamicAppleScript(src)
    }
    return out
}

func axAttr(_ el: AXUIElement, _ attr: String) -> AnyObject? {
    var val: AnyObject?
    let err = AXUIElementCopyAttributeValue(el, attr as CFString, &val)
    return err == .success ? val : nil
}

func axString(_ el: AXUIElement, _ attr: String) -> String {
    guard let val = axAttr(el, attr) else { return "" }
    if let s = val as? String { return s }
    if let n = val as? NSNumber { return n.stringValue }
    return ""
}

func axBool(_ el: AXUIElement, _ attr: String) -> Bool {
    guard let val = axAttr(el, attr) else { return false }
    if let b = val as? Bool { return b }
    if let n = val as? NSNumber { return n.boolValue }
    return false
}

func axFrame(_ el: AXUIElement) -> CGRect? {
    guard let posVal = axAttr(el, kAXPositionAttribute),
          let sizeVal = axAttr(el, kAXSizeAttribute),
          CFGetTypeID(posVal) == AXValueGetTypeID(),
          CFGetTypeID(sizeVal) == AXValueGetTypeID() else {
        return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    if !AXValueGetValue(posVal as! AXValue, .cgPoint, &pt) { return nil }
    if !AXValueGetValue(sizeVal as! AXValue, .cgSize, &sz) { return nil }
    return CGRect(origin: pt, size: sz)
}

func axChildren(_ el: AXUIElement) -> [AXUIElement] {
    if let raw = axAttr(el, kAXChildrenAttribute) as? [AXUIElement], !raw.isEmpty {
        return raw
    }
    if let vis = axAttr(el, kAXVisibleChildrenAttribute) as? [AXUIElement], !vis.isEmpty {
        return vis
    }
    return []
}

func axParent(_ el: AXUIElement) -> AXUIElement? {
    guard let raw = axAttr(el, kAXParentAttribute),
          CFGetTypeID(raw) == AXUIElementGetTypeID() else {
        return nil
    }
    return (raw as! AXUIElement)
}

func axActions(_ el: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(el, &names) == .success,
          let list = names as? [String] else {
        return []
    }
    return list
}

/// Collects direct attributes + nested AXStaticText labels (critical for WebKit `<button><span>播放</span></button>`).
func axElementText(_ el: AXUIElement, includeChildren: Bool = true) -> String {
    var parts: [String] = []
    for attr in [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute, "AXIdentifier"] {
        let s = axString(el, attr)
        if !s.isEmpty { parts.append(s) }
    }
    let role = axString(el, kAXRoleAttribute)
    if role == (kAXStaticTextRole as String) || role == (kAXTextFieldRole as String) || role == "AXHeading" {
        let v = axString(el, kAXValueAttribute)
        if !v.isEmpty { parts.append(v) }
    }
    if includeChildren && parts.isEmpty {
        var q = axChildren(el)
        var seen = 0
        while !q.isEmpty && seen < 12 {
            let child = q.removeFirst()
            seen += 1
            let cr = axString(child, kAXRoleAttribute)
            let ct = axString(child, kAXTitleAttribute)
            let cd = axString(child, kAXDescriptionAttribute)
            let cv = (cr == (kAXStaticTextRole as String) || cr == "AXHeading") ? axString(child, kAXValueAttribute) : ""
            for piece in [ct, cd, cv] where !piece.isEmpty {
                parts.append(piece)
            }
            if parts.isEmpty {
                q.append(contentsOf: axChildren(child))
            }
        }
    }
    return parts.joined(separator: " ")
}

func isPlayKeyword(_ norm: String) -> Bool {
    if norm.isEmpty { return false }
    if norm.contains("shuffle") || norm.contains("随机") || norm.contains("シャッフル") ||
       norm.contains("next") || norm.contains("previous") || norm.contains("pause") ||
       norm.contains("暂停") || norm.contains("more") || norm.contains("更多") ||
       norm.contains("add") || norm.contains("添加") || norm.contains("资料库") ||
       norm.contains("download") || norm.contains("下载") || norm.contains("share") ||
       norm.contains("分享") || norm.contains("love") || norm.contains("favorite") ||
       norm.contains("喜爱") || norm.contains("喜欢") || norm.contains("playlist") ||
       norm.contains("歌单") || norm.contains("radio") || norm.contains("电台") ||
       norm.contains("preview") || norm.contains("试听") || norm.contains("video") ||
       norm.contains("视频") {
        return false
    }
    return norm == "play" || norm.hasPrefix("play ") || norm.contains(" play") ||
           norm == "播放" || norm.contains("播放") ||
           norm == "再生" || norm.contains("再生")
}

func isHeroPlayOnlyLabel(_ norm: String) -> Bool {
    return norm == "play" || norm == "播放" || norm == "再生" ||
           norm == "play album" || norm == "播放专辑" || norm == "アルバムを再生" ||
           norm == "play song" || norm == "播放歌曲"
}

func isExcludedRowButton(_ norm: String) -> Bool {
    let blocked = [
        "more", "add", "love", "favorite", "favourite", "download", "share", "menu", "options", "info", "star", "remove", "delete", "explicit", "lyrics",
        "更多", "添加", "加入", "资料库", "喜爱", "喜欢", "下载", "分享", "菜单", "选项", "删除", "移除", "歌词",
        "追加", "ダウンロード", "共有", "その他"
    ]
    for word in blocked {
        if norm.contains(word) { return true }
    }
    return false
}

func matchesTargetTitle(_ text: String, targets: [String]) -> Bool {
    let n = normMatchText(text)
    if n.isEmpty { return false }
    for t in targets {
        if t.isEmpty { continue }
        if n == t { return true }
        if t.count >= 2 && (n.contains(t) || (n.count >= 2 && t.contains(n))) {
            return true
        }
    }
    return false
}

func findPlayButtonInside(_ root: AXUIElement, rowFrame: CGRect?, maxNodes: Int = 140) -> AXUIElement? {
    var queue: [AXUIElement] = [root]
    var visited = 0
    var fallbackIconBtn: AXUIElement? = nil
    while !queue.isEmpty && visited < maxNodes {
        let el = queue.removeFirst()
        visited += 1
        let role = axString(el, kAXRoleAttribute)
        if role == (kAXButtonRole as String) {
            let label = normMatchText(axElementText(el, includeChildren: true))
            if isPlayKeyword(label) {
                return el
            }
            if !isExcludedRowButton(label) && fallbackIconBtn == nil {
                if let rf = rowFrame, let bf = axFrame(el),
                   bf.width >= 10 && bf.width <= 76 && bf.height >= 10 && bf.height <= 76 &&
                   (bf.minX - rf.minX) < 96 {
                    fallbackIconBtn = el
                }
            }
        }
        queue.append(contentsOf: axChildren(el))
    }
    return fallbackIconBtn
}

struct AXCatalogScanResult {
    var directTrackPlayBtn: AXUIElement? = nil
    var rowPlayBtn: AXUIElement? = nil
    var selectedRowPlayBtn: AXUIElement? = nil
    var rowActionTarget: AXUIElement? = nil
    var matchedRowFrame: CGRect? = nil
    var heroPlayBtn: AXUIElement? = nil
    var winFrame: CGRect = .zero
    var visited: Int = 0
    var webAreas: Int = 0
    var sampleButtons: [String] = []
}

func scanMusicAppCatalogAX(targetTitles: [String]) -> AXCatalogScanResult {
    var res = AXCatalogScanResult()
    guard let musicApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.Music").first else {
        return res
    }
    let appEl = AXUIElementCreateApplication(musicApp.processIdentifier)
    _ = AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    _ = AXUIElementSetAttributeValue(appEl, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)

    var windows: [AXUIElement] = []
    if let ws = axAttr(appEl, kAXWindowsAttribute) as? [AXUIElement], !ws.isEmpty {
        windows = ws
    } else if let fw = axAttr(appEl, kAXFocusedWindowAttribute), CFGetTypeID(fw) == AXUIElementGetTypeID() {
        windows = [fw as! AXUIElement]
    } else if let mw = axAttr(appEl, kAXMainWindowAttribute), CFGetTypeID(mw) == AXUIElementGetTypeID() {
        windows = [mw as! AXUIElement]
    }
    if windows.isEmpty {
        return res
    }

    for win in windows.prefix(2) {
        let winFrame = axFrame(win) ?? CGRect(x: 0, y: 0, width: 1200, height: 800)
        res.winFrame = winFrame
        let toolbarCutoffY = winFrame.minY + 72
        let sidebarCutoffX = winFrame.width > 640 ? (winFrame.minX + 185) : winFrame.minX

        var queue: [(AXUIElement, Int)] = [(win, 0)]
        let maxNodes = 10000

        while !queue.isEmpty && res.visited < maxNodes {
            let (el, depth) = queue.removeFirst()
            res.visited += 1
            if depth > 45 { continue }

            let role = axString(el, kAXRoleAttribute)

            // Prune toolbar, menu bars, and left sidebar outline so 100% of budget goes to catalog content!
            if role == (kAXToolbarRole as String) || role == (kAXMenuBarRole as String) ||
               role == (kAXMenuRole as String) || role == (kAXOutlineRole as String) {
                continue
            }

            let frame = axFrame(el)
            if let f = frame, f.width > 0 && f.height > 0 {
                // Entire container lies above toolbar cutoff or wholly inside left sidebar -> skip entire subtree!
                if f.maxY <= toolbarCutoffY {
                    continue
                }
                if winFrame.width > 640 && f.maxX <= sidebarCutoffX && role != (kAXWindowRole as String) && role != (kAXSplitGroupRole as String) {
                    continue
                }
            }

            if role == "AXWebArea" {
                res.webAreas += 1
            }

            let inContentY = frame == nil || frame!.minY >= toolbarCutoffY - 6
            let inContentX = frame == nil || frame!.maxX >= sidebarCutoffX

            if inContentY && inContentX {
                if role == (kAXButtonRole as String) {
                    let btnRaw = axElementText(el, includeChildren: true)
                    let normBtn = normMatchText(btnRaw)
                    if res.sampleButtons.count < 16 && !btnRaw.isEmpty {
                        res.sampleButtons.append(String(btnRaw.prefix(40)))
                    }
                    if isPlayKeyword(normBtn) {
                        if !targetTitles.isEmpty && matchesTargetTitle(btnRaw, targets: targetTitles) {
                            res.directTrackPlayBtn = el
                            break
                        }
                        if res.heroPlayBtn == nil && isHeroPlayOnlyLabel(normBtn) {
                            if let f = frame, f.minY >= toolbarCutoffY && f.minY <= winFrame.minY + 620 && f.minX >= sidebarCutoffX - 20 {
                                res.heroPlayBtn = el
                            } else if frame == nil {
                                res.heroPlayBtn = el
                            }
                        }
                    }
                } else {
                    let combined = axElementText(el, includeChildren: false)
                    // Tier 3: Selected/highlighted row (?i=songId)
                    if res.selectedRowPlayBtn == nil && (role == (kAXRowRole as String) || role == (kAXGroupRole as String) || role == (kAXCellRole as String)) {
                        if axBool(el, kAXSelectedAttribute) {
                            if let btn = findPlayButtonInside(el, rowFrame: frame, maxNodes: 90) {
                                res.selectedRowPlayBtn = btn
                            }
                        }
                    }
                    // Tier 2: Matching title text -> locate enclosing row & its Play button / frame
                    if !targetTitles.isEmpty && !combined.isEmpty && matchesTargetTitle(combined, targets: targetTitles) {
                        if res.matchedRowFrame == nil, let f = frame, f.width >= 30 && f.height >= 12 && f.minY >= toolbarCutoffY {
                            res.matchedRowFrame = f
                        }
                        if res.rowPlayBtn == nil {
                            var container: AXUIElement? = el
                            var hops = 0
                            while let cur = container, hops < 5 {
                                let cFrame = axFrame(cur)
                                let cRole = axString(cur, kAXRoleAttribute)
                                let looksLikeRow = (cRole == (kAXRowRole as String) || cRole == (kAXCellRole as String) || cRole == "AXListItem") ||
                                    (cFrame != nil && cFrame!.height >= 22 && cFrame!.height <= 140 && cFrame!.width >= 180)
                                if looksLikeRow {
                                    if let cf = cFrame, cf.minY >= toolbarCutoffY && cf.height <= 140 {
                                        res.matchedRowFrame = cf
                                    }
                                    if let btn = findPlayButtonInside(cur, rowFrame: cFrame, maxNodes: 120) {
                                        res.rowPlayBtn = btn
                                        break
                                    }
                                    if res.rowActionTarget == nil {
                                        let acts = axActions(cur)
                                        if acts.contains(kAXPressAction as String) || acts.contains(kAXConfirmAction as String) {
                                            res.rowActionTarget = cur
                                        }
                                    }
                                }
                                container = axParent(cur)
                                hops += 1
                            }
                        }
                    }
                }
            }

            if res.directTrackPlayBtn != nil { break }
            for child in axChildren(el) {
                queue.append((child, depth + 1))
            }
        }
        if res.directTrackPlayBtn != nil { break }
    }
    return res
}

func pressAXElement(_ target: AXUIElement) -> Bool {
    let acts = axActions(target)
    if acts.contains(kAXPressAction as String) {
        if AXUIElementPerformAction(target, kAXPressAction as CFString) == .success {
            return true
        }
    }
    if acts.contains(kAXConfirmAction as String) {
        if AXUIElementPerformAction(target, kAXConfirmAction as CFString) == .success {
            return true
        }
    }
    return AXUIElementPerformAction(target, kAXPressAction as CFString) == .success
}

/// Fast, polite double-click on a matched catalog track row: saves frontmost app & cursor,
/// briefly brings Music.app front (~180ms), double-clicks the exact row point, and restores VS Code focus.
func doubleClickPointInMusicApp(_ pt: CGPoint) -> Bool {
    guard let musicApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.Music").first else {
        return false
    }
    let prevApp = NSWorkspace.shared.frontmostApplication
    let savedCursor = CGEvent(source: nil)?.location
    musicApp.activate(options: [.activateIgnoringOtherApps])
    Thread.sleep(forTimeInterval: 0.08)

    if let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
        move.post(tap: .cghidEventTap)
    }
    Thread.sleep(forTimeInterval: 0.03)

    for clickCount in 1...2 {
        if let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left) {
            down.setIntegerValueField(.mouseEventClickState, value: Int64(clickCount))
            down.post(tap: .cghidEventTap)
        }
        if let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left) {
            up.setIntegerValueField(.mouseEventClickState, value: Int64(clickCount))
            up.post(tap: .cghidEventTap)
        }
        Thread.sleep(forTimeInterval: 0.025)
    }

    Thread.sleep(forTimeInterval: 0.06)
    if let saved = savedCursor {
        CGWarpMouseCursorPosition(saved)
    }
    if let prev = prevApp, prev.processIdentifier != musicApp.processIdentifier {
        prev.activate(options: [.activateIgnoringOtherApps])
    }
    return true
}

func didCatalogPlaybackStart(before: MusicPlaybackSnapshot, now: MusicPlaybackSnapshot, targetTitles: [String], requireTitleMatch: Bool = false) -> Bool {
    guard now.running && now.state == "playing" else { return false }
    if requireTitleMatch && !targetTitles.isEmpty {
        return matchesTargetTitle(now.name, targets: targetTitles)
    }
    if !now.id.isEmpty && now.id != before.id { return true }
    if !now.name.isEmpty && normMatchText(now.name) != normMatchText(before.name) { return true }
    if before.state != "playing" && !now.name.isEmpty && matchesTargetTitle(now.name, targets: targetTitles) {
        return true
    }
    if before.state == "playing" && now.pos < 2.5 && before.pos > 3.0 && matchesTargetTitle(now.name, targets: targetTitles) {
        return true
    }
    return false
}

/// After pressing the album's Hero Play button (starting from track 1), skip forward via AppleScript
/// `next track` until `current track` matches the requested catalog track (same pattern as Windows UIA).
func skipAlbumQueueToTarget(targetTitles: [String], trackNumber: Int, gen: Int) -> MusicPlaybackSnapshot? {
    var snap = readMusicStateSyncOnMain()
    if !targetTitles.isEmpty && matchesTargetTitle(snap.name, targets: targetTitles) {
        return snap
    }
    // Ensure shuffle is off so `next track` walks album tracks in exact order.
    _ = runDynamicAppleScriptOnMain("""
    tell application "Music"
        try
            set shuffle enabled to false
        end try
        try
            set song repeat to off
        end try
    end tell
    return "1"
    """)
    let maxSkips = max(trackNumber > 1 ? trackNumber + 4 : 18, 20)
    for _ in 0..<maxSkips {
        if !isCatalogPlayGenCurrent(gen) { return nil }
        let prevName = normMatchText(snap.name)
        let prevId = snap.id
        _ = runDynamicAppleScriptOnMain("tell application \"Music\" to next track\nreturn \"1\"")
        for _ in 0..<8 {
            if !isCatalogPlayGenCurrent(gen) { return nil }
            Thread.sleep(forTimeInterval: 0.12)
            snap = readMusicStateSyncOnMain()
            if (!snap.id.isEmpty && snap.id != prevId) || (!snap.name.isEmpty && normMatchText(snap.name) != prevName) {
                break
            }
        }
        if !targetTitles.isEmpty && matchesTargetTitle(snap.name, targets: targetTitles) {
            return snap
        }
    }
    return nil
}

func handlePlayCatalogTrack(id: Int, req: [String: Any]) {
    let url = req["url"] as? String ?? ""
    let title = req["title"] as? String ?? ""
    let nativeTitle = req["nativeTitle"] as? String ?? ""
    let trackNumber = req["trackNumber"] as? Int ?? 0
    let promptAX = req["promptAccessibility"] as? Bool ?? false

    guard !url.isEmpty else {
        emitJson(["id": id, "ok": false, "error": "missing catalog url", "code": -1])
        return
    }

    let gen = bumpCatalogPlayGen()
    let targetTitles = buildTargetTitles(title: title, nativeTitle: nativeTitle)
    let albumKey = albumKeyFromUrl(url)

    catalogPlayQueue.async {
        let before = readMusicStateSyncOnMain()
        let trusted = AXIsProcessTrusted()

        // Helper: trigger playback on a scanned Music.app catalog page as fast as possible.
        // Priority:
        //   1. Explicit Play AXButton (direct track or inside matched row) -> silent background AXPress (wait <= 450ms)
        //   2. Visible matched row -> fast CGEvent double-click (~200ms total, immediately restores VS Code focus)
        //   3. Album Hero Play button + AppleScript next-track skip (handles tracks scrolled off-screen!)
        func waitStarted(maxSteps: Int, stepSec: Double = 0.10) -> MusicPlaybackSnapshot? {
            for _ in 0..<maxSteps {
                if !isCatalogPlayGenCurrent(gen) { return nil }
                Thread.sleep(forTimeInterval: stepSec)
                let snap = readMusicStateSyncOnMain()
                if didCatalogPlaybackStart(before: before, now: snap, targetTitles: targetTitles) {
                    return snap
                }
            }
            return nil
        }

        // Fast-path: if Music.app ALREADY has this exact album page open, skip `open location` completely!
        var skippedOpenLocation = false
        if trusted && !albumKey.isEmpty && albumKey == lastOpenedAlbumKey && Date().timeIntervalSince(lastOpenedAlbumAt) < 300 {
            let quickScan = scanMusicAppCatalogAX(targetTitles: targetTitles)
            if let btn = quickScan.directTrackPlayBtn ?? quickScan.rowPlayBtn {
                if pressAXElement(btn), let snap = waitStarted(maxSteps: 5, stepSec: 0.10) {
                    emitJson(["id": id, "ok": true, "value": ["ok": true, "id": snap.id, "name": snap.name, "method": "ax-cached-page"]])
                    return
                }
            }
            if let rf = quickScan.matchedRowFrame,
               rf.midY > quickScan.winFrame.minY + 76 && rf.midY < quickScan.winFrame.maxY - 20 {
                let clickPt = CGPoint(x: min(rf.minX + 64, rf.midX), y: rf.midY)
                if doubleClickPointInMusicApp(clickPt), let snap = waitStarted(maxSteps: 12, stepSec: 0.10) {
                    lastOpenedAlbumAt = Date()
                    emitJson(["id": id, "ok": true, "value": ["ok": true, "id": snap.id, "name": snap.name, "method": "cg-row-dblclick-cached"]])
                    return
                }
                skippedOpenLocation = true
            }
        }

        if !skippedOpenLocation {
            let escapedUrl = escapeAS(url)
            let openSrc = """
            tell application "Music"
                if (count of windows) is 0 then
                    reopen
                end if
                open location "\(escapedUrl)"
            end tell
            return "1"
            """
            let openRes = runDynamicAppleScriptOnMain(openSrc)
            if !openRes.ok {
                emitJson(["id": id, "ok": false, "error": openRes.error ?? "openLocation failed", "code": openRes.errNum])
                return
            }
            if !albumKey.isEmpty {
                lastOpenedAlbumKey = albumKey
                lastOpenedAlbumAt = Date()
            }
        }

        if !trusted {
            // Brief wait in case openLocation auto-played without AX
            if let snap = waitStarted(maxSteps: 4, stepSec: 0.15) {
                emitJson(["id": id, "ok": true, "value": ["ok": true, "id": snap.id, "name": snap.name, "method": "openLocation"]])
                return
            }
            if promptAX {
                let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
                _ = AXIsProcessTrustedWithOptions(opts)
            }
            emitJson(["id": id, "ok": true, "value": [
                "ok": false,
                "openedPageOnly": true,
                "needsAccessibility": true
            ]])
            return
        }

        // Brief settle for Music.app to start navigating to the new URL
        Thread.sleep(forTimeInterval: 0.18)

        let start = Date()
        let deadline = start.addingTimeInterval(6.5)
        var lastScan = AXCatalogScanResult()
        var attemptedPlayBtn = false
        var attemptedDoubleClick = false
        var attemptedHero = false

        while Date() < deadline {
            if !isCatalogPlayGenCurrent(gen) {
                emitJson(["id": id, "ok": true, "value": ["ok": false, "superseded": true]])
                return
            }
            let nowSnap = readMusicStateSyncOnMain()
            if didCatalogPlaybackStart(before: before, now: nowSnap, targetTitles: targetTitles, requireTitleMatch: true) {
                emitJson(["id": id, "ok": true, "value": ["ok": true, "id": nowSnap.id, "name": nowSnap.name, "method": "openLocation"]])
                return
            }

            let scan = scanMusicAppCatalogAX(targetTitles: targetTitles)
            lastScan = scan
            let elapsed = Date().timeIntervalSince(start)

            // 1. Explicit Play AXButton (direct track or inside row) -> silent background AXPress (short 400ms verify)
            if !attemptedPlayBtn, let btn = scan.directTrackPlayBtn ?? scan.rowPlayBtn {
                attemptedPlayBtn = true
                if pressAXElement(btn), let snap = waitStarted(maxSteps: 4, stepSec: 0.10) {
                    if !targetTitles.isEmpty && !matchesTargetTitle(snap.name, targets: targetTitles) {
                        if let skipped = skipAlbumQueueToTarget(targetTitles: targetTitles, trackNumber: trackNumber, gen: gen) {
                            emitJson(["id": id, "ok": true, "value": ["ok": true, "id": skipped.id, "name": skipped.name, "method": "ax-btn+skip"]])
                            return
                        }
                    }
                    emitJson(["id": id, "ok": true, "value": ["ok": true, "id": snap.id, "name": snap.name, "method": "ax-btn"]])
                    return
                }
            }

            // 2. Immediately double-click visible matched row (proven instant & reliable on macOS Music.app!)
            if !attemptedDoubleClick, let rf = scan.matchedRowFrame,
               rf.midY > scan.winFrame.minY + 76 && rf.midY < scan.winFrame.maxY - 20 {
                attemptedDoubleClick = true
                let clickPt = CGPoint(x: min(rf.minX + 64, rf.midX), y: rf.midY)
                if doubleClickPointInMusicApp(clickPt), let snap = waitStarted(maxSteps: 14, stepSec: 0.10) {
                    emitJson(["id": id, "ok": true, "value": ["ok": true, "id": snap.id, "name": snap.name, "method": "cg-row-dblclick"]])
                    return
                }
            }

            // 3. Fallback when target row is scrolled off-screen: press Album Hero Play + AppleScript next-track skip
            if !attemptedHero, let heroBtn = scan.heroPlayBtn, (scan.matchedRowFrame == nil && elapsed >= 0.7 || elapsed >= 1.6) {
                attemptedHero = true
                if pressAXElement(heroBtn), let snap = waitStarted(maxSteps: 14, stepSec: 0.10) {
                    if targetTitles.isEmpty || matchesTargetTitle(snap.name, targets: targetTitles) {
                        emitJson(["id": id, "ok": true, "value": ["ok": true, "id": snap.id, "name": snap.name, "method": "ax-hero-play"]])
                        return
                    }
                    if let skipped = skipAlbumQueueToTarget(targetTitles: targetTitles, trackNumber: trackNumber, gen: gen) {
                        emitJson(["id": id, "ok": true, "value": ["ok": true, "id": skipped.id, "name": skipped.name, "method": "ax-hero-play+skip"]])
                        return
                    }
                    emitJson(["id": id, "ok": true, "value": ["ok": true, "id": snap.id, "name": snap.name, "method": "ax-hero-play"]])
                    return
                }
            }

            Thread.sleep(forTimeInterval: 0.14)
        }

        let diag = "visited=\(lastScan.visited) webAreas=\(lastScan.webAreas) matchedRow=\(lastScan.matchedRowFrame != nil) heroBtn=\(lastScan.heroPlayBtn != nil) buttons=[\(lastScan.sampleButtons.joined(separator: ", "))]"
        emitJson(["id": id, "ok": true, "value": [
            "ok": false,
            "openedPageOnly": true,
            "axTrusted": true,
            "diag": diag
        ]])
    }
}

// MARK: - System Prefs & CoreAudio Sample Rate

func readMusicAudioPrefs() -> [String: Any] {
    let suite = UserDefaults(suiteName: "com.apple.Music")
    let lossless = suite?.bool(forKey: "losslessEnabled") ?? false
    let quality = suite?.integer(forKey: "preferredStreamPlaybackAudioQuality") ?? 10
    return [
        "losslessEnabled": lossless,
        "streamQuality": quality > 0 ? quality : 10,
        "deviceSampleRate": readDefaultOutputSampleRate()
    ]
}

func readDefaultOutputSampleRate() -> Double {
    var deviceId = AudioDeviceID(0)
    var size = UInt32(MemoryLayout<AudioDeviceID>.size)
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultOutputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    let status = AudioObjectGetPropertyData(
        AudioObjectID(kAudioObjectSystemObject),
        &addr,
        0,
        nil,
        &size,
        &deviceId
    )
    guard status == noErr, deviceId != 0 else { return 0 }
    var sampleRate = Float64(0)
    var srSize = UInt32(MemoryLayout<Float64>.size)
    var srAddr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyNominalSampleRate,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    let srStatus = AudioObjectGetPropertyData(deviceId, &srAddr, 0, nil, &srSize, &sampleRate)
    return srStatus == noErr ? sampleRate : 0
}

// MARK: - Native SQLite3 Artwork Lookup (<5ms, zero subprocess)

func readArtworkMap() -> [String: String] {
    let home = FileManager.default.homeDirectoryForCurrentUser.path
    let dbPath = "\(home)/Library/Containers/com.apple.AMPArtworkAgent/Data/Documents/artworkd.sqlite"
    var db: OpaquePointer?
    guard sqlite3_open_v2(dbPath, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK, let conn = db else {
        if db != nil { sqlite3_close(db) }
        return [:]
    }
    defer { sqlite3_close(conn) }

    let sql = """
    SELECT printf('%016X', d.ZPERSISTENTID), s.ZURL
    FROM ZDATABASEITEMINFO d
    JOIN ZSOURCEINFO s ON d.ZSOURCEINFO = s.Z_PK
    WHERE s.ZURL IS NOT NULL AND s.ZURL != ''
    """
    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(conn, sql, -1, &stmt, nil) == SQLITE_OK, let query = stmt else {
        return [:]
    }
    defer { sqlite3_finalize(query) }

    var result: [String: String] = [:]
    while sqlite3_step(query) == SQLITE_ROW {
        guard let cPid = sqlite3_column_text(query, 0),
              let cUrl = sqlite3_column_text(query, 1) else { continue }
        let pid = String(cString: cPid).uppercased()
        let url = String(cString: cUrl)
        if !pid.isEmpty && url.hasPrefix("http") {
            result[pid] = url
        }
    }
    return result
}

// MARK: - AppleScript Commands

let AS_CHECK_AUTH = """
if application "Music" is not running then
    return "0\t1"
end if
tell application "Music"
    set c to count of library playlists
    if c > 0 then
        return "1\t1"
    else
        return "1\t0"
    end if
end tell
"""

let AS_STATE = """
if application "Music" is not running then
    return "0\tstopped\t0\t100"
end if
tell application "Music"
    set ps to (player state as string)
    set vol to sound volume
    if ps is "stopped" then
        return "1\tstopped\t0\t" & vol
    end if
    set pos to 0
    try
        set pos to player position
    end try
    try
        set t to current track
        set tid to persistent ID of t
        set tname to name of t
        set tart to artist of t
        set talb to album of t
        set tdur to duration of t
        set tsr to sample rate of t
        set tbr to bit rate of t
        set tkind to kind of t
        return "1\t" & ps & "\t" & pos & "\t" & vol & "\t" & tid & "\t" & tname & "\t" & tart & "\t" & talb & "\t" & tdur & "\t" & tsr & "\t" & tbr & "\t" & tkind
    on error
        return "1\t" & ps & "\t" & pos & "\t" & vol
    end try
end tell
"""

let AS_PLAY = """
tell application "Music" to play
return "1"
"""

let AS_PAUSE = """
if application "Music" is running then
    tell application "Music" to pause
end if
return "1"
"""

let AS_REPEAT_OFF = """
if application "Music" is running then
    try
        tell application "Music" to set song repeat to off
    end try
end if
return "1"
"""

// MARK: - Request Dispatcher

func handleRequest(_ req: [String: Any]) {
    let id = req["id"] as? Int ?? 0
    let op = req["op"] as? String ?? ""

    func ok(_ value: Any) {
        emitJson(["id": id, "ok": true, "value": value])
    }
    func fail(_ msg: String, code: Int = -1) {
        emitJson(["id": id, "ok": false, "error": msg, "code": code])
    }

    switch op {
    case "checkAuth":
        let r = runAppleScript(key: "checkAuth", source: AS_CHECK_AUTH)
        if !r.ok { fail(r.error ?? "checkAuth failed", code: r.errNum); return }
        let parts = (r.value ?? "0\t1").components(separatedBy: "\t")
        let running = parts.count > 0 && parts[0] == "1"
        let authorized = parts.count > 1 && parts[1] == "1"
        ok(["running": running, "authorized": authorized])

    case "state":
        let r = runAppleScript(key: "state", source: AS_STATE)
        if !r.ok { fail(r.error ?? "state failed", code: r.errNum); return }
        let parts = (r.value ?? "0\tstopped\t0\t100").components(separatedBy: "\t")
        let running = parts.count > 0 && parts[0] == "1"
        let ps = parts.count > 1 ? parts[1] : "stopped"
        let pos = parts.count > 2 ? (Double(parts[2]) ?? 0) : 0
        let vol = parts.count > 3 ? (Double(parts[3]) ?? 100) : 100
        var payload: [String: Any] = [
            "running": running,
            "playerState": ps,
            "position": pos,
            "volume": vol,
            "prefs": readMusicAudioPrefs()
        ]
        if parts.count >= 12 && !parts[4].isEmpty {
            let trackDict: [String: Any] = [
                "id": parts[4],
                "name": parts[5],
                "artist": parts[6],
                "album": parts[7],
                "duration": Double(parts[8]) ?? 0.0,
                "sampleRate": Double(parts[9]) ?? 44100.0,
                "bitRate": Double(parts[10]) ?? 256.0,
                "kind": parts[11]
            ]
            payload["track"] = trackDict
        }
        ok(payload)

    case "play":
        let r = runAppleScript(key: "play", source: AS_PLAY)
        if !r.ok { fail(r.error ?? "play failed", code: r.errNum); return }
        ok(true)

    case "nextTrack":
        _ = bumpCatalogPlayGen()
        let r = runAppleScript(key: "nextTrack", source: "tell application \"Music\" to next track\nreturn \"1\"")
        if !r.ok { fail(r.error ?? "nextTrack failed", code: r.errNum); return }
        ok(true)

    case "pause":
        _ = bumpCatalogPlayGen()
        let r = runAppleScript(key: "pause", source: AS_PAUSE)
        if !r.ok { fail(r.error ?? "pause failed", code: r.errNum); return }
        ok(true)

    case "seek":
        let sec = max(0.0, req["seconds"] as? Double ?? 0.0)
        let src = "if application \"Music\" is running then tell application \"Music\" to set player position to \(sec)\nreturn \"1\""
        let r = runDynamicAppleScript(src)
        if !r.ok { fail(r.error ?? "seek failed", code: r.errNum); return }
        ok(true)

    case "volume":
        let pct = max(0, min(100, req["percent"] as? Int ?? 100))
        let src = "if application \"Music\" is running then tell application \"Music\" to set sound volume to \(pct)\nreturn \"1\""
        let r = runDynamicAppleScript(src)
        if !r.ok { fail(r.error ?? "volume failed", code: r.errNum); return }
        ok(true)

    case "repeatOff":
        let r = runAppleScript(key: "repeatOff", source: AS_REPEAT_OFF)
        if !r.ok { fail(r.error ?? "repeatOff failed", code: r.errNum); return }
        ok(true)

    case "playTrack":
        _ = bumpCatalogPlayGen()
        let tid = escapeAS(req["trackId"] as? String ?? "")
        let title = escapeAS(req["title"] as? String ?? "")
        let artist = escapeAS(req["artist"] as? String ?? "")
        let nativeTitle = escapeAS(req["nativeTitle"] as? String ?? "")
        let nativeArtist = escapeAS(req["nativeArtist"] as? String ?? "")
        let primaryTitle = nativeTitle.isEmpty ? title : nativeTitle
        let primaryArtist = nativeArtist.isEmpty ? artist : nativeArtist
        let altTitle = (!nativeTitle.isEmpty && nativeTitle != title) ? title : ""
        let altArtist = artist
        let src = """
        tell application "Music"
            set lib to library playlist 1
            set targetTrack to missing value
            if "\(tid)" is not "" and "\(tid)" does not start with "cat:" then
                try
                    set targetTrack to first track of lib whose persistent ID is "\(tid)"
                end try
                if targetTrack is missing value then
                    repeat with subPl in (every subscription playlist)
                        try
                            set targetTrack to first track of subPl whose persistent ID is "\(tid)"
                            exit repeat
                        end try
                    end repeat
                end if
                if targetTrack is missing value then
                    repeat with usrPl in (every user playlist)
                        try
                            set targetTrack to first track of usrPl whose persistent ID is "\(tid)"
                            exit repeat
                        end try
                    end repeat
                end if
            end if
            if targetTrack is missing value and "\(primaryTitle)" is not "" then
                try
                    if "\(primaryArtist)" is not "" then
                        set targetTrack to first track of lib whose name is "\(primaryTitle)" and artist is "\(primaryArtist)"
                    else
                        set targetTrack to first track of lib whose name is "\(primaryTitle)"
                    end if
                end try
                if targetTrack is missing value then
                    repeat with subPl in (every subscription playlist)
                        try
                            if "\(primaryArtist)" is not "" then
                                set targetTrack to first track of subPl whose name is "\(primaryTitle)" and artist is "\(primaryArtist)"
                            else
                                set targetTrack to first track of subPl whose name is "\(primaryTitle)"
                            end if
                            exit repeat
                        end try
                    end repeat
                end if
                if targetTrack is missing value then
                    repeat with usrPl in (every user playlist)
                        try
                            if "\(primaryArtist)" is not "" then
                                set targetTrack to first track of usrPl whose name is "\(primaryTitle)" and artist is "\(primaryArtist)"
                            else
                                set targetTrack to first track of usrPl whose name is "\(primaryTitle)"
                            end if
                            exit repeat
                        end try
                    end repeat
                end if
            end if
            if targetTrack is missing value and "\(altTitle)" is not "" then
                try
                    if "\(altArtist)" is not "" then
                        set targetTrack to first track of lib whose name is "\(altTitle)" and artist is "\(altArtist)"
                    else
                        set targetTrack to first track of lib whose name is "\(altTitle)"
                    end if
                end try
                if targetTrack is missing value then
                    repeat with subPl in (every subscription playlist)
                        try
                            if "\(altArtist)" is not "" then
                                set targetTrack to first track of subPl whose name is "\(altTitle)" and artist is "\(altArtist)"
                            else
                                set targetTrack to first track of subPl whose name is "\(altTitle)"
                            end if
                            exit repeat
                        end try
                    end repeat
                end if
                if targetTrack is missing value then
                    repeat with usrPl in (every user playlist)
                        try
                            if "\(altArtist)" is not "" then
                                set targetTrack to first track of usrPl whose name is "\(altTitle)" and artist is "\(altArtist)"
                            else
                                set targetTrack to first track of usrPl whose name is "\(altTitle)"
                            end if
                            exit repeat
                        end try
                    end repeat
                end if
            end if
            if targetTrack is missing value then
                return ""
            end if
            play targetTrack once true
            return persistent ID of targetTrack
        end tell
        """
        let r = runDynamicAppleScript(src)
        if !r.ok { fail(r.error ?? "playTrack failed", code: r.errNum); return }
        let matched = r.value ?? ""
        ok(["ok": !matched.isEmpty, "id": matched])

    case "playCatalogTrack":
        handlePlayCatalogTrack(id: id, req: req)

    case "artworkMap":
        ok(readArtworkMap())

    case "quit":
        ok(true)
        exit(0)

    default:
        fail("unknown op: \(op)")
    }
}

// MARK: - Main Entry

let observer = PlayerInfoObserver()
DistributedNotificationCenter.default().addObserver(
    observer,
    selector: #selector(PlayerInfoObserver.onPlayerInfo(_:)),
    name: Notification.Name("com.apple.Music.playerInfo"),
    object: nil
)

// Read NDJSON commands on a background thread and dispatch AppleScript onto main RunLoop.
DispatchQueue.global(qos: .userInteractive).async {
    while let line = readLine(strippingNewline: true) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        guard let data = trimmed.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
            continue
        }
        DispatchQueue.main.async {
            handleRequest(obj)
        }
    }
    // Stdin closed -> parent exited; terminate cleanly.
    DispatchQueue.main.async {
        exit(0)
    }
}

emitJson(["event": "ready"])
RunLoop.main.run()
