"""Is the account's own library playable in full through the web player, even
though the storefront is forced to cn?

Library items are licensed to the account, so they may bypass the storefront
mismatch that limits catalog tracks to 30s previews. This probe plays a library
song and reports whether the audio is a full track (EME / duration > 60s).

Run from Windows:  python probe/library_play_probe.py
"""
import json
import os
import subprocess
import sys
import time

import web_player_check as wpc

PROFILE = os.path.join(os.environ.get("LOCALAPPDATA", ""), "music-player", "browser")
PORT = 9243
LIBRARY = "https://music.apple.com/cn/library/songs"

SURVEY = """
(function () {
  var out = { href: location.href, title: document.title };
  var rows = document.querySelectorAll('[data-testid*="song"], [data-testid*="row"], .songs-list-row');
  out.rowCount = rows.length;
  var sample = [];
  for (var i = 0; i < Math.min(rows.length, 4); i++) {
    var r = rows[i];
    sample.push({
      tid: r.getAttribute('data-testid'),
      text: (r.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 60)
    });
  }
  out.sample = sample;
  var playButtons = document.querySelectorAll('[data-testid="play-button"]');
  out.playButtons = playButtons.length;
  return JSON.stringify(out);
})()
"""

PLAY_ROW = """
(function () {
  // Prefer the row-level play control, fall back to double-clicking the row.
  var btn = document.querySelector('[data-testid="song-row"] [data-testid="play-button"]')
         || document.querySelector('.songs-list-row [data-testid="play-button"]')
         || document.querySelector('[data-testid="play-button"]');
  if (btn) { btn.click(); return 'clicked play-button'; }
  var row = document.querySelector('[data-testid="song-row"], .songs-list-row');
  if (row) {
    row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    return 'dblclicked row';
  }
  return 'no control found';
})()
"""

STATE = """
(function () {
  var list = [].slice.call(document.querySelectorAll('audio,video'));
  var best = null;
  list.forEach(function (e) { if (!best || (e.duration || 0) > (best.duration || 0)) best = e; });
  var bar = document.querySelector('[data-testid="player-bar"]');
  var o = {
    n: list.length,
    bar: (bar && bar.innerText ? bar.innerText : '').replace(/\\s+/g, ' ').trim().slice(0, 80)
  };
  if (best) {
    o.dur = isFinite(best.duration) ? Math.round(best.duration) : null;
    o.pos = Math.round(best.currentTime * 10) / 10;
    o.paused = best.paused;
    o.eme = !!best.mediaKeys;
    o.src = (best.currentSrc || best.src || '').slice(0, 40);
    o.ready = best.readyState;
    o.net = best.networkState;
    o.err = best.error ? best.error.code : null;
  }
  // the UI clock is authoritative: mm:ss / -mm:ss
  var times = [];
  document.querySelectorAll('[data-testid="player-bar"] *').forEach(function (e) {
    var t = (e.textContent || '').trim();
    if (/^\d{1,2}:\d{2}$/.test(t) || /^-\d{1,2}:\d{2}$/.test(t)) times.push(t);
  });
  o.times = times.slice(0, 4);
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
        "--autoplay-policy=no-user-gesture-required", LIBRARY,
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

        # the library list loads client-side after auth; give it time
        for _ in range(30):
            survey = cdp.evaluate(SURVEY)
            if json.loads(survey).get("rowCount", 0) > 0:
                break
            time.sleep(0.5)

        print("survey:", cdp.evaluate(SURVEY))
        print("play  :", cdp.evaluate(PLAY_ROW))

        best = None
        for i in range(24):
            time.sleep(1.5)
            st = json.loads(cdp.evaluate(STATE))
            print(f"t+{(i + 1) * 1.5:4.1f}s:", st)
            if st.get("pos", 0) > 4:
                best = st
                break
            if st.get("dur") and st["dur"] > 60:
                best = st

        print()
        if best and (best.get("eme") or (best.get("dur") or 0) > 60):
            print(f"RESULT: LIBRARY TRACK PLAYS IN FULL (dur={best.get('dur')}s, eme={best.get('eme')})")
            return 0
        if best:
            print(f"RESULT: only preview (dur={best.get('dur')}s, eme={best.get('eme')})")
            return 2
        print("RESULT: no audio element appeared")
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
