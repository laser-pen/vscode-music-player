// Structure of Apple Music's library artist and album pages.
const path = require('node:path');
const { CdpBridge } = require('../out/play/bridge.js');

const READ = `(() => {
    const pick = (sel) => Array.from(document.querySelectorAll(sel)).slice(0, 6)
        .map((e) => e.innerText.trim().replace(/\\s+/g, ' ').slice(0, 46)).filter(Boolean);
    return JSON.stringify({
        path: location.pathname,
        h1: pick('h1'),
        h2: pick('h2'),
        rows: document.querySelectorAll('[role="row"], .songs-list-row, [data-testid*="songs"] .songs-list-row').length,
        buttons: pick('button').slice(0, 5),
        imgs: document.querySelectorAll('img').length,
    });
})()`;

(async () => {
    const bridge = new CdpBridge(path.resolve(__dirname, '../bridge/cdp-bridge.ps1'), {
        port: 9223, startUrl: 'https://beta.music.apple.com/jp/library/songs',
    });
    try {
        await bridge.attach('hidden');
        for (const url of [
            'https://beta.music.apple.com/jp/library/artists/r.T0jMryj',
            'https://beta.music.apple.com/jp/library/albums',
        ]) {
            await bridge.evaluate(`location.href = ${JSON.stringify(url)}`);
            await new Promise((r) => setTimeout(r, 7000));
            console.log(url.replace('https://beta.music.apple.com', '') || '/');
            console.log('   ', await bridge.evaluate(READ));
        }
    } catch (e) {
        console.log('FAILED:', e.message);
    } finally {
        bridge.dispose();
    }
})();
