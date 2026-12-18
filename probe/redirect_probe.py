"""Confirm the storefront redirect is IP-based and not cookie-based.

Reads the signed-in session cookies out of the browser profile over CDP, then
repeats the request with those cookies attached, and finally checks whether the
embed subdomain escapes the redirect.

Run from Windows:  python probe/redirect_probe.py
"""
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

import web_player_check as wpc

PROFILE = os.path.join(os.environ.get("LOCALAPPDATA", ""), "music-player", "browser")
PORT = 9235
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def fetch(url, cookie_header=None):
    handler = NoRedirect()
    opener = urllib.request.build_opener(handler)
    headers = {"User-Agent": UA, "Accept-Language": "ja-JP,ja;q=0.9"}
    if cookie_header:
        headers["Cookie"] = cookie_header
    req = urllib.request.Request(url, headers=headers)
    try:
        with opener.open(req, timeout=25) as r:
            return r.status, r.headers.get("Location"), len(r.read())
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("Location"), 0


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    wpc.CURRENT_PORT = PORT
    proc = subprocess.Popen([
        wpc.pick_edge(), f"--remote-debugging-port={PORT}", f"--user-data-dir={PROFILE}",
        "--no-first-run", "--no-default-browser-check", "https://music.apple.com/cn",
    ])
    cdp = None
    try:
        target = wpc.find_target()
        cdp = wpc.Cdp(target["webSocketDebuggerUrl"])
        cdp.send("Runtime.enable")
        cdp.send("Network.enable")
        for _ in range(50):
            if cdp.evaluate("document.readyState") == "complete":
                break
            time.sleep(0.4)

        cookies = cdp.send("Network.getCookies", {"urls": ["https://music.apple.com"]})["cookies"]
        jar = "; ".join(f"{c['name']}={c['value']}" for c in cookies)
        print(f"cookies carried: {len(cookies)}")

        print("\n--- anonymous")
        for url in (
            "https://music.apple.com/jp/song/levitating/1538003843",
            "https://music.apple.com/jp",
            "https://embed.music.apple.com/jp/song/1538003843",
            "https://embed.music.apple.com/jp/album/1538003494",
        ):
            code, loc, size = fetch(url)
            print(f"  {url[-52:]:54} {code} -> {loc or '-'} ({size}B)")

        print("\n--- with signed-in session cookies")
        for url in (
            "https://music.apple.com/jp/song/levitating/1538003843",
            "https://music.apple.com/jp",
        ):
            code, loc, size = fetch(url, jar)
            print(f"  {url[-52:]:54} {code} -> {loc or '-'} ({size}B)")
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
