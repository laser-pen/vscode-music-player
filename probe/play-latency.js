// Where does the delay between clicking a song and hearing audio come from?
const path = require('node:path');
const { CdpBridge } = require('../out/play/bridge.js');
const { MusicKitBackend } = require('../out/play/musickit-backend.js');
const { TokenManager } = require('../out/api/tokens.js');

const marks = [];
function mark(label, t0) { marks.push([label, Date.now() - t0]); }

(async () => {
    const bridge = new CdpBridge(path.resolve(__dirname, '../bridge/cdp-bridge.ps1'), {
        port: 9223, startUrl: 'https://beta.music.apple.com/jp/library/songs',
    });
    const backend = new MusicKitBackend(bridge, 'jp', 'https://beta.music.apple.com');
    try {
        await bridge.attach('hidden');
        await new Promise((r) => setTimeout(r, 3000));

        // the id list a real click would produce
        const tokens = new TokenManager('jp', { get: () => undefined, set: () => {} });
        const https = require('node:https');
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

        for (let round = 1; round <= 3; round += 1) {
            let t = Date.now();
            await bridge.probe();
            mark(`round ${round} probe()`, t);

            t = Date.now();
            await bridge.evaluate('(function(){try{return !!window.MusicKit.getInstance().isAuthorized}catch(e){return false}})()');
            mark(`round ${round} isAuthorized`, t);

            t = Date.now();
            await backend.setQueue(ids, 0);
            mark(`round ${round} setQueue+play (total)`, t);

            t = Date.now();
            await new Promise((r) => setTimeout(r, 50));
            const st = await backend.state();
            mark(`round ${round} first state`, t);
            if (round === 1) console.log('  playing after setQueue:', st && !st.paused, 'pos', st && st.positionMs);
            await new Promise((r) => setTimeout(r, 800));
        }
        for (const [label, ms] of marks) console.log(String(ms).padStart(5), 'ms ', label);
    } catch (e) {
        console.log('FAILED:', e.message);
    } finally {
        bridge.dispose();
    }
})();
