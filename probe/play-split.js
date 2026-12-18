// Split setQueue from play, and check whether the track is already buffered.
const path = require('node:path');
const https = require('node:https');
const { CdpBridge } = require('../out/play/bridge.js');
const { TokenManager } = require('../out/api/tokens.js');

const SET_QUEUE = (ids) => `(async () => {
    const mk = window.MusicKit.getInstance();
    const t0 = performance.now();
    await mk.setQueue({ songs: ${JSON.stringify(ids)} });
    return Math.round(performance.now() - t0);
})()`;

const PLAY = `(async () => {
    const mk = window.MusicKit.getInstance();
    const t0 = performance.now();
    await mk.play();
    return Math.round(performance.now() - t0);
})()`;

const MEDIA = `(() => {
    const mk = window.MusicKit.getInstance();
    const item = mk.nowPlayingItem;
    const audio = document.querySelector('audio');
    return JSON.stringify({
        playing: !!mk.isPlaying,
        state: mk.playbackState,
        time: mk.currentPlaybackTime,
        attr: item && item.attributes ? item.attributes.playParams : null,
        el: audio ? { src: (audio.src || '').slice(0, 24), paused: audio.paused,
                      ready: audio.readyState, net: audio.networkState,
                      t: Number(audio.currentTime.toFixed(2)) } : null,
        keys: typeof mk._mediaElement,
    });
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

        for (const round of [1, 2]) {
            console.log(`-- round ${round} --`);
            let t = Date.now();
            console.log('  setQueue (page ms):', await bridge.evaluate(SET_QUEUE(ids)), `(node ${Date.now() - t}ms)`);
            console.log('  right after setQueue:', await bridge.evaluate(MEDIA));
            t = Date.now();
            console.log('  play (page ms)    :', await bridge.evaluate(PLAY), `(node ${Date.now() - t}ms)`);
            for (const wait of [100, 400, 1200]) {
                await new Promise((r) => setTimeout(r, wait));
                console.log(`  +${wait}ms           :`, await bridge.evaluate(MEDIA));
            }
            await bridge.evaluate('window.MusicKit.getInstance().pause()');
        }
    } catch (e) {
        console.log('FAILED:', e.message);
    } finally {
        bridge.dispose();
    }
})();
