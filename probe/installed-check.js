// Verify the *installed* copy works, not the repo copy.
//
// The WSL install lives under ~/.vscode-server/extensions/..., so the bridge
// script is reached through a \\wsl.localhost\... UNC path. PowerShell may refuse
// to run scripts from UNC locations, so this must be proven rather than assumed.
//
// Run from WSL:  node probe/installed-check.js
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const installed = path.join(
	os.homedir(),
	'.vscode-server/extensions/local.music-player-0.1.0',
);
const script = path.join(installed, 'bridge', 'cdp-bridge.ps1');

console.log('installed dir :', installed);
console.log('bridge script :', script);
console.log('exists        :', fs.existsSync(script));

if (!fs.existsSync(script)) {
	console.log('FAILED: installed bridge script not found');
	process.exit(1);
}

// What the extension computes for the Windows path (mirror of toWindowsPath).
const distro = process.env.WSL_DISTRO_NAME ?? 'Ubuntu';
const winPath = `\\\\wsl.localhost\\${distro}\\${script.replace(/\//g, '\\').replace(/^\\/, '')}`;
console.log('WSL_DISTRO_NAME:', JSON.stringify(process.env.WSL_DISTRO_NAME));
console.log('windows path   :', winPath);

const { CdpBridge } = require(path.join(installed, 'out', 'play', 'bridge.js'));

(async () => {
	const bridge = new CdpBridge(script, {
		port: 9275,
		startUrl: 'https://beta.music.apple.com/jp/library/songs',
	});
	try {
		console.log('\nprobing (must not launch anything)');
		const before = await bridge.probe();
		console.log('  probe ->', before);

		console.log('\nattaching (launches headless Edge from the installed copy)');
		const started = Date.now();
		await bridge.attach('hidden');
		console.log(`  attached in ${Date.now() - started}ms`);

		const href = await bridge.evaluate('location.href');
		console.log('  href ->', href);

		const auth = await bridge.evaluate(
			'(function(){try{var m=window.MusicKit.getInstance();return JSON.stringify({auth:m.isAuthorized,storefront:m.storefrontId})}catch(e){return "err:"+e.message}})()',
		);
		console.log('  auth ->', auth);

		if (!String(href).includes('music.apple.com')) {
			throw new Error('attached to the wrong page');
		}
		console.log('\nINSTALLED COPY WORKS');
	} catch (error) {
		console.error('\nFAILED:', error.message);
		process.exitCode = 1;
	} finally {
		bridge.dispose();
	}
})();
