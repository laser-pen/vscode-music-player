// Does the beta MusicKit runtime expose a usable volume, and does setting it stick?
const path = require('node:path');
const { CdpBridge } = require('../out/play/bridge.js');

(async () => {
    const bridge = new CdpBridge(path.resolve(__dirname, '../bridge/cdp-bridge.ps1'), {
        port: 9223,
        startUrl: 'https://beta.music.apple.com/jp/library/songs',
    });
    try {
        await bridge.attach('hidden');
        const read = () =>
            bridge.evaluate(
                `(() => { const mk = window.MusicKit.getInstance();
                   return JSON.stringify({ type: typeof mk.volume, value: mk.volume }); })()`,
            );
        console.log('initial          :', await read());
        await bridge.evaluate('window.MusicKit.getInstance().volume = 0.42');
        console.log('after set 0.42   :', await read());
        await bridge.evaluate('window.MusicKit.getInstance().volume = 1');
        console.log('restored         :', await read());
    } catch (e) {
        console.log('FAILED:', e.message);
    } finally {
        bridge.dispose();
    }
})();
