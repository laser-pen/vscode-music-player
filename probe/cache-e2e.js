// End to end: fetch through the real services, then verify the next "process"
// finds everything on disk without touching the network.
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('node:https');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-e2e-'));

const { JsonCache } = require('../out/cache.js');
const { LyricsService } = require('../out/lyrics/service.js');
const { LibrarySource } = require('../out/api/library.js');
const { TokenManager } = require('../out/api/tokens.js');
const { CdpBridge } = require('../out/play/bridge.js');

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
        port: 9223, startUrl: 'https://beta.music.apple.com/jp/library/songs' });
    try {
        await bridge.attach('hidden');
        const tokens = new TokenManager('jp', { get: () => undefined, set: () => {} });

        // ---- session 1: fetch for real ----
        const lyricsCache = new JsonCache(dir, 'lyrics', 400);
        const trackCache = new JsonCache(dir, 'tracks', 300);
        const lyrics1 = new LyricsService(lyricsCache);
        const source1 = new LibrarySource(tokens, () => TokenManager.userToken(bridge), trackCache);

        const dev = await tokens.developerToken();
        const user = await TokenManager.userToken(bridge);
        const headers = { Authorization: `Bearer ${dev}`, 'Music-User-Token': user, Origin: 'https://music.apple.com' };
        const lib = await fetchJson('https://api.music.apple.com/v1/me/library/songs?limit=3', headers);
        const track = lib.data[1];
        const albumId = 'l.zy8BEq1';

        // Pick a track that actually resolves, so the cache holds real payload.
        let lyrics = null;
        let picked = track;
        let firstLyrics = 0;
        for (const candidate of lib.data) {
            const t0 = Date.now();
            const attempt = await lyrics1.forTrack(candidate.id, {
                title: candidate.attributes.name,
                artist: candidate.attributes.artistName ?? '',
                album: candidate.attributes.albumName ?? '',
                durationMs: candidate.attributes.durationInMillis ?? 0 });
            if (attempt && attempt.lines.length) {
                lyrics = attempt; picked = candidate; firstLyrics = Date.now() - t0;
                break;
            }
        }

        t = Date.now();
        const tracks = await source1.tracksOf('album', albumId);
        const firstTracks = Date.now() - t;

        lyricsCache.flush(); trackCache.flush();
        console.log('session 1 lyrics  :', lyrics ? lyrics.lines.length + ' lines' : 'none', `(${firstLyrics}ms)`);
        console.log('session 1 tracks  :', tracks.length, `(${firstTracks}ms)`);
        for (const f of ['lyrics', 'tracks']) {
            const p = path.join(dir, f + '.json');
            console.log(`file ${f.padEnd(8)}    :`, fs.statSync(p).size + 'B');
        }

        // ---- session 2: new instances, unreachable network ----
        const offline = global.fetch;
        global.fetch = () => { throw new Error('network must not be used'); };

        const lyrics2 = new LyricsService(new JsonCache(dir, 'lyrics', 400));
        const source2 = new LibrarySource(
            { developerToken: async () => { throw new Error('no token lookup expected'); } },
            async () => { throw new Error('no cookie lookup expected'); },
            new JsonCache(dir, 'tracks', 300));

        t = Date.now();
        const again = await lyrics2.forTrack(picked.id, { title: 'ignored', artist: '', album: '', durationMs: 0 });
        const cachedLyrics = Date.now() - t;
        t = Date.now();
        const againTracks = await source2.tracksOf('album', albumId);
        const cachedTracks = Date.now() - t;

        console.log('session 2 lyrics  :', again ? again.lines.length + ' lines' : 'none', `(${cachedLyrics}ms)`);
        console.log('session 2 tracks  :', againTracks.length, `(${cachedTracks}ms)`);
        console.log('identical         :', JSON.stringify(again) === JSON.stringify(lyrics),
            JSON.stringify(againTracks) === JSON.stringify(tracks));
        global.fetch = offline;
    } catch (e) {
        console.log('FAILED:', e.message);
    } finally {
        bridge.dispose();
        fs.rmSync(dir, { recursive: true, force: true });
    }
})();
