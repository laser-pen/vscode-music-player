// Two VS Code windows = two bridges on the same profile and port.
// Closing one window must not take the browser away from the other.
const path = require('node:path');
const { CdpBridge } = require('../out/play/bridge.js');

const scriptPath = path.resolve(__dirname, '../bridge/cdp-bridge.ps1');
const opts = { port: 9223, startUrl: 'https://beta.music.apple.com/jp/library/songs' };

(async () => {
    const a = new CdpBridge(scriptPath, opts);
    const b = new CdpBridge(scriptPath, opts);
    try {
        await a.attach('hidden');
        await b.attach('hidden');
        console.log('both attached      :', a.isAttached, b.isAttached);
        console.log('same page (shared) :', await a.evaluate('location.href') === await b.evaluate('location.href'));

        a.dispose();
        await new Promise((r) => setTimeout(r, 7000));

        console.log('after window A closes:');
        console.log('  A attached     :', a.isAttached);
        try {
            console.log('  B still reads  :', await b.evaluate('1 + 1'));
        } catch (e) {
            console.log('  B still reads  : FAILED ->', e.message);
        }
    } catch (e) {
        console.log('FAILED:', e.message);
    } finally {
        b.dispose();
    }
})();
