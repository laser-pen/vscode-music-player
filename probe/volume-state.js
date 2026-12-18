// The volume must reach the UI through the normal state poll, not a new request.
const path = require('node:path');
const https = require('node:https');
const { CdpBridge } = require('../out/play/bridge.js');
const { MusicKitBackend } = require('../out/play/musickit-backend.js');
const { TokenManager } = require('../out/api/tokens.js');

function fetchJson(url, headers, redirects = 5) {
    return new Promise((resolve, reject) => {
        https.get(url, { headers }, (response) => {
            const status = response.statusCode ?? 0;
            const location = response.headers.location;
            if (status >= 300 && status < 400 && location && redirects > 0) {
                response.resume();
                resolve(fetchJson(new URL(location, url).toString(), headers, redirects - 1));
                return;
            }
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (c) => (body += c));
            response.on('end', () => resolve(JSON.parse(body)));
        }).on('error', reject);
    });
}

(async () => {
    const bridge = new CdpBridge(path.resolve(__dirname, '../bridge/cdp-bridge.ps1'), {
        port: 9223,
        startUrl: 'https://beta.music.apple.com/jp/library/songs',
    });
    const backend = new MusicKitBackend(bridge, 'jp', 'https://beta.music.apple.com');
    try {
        await bridge.attach('hidden');
        // state() reports nothing until a track exists, so start one.
        const dev = await new TokenManager('jp', { get: () => undefined, set: () => {} }).developerToken();
        const user = await TokenManager.userToken(bridge);
        const body = await fetchJson('https://api.music.apple.com/v1/me/library/songs?limit=1', {
            Authorization: `Bearer ${dev}`,
            'Music-User-Token': user,
            Origin: 'https://music.apple.com',
        });
        const id = body.data && body.data[0] && body.data[0].id;
        await bridge.evaluate(`(async () => {
            const mk = window.MusicKit.getInstance();
            await mk.setQueue({ songs: [${JSON.stringify(id)}] });
            await mk.play();
        })()`);
        await new Promise((r) => setTimeout(r, 2500));
        const state = await backend.state();
        console.log('state.volume     :', state ? state.volume : '(no track)');
        await backend.setVolume(0.33);
        const after = await backend.state();
        console.log('after setVolume  :', after ? after.volume : '(no track)');
        const reads = [JSON.stringify(after).includes('"volume"')];
        console.log('volume in payload:', reads[0]);
    } catch (e) {
        console.log('FAILED:', e.message);
    } finally {
        bridge.dispose();
    }
})();
