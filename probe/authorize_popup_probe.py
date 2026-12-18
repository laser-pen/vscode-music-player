"""Can one click on our own button drive Apple's sign-in?

`mk.authorize()` opens a popup. When called over CDP there is no user gesture in
that page, so Edge blocks it unless popup blocking is disabled. This checks
whether `--disable-popup-blocking` is enough for the popup to appear.

Uses a throwaway profile, so the real session is untouched. It does not type any
credentials; it only reports whether the Apple ID page opened.

Run from Windows:  python probe/authorize_popup_probe.py
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

import web_player_check as wpc

PORT = 9255
PROFILE = os.path.join(tempfile.gettempdir(), "mp-authorize-popup")
BASE = "https://beta.music.apple.com"
STOREFRONT = "jp"

START = """
(function () {
  try {
    var mk = window.MusicKit.getInstance();
    if (mk.isAuthorized) { return 'already authorized'; }
    window.__auth = 'pending';
    mk.authorize()
      .then(function () { window.__auth = 'resolved:authorized'; })
      .catch(function (e) { window.__auth = 'rejected:' + ((e && e.message) || e); });
    return 'authorize() called';
  } catch (e) { return 'throw:' + e.message; }
})()
"""


def targets():
    import urllib.request

    with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json", timeout=5) as response:
        return json.loads(response.read().decode("utf-8"))


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    shutil.rmtree(PROFILE, ignore_errors=True)
    wpc.CURRENT_PORT = PORT
    proc = subprocess.Popen([
        wpc.pick_edge(), f"--remote-debugging-port={PORT}", f"--user-data-dir={PROFILE}",
        "--no-first-run", "--no-default-browser-check",
        "--disable-popup-blocking",
        f"{BASE}/{STOREFRONT}/home",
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
            if cdp.evaluate("typeof window.MusicKit === 'object'"):
                break
            time.sleep(0.5)
        time.sleep(2)

        print("before:", cdp.evaluate(
            "(function(){var m=window.MusicKit.getInstance();"
            "return JSON.stringify({auth:m.isAuthorized,canAuthorize:m.canAuthorize()})})()"))
        print("call  :", cdp.evaluate(START))

        print("\n-- watching for the Apple ID popup --")
        for i in range(8):
            time.sleep(1.5)
            pages = [t for t in targets() if t.get("type") == "page"]
            hosts = [t.get("url", "")[:60] for t in pages]
            print(f"  t+{(i + 1) * 1.5:4.1f}s pages={len(pages)} {hosts}")
            if any("appleid.apple.com" in h or "authorize" in h for h in hosts):
                print("  -> Apple ID popup opened")
                break
        try:
            print("\nauth call result:", cdp.evaluate("window.__auth || 'unknown'"))
        except Exception as exc:
            print("\nauth call result: unknown (", exc, ")")
        return 0
    finally:
        if cdp:
            try:
                cdp.ws.close()
            except Exception:
                pass
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True)
        shutil.rmtree(PROFILE, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
