"""Shared CDP helpers for the Music Player probes.

Every probe drives a dedicated Edge window that hosts music.apple.com or
beta.music.apple.com, using the extension's own browser profile so the session
is shared. Launch it from Windows:

    python probe/<name>.py
"""
import json
import os
import tempfile
import time
import urllib.request

PORT = 9223
CURRENT_PORT = PORT

EDGE_CANDIDATES = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]

DEFAULT_PROFILE = os.path.join(
    os.environ.get("LOCALAPPDATA", tempfile.gettempdir()), "music-player", "browser"
)


def pick_edge():
    for path in EDGE_CANDIDATES:
        if os.path.exists(path):
            return path
    raise SystemExit("Edge not found")


def http_json(url):
    with urllib.request.urlopen(url, timeout=5) as response:
        return json.loads(response.read().decode("utf-8"))


def find_target(deadline_s=45):
    """Return the first page target that hosts an Apple Music page.

    The browser window can appear before the SPA target does, so this polls.
    """
    deadline = time.time() + deadline_s
    while time.time() < deadline:
        try:
            for target in http_json(f"http://127.0.0.1:{CURRENT_PORT}/json"):
                if target.get("type") != "page" or not target.get("webSocketDebuggerUrl"):
                    continue
                if "music.apple.com" in (target.get("url") or ""):
                    return target
        except Exception:
            pass
        time.sleep(0.4)
    return None


class Cdp:
    """Minimal CDP client: one request at a time, id-matched responses."""

    def __init__(self, ws_url):
        import websocket

        self.ws = websocket.create_connection(ws_url, timeout=25)
        self.seq = 0

    def send(self, method, params=None):
        self.seq += 1
        message_id = self.seq
        self.ws.send(json.dumps({"id": message_id, "method": method, "params": params or {}}))
        while True:
            message = json.loads(self.ws.recv())
            if message.get("id") == message_id:
                if "error" in message:
                    raise RuntimeError(f"{method}: {message['error']}")
                return message.get("result", {})

    def evaluate(self, expression):
        result = self.send(
            "Runtime.evaluate",
            {"expression": expression, "returnByValue": True, "awaitPromise": True},
        )
        if "exceptionDetails" in result:
            return f"<exception> {result['exceptionDetails'].get('text')}"
        return result.get("result", {}).get("value")

    def close(self):
        try:
            self.ws.close()
        except Exception:
            pass
