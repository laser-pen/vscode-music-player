// Warm path: headless instance already playing -> user clicks sign in.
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
    try {
        await bridge.attach('hidden');
        await new Promise((r) => setTimeout(r, 3000));
        const t = Date.now();
        await backend.signIn();
        console.log(`warm signIn (window + authorize popup): ${Date.now() - t}ms`);
        await backend.hideWindow();
        console.log(`hideWindow after login: ${Date.now() - t}ms total`);
    } catch (e) {
        console.log('FAILED:', e.message);
    } finally {
        bridge.dispose();
        kill();
    }
})();
