"""Can a library playlist page start full-quality playback?

Library playlists have stable URLs (/cn/library/playlist/p.XXX) and their play
control starts the whole queue, which would make "play a playlist" a reliable
primitive instead of hunting virtualized rows.

Run from Windows:  python probe/library_playlist_probe.py [playlistUrl]
"""
import json
import os
import subprocess
import sys
import time

import web_player_check as wpc

PROFILE = os.path.join(os.environ.get("LOCALAPPDATA", ""), "music-player", "browser")
PORT = 9245

PLAY = """
(function () {
  var selectors = [
    '[data-testid="button-action"] [data-testid="click-action"]',
    '[data-testid="play-button"]',
    'button[aria-label*="播放"]',
    'button[aria-label*="Play"]'
  ];
  for (var i = 0; i < selectors.length; i++) {
    var el = document.querySelector(selectors[i]);
    if (el) {
      var t = (el.innerText || el.getAttribute('aria-label') || '').trim();
      el.click();
      return 'clicked(' + selectors[i] + '): ' + t.slice(0, 20);
    }
  }
  var labels = [].slice.call(document.querySelectorAll('button'))
    .map(function (e) { return (e.innerText || e.getAttribute('aria-label') || '').trim().slice(0, 12); })
    .filter(Boolean).slice(0, 10);
  return 'missing: ' + labels.join(' | ');
})()
"""

STATE = """
(function () {
  var list = [].slice.call(document.querySelectorAll('audio,video'));
  var best = null;
  list.forEach(function (e) { if (!best || (e.duration || 0) > (best.duration || 0)) best = e; });
  var bar = document.querySelector('[data-testid="player-bar"]');
  var o = { href: location.href.replace('https://music.apple.com', ''), n: list.length,
            bar: (bar && bar.innerText ? bar.innerText : '').replace(/\\s+/g, ' ').trim().slice(0, 70) };
  if (best) {
    o.dur = isFinite(best.duration) ? Math.round(best.duration) : null;
    o.pos = Math.round(best.currentTime * 10) / 10;
    o.paused = best.paused;
    o.eme = !!best.mediaKeys;
    o.ready = best.readyState;
  }
  return JSON.stringify(o);
})()
"""


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    url = sys.argv[1] if len(sys.argv) > 1 else "https://music.apple.com/cn/library/playlist/p.6XUxNoOqdq"

    wpc.CURRENT_PORT = PORT
    proc = subprocess.Popen([
        wpc.pick_edge(), f"--remote-debugging-port={PORT}", f"--user-data-dir={PROFILE}",
        "--no-first-run", "--no-default-browser-check",
        "--autoplay-policy=no-user-gesture-required", url,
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
        time.sleep(4)

        print("state:", cdp.evaluate(STATE))
        print("title:", cdp.evaluate("document.title"))
        print("play :", cdp.evaluate(PLAY))

        best = None
        for i in range(16):
            time.sleep(1.5)
            st = json.loads(cdp.evaluate(STATE))
            print(f"t+{(i + 1) * 1.5:4.1f}s:", st)
            if st.get("pos", 0) > 4:
                best = st
                break

        print()
        if best and best.get("eme") and (best.get("dur") or 0) > 60:
            print(f"RESULT: playlist plays in FULL (dur={best.get('dur')}s, eme=True, pos={best.get('pos')})")
            return 0
        if best:
            print(f"RESULT: playing but quality unclear (dur={best.get('dur')}, eme={best.get('eme')})")
            return 2
        print("RESULT: playback did not start")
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
