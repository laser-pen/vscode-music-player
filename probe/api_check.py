"""Check what the signed-in Apple Music account is actually allowed to do.

Reuses the browser profile (so the session must already be signed in), reads the
HttpOnly session cookies over CDP, and calls the REST API with the developer
token scraped from the web player bundle.

Decisive signal:
  /v1/me/library/songs -> 200 means the Apple ID has an active subscription.
  401/403 means the account is signed in but not entitled (no subscription, or
  the wrong country/storefront).

Run from Windows:  python probe/api_check.py
"""
import json
import os
import shutil
import subprocess
import sys
import time

import token_probe
import web_player_check as wpc

PROFILE = os.path.join(os.environ.get("LOCALAPPDATA", ""), "music-player", "browser")
PORT = 9230
ORIGIN = {"Origin": "https://music.apple.com"}


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    if not os.path.isdir(PROFILE):
        raise SystemExit(f"profile missing: {PROFILE}\nrun web_player_check.py --login first")

    wpc.CURRENT_PORT = PORT
    proc = subprocess.Popen([
        wpc.pick_edge(),
        f"--remote-debugging-port={PORT}",
        f"--user-data-dir={PROFILE}",
        "--no-first-run", "--no-default-browser-check",
        "https://music.apple.com/cn",
    ])

    try:
        target = wpc.find_target()
        if not target:
            raise SystemExit("no music.apple.com target")
        cdp = wpc.Cdp(target["webSocketDebuggerUrl"])
        cdp.send("Runtime.enable")
        for _ in range(50):
            if cdp.evaluate("document.readyState") == "complete":
                break
            time.sleep(0.4)

        cookies = cdp.send("Network.getCookies", {"urls": ["https://music.apple.com"]})["cookies"]
        names = sorted({c["name"] for c in cookies})
        print("cookies:", names)
        user_token = next((c["value"] for c in cookies if c["name"] == "media-user-token"), None)
        print("media-user-token:", "present" if user_token else "MISSING")
        if not user_token:
            print("RESULT: not signed in")
            return 2

        print("\nscraping developer token ...")
        from urllib.request import urlopen
        html = token_probe.get("https://music.apple.com/cn").decode("utf-8", "replace")
        tokens = token_probe.find_tokens(html)
        if not tokens:
            print("RESULT: could not scrape developer token")
            return 3
        dev_token = next(iter(tokens))
        payload = tokens[dev_token]["payload"]
        print(f"developer token iss={payload.get('iss')} exp={payload.get('exp')}")

        headers = {"Authorization": f"Bearer {dev_token}", "Music-User-Token": user_token, **ORIGIN}

        def call(label, url):
            print(f"\n--- {label}")
            print(f"    GET {url}")
            try:
                body = token_probe.get(url, headers)
                data = json.loads(body)
                print(f"    200  {json.dumps(data)[:300]}")
                return data
            except Exception as exc:
                code = getattr(exc, "code", "?")
                detail = ""
                if hasattr(exc, "read"):
                    try:
                        detail = exc.read()[:200]
                    except Exception:
                        pass
                print(f"    {code}  {detail}")
                return None

        call("user account", "https://api.music.apple.com/v1/me/account")
        call("user storefront", "https://api.music.apple.com/v1/me/storefront")
        library = call("library songs (needs active subscription)",
                       "https://api.music.apple.com/v1/me/library/songs?limit=1")
        call("catalog song in cn", "https://api.music.apple.com/v1/catalog/cn/songs/1538003843")

        print()
        if library is not None:
            print("RESULT: subscription active — the API is usable")
            return 0
        print("RESULT: account signed in but NOT entitled for library access")
        print("  the web player therefore only offers 30s previews")
        return 1
    finally:
        try:
            cdp.close()  # type: ignore[name-defined]
        except Exception:
            pass
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True)


if __name__ == "__main__":
    main()
