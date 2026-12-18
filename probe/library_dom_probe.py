"""Dump the DOM contract of the library pages so the extension UI can mirror it.

Collects, for /library/songs and /library/albums:
  - the markup of one row / one card, with the selectors that carry each field
  - every player-bar control and its aria-label (needed for shuffle / repeat)
  - how the virtual list is scrolled

Run from Windows:  python probe/library_dom_probe.py
"""
import json
import os
import subprocess
import sys
import time

import web_player_check as wpc

PROFILE = os.path.join(os.environ.get("LOCALAPPDATA", ""), "music-player", "browser")
PORT = 9246
BASE = "https://music.apple.com/cn"

SONGS = """
(function () {
  var out = {};
  var row = document.querySelector('[data-testid="virtual-row"]');
  out.rowHtml = row ? row.outerHTML.replace(/\\s+/g, ' ').slice(0, 1400) : null;
  out.rowTestIds = [];
  if (row) {
    row.querySelectorAll('[data-testid]').forEach(function (e) {
      out.rowTestIds.push({ tid: e.getAttribute('data-testid'),
                            text: (e.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40) });
    });
  }
  var rows = document.querySelectorAll('[data-testid="virtual-row"]');
  out.rowCount = rows.length;
  // scroll container discovery: nearest ancestor that actually scrolls
  var scroller = null, el = row;
  while (el && el !== document.body) {
    if (el.scrollHeight > el.clientHeight + 20) { scroller = el; break; }
    el = el.parentElement;
  }
  out.scroller = scroller ? {
    tag: scroller.tagName.toLowerCase(),
    tid: scroller.getAttribute('data-testid'),
    cls: (typeof scroller.className === 'string' ? scroller.className.split(' ')[0] : ''),
    scrollHeight: scroller.scrollHeight,
    clientHeight: scroller.clientHeight
  } : null;
  return JSON.stringify(out);
})()
"""

ALBUMS = """
(function () {
  var out = {};
  var card = document.querySelector('[data-testid="lockup-virtual-scrolling-row"]')
          || document.querySelector('.lockup-virtual-scrolling-row');
  var grid = card ? (card.parentElement && card.parentElement.parentElement) : null;
  out.cardHtml = card ? card.outerHTML.replace(/\\s+/g, ' ').slice(0, 1200) : null;
  out.gridTestIds = [];
  var scope = card ? card.parentElement : document;
  if (scope) {
    scope.querySelectorAll('[data-testid]').forEach(function (e) {
      out.gridTestIds.push(e.getAttribute('data-testid'));
    });
  }
  out.gridTestIds = Array.from(new Set(out.gridTestIds)).slice(0, 15);
  var links = [];
  document.querySelectorAll('a[href*="/library/album"]').forEach(function (a) {
    links.push(a.getAttribute('href'));
  });
  out.albumLinks = Array.from(new Set(links)).slice(0, 5);
  return JSON.stringify(out);
})()
"""

BAR = """
(function () {
  var bar = document.querySelector('[data-testid="player-bar"]');
  var out = { exists: !!bar, controls: [] };
  if (!bar) return JSON.stringify(out);
  bar.querySelectorAll('button,[role=button]').forEach(function (e) {
    out.controls.push({
      label: (e.getAttribute('aria-label') || e.getAttribute('title') || '').slice(0, 24),
      tid: e.getAttribute('data-testid'),
      cls: (typeof e.className === 'string' ? e.className.split(' ')[0] : '')
    });
  });
  return JSON.stringify(out);
})()
"""


def survey(cdp, url, expr, label):
    cdp.send("Page.enable")
    cdp.send("Page.navigate", {"url": url})
    time.sleep(5)
    try:
        cdp.ws.close()
    except Exception:
        pass
    target = wpc.find_target()
    if not target:
        raise SystemExit("target lost")
    cdp = wpc.Cdp(target["webSocketDebuggerUrl"])
    cdp.send("Runtime.enable")
    for _ in range(40):
        if cdp.evaluate("document.readyState") == "complete":
            break
        time.sleep(0.4)
    time.sleep(3)
    print(f"\n===== {label} =====")
    print(cdp.evaluate(expr))
    return cdp


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    wpc.CURRENT_PORT = PORT
    proc = subprocess.Popen([
        wpc.pick_edge(), f"--remote-debugging-port={PORT}", f"--user-data-dir={PROFILE}",
        "--no-first-run", "--no-default-browser-check", BASE + "/library/songs",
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

        print("===== songs =====")
        print(cdp.evaluate(SONGS))
        print("\n===== player bar =====")
        print(cdp.evaluate(BAR))

        cdp = survey(cdp, BASE + "/library/albums", ALBUMS, "albums")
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
