// Does "setQueue fired, play raced" actually switch to the requested track?
const path = require('node:path');
const https = require('node:https');
const { CdpBridge } = require('../out/play/bridge.js');
const { TokenManager } = require('../out/api/tokens.js');

const READ = `JSON.stringify((function(){
    var mk = window.MusicKit.getInstance();
    var it = mk.nowPlayingItem;
    return {id: it ? it.id : null, playing: !!mk.isPlaying,
            time: mk.currentPlaybackTime,
            index: mk.nowPlayingItemIndex, len: mk.queue ? mk.queue.length : 0};
})())`;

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
        console.log('requested queue   :', ids.length, 'ids, first =', ids[0]);

        // race: fire setQueue, don't await, play at once
        const t = Date.now();
        await bridge.evaluate(
            `(async () => {
                const mk = window.MusicKit.getInstance();
                mk.setQueue({ songs: ${JSON.stringify(ids)} });
                await mk.play();
            })()`);
        console.log('race returned in  :', Date.now() - t, 'ms');
        for (const wait of [0, 500, 1500, 3000]) {
            if (wait) await new Promise((r) => setTimeout(r, wait));
            console.log(`  +${wait}ms          :`, await bridge.evaluate(READ));
        }

        // what a wrong result looks like: queue never replaced
        console.log('--- comparison: awaited setQueue ---');
        const t2 = Date.now();
        await bridge.evaluate(
            `(async () => {
                const mk = window.MusicKit.getInstance();
                await mk.setQueue({ songs: ${JSON.stringify(ids)} });
                await mk.play();
            })()`);
        console.log('awaited returned in:', Date.now() - t2, 'ms');
        console.log('  now               :', await bridge.evaluate(READ));
    } catch (e) {
        console.log('FAILED:', e.message);
    } finally {
        bridge.dispose();
    }
})();
