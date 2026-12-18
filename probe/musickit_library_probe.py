"""Can authorized MusicKit play a LIBRARY song id directly?

Catalog ids fail on beta because the jp catalog request is blocked, but library
ids route through /v1/me/library/*, which works for this account. If MusicKit
accepts a library id, the extension can own the queue and use the web player
purely as an audio engine.

Run from Windows:  python probe/musickit_library_probe.py [libraryId]
"""
import json
import os
import subprocess
import sys
import time

import web_player_check as wpc

PROFILE = os.path.join(os.environ.get("LOCALAPPDATA", ""), "music-player", "browser")
PORT = 9248
LIBRARY_ID = sys.argv[1] if len(sys.argv) > 1 else "i.Qvzk267SPlaomYm"
URL = "https://beta.music.apple.com/jp/library/songs"

SET_QUEUE = """
(async function () {
  try {
    var mk = window.MusicKit.getInstance();
    if (!mk.isAuthorized) { return 'not authorized'; }
    var id = %s;
    await mk.setQueue({ songs: [id] });
    await mk.play();
    return 'queued+played library id';
  } catch (e) {
    return 'error: ' + ((e && e.message) || e);
  }
})()
""" % json.dumps(LIBRARY_ID)

STATE = """
(function () {
  var list = [].slice.call(document.querySelectorAll('audio,video'));
  var best = null;
  list.forEach(function (e) { if (!best || (e.duration || 0) > (best.duration || 0)) best = e; });
  var o = { n: list.length };
  if (best) {
    o.dur = isFinite(best.duration) ? Math.round(best.duration) : null;
    o.pos = Math.round(best.currentTime * 10) / 10;
    o.paused = best.paused;
    o.eme = !!best.mediaKeys;
    o.ready = best.readyState;
  }
  try {
    var mk = window.MusicKit.getInstance();
    o.mkAuth = mk.isAuthorized;
    o.mkDur = Math.round((mk.currentPlaybackDuration || 0) * 10) / 10;
    o.mkTime = Math.round((mk.currentPlaybackTime || 0) * 10) / 10;
    o.mkPlaying = mk.isPlaying;
    var it = mk.player && mk.player.currentItem;
    o.item = it && it.attributes ? (it.attributes.name + ' / ' + it.attributes.artistName) : null;
    o.queueLength = mk.player && mk.player.queue ? mk.player.queue.length : null;
  } catch (e) { o.mkErr = e.message; }
  return JSON.stringify(o);
})()
"""


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    wpc.CURRENT_PORT = PORT
    proc = subprocess.Popen([
        wpc.pick_edge(), f"--remote-debugging-port={PORT}", f"--user-data-dir={PROFILE}",
        "--no-first-run", "--no-default-browser-check",
        "--autoplay-policy=no-user-gesture-required", URL,
    ])
    cdp = None
    try:
        target = wpc.find_target()
        if not target:
            raise SystemExit("no target")
        cdp = wpc.Cdp(target["webSocketDebuggerUrl"])
        cdp.send("Runtime.enable")
        for _ in range(60):
            if cdp.evaluate("document.readyState") == "complete":
                break
            time.sleep(0.4)
        for _ in range(40):
            if cdp.evaluate("(function(){try{return window.MusicKit.getInstance().isAuthorized}catch(e){return false}})()"):
                break
            time.sleep(0.5)

        print("libraryId:", LIBRARY_ID)
        print("setQueue :", json.dumps(cdp.evaluate(SET_QUEUE), ensure_ascii=False))

        best = None
        for i in range(16):
            time.sleep(1.5)
            st = json.loads(cdp.evaluate(STATE))
            print(f"t+{(i + 1) * 1.5:4.1f}s:", st)
            if st.get("pos", 0) > 4:
                best = st
                break

        print()
        if best and best.get("eme") and (best.get("mkDur") or 0) > 60:
            print(f"RESULT: MusicKit plays a LIBRARY song in full "
                  f"(dur={best.get('mkDur')}s, eme=True, item={best.get('item')})")
            return 0
        if best:
            print(f"RESULT: audio advanced but not a full licensed track "
                  f"(dur={best.get('mkDur')}, eme={best.get('eme')})")
            return 2
        print("RESULT: no playback")
        return 1
    finally:
        if cdp:
            try:
                cdp.ws.close()
            except Exception:
                pass
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True)


if __name__ == "__main__":
    sys.exit(main())
