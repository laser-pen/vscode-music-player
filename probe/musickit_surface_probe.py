"""Enumerate the real MusicKit instance surface, including non-enumerable props.

The earlier `for in` loop returned nothing because MusicKit exposes its API as
non-enumerable properties. This dumps getOwnPropertyNames on the instance and on
its inner player, plus live values of the playback-related ones.

Run from Windows:  python probe/musickit_surface_probe.py
"""
import json
import os
import subprocess
import sys
import time

import web_player_check as wpc

PROFILE = os.path.join(os.environ.get("LOCALAPPDATA", ""), "music-player", "browser")
PORT = 9251
URL = "https://beta.music.apple.com/jp/library/songs"
IDS = ["i.Qvzk267SPlaomYm", "i.1YBN00ACR26dV9V", "i.QvzkGeYSPlaomYm"]

SURFACE = """
(async function () {
  var mk = window.MusicKit.getInstance();
  function names(obj) {
    var out = [], seen = obj;
    while (seen && seen !== Object.prototype) {
      Object.getOwnPropertyNames(seen).forEach(function (n) {
        if (out.indexOf(n) === -1 && n !== 'constructor') out.push(n);
      });
      seen = Object.getPrototypeOf(seen);
    }
    return out;
  }
  var res = {
    instanceNames: names(mk),
    playerNames: mk.player ? names(mk.player) : [],
    queueProtoNames: (mk.player && mk.player._queue) ? names(mk.player._queue) : []
  };
  // queue three songs and inspect what the player reports
  try {
    await mk.setQueue({ songs: %s });
    await mk.play();
    await new Promise(function (r) { setTimeout(r, 5000); });
    res.state = {
      playbackState: mk.playbackState,
      isPlaying: mk.isPlaying,
      time: Math.round(mk.currentPlaybackTime),
      dur: Math.round(mk.currentPlaybackDuration),
      playerCurrentItem: mk.player.currentItem
        ? (mk.player.currentItem.attributes || {}).name : null,
      playerQueueLength: mk.player._queue ? mk.player._queue.length : null,
      playerQueuePosition: mk.player._queue ? mk.player._queue.position : null
    };
  } catch (e) { res.err = e.message; }
  return JSON.stringify(res);
})()
""" % json.dumps(IDS)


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

        raw = cdp.evaluate(SURFACE)
        data = json.loads(raw)
        print("instance props:", data.get("instanceNames"))
        print("\nplayer props  :", data.get("playerNames"))
        print("\nqueue props   :", data.get("queueProtoNames"))
        print("\nstate         :", json.dumps(data.get("state"), ensure_ascii=False))
        if data.get("err"):
            print("error         :", data["err"])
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
