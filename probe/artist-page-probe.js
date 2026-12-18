// What does Apple Music's artist page actually contain? Drives the real page.
const path = require('node:path');
const { CdpBridge } = require('../out/play/bridge.js');

const READ = `(() => {
    const text = (sel) => { const el = document.querySelector(sel); return el ? el.innerText.trim().slice(0, 80) : null; };
    const heads = Array.from(document.querySelectorAll('h2, h3')).slice(0, 8)
        .map((h) => h.innerText.trim().slice(0, 40)).filter(Boolean);
    const sections = Array.from(document.querySelectorAll('[data-testid], section'))
        .map((s) => s.getAttribute('data-testid')).filter(Boolean);
    return JSON.stringify({
        url: location.pathname,
        h1: text('h1'),
        headings: heads,
        testids: Array.from(new Set(sections)).slice(0, 14),
        imgCount: document.querySelectorAll('img').length,
    });
})()`;

(async () => {
    const bridge = new CdpBridge(path.resolve(__dirname, '../bridge/cdp-bridge.ps1'), {
        port: 9223, startUrl: 'https://beta.music.apple.com/jp/library/songs',
    });
    try {
        await bridge.attach('hidden');
        // library artists page, then a real artist page
        for (const url of [
            'https://beta.music.apple.com/jp/library/artists',
            'https://beta.music.apple.com/jp/artist/542819/yoasobi',
        ]) {
            await bridge.evaluate(`location.href = ${JSON.stringify(url)}`);
            await new Promise((r) => setTimeout(r, 6000));
            console.log(url.replace('https://beta.music.apple.com', ''));
            console.log('  ', await bridge.evaluate(READ));
        }
    } catch (e) {
        console.log('FAILED:', e.message);
    } finally {
        bridge.dispose();
    }
})();
