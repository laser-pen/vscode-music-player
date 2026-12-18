// Does the derived artist list actually carry artwork, and does clicking work?
const path = require('node:path');
const https = require('node:https');
const { CdpBridge } = require('../out/play/bridge.js');
const { TokenManager } = require('../out/api/tokens.js');
const { LibrarySource } = require('../out/api/library.js');

function fetchJson(url, headers, redirects = 5) {
    return new Promise((resolve, reject) => {
        https.get(url, { headers }, (res) => {
            const loc = res.headers.location;
            if (res.statusCode >= 300 && res.statusCode < 400 && loc && redirects > 0) {
                res.resume();
                resolve(fetchJson(new URL(loc, url).toString(), headers, redirects - 1));
                return;
            }
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => (body += c));
            res.on('end', () => resolve(JSON.parse(body)));
        }).on('error', reject);
    });
}

(async () => {
    const bridge = new CdpBridge(path.resolve(__dirname, '../bridge/cdp-bridge.ps1'), {
        port: 9223, startUrl: 'https://beta.music.apple.com/jp/library/songs',
    });
    try {
        await bridge.attach('hidden');
        const tokens = new TokenManager('jp', { get: () => undefined, set: () => {} });
        const source = new LibrarySource(tokens, () => TokenManager.userToken(bridge));

        // raw API answer: does an album carry artwork at all?
        const dev = await tokens.developerToken();
        const user = await TokenManager.userToken(bridge);
        const raw = await fetchJson('https://api.music.apple.com/v1/me/library/albums?limit=3', {
            Authorization: `Bearer ${dev}`, 'Music-User-Token': user, Origin: 'https://music.apple.com',
        });
        console.log('raw album keys   :', Object.keys(raw.data[0].attributes).join(', '));
        console.log('raw artwork url  :', raw.data[0].attributes.artwork && raw.data[0].attributes.artwork.url);

        const library = await source.load();
        console.log('albums           :', library.albums.length);
        console.log('albums with art  :', library.albums.filter((a) => a.artworkUrl).length);
        console.log('artists          :', library.artists.length);
        console.log('artists with art :', library.artists.filter((a) => a.artworkUrl).length);
        for (const artist of library.artists.slice(0, 5)) {
            console.log(`   ${artist.name.padEnd(22)} ${artist.trackCount}t/${artist.albumCount}a  art=${artist.artworkUrl ? 'yes' : 'NO'}`);
        }
    } catch (e) {
        console.log('FAILED:', e.message);
    } finally {
        bridge.dispose();
    }
})();
