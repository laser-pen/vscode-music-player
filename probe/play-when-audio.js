// When does the audio element actually start, relative to mk.play() resolving?
const path = require('node:path');
const https = require('node:https');
const { CdpBridge } = require('../out/play/bridge.js');
const { TokenManager } = require('../out/api/tokens.js');

// Play without awaiting MusicKit's own promise, and report the moment the
// element reports playback, checked every frame.
const PLAY_AND_WATCH = `(async () => {
    const mk = window.MusicKit.getInstance();
    const marks = {};
    const t0 = performance.now();
    const done = mk.play().then(
        () => { marks.playResolved = Math.round(performance.now() - t0); },
        (e) => { marks.playRejected = String(e); });
    await new Promise((resolve) => {
        function tick() {
            const a = document.querySelector('audio');
            if (a && !a.paused && a.currentTime > 0) {
                marks.audioStarted = Math.round(performance.now() - t0);
                if (a.readyState >= 3) { marks.audioBuffered = Math.round(performance.now() - t0); resolve(); return; }
            }
            if (performance.now() - t0 > 8000) { marks.timedOut = true; resolve(); return; }
            requestAnimationFrame(tick);
        }
        requestAnimationFrame(tick);
    });
    await done;
    return JSON.stringify(marks);
})()`;

const SET_QUEUE = (ids) => `(async () => {
    const mk = window.MusicKit.getInstance();
    const t0 = performance.now();
    await mk.setQueue({ songs: ${JSON.stringify(ids)} });
    return Math.round(performance.now() - t0);
})()`;

(async () => {
    const bridge = new CdpBridge(path.resolve(__dirname, '../bridge/cdp-bridge.ps1'), {
        port: 9223, startUrl: 'https://beta.music.apple.com/jp/library/songs',
    });
    try {
        await bridge.attach('hidden');
        await new Promise((r) => setTimeout(r, 3000));
        const tokens = new TokenManager('jp', { get: () => undefined, set: () => {} });
        const dev = await tokens.developerToken();
        const user = await TokenManager.userToken(bridge);
        const body = await new Promise((resolve) => {
            https.get('https://api.music.apple.com/v1/me/library/songs?limit=5', {
                headers: { Authorization: `Bearer ${dev}`, 'Music-User-Token': user,
                           Origin: 'https://music.apple.com' } }, (res) => {
                let b = ''; res.setEncoding('utf8');
                res.on('data', (c) => (b += c));
                res.on('end', () => resolve(JSON.parse(b)));
            });
        });
        const ids = body.data.map((r) => r.id);

        for (const round of [1, 2, 3]) {
            console.log(`-- round ${round} --`);
            console.log('  setQueue:', await bridge.evaluate(SET_QUEUE(ids)), 'ms');
            await bridge.evaluate('window.MusicKit.getInstance().pause()');
            await new Promise((r) => setTimeout(r, 200));
            console.log('  play    :', await bridge.evaluate(PLAY_AND_WATCH));
        }
    } catch (e) {
        console.log('FAILED:', e.message);
    } finally {
        bridge.dispose();
    }
})();
