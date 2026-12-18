"""Render the webview UI in a real browser and assert its behaviour.

The extension's webview has never been displayed, so this loads media/view in
Edge with `acquireVsCodeApi` stubbed, feeds it the same messages the extension
posts, and checks the resulting DOM.

Only the CSP meta tag is dropped for the test copy: the page is opened over
file://, where __CSP_SOURCE__ has no meaning. Placeholder substitution itself is
asserted separately.

Run from Windows:  python probe/ui_probe.py
"""
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

import web_player_check as wpc

PORT = 9257
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VIEW = os.path.join(ROOT, "media", "view")
BUILD = os.path.join(tempfile.gettempdir(), "mp-ui")
BUILD_STAMP = ""

AUTH_OUT = {
    "authorized": False,
    "running": False,
}
AUTH_IN = {
    "authorized": True,
    "running": True,
    "storefront": "jp",
    "avatarUrl": "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='26' height='26'><rect width='26' height='26' fill='%23555'/></svg>",
}
SETTINGS = {
    "cache": {"lyrics": 12, "tracks": 5, "covers": 30, "bytes": 246000},
    "storefront": "jp",
    "showStatusBar": True,
    "debugPort": 9223,
    "origin": "https://beta.music.apple.com",
    "library": {"songs": 3, "albums": 1, "playlists": 1, "fetchedAt": 1765800000000},
}
ART = ("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='40' height='40'><rect width='40' height='40' fill='%23666'/></svg>")

LIBRARY = {
    "songs": [
        {"id": "i.1", "title": "A Couple Minutes", "artist": "Olivia Dean",
         "album": "The Art of Loving", "durationMs": 212000, "artworkUrl": ART},
        {"id": "i.2", "title": "A PERFECT WORLD", "artist": "The Kid LAROI",
         "album": "BEFORE I FORGET", "durationMs": 189000, "artworkUrl": ART},
        {"id": "i.3", "title": "Abracadabra", "artist": "Lady Gaga",
         "album": "MAYHEM", "durationMs": 223000, "artworkUrl": ART},
    ],
    "albums": [{"id": "l.1", "title": "Future Nostalgia", "artist": "Dua Lipa",
                "artworkUrl": ART, "trackCount": 1}],
    "playlists": [{"id": "p.1", "name": "お気に入りの曲", "artworkUrl": ART}],
    "artists": [{"name": "Dua Lipa", "trackCount": 1, "albumCount": 1, "artworkUrl": ART}],
    "fetchedAt": 1765800000000,
    "schema": 2,
}

THEME = """
(function () {
	var vars = {
		'--vscode-foreground': '#cccccc',
		'--vscode-editor-background': '#1f1f1f',
		'--vscode-panel-border': '#3c3c3c',
		'--vscode-editorWidget-background': '#252526',
		'--vscode-editorWidget-border': '#454545',
		'--vscode-list-hoverBackground': '#2a2d2e',
		'--vscode-list-activeSelectionBackground': '#094771',
		'--vscode-list-activeSelectionForeground': '#ffffff',
		'--vscode-descriptionForeground': '#9d9d9d',
		'--vscode-textLink-foreground': '#4daafc',
		'--vscode-textLink-activeForeground': '#6cb6ff',
		'--vscode-button-background': '#0078d4',
		'--vscode-button-foreground': '#ffffff',
		'--vscode-button-hoverBackground': '#026ec1',
		'--vscode-button-secondaryBackground': '#313131',
		'--vscode-button-secondaryForeground': '#cccccc',
		'--vscode-button-secondaryHoverBackground': '#3c3c3c',
		'--vscode-progressBar-background': '#0078d4',
		'--vscode-toolbar-hoverBackground': '#5a5d5e50',
		'--vscode-errorForeground': '#f85149',
		'--vscode-font-family': '-apple-system, "Segoe UI", "Microsoft YaHei", sans-serif',
		'--vscode-font-size': '13px'
	};
	var root = document.documentElement;
	Object.keys(vars).forEach(function (k) { root.style.setProperty(k, vars[k]); });
	// Mirror of VS Code's injected webview defaults (index.html defaultStyles).
	var style = document.createElement('style');
	style.id = '_defaultStyles';
	style.textContent = '@layer vscode-default { body { padding: 0 20px; } }';
	document.head.appendChild(style);
})();
"""

STUB = """
window.__sent = [];
window.acquireVsCodeApi = function () {
	return {
		postMessage: function (message) { window.__sent.push(message); },
		setState: function (s) { window.__saved = s; return s; },
		getState: function () { return window.__saved; }
	};
};
"""


def build_copy():
    shutil.rmtree(BUILD, ignore_errors=True)
    os.makedirs(BUILD, exist_ok=True)
    shutil.copy(os.path.join(VIEW, "style.css"), BUILD)
    shutil.copy(os.path.join(VIEW, "main.js"), BUILD)
    html = open(os.path.join(VIEW, "index.html"), encoding="utf-8").read()
    # The profile keeps a disk cache, so a re-run would otherwise execute the
    # previous main.js and quietly validate code that is no longer there.
    global BUILD_STAMP
    BUILD_STAMP = str(int(time.time()))
    stamp = BUILD_STAMP
    html = html.replace("__STYLE_URI__", "style.css?v=" + stamp)
    html = html.replace("__SCRIPT_URI__", "main.js?v=" + stamp)
    # file:// has no cspSource; drop the meta so the test exercises rendering
    start = html.find('<meta http-equiv="Content-Security-Policy"')
    if start != -1:
        end = html.find(">", start) + 1
        html = html[:start] + html[end:]
    open(os.path.join(BUILD, "index.html"), "w", encoding="utf-8").write(html)
    return os.path.join(BUILD, "index.html")


def free_port():
    """A fixed port can already be relayed into WSL, which would serve someone
    else's copy of this page and silently validate stale code."""
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]



def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    page = build_copy()
    # assert the real template still has all placeholders
    raw = open(os.path.join(VIEW, "index.html"), encoding="utf-8").read()
    for token in ("__CSP_SOURCE__", "__STYLE_URI__", "__SCRIPT_URI__"):
        if token not in raw:
            raise SystemExit(f"template lost placeholder {token}")

    # ES modules are blocked over file://, so serve the folder over http
    port = free_port()
    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(port), "--bind", "127.0.0.1"],
        cwd=BUILD, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1.5)
    url = f"http://127.0.0.1:{port}/index.html"
    # Prove the page came from this build: a relay or leftover server on the
    # same port would otherwise hand us an old copy and pass the assertions.
    served = urllib.request.urlopen(url + "?probe=1", timeout=10).read().decode("utf-8")
    if BUILD_STAMP not in served:
        raise SystemExit(f"port {port} is not serving this build (stale server?)")
    wpc.CURRENT_PORT = PORT
    proc = subprocess.Popen([
        wpc.pick_edge(), f"--remote-debugging-port={PORT}",
        f"--user-data-dir={os.path.join(BUILD, 'profile')}",
        "--no-first-run", "--no-default-browser-check",
        "--window-size=1280,820", url,
    ])
    cdp = None
    try:
        target = None
        deadline = time.time() + 30
        while time.time() < deadline and not target:
            try:
                for candidate in wpc.http_json(f"http://127.0.0.1:{PORT}/json"):
                    if candidate.get("type") == "page" and candidate.get("webSocketDebuggerUrl"):
                        target = candidate
                        break
            except Exception:
                pass
            if not target:
                time.sleep(0.4)
        if not target:
            raise SystemExit("no page target")
        cdp = wpc.Cdp(target["webSocketDebuggerUrl"])
        cdp.send("Runtime.enable")
        cdp.send("Page.enable")
        cdp.send("Page.addScriptToEvaluateOnNewDocument", {"source": STUB})
        cdp.send("Page.navigate", {"url": url})
        for _ in range(40):
            if cdp.evaluate("document.readyState") == "complete" and \
                    cdp.evaluate("typeof window.acquireVsCodeApi === 'function'"):
                break
            time.sleep(0.3)
        time.sleep(0.8)
        cdp.evaluate(THEME)

        print("app fills viewport:", cdp.evaluate(
            "JSON.stringify({"
            "top: Math.round(document.querySelector('.app').getBoundingClientRect().top),"
            "left: Math.round(document.querySelector('.app').getBoundingClientRect().left),"
            "w: Math.round(document.querySelector('.app').getBoundingClientRect().width),"
            "h: Math.round(document.querySelector('.app').getBoundingClientRect().height),"
            "vw: window.innerWidth, vh: window.innerHeight,"
            "bodyPad: getComputedStyle(document.body).padding})"))
        print("theme vars:", cdp.evaluate(
            "JSON.stringify({cssVar: getComputedStyle(document.documentElement).getPropertyValue('--vscode-editor-background').trim(),"
            " bodyBg: getComputedStyle(document.body).backgroundColor,"
            " inline: document.documentElement.style.getPropertyValue('--vscode-editor-background')})"))
        print("ready message:", cdp.evaluate(
            "JSON.stringify(window.__sent.filter(m => m.type === 'ready'))"))
        SHOWN = "getComputedStyle(document.getElementById('%s')).display !== 'none'"
        print("gate shown before auth :", cdp.evaluate(SHOWN % "gate"))
        print("body shown before auth :", cdp.evaluate(SHOWN % "app-body"))
        print("body hidden before auth:", cdp.evaluate(
            "document.getElementById('app-body').hidden"))

        def post(payload):
            cdp.evaluate(f"window.postMessage({json.dumps(payload)}, '*')")
            time.sleep(0.35)

        # signed out
        post({"type": "auth", "auth": AUTH_OUT, "settings": SETTINGS})
        print("\n-- signed out --")
        print("  gate shown:", cdp.evaluate(SHOWN % "gate"))
        print("  body shown:", cdp.evaluate(SHOWN % "app-body"))
        print("  gate text:", cdp.evaluate(
            "document.getElementById('gate').innerText.replace(/\\s+/g,' ').slice(0,60)"))

        # signed in + library
        post({"type": "auth", "auth": AUTH_IN, "settings": SETTINGS})
        post({"type": "library", "library": LIBRARY})
        print("\n-- signed in --")
        print("  gate shown:", cdp.evaluate(SHOWN % "gate"))
        print("  body shown:", cdp.evaluate(SHOWN % "app-body"))
        print("  count:", cdp.evaluate("document.getElementById('count').innerText"))
        print("  rows:", cdp.evaluate("document.querySelectorAll('#tbody tr').length"))
        print("  first row:", cdp.evaluate(
            "Array.from(document.querySelectorAll('#tbody tr')[0].children).map(c=>c.innerText).join(' | ')"))

        # clicking a row should ask the host to play it
        cdp.evaluate("document.querySelectorAll('#tbody tr')[1].click()")
        time.sleep(0.3)
        print("  row click ->", cdp.evaluate(
            "JSON.stringify(window.__sent.filter(m => m.type === 'playSongs').pop())"))

        # playback state drives the bar and the row highlight
        post({"type": "state", "state": {
            "trackId": "i.2", "title": "A PERFECT WORLD", "artist": "The Kid LAROI",
            "album": "BEFORE I FORGET", "positionMs": 61000, "durationMs": 189000,
            "paused": False, "index": 1, "queueLength": 3,
            "artworkUrl": "https://example.test/art/96x96bb.jpg",
        }, "queue": LIBRARY["songs"], "index": 1})
        print("\n-- playing --")
        print("  bar title:", cdp.evaluate("document.getElementById('bar-title').innerText"))
        print("  toggle glyph:", cdp.evaluate("document.getElementById('toggle').innerText"))
        print("  elapsed:", cdp.evaluate("document.getElementById('elapsed').innerText"),
              "/ remaining:", cdp.evaluate("document.getElementById('remaining').innerText"))
        print("  highlighted rows:", cdp.evaluate(
            "document.querySelectorAll('#tbody tr.playing').length"))
        # the browser is shared between windows, so the slider follows the poll
        print("  volume follows  :", cdp.evaluate(
            "document.getElementById('volume').value"),
            "->", end=" ")
        post({"type": "state", "state": {
            "trackId": "i.2", "title": "A PERFECT WORLD", "artist": "The Kid LAROI",
            "album": "BEFORE I FORGET", "positionMs": 61000, "durationMs": 189000,
            "paused": False, "index": 1, "queueLength": 3, "volume": 0.33,
            "artworkUrl": "https://example.test/art/96x96bb.jpg",
        }, "queue": LIBRARY["songs"], "index": 1})
        print(cdp.evaluate("document.getElementById('volume').value"))

        print("\n-- detail pages --")
        post({"type": "library", "library": LIBRARY})
        # hovering a card reveals its controls (not asserted via CSS hover, which
        # the DOM cannot simulate, but the affordances must exist and be wired)
        cdp.evaluate("document.querySelector('[data-page=\"albums\"]').click()")
        time.sleep(0.4)
        print("  card controls   :", cdp.evaluate(
            "JSON.stringify({cards: document.querySelectorAll('#content .card').length,"
            " play: document.querySelectorAll('#content .card-play').length,"
            " more: document.querySelectorAll('#content .card-more').length})"))
        cdp.evaluate("document.querySelector('#content .card-play').click()")
        time.sleep(0.3)
        _shot = os.path.join(tempfile.gettempdir(), "mp-ui-grid.png")
        open(_shot, "wb").write(__import__("base64").b64decode(
            cdp.send("Page.captureScreenshot", {"format": "png"})["data"]))
        print("  grid shot       :", _shot)
        print("  card size       :", cdp.evaluate(
            "JSON.stringify({card: Math.round(document.querySelector('#content .card').getBoundingClientRect().width),"
            " art: Math.round(document.querySelector('#content .card-art').getBoundingClientRect().width)})"))
        print("  hover play sent :", cdp.evaluate(
            "JSON.stringify(window.__sent.filter(function(m){return m.type==='playAlbum'}).pop())"))

        # album page
        cdp.evaluate("document.querySelector('#content .card').click()")
        time.sleep(0.4)
        print("  album page      :", cdp.evaluate(
            "JSON.stringify({title: document.getElementById('title').innerText,"
            " hero: !!document.querySelector('.hero'),"
            " heroArt: !!document.querySelector('.hero-art'),"
            " sub: document.querySelector('.hero-sub').innerText,"
            " play: !!document.querySelector('.am-play'),"
            " shuffle: !!document.querySelector('.am-circle'),"
            " loading: document.getElementById('content').innerText.indexOf('正在读取曲目') >= 0})"))
        print("  tracks asked    :", cdp.evaluate(
            "JSON.stringify(window.__sent.filter(function(m){return m.type==='tracks'}).pop())"))
        post({"type": "tracks", "kind": "album", "id": "l.1", "tracks": LIBRARY["songs"]})
        time.sleep(0.4)
        _shot = os.path.join(tempfile.gettempdir(), "mp-ui-album.png")
        open(_shot, "wb").write(__import__("base64").b64decode(
            cdp.send("Page.captureScreenshot", {"format": "png"})["data"]))
        print("  album shot      :", _shot)
        print("  track rows      :", cdp.evaluate(
            "JSON.stringify({rows: document.querySelectorAll('.track-row').length,"
            " first: document.querySelector('.track-row') ? document.querySelector('.track-row').innerText.replace(/\\s+/g,' ').trim() : null})"))
        cdp.evaluate("document.querySelector('.track-row').click()")
        time.sleep(0.3)
        print("  row play sent   :", cdp.evaluate(
            "JSON.stringify((function(){var m=window.__sent.filter(function(x){return x.type==='playTrack'}).pop();"
            "return m ? {trackId:m.trackId, count:m.tracks.length} : null})())"))

        # playlist page
        cdp.evaluate("document.getElementById('back').click()")
        time.sleep(0.3)
        cdp.evaluate("document.querySelector('[data-page=\"playlists\"]').click()")
        time.sleep(0.4)
        print("  playlist thumb  :", cdp.evaluate(
            "(function(){var t=document.querySelector('#content .list-item .thumb');"
            "return t ? JSON.stringify({radius: getComputedStyle(t).borderRadius,"
            " roundClass: t.classList.contains('thumb-round')}) : null})()"))
        cdp.evaluate("document.querySelector('#content .list-item').click()")
        time.sleep(0.4)
        print("  playlist page   :", cdp.evaluate(
            "JSON.stringify({title: document.getElementById('title').innerText,"
            " sub: document.querySelector('.hero-sub').innerText,"
            " asked: (window.__sent.filter(function(m){return m.type==='tracks'}).pop()||{}).kind})"))
        post({"type": "tracks", "kind": "playlist", "id": "p.1", "tracks": LIBRARY["songs"]})
        time.sleep(0.4)
        print("  playlist rows   :", cdp.evaluate("document.querySelectorAll('.track-row').length"))

        # artist page
        cdp.evaluate("document.getElementById('back').click()")
        time.sleep(0.3)
        cdp.evaluate("document.querySelector('[data-page=\"artists\"]').click()")
        time.sleep(0.4)
        print("  artist thumbs   :", cdp.evaluate(
            "JSON.stringify({items: document.querySelectorAll('#content .list-item').length,"
            " withImg: document.querySelectorAll('#content .list-item img.thumb').length,"
            " round: (function(){var t=document.querySelector('#content .list-item .thumb');"
            "return t ? getComputedStyle(t).borderRadius : null})()})"))
        _shot = os.path.join(tempfile.gettempdir(), "mp-ui-artists.png")
        open(_shot, "wb").write(__import__("base64").b64decode(
            cdp.send("Page.captureScreenshot", {"format": "png"})["data"]))
        print("  artists shot    :", _shot)
        cdp.evaluate("document.querySelector('#content .list-item').click()")
        time.sleep(0.4)
        print("  artist raw      :", cdp.evaluate(
            "(function(){try{return JSON.stringify({html: document.getElementById('content').innerHTML.slice(0,80),"
            " err: (window.__errors||[]).slice(-2)})}catch(e){return 'ERR '+e.message}})()"))
        _shot = os.path.join(tempfile.gettempdir(), "mp-ui-artist2.png")
        open(_shot, "wb").write(__import__("base64").b64decode(
            cdp.send("Page.captureScreenshot", {"format": "png"})["data"]))
        print("  artist shot     :", _shot)
        print("  artist page     :", cdp.evaluate(
            "JSON.stringify({title: document.getElementById('title').innerText,"
            " hero: !!document.querySelector('.hero'),"
            " albumCards: document.querySelectorAll('#content .card').length,"
            " trackRows: document.querySelectorAll('.track-row').length})"))
        print("  back visible    :", cdp.evaluate("!document.getElementById('back').hidden"))
        cdp.evaluate("document.getElementById('back').click()")
        time.sleep(0.4)
        print("  after back      :", cdp.evaluate(
            "JSON.stringify({title: document.getElementById('title').innerText,"
            " backHidden: document.getElementById('back').hidden,"
            " items: document.querySelectorAll('#content .list-item').length})"))

        # the mini bar must not offer the lyrics button any more
        print("  no 词 button    :", cdp.evaluate(
            "!document.getElementById('lyrics-toggle')"))

        print("\n-- albums: grid vs cover flow --")
        post({"type": "library", "library": LIBRARY})
        post({"type": "auth", "auth": AUTH_IN,
              "settings": {**SETTINGS, "albumView": "grid"}})
        cdp.evaluate('document.querySelector(\'[data-page="albums"]\').click()')
        time.sleep(0.4)
        print("  grid mode       :", cdp.evaluate(
            "JSON.stringify({stage: !!document.querySelector('.cf-stage'),"
            " cards: document.querySelectorAll('#content .card').length})"))
        post({"type": "auth", "auth": AUTH_IN,
              "settings": {**SETTINGS, "albumView": "coverflow"}})
        time.sleep(0.5)
        print("  cover flow mode :", cdp.evaluate(
            "JSON.stringify({stage: !!document.querySelector('.cf-stage'),"
            " items: document.querySelectorAll('.cf-item').length,"
            " centre: document.querySelectorAll('.cf-item.is-centre').length,"
            " count: document.getElementById('count').innerText})"))
        # a library with enough albums for a real fan
        many = {"songs": LIBRARY["songs"], "playlists": LIBRARY["playlists"],
                "artists": LIBRARY["artists"],
                "albums": [{"id": "l.%d" % i, "title": "Album %d" % i,
                            "artist": "Artist %d" % i, "artworkUrl": ART,
                            "trackCount": 10}
                           for i in range(1, 31)],
                "fetchedAt": 1765800000000, "schema": 2}
        post({"type": "library", "library": many})
        time.sleep(0.6)
        print("  fan geometry    :", cdp.evaluate(
            "JSON.stringify((function(){"
            "var items=Array.from(document.querySelectorAll('.cf-item'));"
            "var live=items.filter(function(n){return n.dataset.index!==undefined});"
            "var centre=items.filter(function(n){return n.classList.contains('is-centre')})[0];"
            "var byIndex=function(i){return items.filter(function(n){return n.dataset.index===String(i)})[0]};"
            "var one=byIndex(1), two=byIndex(2);"
            "return {live: live.length,"
            " centre: centre?centre.dataset.index:null,"
            " centreZ: centre?centre.style.zIndex:null,"
            " neighbour: one?one.style.transform:null,"
            " neighbourZ: one?one.style.zIndex:null,"
            " second: two?two.style.transform:null,"
            " count: document.getElementById('count').innerText}})())"))

        # scrolling must reuse the pool instead of rebuilding it
        print("  pool reuse      :", cdp.evaluate(
            "(function(){"
            "var track=document.querySelector('.cf-track');"
            "var srcWrites=0;"
            "var obs=new MutationObserver(function(rs){rs.forEach(function(r){"
            "if(r.attributeName==='src'){srcWrites+=1}})});"
            "obs.observe(track,{subtree:true,attributes:true,attributeFilter:['src']});"
            "var stage=document.querySelector('.cf-stage');"
            "for(var i=0;i<5;i++){stage.dispatchEvent(new WheelEvent('wheel',"
            "{deltaY:240,bubbles:true,cancelable:true}))}"
            "return new Promise(function(resolve){requestAnimationFrame(function(){"
            "requestAnimationFrame(function(){obs.disconnect();"
            "resolve(JSON.stringify({srcWrites:srcWrites,"
            " nodes: document.querySelectorAll('.cf-item').length,"
            " count: document.getElementById('count').innerText}))})})})})()"))

        time.sleep(0.7)
        _shot = os.path.join(tempfile.gettempdir(), "mp-ui-coverflow.png")
        open(_shot, "wb").write(__import__("base64").b64decode(
            cdp.send("Page.captureScreenshot", {"format": "png"})["data"]))
        print("  coverflow shot  :", _shot)

        # Real frame timings while the carousel is driven continuously.
        print("  frame timing    :", cdp.evaluate(
            "(function(){"
            "var stage=document.querySelector('.cf-stage');"
            "var deltas=[], last=performance.now(), n=0;"
            "return new Promise(function(resolve){"
            "function step(now){"
            "deltas.push(now-last); last=now; n+=1;"
            "stage.dispatchEvent(new WheelEvent('wheel',{deltaY:36,bubbles:true,cancelable:true}));"
            "if(n<90){requestAnimationFrame(step)}else{"
            "var s=deltas.slice(5).sort(function(a,b){return a-b});"
            "resolve(JSON.stringify({frames:n-5,"
            "avg:Math.round(s.reduce(function(a,b){return a+b},0)/s.length*10)/10,"
            "p95:Math.round(s[Math.floor(s.length*0.95)]*10)/10,"
            "max:Math.round(s[s.length-1]*10)/10}))}}"
            "requestAnimationFrame(step)})})()"))
        print("  settles on cover:", cdp.evaluate(
            "JSON.stringify({centre: (document.querySelector('.cf-item.is-centre')||"
            "{dataset:{}}).dataset.index,"
            " count: document.getElementById('count').innerText})"))

        # clicking a side cover brings it forward instead of opening it
        cdp.evaluate("(function(){var n=Array.from(document.querySelectorAll('.cf-item'))"
                     ".filter(function(x){return x.dataset.index==='3'})[0]; if(n){n.click()}})()")
        time.sleep(0.7)
        print("  click centres   :", cdp.evaluate(
            "JSON.stringify({centre: (document.querySelector('.cf-item.is-centre')||"
            "{dataset:{}}).dataset.index, opened: !!document.querySelector('.hero')})"))

        post({"type": "auth", "auth": AUTH_IN,
              "settings": {**SETTINGS, "albumView": "grid"}})
        time.sleep(0.5)
        print("  back to grid    :", cdp.evaluate(
            "JSON.stringify({stage: !!document.querySelector('.cf-stage'),"
            " cards: document.querySelectorAll('#content .card').length})"))
        print("\n-- progress interpolation --")
        post({"type": "state", "state": {
            "trackId": "i.2", "title": "A PERFECT WORLD", "artist": "The Kid LAROI",
            "album": "BEFORE I FORGET", "positionMs": 8000, "durationMs": 40000,
            "paused": False, "index": 0, "queueLength": 3, "volume": 1,
            "artworkUrl": "https://example.test/a/{w}x{h}bb.jpg",
        }, "queue": LIBRARY["songs"], "index": 0})
        time.sleep(0.25)
        # the host only polls every 2s; between polls the label must advance
        print("  rAF in 600ms    :", cdp.evaluate(
            "(function(){return new Promise(function(res){"
            "var n=0,t0=performance.now();"
            "function f(){n++; if(performance.now()-t0>600){res(n)} else requestAnimationFrame(f)}"
            "requestAnimationFrame(f)})})()"))
        first = cdp.evaluate("document.getElementById('elapsed').innerText")
        time.sleep(1.1)
        second = cdp.evaluate("document.getElementById('elapsed').innerText")
        time.sleep(1.1)
        third = cdp.evaluate("document.getElementById('elapsed').innerText")
        print("  label advances  :", first, "->", second, "->", third)
        print("  slider follows  :", cdp.evaluate(
            "JSON.stringify({seek: Number(document.getElementById('seek').value)})"))
        # the full page has its own slider; both must track the same position
        cdp.evaluate("document.getElementById('bar-art').click()")
        time.sleep(0.35)
        print("  page slider     :", cdp.evaluate(
            "JSON.stringify({nowSeek: Number(document.getElementById('now-seek').value),"
            " nowElapsed: document.getElementById('now-elapsed').innerText})"))
        cdp.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}))")
        time.sleep(0.2)
        post({"type": "state", "state": {
            "trackId": "i.2", "title": "A PERFECT WORLD", "artist": "The Kid LAROI",
            "album": "BEFORE I FORGET", "positionMs": 20000, "durationMs": 40000,
            "paused": True, "index": 0, "queueLength": 3, "volume": 1,
            "artworkUrl": "https://example.test/a/{w}x{h}bb.jpg",
        }, "queue": LIBRARY["songs"], "index": 0})
        time.sleep(0.2)
        frozen = cdp.evaluate("document.getElementById('elapsed').innerText")
        time.sleep(0.8)
        print("  paused holds    :", frozen, "->",
              cdp.evaluate("document.getElementById('elapsed').innerText"),
              "(want equal)")
        print("  bar art sized   :", cdp.evaluate(
            "document.getElementById('bar-art').getAttribute('src')"))
        print("  page art sized  :", cdp.evaluate(
            "document.getElementById('now-art').getAttribute('src')"))

        print("\n-- escape closes --")
        cdp.evaluate("document.getElementById('bar-art').click()")
        time.sleep(0.3)
        cdp.evaluate("document.getElementById('side-queue').click()")
        time.sleep(0.3)
        print("  before esc      :", cdp.evaluate(
            "JSON.stringify({now: !document.getElementById('now').hidden,"
            " side: !document.getElementById('side').hidden})"))
        cdp.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}))")
        time.sleep(0.25)
        print("  after esc #1    :", cdp.evaluate(
            "JSON.stringify({now: !document.getElementById('now').hidden,"
            " side: !document.getElementById('side').hidden})"))
        cdp.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}))")
        time.sleep(0.25)
        print("  after esc #2    :", cdp.evaluate(
            "JSON.stringify({now: !document.getElementById('now').hidden,"
            " side: !document.getElementById('side').hidden})"))
        cdp.evaluate("document.getElementById('volume-button').click()")
        time.sleep(0.2)
        cdp.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}))")
        time.sleep(0.2)
        print("  esc closes pop  :", cdp.evaluate("document.getElementById('volume-pop').hidden"))

        print("\n-- responsive width --")
        # A wide window must not leave a dead band on the right.
        cdp.send("Emulation.setDeviceMetricsOverride",
                 {"width": 1600, "height": 900, "deviceScaleFactor": 1, "mobile": False})
        time.sleep(0.5)
        post({"type": "library", "library": LIBRARY})
        post({"type": "auth", "auth": AUTH_IN, "settings": {**SETTINGS, "albumView": "grid"}})
        for label, selector in (("songs", '[data-page="songs"]'),
                                ("albums", '[data-page="albums"]'),
                                ("artists", '[data-page="artists"]'),
                                ("playlists", '[data-page="playlists"]'),
                                ("queue", '[data-page="queue"]')):
            cdp.evaluate('document.querySelector(\'%s\').click()' % selector)
            time.sleep(0.35)
            print(f"  {label:10} :", cdp.evaluate(
                "(function(){var m=document.querySelector('.main');"
                "var c=document.getElementById('content');"
                "var t=c.firstElementChild;"
                "var avail=Math.round(m.getBoundingClientRect().width"
                "-parseFloat(getComputedStyle(m).paddingLeft)"
                "-parseFloat(getComputedStyle(m).paddingRight));"
                "return JSON.stringify({avail: avail,"
                " used: t?Math.round(t.getBoundingClientRect().width):0,"
                " tag: t?t.className||t.tagName:'(none)'})})()"))
        cdp.evaluate('document.querySelector(\'[data-page="songs"]\').click()')
        time.sleep(0.35)
        _shot = os.path.join(tempfile.gettempdir(), "mp-ui-wide-songs.png")
        open(_shot, "wb").write(__import__("base64").b64decode(
            cdp.send("Page.captureScreenshot", {"format": "png"})["data"]))
        print("  wide songs :", _shot)
        cdp.evaluate("document.getElementById('account').click()")
        time.sleep(0.35)
        print("  settings   :", cdp.evaluate(
            "(function(){var m=document.querySelector('.main');"
            "var t=document.querySelector('.settings');"
            "var avail=Math.round(m.getBoundingClientRect().width"
            "-parseFloat(getComputedStyle(m).paddingLeft)"
            "-parseFloat(getComputedStyle(m).paddingRight));"
            "return JSON.stringify({avail: avail,"
            " used: t?Math.round(t.getBoundingClientRect().width):0})})()"))
        cdp.send("Emulation.clearDeviceMetricsOverride")
        time.sleep(0.3)

        print("\n-- playback feedback --")
        post({"type": "state", "state": None, "queue": [], "index": -1})
        time.sleep(0.3)
        print("  idle bar        :", cdp.evaluate(
            "JSON.stringify({title: document.getElementById('bar-title').innerText,"
            " toggle: document.getElementById('toggle').innerText})"))
        # the host posts this the moment the queue is known, before audio starts
        post({"type": "playing", "phase": "loading",
              "trackId": "i.2", "title": "A PERFECT WORLD", "artist": "The Kid LAROI"})
        time.sleep(0.2)
        print("  loading shown   :", cdp.evaluate(
            "JSON.stringify({title: document.getElementById('bar-title').innerText,"
            " sub: document.getElementById('bar-artist').innerText,"
            " toggle: document.getElementById('toggle').innerText})"))
        # real state supersedes the optimistic hint
        post({"type": "state", "state": {
            "trackId": "i.2", "title": "A PERFECT WORLD", "artist": "The Kid LAROI",
            "album": "BEFORE I FORGET", "positionMs": 1200, "durationMs": 189000,
            "paused": False, "index": 0, "queueLength": 5, "volume": 1,
        }, "queue": LIBRARY["songs"], "index": 0})
        time.sleep(0.3)
        print("  real state wins :", cdp.evaluate(
            "JSON.stringify({title: document.getElementById('bar-title').innerText,"
            " sub: document.getElementById('bar-artist').innerText,"
            " toggle: document.getElementById('toggle').innerText})"))
        # a failure must not leave the bar stuck on "loading"
        post({"type": "state", "state": None, "queue": [], "index": -1})
        post({"type": "playing", "phase": "loading", "title": "X", "artist": "Y"})
        time.sleep(0.2)
        post({"type": "playing", "phase": "failed"})
        time.sleep(0.2)
        print("  failure clears  :", cdp.evaluate(
            "document.getElementById('bar-title').innerText"))

        print("\n-- side panel --")
        print("  closed by default:", cdp.evaluate("document.getElementById('side').hidden"))
        cdp.evaluate("document.getElementById('side-queue').click()")
        time.sleep(0.4)
        print("  queue opens      :", cdp.evaluate(
            "JSON.stringify({hidden: document.getElementById('side').hidden,"
            " title: document.getElementById('side-title').innerText,"
            " rows: document.querySelectorAll('.side-row').length,"
            " current: document.querySelectorAll('.side-row.is-current').length,"
            " grid: document.querySelector('.app').classList.contains('has-side'),"
            " width: Math.round(document.getElementById('side').getBoundingClientRect().width)})"))
        print("  shows duration   :", cdp.evaluate(
            "document.querySelector('.side-row') ? document.querySelector('.side-row .side-time').innerText : null"))
        _shot = os.path.join(tempfile.gettempdir(), "mp-ui-side-queue.png")
        open(_shot, "wb").write(__import__("base64").b64decode(
            cdp.send("Page.captureScreenshot", {"format": "png"})["data"]))
        print("  queue shot       :", _shot)
        cdp.evaluate("document.querySelector('.side-row').click()")
        time.sleep(0.3)
        print("  row jumps        :", cdp.evaluate(
            "JSON.stringify(window.__sent.filter(function(m){return m.type==='jump'}).pop())"))
        # same button closes it
        cdp.evaluate("document.getElementById('side-queue').click()")
        time.sleep(0.3)
        print("  same button close", cdp.evaluate("document.getElementById('side').hidden"))

        print("\n-- side panel: lyrics --")
        cdp.evaluate("document.getElementById('side-lyrics').click()")
        time.sleep(0.4)
        print("  lyrics opens     :", cdp.evaluate(
            "JSON.stringify({hidden: document.getElementById('side').hidden,"
            " title: document.getElementById('side-title').innerText,"
            " lines: document.querySelectorAll('#side-body .lyric-line').length,"
            " active: document.querySelectorAll('#side-body .lyric-line.is-active').length})"))
        print("  lyrics asked     :", cdp.evaluate(
            "JSON.stringify(window.__sent.filter(function(m){return m.type==='lyrics'}).pop())"))
        post({"type": "lyrics", "trackId": "i.2", "lyrics": {
            "source": "lrclib · 同步", "synced": True,
            "lines": [
                {"timeMs": 0, "text": "line zero"},
                {"timeMs": 30000, "text": "line thirty"},
                {"timeMs": 60000, "text": ""},
                {"timeMs": 90000, "text": "line ninety"},
            ]}})
        post({"type": "state", "state": {
            "trackId": "i.2", "title": "A PERFECT WORLD", "artist": "The Kid LAROI",
            "album": "BEFORE I FORGET", "positionMs": 95000, "durationMs": 189000,
            "paused": False, "index": 1, "queueLength": 3, "volume": 0.33,
        }, "queue": LIBRARY["songs"], "index": 1})
        time.sleep(0.4)
        print("  side lines       :", cdp.evaluate(
            "document.querySelectorAll('#side-body .lyric-line').length"))
        print("  highlight follows:", cdp.evaluate(
            "(function(){var a=document.querySelector('#side-body .lyric-line.is-active');"
            "return a ? a.innerText : '(none)'})()"))
        _shot = os.path.join(tempfile.gettempdir(), "mp-ui-side-lyrics.png")
        open(_shot, "wb").write(__import__("base64").b64decode(
            cdp.send("Page.captureScreenshot", {"format": "png"})["data"]))
        print("  lyrics shot      :", _shot)
        print("  page lyric intact:", cdp.evaluate(
            "document.querySelectorAll('#now-lyrics .lyric-line').length"))
        cdp.evaluate("document.getElementById('side-close').click()")
        time.sleep(0.3)
        print("  close button     :", cdp.evaluate("document.getElementById('side').hidden"))

        print("\n-- volume popover --")
        print("  pop hidden       :", cdp.evaluate("document.getElementById('volume-pop').hidden"))
        cdp.evaluate("document.getElementById('volume-button').click()")
        time.sleep(0.3)
        print("  click opens      :", cdp.evaluate("!document.getElementById('volume-pop').hidden"))
        print("  slider value     :", cdp.evaluate("document.getElementById('volume-pop-slider').value"))
        _shot = os.path.join(tempfile.gettempdir(), "mp-ui-volume.png")
        open(_shot, "wb").write(__import__("base64").b64decode(
            cdp.send("Page.captureScreenshot", {"format": "png"})["data"]))
        print("  volume shot      :", _shot)
        cdp.evaluate("(function(){var s=document.getElementById('volume-pop-slider');"
                     "s.value='70'; s.dispatchEvent(new Event('input'));"
                     "s.dispatchEvent(new Event('change'))})()")
        time.sleep(0.3)
        print("  sent volume      :", cdp.evaluate(
            "JSON.stringify(window.__sent.filter(function(m){return m.type==='volume'}).pop())"))
        print("  page slider syncs:", cdp.evaluate("document.getElementById('now-volume').value"))
        cdp.evaluate("document.body.click()")
        time.sleep(0.3)
        print("  outside closes   :", cdp.evaluate("document.getElementById('volume-pop').hidden"))

        print("\n-- songs scrolling --")
        # a long library is needed to make the table scroll at all
        many = {"songs": [{"id": "i.%d" % i, "title": "Song %d" % i,
                           "artist": "Artist", "album": "Album", "durationMs": 180000,
                           "artworkUrl": ART}
                          for i in range(1, 121)],
                "albums": LIBRARY["albums"], "playlists": LIBRARY["playlists"],
                "artists": LIBRARY["artists"]}
        post({"type": "library", "library": many})
        cdp.evaluate("document.querySelector('[data-page=\"songs\"]').click()")
        time.sleep(0.4)
        print("  rows rendered   :", cdp.evaluate("document.querySelectorAll('#tbody tr').length"))
        print("  row artwork     :", cdp.evaluate(
            "JSON.stringify({cells: document.querySelectorAll('#tbody .row-art').length,"
            " withImg: document.querySelectorAll('#tbody .row-art img').length,"
            " playGlyph: document.querySelectorAll('#tbody .row-play').length,"
            " lazy: (document.querySelector('#tbody .row-art img')||{}).loading})"))
        print("  art hidden idle :", cdp.evaluate(
            "(function(){var a=document.querySelector('#tbody .row-art');"
            "return a ? getComputedStyle(a).display : null})()"))
        # force the hover state so the swap can be observed without a real pointer
        cdp.send("DOM.enable")
        cdp.send("CSS.enable")
        node = cdp.send("DOM.querySelector", {
            "nodeId": cdp.send("DOM.getDocument", {})["root"]["nodeId"],
            "selector": "#tbody tr"})
        try:
            cdp.send("CSS.forcePseudoState", {"nodeId": node["nodeId"],
                                              "forcedPseudoClasses": ["hover"]})
            time.sleep(0.3)
            _shot = os.path.join(tempfile.gettempdir(), "mp-ui-songs-hover.png")
            open(_shot, "wb").write(__import__("base64").b64decode(
                cdp.send("Page.captureScreenshot", {"format": "png"})["data"]))
            print("  hover shot      :", _shot)
            print("  art on hover    :", cdp.evaluate(
                "(function(){var a=document.querySelector('#tbody .row-art');"
                "var n=document.querySelector('#tbody .row-number');"
                "return JSON.stringify({art: getComputedStyle(a).display,"
                " number: getComputedStyle(n).opacity})})()"))
            cdp.send("CSS.forcePseudoState", {"nodeId": node["nodeId"],
                                              "forcedPseudoClasses": []})
        except Exception as exc:
            print("  art on hover    : (forcePseudoState failed:", exc, ")")
        print("  content scrolls :", cdp.evaluate(
            "JSON.stringify({contentOverflowY: getComputedStyle(document.getElementById('content')).overflowY,"
            "contentScrollable: document.getElementById('content').scrollHeight > document.getElementById('content').clientHeight + 1,"
            "mainScrollable: document.querySelector('.main').scrollHeight > document.querySelector('.main').clientHeight + 1})"))
        # scroll the main column and see what the sticky header does
        cdp.evaluate("document.querySelector('.main').scrollTop = 400")
        time.sleep(0.4)
        print("  sticky header   :", cdp.evaluate(
            "JSON.stringify((function(){var h=document.querySelector('.table th').getBoundingClientRect();"
            "var m=document.querySelector('.main').getBoundingClientRect();"
            "return {headerTop: Math.round(h.top), mainTop: Math.round(m.top),"
            " offsetInsideMain: Math.round(h.top - m.top)}})())"))
        # a library larger than CHUNK must keep appending while scrolling
        huge = {"songs": [{"id": "i.%d" % i, "title": "S%d" % i, "artist": "A",
                           "album": "B", "durationMs": 1000} for i in range(1, 501)],
                "albums": [], "playlists": [], "artists": []}
        post({"type": "library", "library": huge})
        cdp.evaluate("document.querySelector('[data-page=\"songs\"]').click()")
        time.sleep(0.4)
        first = cdp.evaluate("document.querySelectorAll('#tbody tr').length")
        # Programmatic scrollTop does not deliver a scroll event here, and
        # Input.synthesizeScrollGesture is a no-op in this page, so the event is
        # dispatched explicitly. What is under test is the hook: it must be on
        # the element that actually scrolls, with a bottom threshold.
        cdp.evaluate("(function(){var m=document.querySelector('.main');"
                     "m.scrollTop = m.scrollHeight; m.dispatchEvent(new Event('scroll'))})()")
        time.sleep(0.4)
        print("  chunk grow      :", first, "->",
              cdp.evaluate("document.querySelectorAll('#tbody tr').length"), "(of 500)")
        _shot = os.path.join(tempfile.gettempdir(), "mp-ui-scrolled.png")
        open(_shot, "wb").write(__import__("base64").b64decode(
            cdp.send("Page.captureScreenshot", {"format": "png"})["data"]))
        print("  screenshot      :", _shot)
        print("  index not ellipsised:", cdp.evaluate(
            "JSON.stringify((function(){var cells=Array.from(document.querySelectorAll('#tbody .col-index'))"
            ".slice(-5);return cells.map(function(c){return {text:c.innerText,"
            " clipped: c.scrollWidth > c.clientWidth + 1}})})())"))
        print("  header covers   :", cdp.evaluate(
            "JSON.stringify((function(){var h=document.querySelector('.table th').getBoundingClientRect();"
            "var probe=[];for(var y=1;y<Math.round(h.bottom)-1;y+=6){"
            "var el=document.elementFromPoint(Math.round(h.left)+20,y);"
            "probe.push(el?el.tagName:'none')}"
            "return {band: Math.round(h.bottom), hits: probe.join(',')}})())"))

        print("\n-- now playing --")
        print("  page hidden     :", cdp.evaluate("document.getElementById('now').hidden"))
        # clicking the mini bar cover is the conventional way in
        cdp.evaluate("document.getElementById('bar-art').click()")
        time.sleep(0.4)
        print("  cover opens     :", cdp.evaluate("!document.getElementById('now').hidden"))
        print("  big cover src   :", cdp.evaluate(
            "document.getElementById('now-art').getAttribute('src')"))
        print("  cover upscaled  :", cdp.evaluate(
            "(document.getElementById('now-art').getAttribute('src') || '').indexOf('600x600') >= 0"))
        print("  title / sub     :", cdp.evaluate(
            "JSON.stringify({title: document.getElementById('now-title').innerText,"
            " sub: document.getElementById('now-sub').innerText})"))
        print("  progress        :", cdp.evaluate(
            "JSON.stringify({elapsed: document.getElementById('now-elapsed').innerText,"
            " remaining: document.getElementById('now-remaining').innerText,"
            " seek: document.getElementById('now-seek').value})"))
        print("  transport       :", cdp.evaluate(
            "JSON.stringify({toggle: document.getElementById('now-toggle').innerText,"
            " hasPrev: !!document.getElementById('now-prev'),"
            " hasNext: !!document.getElementById('now-next'),"
            " hasShuffle: !!document.getElementById('now-shuffle'),"
            " hasRepeat: !!document.getElementById('now-repeat'),"
            " volume: document.getElementById('now-volume').value})"))
        print("  lyrics requested:", cdp.evaluate(
            "JSON.stringify(window.__sent.filter(function(m){return m.type==='lyrics'}).pop())"))
        post({"type": "lyrics", "trackId": "i.2", "lyrics": {
            "source": "lrclib · 同步", "synced": True,
            "lines": [
                {"timeMs": 0, "text": "line zero"},
                {"timeMs": 30000, "text": "line thirty"},
                {"timeMs": 60000, "text": ""},
                {"timeMs": 90000, "text": "line ninety"},
            ]}})
        print("  lyric lines     :", cdp.evaluate("document.querySelectorAll('.lyric-line').length"))
        print("  active (61s)    :", cdp.evaluate(
            "document.querySelector('.lyric-line.is-active')"
            " ? document.querySelector('.lyric-line.is-active').innerText : '(none)'"))
        # transport clicks must reach the host
        cdp.evaluate("document.getElementById('now-toggle').click()")
        cdp.evaluate("document.getElementById('now-next').click()")
        time.sleep(0.3)
        _shot = os.path.join(tempfile.gettempdir(), "mp-ui-now.png")
        open(_shot, "wb").write(__import__("base64").b64decode(
            cdp.send("Page.captureScreenshot", {"format": "png"})["data"]))
        print("  screenshot      :", _shot)
        print("  sent after click:", cdp.evaluate(
            "JSON.stringify(window.__sent.map(function(m){return m.type})"
            ".filter(function(t){return t==='toggle'||t==='next'}).slice(-2))"))
        # seeking on the page drives the same message as the mini bar
        cdp.evaluate("(function(){var s=document.getElementById('now-seek');"
                     "s.value='500'; s.dispatchEvent(new Event('change'))})()")
        time.sleep(0.3)
        print("  seek sent       :", cdp.evaluate(
            "JSON.stringify(window.__sent.filter(function(m){return m.type==='seek'}).pop())"))
        cdp.evaluate("document.getElementById('now-close').click()")
        time.sleep(0.3)
        print("  close hides     :", cdp.evaluate("document.getElementById('now').hidden"))
        # the 词 button is the other way in, and toggles
        cdp.evaluate("document.getElementById('lyrics-toggle').click()")
        time.sleep(0.3)
        print("  toggle opens    :", cdp.evaluate("!document.getElementById('now').hidden"))
        cdp.evaluate("document.getElementById('lyrics-toggle').click()")
        time.sleep(0.3)
        print("  toggle closes   :", cdp.evaluate("document.getElementById('now').hidden"))

        print("\n-- sidebar / account --")
        print("  nav bottom edge :", cdp.evaluate(
            "Math.round(document.querySelector('.nav').getBoundingClientRect().bottom)"))
        print("  viewport height :", cdp.evaluate("window.innerHeight"))
        print("  nav reaches bottom:", cdp.evaluate(
            "Math.abs(document.querySelector('.nav').getBoundingClientRect().bottom - window.innerHeight) < 1"))
        print("  account name    :", cdp.evaluate(
            "document.getElementById('account-name').innerText"))
        print("  account sub     :", cdp.evaluate(
            "document.getElementById('account-sub').innerText"))
        print("  avatar shown    :", cdp.evaluate(
            "!document.getElementById('account-avatar').hidden"))
        print("  nav width       :", cdp.evaluate(
            "Math.round(document.querySelector('.nav').getBoundingClientRect().width)"))
        print("  bar left edge   :", cdp.evaluate(
            "Math.round(document.querySelector('.bar').getBoundingClientRect().left)"))
        _shot = os.path.join(tempfile.gettempdir(), "mp-ui-bar.png")
        open(_shot, "wb").write(__import__("base64").b64decode(
            cdp.send("Page.captureScreenshot", {"format": "png"})["data"]))
        print("  bar shot        :", _shot)
        print("  bar frosted     :", cdp.evaluate(
            "(function(){try{var b=document.querySelector('.bar');"
            "var cs=getComputedStyle(b);"
            "return JSON.stringify({backdrop: cs.backdropFilter,"
            " tint: cs.backgroundColor, position: cs.position,"
            " left: Math.round(b.getBoundingClientRect().left)})}"
            "catch(e){return 'ERR: '+e.message}})()"))
        print("  content clearance:", cdp.evaluate(
            "getComputedStyle(document.querySelector('.main')).paddingBottom"))
        print("  bar clear of nav:", cdp.evaluate(
            "document.querySelector('.bar').getBoundingClientRect().left >= "
            "document.querySelector('.nav').getBoundingClientRect().right - 1"))
        print("  nav full height :", cdp.evaluate(
            "Math.abs(document.querySelector('.nav').getBoundingClientRect().bottom - window.innerHeight) < 1"))
        cdp.evaluate("document.getElementById('account').click()")
        time.sleep(0.4)
        print("  click -> page   :", cdp.evaluate(
            "document.getElementById('title').innerText"))

        # signed-out shape
        post({"type": "auth", "auth": AUTH_OUT, "settings": SETTINGS})
        print("\n-- sidebar / account (signed out) --")
        print("  account name    :", cdp.evaluate(
            "document.getElementById('account-name').innerText"))
        print("  avatar hidden   :", cdp.evaluate(
            "document.getElementById('account-avatar').hidden"))
        print("  nav reaches bottom:", cdp.evaluate(
            "Math.abs(document.querySelector('.nav').getBoundingClientRect().bottom - window.innerHeight) < 1"))
        cdp.evaluate("document.getElementById('account').click()")
        time.sleep(0.3)
        print("  click -> sent   :", cdp.evaluate(
            "JSON.stringify(window.__sent.filter(m => m.type === 'signIn').pop())"))

        # the browser takes seconds to appear; the button must not look dead
        print("\n-- sign-in feedback --")
        print("  hint after click:", cdp.evaluate(
            "document.getElementById('gate-status').innerText"))
        print("  spinner shown   :", cdp.evaluate(
            "document.getElementById('gate-status').classList.contains('is-waiting')"))
        # a poll landing mid-flight must not wipe the message
        post({"type": "auth", "auth": AUTH_OUT, "settings": SETTINGS})
        print("  survives a poll :", cdp.evaluate(
            "document.getElementById('gate-status').innerText"))
        # clicking again while waiting must not queue another sign-in
        before = cdp.evaluate("window.__sent.filter(m => m.type === 'signIn').length")
        cdp.evaluate("document.getElementById('gate-signin').click()")
        time.sleep(0.3)
        print("  double click    :", before, "->",
              cdp.evaluate("window.__sent.filter(m => m.type === 'signIn').length"))
        # the host reports the next stage, then clears it once authorized
        post({"type": "signInStatus", "text": "登录页已打开，完成登录后会自动进入资料库。",
              "waiting": False})
        print("  next stage      :", cdp.evaluate(
            "document.getElementById('gate-status').innerText"))
        print("  spinner gone    :", cdp.evaluate(
            "!document.getElementById('gate-status').classList.contains('is-waiting')"))
        post({"type": "signInStatus", "text": None, "waiting": False})
        print("  cleared         : [" + cdp.evaluate(
            "document.getElementById('gate-status').innerText") + "]")
        post({"type": "auth", "auth": AUTH_IN, "settings": SETTINGS})

        # each page must render without throwing
        print("\n-- pages --")
        # settings has no nav entry any more: it is reached through the account button
        for page_name in ("albums", "artists", "playlists", "queue", "songs"):
            cdp.evaluate(
                "document.querySelector('[data-page=\"%s\"]').click()" % page_name)
            time.sleep(0.3)
            summary = cdp.evaluate(
                "JSON.stringify({title:document.getElementById('title').innerText,"
                "cards:document.querySelectorAll('.card').length,"
                "items:document.querySelectorAll('.list-item').length,"
                "settingsRows:document.querySelectorAll('.setting-row').length})")
            print(f"  {page_name:10} {summary}")

        cdp.evaluate("document.getElementById('account').click()")
        time.sleep(0.4)
        cdp.evaluate("document.querySelector('[data-page=\"songs\"]').click()")
        time.sleep(0.4)
        table_right = cdp.evaluate(
            "Math.round(document.querySelector('.table').getBoundingClientRect().right)")
        cdp.evaluate("document.getElementById('account').click()")
        time.sleep(0.4)
        print("  settings (via account)", cdp.evaluate(
            "JSON.stringify({title:document.getElementById('title').innerText,"
            "settingsRows:document.querySelectorAll('.setting-row').length})"))
        print("  values aligned  :", cdp.evaluate(
            "(function(){var xs=Array.from(document.querySelectorAll('.setting-value'))"
            ".map(function(v){return Math.round(v.getBoundingClientRect().right)});"
            "return JSON.stringify(xs.every(function(x){return x===xs[0]}))+' '+JSON.stringify(xs)})()"))
        print("  buttons aligned :", cdp.evaluate(
            "(function(){var xs=Array.from(document.querySelectorAll('.setting-row button'))"
            ".map(function(b){return Math.round(b.getBoundingClientRect().right)});"
            "return JSON.stringify(xs.every(function(x){return x===xs[0]}))})()"))
        print("  same right edge :", cdp.evaluate(
            "JSON.stringify({settings: Math.round(document.querySelector('.setting-row')"
            ".getBoundingClientRect().right), table: " + str(table_right) + "})"))
        print("  nav text left   :", cdp.evaluate(
            "JSON.stringify({brand:Math.round(document.querySelector('.brand').getBoundingClientRect().left),"
            "item:Math.round(document.querySelector('#nav li').getBoundingClientRect().left),"
            "navPad:getComputedStyle(document.querySelector('.nav')).paddingLeft})"))
        # the value/action columns are fixed widths, so a narrow panel must still
        # fit without a horizontal scrollbar
        cdp.send("Emulation.setDeviceMetricsOverride", {
            "width": 700, "height": 730, "deviceScaleFactor": 1, "mobile": False})
        time.sleep(0.4)
        print("  fits at 700px   :", cdp.evaluate(
            "JSON.stringify({overflow: document.documentElement.scrollWidth > window.innerWidth,"
            "rowW: Math.round(document.querySelector('.setting-row').getBoundingClientRect().width)})"))
        cdp.send("Emulation.clearDeviceMetricsOverride")
        time.sleep(0.3)

        # visual check: signed-out layout first, then signed-in
        post({"type": "auth", "auth": AUTH_OUT, "settings": SETTINGS})
        time.sleep(0.5)
        import base64 as _b64
        _data = cdp.send("Page.captureScreenshot", {"format": "png"})["data"]
        _out = os.path.join(tempfile.gettempdir(), "mp-ui-signedout.png")
        open(_out, "wb").write(_b64.b64decode(_data))
        print("  screenshot:", _out)
        post({"type": "auth", "auth": AUTH_IN, "settings": SETTINGS})
        post({"type": "library", "library": LIBRARY})
        time.sleep(0.5)

        import base64
        # settings has no nav entry: it is only reachable through the account button
        for selector, name in (
            ('[data-page="songs"]', "songs"),
            ("#account", "settings"),
            ('[data-page="queue"]', "queue"),
        ):
            cdp.evaluate("document.querySelector('%s').click()" % selector)
            time.sleep(0.4)
            data = cdp.send("Page.captureScreenshot", {"format": "png"})["data"]
            out = os.path.join(tempfile.gettempdir(), f"mp-ui-{name}.png")
            open(out, "wb").write(base64.b64decode(data))
            print("  screenshot:", out)

        errors = cdp.evaluate("JSON.stringify(window.__errors || [])")
        print("\npage errors:", errors)
        return 0
    finally:
        if cdp:
            try:
                cdp.ws.close()
            except Exception:
                pass
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True)
        server.terminate()


if __name__ == "__main__":
    sys.exit(main())
