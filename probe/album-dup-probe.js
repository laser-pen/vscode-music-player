// Are same-title albums duplicated by the API, or by our pagination?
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
            res.on('end', () => resolve(JSON.parse(body)));
        }).on('error', (e) => resolve({ error: e.message }));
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

        // walk every page the way LibrarySource does and look for repeats
        let next = '/v1/me/library/albums?limit=100';
        const ids = [];
        const seen = new Map();
        let pages = 0;
        while (next) {
            const page = await fetchJson('https://api.music.apple.com' + next, headers);
            if (page.error) { console.log('error:', page.error); break; }
            pages += 1;
            for (const row of page.data) {
                ids.push(row.id);
                const key = `${row.attributes.name}|${row.attributes.artistName}`;
                seen.set(key, (seen.get(key) ?? 0) + 1);
            }
            next = page.next;
        }
        console.log('pages fetched      :', pages);
        console.log('rows total         :', ids.length);
        console.log('unique ids         :', new Set(ids).size);
        const dupIds = ids.length - new Set(ids).size;
        console.log('duplicate ids      :', dupIds);
        const dups = [...seen.entries()].filter(([, n]) => n > 1);
        console.log('same name+artist   :', dups.length);
        console.log('sample             :', dups.slice(0, 4).map(([k, n]) => `${k} x${n}`));

        // do both MAYHEM ids exist as separate resources?
        for (const id of ['l.zy8BEq1', 'l.8GM47bg']) {
            const one = await fetchJson(`https://api.music.apple.com/v1/me/library/albums/${id}`, headers);
            const attrs = one.data && one.data[0] && one.data[0].attributes;
            console.log(id, '->', attrs ? `${attrs.name} | ${attrs.artistName} | tracks=${attrs.trackCount}` : JSON.stringify(one).slice(0, 90));
        }
    } catch (e) {
        console.log('FAILED:', e.message);
    } finally {
        bridge.dispose();
    }
})();
