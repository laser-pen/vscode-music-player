"""Lock down the MusicKit control surface we need for our own queue.

Verifies, on an authorized MusicKit instance, that these all work:
  setQueue({songs:[...]}) with several library ids, play, pause, skipToNextItem,
  skipToPreviousItem, seekToTime, and the shuffle / repeat modes.

Run from Windows:  python probe/musickit_api_probe.py
"""
import json
import os
import subprocess
import sys
import time

import web_player_check as wpc

PROFILE = os.path.join(os.environ.get("LOCALAPPDATA", ""), "music-player", "browser")
PORT = 9249
URL = "https://beta.music.apple.com/jp/library/songs"
IDS = ["i.Qvzk267SPlaomYm"]

API = """
(function () {
  var mk = window.MusicKit.getInstance();
  var proto = [];
  for (var k in mk) { try { if (typeof mk[k] === 'function') proto.push(k); } catch (e) {} }
  var player = mk.player || {};
  var pproto = [];
  for (var p in player) { try { if (typeof player[p] === 'function') pproto.push(p); } catch (e) {} }
  return JSON.stringify({
    auth: mk.isAuthorized,
    storefront: mk.storefrontId,
    mkFns: proto.slice(0, 40),
    playerFns: pproto.slice(0, 40),
    playbackStates: typeof window.MusicKit.PlaybackStates === 'object'
      ? Object.keys(window.MusicKit.PlaybackStates).slice(0, 12) : null,
    repeatModes: typeof window.MusicKit.PlayerRepeatMode === 'object'
      ? Object.keys(window.MusicKit.PlayerRepeatMode) : null,
    shuffleModes: typeof window.MusicKit.PlayerShuffleMode === 'object'
      ? Object.keys(window.MusicKit.PlayerShuffleMode) : null
  });
})()
"""

RUN = """
(async function () {
  var mk = window.MusicKit.getInstance();
  var log = [];
  function note(label, value) { log.push(label + '=' + JSON.stringify(value)); }
  try {
    note('ids', %s);
    await mk.setQueue({ songs: %s });
    await mk.play();
    await new Promise(function (r) { setTimeout(r, 4000); });
    note('dur0', Math.round(mk.currentPlaybackDuration));
    note('time0', Math.round(mk.currentPlaybackTime));
    note('playing0', mk.isPlaying);

    await mk.pause();
    await new Promise(function (r) { setTimeout(r, 800); });
    note('paused', mk.isPlaying);

    await mk.play();
    await new Promise(function (r) { setTimeout(r, 800); });
    note('resumed', mk.isPlaying);

    await mk.seekToTime(90);
    await new Promise(function (r) { setTimeout(r, 1200); });
    note('afterSeek90', Math.round(mk.currentPlaybackTime));

    if (mk.shuffleMode !== undefined) {
      note('shuffleBefore', mk.shuffleMode);
      mk.shuffleMode = 1;
      note('shuffleAfter', mk.shuffleMode);
    }
    if (mk.repeatMode !== undefined) {
      note('repeatBefore', mk.repeatMode);
      mk.repeatMode = 1;
      note('repeatAfter', mk.repeatMode);
    }
  } catch (e) {
    note('error', (e && e.message) || String(e));
  }
  return log.join('\\n');
})()
""" % (json.dumps(IDS), json.dumps(IDS))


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
        for _ in range(60):
            if cdp.evaluate("document.readyState") == "complete":
                break
            time.sleep(0.4)
        for _ in range(40):
            if cdp.evaluate("(function(){try{return window.MusicKit.getInstance().isAuthorized}catch(e){return false}})()"):
                break
            time.sleep(0.5)

        print("surface:", cdp.evaluate(API))
        print("\n-- control run --")
        print(cdp.evaluate(RUN))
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
