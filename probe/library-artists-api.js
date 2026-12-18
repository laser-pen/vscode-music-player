// Does the library API expose artists with ids and artwork?
const path = require('node:path');
const https = require('node:https');
const { CdpBridge } = require('../out/play/bridge.js');
const { TokenManager } = require('../out/api/tokens.js');

function fetchJson(url, headers, redirects = 5) {
    return new Promise((resolve) => {
        https.get(url, { headers }, (res) => {
            const loc = res.headers.location;
            if (res.statusCode >= 300 && res.statusCode < 400 && loc && redirects > 0) {
                res.resume();
                return resolve(fetchJson(new URL(loc, url).toString(), headers, redirects - 1));
            }
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => (body += c));
            res.on('end', () => resolve({ status: res.statusCode, body }));
        }).on('error', (e) => resolve({ status: 0, error: e.message }));
    });
}

(async () => {
    const bridge = new CdpBridge(path.resolve(__dirname, '../bridge/cdp-bridge.ps1'), {
        port: 9223, startUrl: 'https://beta.music.apple.com/jp/library/songs',
    });
    try {
        await bridge.attach('hidden');
        const tokens = new TokenManager('jp', { get: () => undefined, set: () => {} });
        const dev = await tokens.developerToken();
        const user = await TokenManager.userToken(bridge);
        const headers = { Authorization: `Bearer ${dev}`, 'Music-User-Token': user, Origin: 'https://music.apple.com' };

        for (const p of ['/v1/me/library/artists?limit=2', '/v1/me/library/artists/r.abc/albums?limit=1']) {
            const r = await fetchJson('https://api.music.apple.com' + p, headers);
            if (!r.body) { console.log(p, '->', r.status, r.error); continue; }
            let parsed;
            try { parsed = JSON.parse(r.body); } catch { parsed = null; }
            console.log(p, '->', r.status, parsed ? JSON.stringify(parsed).slice(0, 220) : r.body.slice(0, 120));
        }
        // artist relationships on an album?
        const alb = await fetchJson('https://api.music.apple.com/v1/me/library/albums?limit=1&include=artists', headers);
        const a = JSON.parse(alb.body);
        console.log('album incl artists ->', alb.status, a.data && a.data[0] && Object.keys(a.data[0]).join(','));
    } catch (e) {
        console.log('FAILED:', e.message);
    } finally {
        bridge.dispose();
    }
})();
