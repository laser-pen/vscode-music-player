// Is setQueue the expensive part, and can it be avoided?
const path = require('node:path');
const https = require('node:https');
const { CdpBridge } = require('../out/play/bridge.js');
const { TokenManager } = require('../out/api/tokens.js');

const WATCH = (expr) => `(async () => {
    const mk = window.MusicKit.getInstance();
    const marks = {};
    const t0 = performance.now();
    const done = (${expr}).then(
        () => { marks.resolved = Math.round(performance.now() - t0); },
        (e) => { marks.rejected = String(e).slice(0, 60); });
    await new Promise((resolve) => {
        function tick() {
            const a = document.querySelector('audio');
            if (a && !a.paused && a.currentTime > 0) {
                marks.audio = Math.round(performance.now() - t0); resolve(); return;
            }
            if (performance.now() - t0 > 9000) { marks.timeout = true; resolve(); return; }
            requestAnimationFrame(tick);
        }
        requestAnimationFrame(tick);
    });
    await done;
    return JSON.stringify(marks);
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

        // A: current path, setQueue awaited then play
        console.log('A setQueue+play (current):');
        for (const r of [1, 2]) {
            await bridge.evaluate(`window.MusicKit.getInstance().pause()`);
            console.log('  ', await bridge.evaluate(WATCH(
                `(async () => { await mk.setQueue({ songs: ${JSON.stringify(ids)} }); await mk.play(); })()`)));
        }

        // B: skip setQueue entirely, does play() on the existing queue work?
        console.log('B play() only (no setQueue):');
        for (const r of [1, 2]) {
            await bridge.evaluate(`window.MusicKit.getInstance().pause()`);
            await bridge.evaluate('(function(){var mk=window.MusicKit.getInstance();'
                + "if (typeof mk.changeToMediaAtIndex==='function') mk.changeToMediaAtIndex(0);})()");
            await new Promise((res) => setTimeout(res, 150));
            console.log('  ', await bridge.evaluate(WATCH('mk.play()')));
        }

        // C: setQueue without awaiting it, play immediately after
        console.log('C setQueue fired, play raced:');
        for (const r of [1, 2]) {
            await bridge.evaluate(`window.MusicKit.getInstance().pause()`);
            console.log('  ', await bridge.evaluate(WATCH(
                `(async () => { mk.setQueue({ songs: ${JSON.stringify(ids)} }); await mk.play(); })()`)));
        }
    } catch (e) {
        console.log('FAILED:', e.message);
    } finally {
        bridge.dispose();
    }
})();
