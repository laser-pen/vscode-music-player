"""Check whether the developer token embedded in the Apple Music web player can
be reused against the REST API, and whether it is origin restricted.

Writes nothing. Prints findings only.

Run anywhere with network:  python3 probe/token_probe.py
"""
import json
import re
import ssl
import sys
import urllib.error
import urllib.request

STOREFRONT = "cn"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0")

JWT = re.compile(r"eyJ[A-Za-z0-9_\-]{8,}\.eyJ[A-Za-z0-9_\-]{20,}\.[A-Za-z0-9_\-]{20,}")


def get(url, headers=None, timeout=25):
    req = urllib.request.Request(url, headers={"User-Agent": UA, **(headers or {})})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def b64url_json(part):
    import base64

    pad = "=" * (-len(part) % 4)
    return json.loads(base64.urlsafe_b64decode(part + pad))


def find_tokens(html):
    found = {}

    def scan(text, origin):
        for m in JWT.finditer(text):
            tok = m.group(0)
            if tok in found:
                continue
            try:
                header = b64url_json(tok.split(".")[0])
                payload = b64url_json(tok.split(".")[1])
            except Exception:
                continue
            if header.get("alg") != "ES256":
                continue
            if "iss" not in payload or "exp" not in payload:
                continue
            found[tok] = {"origin": origin, "payload": payload}

    scan(html, "html")

    srcs = re.findall(r'<script[^>]+src="([^"]+)"', html)
    print(f"script tags: {len(srcs)}")
    for src in srcs[:14]:
        url = src if src.startswith("http") else "https://music.apple.com" + src
        try:
            body = get(url).decode("utf-8", "replace")
        except Exception as e:
            print(f"  skip {url[-50:]}: {e}")
            continue
        before = len(found)
        scan(body, url[-60:])
        print(f"  {url[-58:]:60} {len(body) // 1024:6}KB  new tokens: {len(found) - before}")
        if found:
            break
    return found


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    ssl._create_default_https_context = ssl._create_unverified_context

    print(f"fetching https://music.apple.com/{STOREFRONT}")
    html = get(f"https://music.apple.com/{STOREFRONT}").decode("utf-8", "replace")
    print(f"html: {len(html)} bytes")

    tokens = find_tokens(html)
    print(f"\ntokens found: {len(tokens)}")
    if not tokens:
        raise SystemExit("no developer token located")

    for tok, meta in tokens.items():
        p = meta["payload"]
        print(f"\n--- token from {meta['origin']}")
        print(f"  iss : {str(p.get('iss'))[:60]}")
        print(f"  iat : {p.get('iat')}  exp: {p.get('exp')}")
        print(f"  keys: {sorted(p.keys())}")

        for origin_label, extra in (
            ("no origin header", {}),
            ("origin http://127.0.0.1:8123", {"Origin": "http://127.0.0.1:8123"}),
            ("origin https://music.apple.com", {"Origin": "https://music.apple.com"}),
        ):
            url = f"https://api.music.apple.com/v1/catalog/{STOREFRONT}/songs/1538003843"
            try:
                body = get(url, {"Authorization": f"Bearer {tok}", **extra})
                data = json.loads(body)
                name = data["data"][0]["attributes"]["name"]
                print(f"  {origin_label:38} -> 200 {name}")
            except urllib.error.HTTPError as e:
                print(f"  {origin_label:38} -> {e.code} {e.read()[:120]}")
            except Exception as e:
                print(f"  {origin_label:38} -> {e}")


if __name__ == "__main__":
    main()
