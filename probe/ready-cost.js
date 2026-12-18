// How much does ensureReady() add on top of the MusicKit work itself?
const path = require('node:path');
const { CdpBridge } = require('../out/play/bridge.js');
const { MusicKitBackend } = require('../out/play/musickit-backend.js');

(async () => {
    const bridge = new CdpBridge(path.resolve(__dirname, '../bridge/cdp-bridge.ps1'), {
        port: 9223, startUrl: 'https://beta.music.apple.com/jp/library/songs',
    });
    const backend = new MusicKitBackend(bridge, 'jp', 'https://beta.music.apple.com');
    try {
        await bridge.attach('hidden');
        await new Promise((r) => setTimeout(r, 3000));

        for (const round of [1, 2, 3]) {
            const t = Date.now();
            await backend.ensureReady();
            console.log(`round ${round} ensureReady :`, Date.now() - t, 'ms');
        }
        // the two pieces it does
        let t = Date.now();
        await bridge.probe();
        console.log('  probe() once        :', Date.now() - t, 'ms');
        t = Date.now();
        await bridge.evaluate('(function(){try{return !!window.MusicKit.getInstance().isAuthorized}catch(e){return false}})()');
        console.log('  isAuthorized once   :', Date.now() - t, 'ms');
        t = Date.now();
        await bridge.evaluate('1+1');
        console.log('  trivial evaluate    :', Date.now() - t, 'ms');
    } catch (e) {
        console.log('FAILED:', e.message);
    } finally {
        bridge.dispose();
    }
})();
