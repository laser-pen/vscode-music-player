import Foundation
import CoreAudio
import SQLite3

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

    case "pause":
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
