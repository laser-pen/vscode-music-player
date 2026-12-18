"""Dump the songs row structure, and the controls that only appear while playing
(shuffle / repeat), plus the up-next queue contents.

Run from Windows:  python probe/row_probe.py
"""
import json
import os
import subprocess
import sys
import time

import web_player_check as wpc

PROFILE = os.path.join(os.environ.get("LOCALAPPDATA", ""), "music-player", "browser")
PORT = 9247
URL = "https://music.apple.com/cn/library/songs"

ROW = """
(function () {
  var row = document.querySelector('[data-testid="virtual-row"]');
  if (!row) return JSON.stringify({ rowCount: 0 });
  var fields = [];
  row.querySelectorAll('[data-testid]').forEach(function (e) {
    fields.push({ tid: e.getAttribute('data-testid'),
                  text: (e.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40) });
  });
  var cells = [];
  row.querySelectorAll('div,td,span').forEach(function (e) {
    if (e.children.length === 0) {
      var t = (e.textContent || '').trim();
      if (t) cells.push(t.slice(0, 24));
    }
  });
  var scroller = null, el = row;
  while (el && el !== document.body) {
    if (el.scrollHeight > el.clientHeight + 20) { scroller = el; break; }
    el = el.parentElement;
  }
  return JSON.stringify({
    rowCount: document.querySelectorAll('[data-testid="virtual-row"]').length,
    fields: fields,
    leafTexts: cells.slice(0, 12),
    scroller: scroller ? { tid: scroller.getAttribute('data-testid'),
                           cls: (typeof scroller.className === 'string' ? scroller.className.split(' ')[0] : ''),
                           scrollHeight: scroller.scrollHeight,
                           clientHeight: scroller.clientHeight } : null
  });
})()
"""

BAR = """
(function () {
  var bar = document.querySelector('[data-testid="player-bar"]');
  var out = { controls: [] };
  if (!bar) return JSON.stringify(out);
  bar.querySelectorAll('button,[role=button]').forEach(function (e) {
    out.controls.push({
      label: (e.getAttribute('aria-label') || e.getAttribute('title') || '').slice(0, 20),
      tid: e.getAttribute('data-testid'),
      cls: (typeof e.className === 'string' ? e.className.split(' ')[0] : ''),
      pressed: e.getAttribute('aria-pressed')
    });
  });
  return JSON.stringify(out);
})()
"""

QUEUE = """
(function () {
  // the up-next panel, if open
  var panel = document.querySelector('[data-testid="up-next-queue"], .up-next, [role="dialog"]');
  var rows = [];
  document.querySelectorAll('[data-testid="up-next-queue"] [data-testid*="row"], [data-testid="up-next-item"]').forEach(function (e) {
    rows.push((e.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 50));
  });
  return JSON.stringify({
    panelFound: !!panel,
    panelText: panel ? (panel.innerText || '').replace(/\\s+/g, ' ').slice(0, 300) : null,
    rows: rows.slice(0, 8)
  });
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
        for _ in range(80):
            if cdp.evaluate("document.readyState") == "complete" and \
                    cdp.evaluate('!!document.querySelector(\'[data-testid="virtual-row"]\')'):
                break
            time.sleep(0.5)

        print("rows:", cdp.evaluate(ROW))

        print("\n-- click first row play --")
        print(cdp.evaluate(
            "(function(){var b=document.querySelector('[data-testid=\"virtual-row\"] [data-testid=\"track-play-button\"]')"
            "||document.querySelector('[data-testid=\"virtual-row\"] [data-testid=\"play-button\"]');"
            "if(!b)return 'no button';b.click();return 'clicked'})()"))
        time.sleep(6)

        print("\nbar while playing:", cdp.evaluate(BAR))

        print("\n-- open up-next --")
        print(cdp.evaluate(
            "(function(){var b=document.querySelector('[data-testid=\"up-next-button\"]');"
            "if(!b)return 'missing';b.click();return 'clicked'})()"))
        time.sleep(2)
        print("queue:", cdp.evaluate(QUEUE))
        return 0
    finally:
        if cdp:
            try:
                cdp.ws.close()
            except Exception:
                pass
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True)


if __name__ == "__main__":
    sys.exit(main())
