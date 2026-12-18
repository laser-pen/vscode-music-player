"""Does MusicKit expose the signed-in user's name or avatar?

The sidebar needs a label next to the avatar after sign-in. Reports what
`mk.me` actually contains, without assuming.

Run from Windows:  python probe/account_probe.py
"""
import json
import os
import subprocess
import sys
import time

import web_player_check as wpc

PORT = 9277
PROFILE = os.path.join(os.environ.get("LOCALAPPDATA", ""), "music-player", "browser")
URL = "https://beta.music.apple.com/jp/library/songs"

QUERY = """
(async function () {
  var out = {};
  try {
    var mk = window.MusicKit.getInstance();
    out.authorized = mk.isAuthorized;
    out.hasMe = !!mk.me;
    if (mk.me) {
      out.meKeys = Object.keys(mk.me);
      out.meId = mk.me.id || null;
      var attrs = mk.me.attributes || {};
      out.meAttrs = Object.keys(attrs);
      out.name = attrs.name || null;
      out.displayName = attrs.displayName || null;
      out.handles = attrs.handles || null;
    }
    // storefront gives a region label we can show as a fallback
    out.storefront = mk.storefrontId;
  } catch (e) { out.err = e.message; }

  // any account menu in the page DOM?
  var trigger = document.querySelector('[data-testid="account-menu-trigger"]');
  out.accountTrigger = !!trigger;
  if (trigger) {
    out.triggerText = (trigger.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40);
    var img = trigger.querySelector('img');
    out.triggerAvatar = img ? img.src.slice(0, 60) : null;
  }
  return JSON.stringify(out);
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
        "--no-first-run", "--no-default-browser-check", "--headless=new", URL,
    ])
    cdp = None
    try:
        target = wpc.find_target()
        if not target:
            raise SystemExit("no target")
        cdp = wpc.Cdp(target["webSocketDebuggerUrl"])
        cdp.send("Runtime.enable")
        for _ in range(60):
            if cdp.evaluate('typeof window.MusicKit === "object"'):
                break
            time.sleep(0.5)
        for _ in range(40):
            ready = cdp.evaluate(
                "(function(){try{var m=window.MusicKit.getInstance();"
                "return !!(m && typeof m.isAuthorized === 'boolean')}catch(e){return false}})()")
            if ready:
                break
            time.sleep(0.5)
        time.sleep(2)
        print(cdp.evaluate(QUERY))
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
