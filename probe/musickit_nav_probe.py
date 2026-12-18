"""Verify queue navigation with the real MusicKit property names.

Instance surface (verified): nowPlayingItem, nowPlayingItemIndex, queue,
changeToMediaAtIndex, skipToNextItem, skipToPreviousItem, shuffleMode, repeatMode,
play, pause, seekToTime, playbackState, hasMusicSubscription.

Run from Windows:  python probe/musickit_nav_probe.py
"""
import json
import os
import subprocess
import sys
import time

import token_probe
import web_player_check as wpc

PROFILE = os.path.join(os.environ.get("LOCALAPPDATA", ""), "music-player", "browser")
PORT = 9252
URL = "https://beta.music.apple.com/jp/library/songs"
ORIGIN = {"Origin": "https://music.apple.com"}

NAV = """
(async function () {
  var mk = window.MusicKit.getInstance();
  var log = [];
  function note(k, v) { log.push(k + '=' + JSON.stringify(v)); }
  function now() {
    var it = mk.nowPlayingItem;
    return it && it.attributes ? it.attributes.name : null;
  }
  try {
    note('subscription', mk.hasMusicSubscription);
    await mk.setQueue({ songs: %s });
    note('queueLen', mk.queue ? mk.queue.length : null);
    await mk.play();
    await new Promise(function (r) { setTimeout(r, 5000); });
    note('now0', now());
    note('idx0', mk.nowPlayingItemIndex);
    note('dur0', Math.round(mk.currentPlaybackDuration));
    note('state0', mk.playbackState);

    await mk.skipToNextItem();
    await new Promise(function (r) { setTimeout(r, 5000); });
    note('now1', now());
    note('idx1', mk.nowPlayingItemIndex);
    note('dur1', Math.round(mk.currentPlaybackDuration));

    await mk.skipToNextItem();
    await new Promise(function (r) { setTimeout(r, 5000); });
    note('now2', now());
    note('idx2', mk.nowPlayingItemIndex);

    await mk.skipToPreviousItem();
    await new Promise(function (r) { setTimeout(r, 4000); });
    note('nowPrev', now());
    note('idxPrev', mk.nowPlayingItemIndex);

    if (typeof mk.changeToMediaAtIndex === 'function') {
      await mk.changeToMediaAtIndex(0);
      await new Promise(function (r) { setTimeout(r, 4000); });
      note('nowJump0', now());
      note('idxJump0', mk.nowPlayingItemIndex);
    }

    await mk.pause();
    await new Promise(function (r) { setTimeout(r, 800); });
    note('paused', mk.isPlaying === false);
  } catch (e) {
    note('error', (e && e.message) || String(e));
  }
  return log.join('\\n');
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
        cdp.send("Network.enable")
        for _ in range(60):
            if cdp.evaluate("document.readyState") == "complete":
                break
            time.sleep(0.4)
        for _ in range(40):
            if cdp.evaluate("(function(){try{return window.MusicKit.getInstance().isAuthorized}catch(e){return false}})()"):
                break
            time.sleep(0.5)

        cookies = cdp.send("Network.getCookies", {"urls": ["https://music.apple.com"]})["cookies"]
        user = next((c["value"] for c in cookies if c["name"] == "media-user-token"), None)
        dev = next(iter(token_probe.find_tokens(
            token_probe.get("https://music.apple.com/jp").decode("utf-8", "replace"))))
        raw = token_probe.get(
            "https://api.music.apple.com/v1/me/library/songs?limit=3",
            {"Authorization": f"Bearer {dev}", "Music-User-Token": user, **ORIGIN})
        data = json.loads(raw)["data"]
        ids = [d["id"] for d in data]
        print("ids:", ids, [d["attributes"]["name"] for d in data])

        print("\n-- nav run --")
        print(cdp.evaluate(NAV % json.dumps(ids)))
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
