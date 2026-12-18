// A leftover Edge from an earlier session must not block a new launch.
// The bridge reaps anything holding its dedicated profile before starting.
const { execSync } = require('node:child_process');
const path = require('node:path');
const { CdpBridge } = require('../out/play/bridge.js');

const scriptPath = path.resolve(__dirname, '../bridge/cdp-bridge.ps1');
const edgeCount = () =>
    Number(
        execSync(
            'powershell.exe -NoProfile -Command "@(Get-CimInstance Win32_Process -Filter \\"Name=\'msedge.exe\'\\").Count"',
            { encoding: 'utf8' },
        ).trim(),
    );

(async () => {
    console.log('leftover edge processes before:', edgeCount());
    const bridge = new CdpBridge(scriptPath, {
        port: 9240,
        startUrl: 'https://beta.music.apple.com/jp/library/songs',
    });
    try {
        const t = Date.now();
        await bridge.attach('hidden');
        console.log(`attach over a leftover profile: ${Date.now() - t}ms`);
        console.log('playable:', await bridge.evaluate('!!window.MusicKit.getInstance()'));
        bridge.dispose();
        await new Promise((r) => setTimeout(r, 6000));
        console.log('leftover edge processes after quit:', edgeCount());
    } catch (e) {
        console.log('FAILED:', e.message);
        bridge.dispose();
    }
})();
