// Cold path: nothing running, bridge not started (fresh VS Code window).
const { execSync } = require('node:child_process');
const path = require('node:path');
const { CdpBridge } = require('../out/play/bridge.js');
const { MusicKitBackend } = require('../out/play/musickit-backend.js');

const scriptPath = path.resolve(__dirname, '../bridge/cdp-bridge.ps1');
const kill = () => { try { execSync('powershell.exe -NoProfile -Command "Get-Process msedge -ErrorAction SilentlyContinue | Stop-Process -Force"', { stdio: 'ignore' }); } catch {} };

(async () => {
    kill();
    await new Promise((r) => setTimeout(r, 2000));
    const bridge = new CdpBridge(scriptPath, { port: 9302, startUrl: 'https://beta.music.apple.com/jp/library/songs' });
    const backend = new MusicKitBackend(bridge);
    const t = Date.now();
    try {
        await backend.signIn();
        console.log(`cold signIn (bridge start + window + authorize popup): ${Date.now() - t}ms`);
    } catch (e) {
        console.log('FAILED:', e.message);
    } finally {
        bridge.dispose();
        kill();
    }
})();
