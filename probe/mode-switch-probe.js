// Verify that ONE long-lived bridge can switch window modes.
//
// The extension keeps a single bridge for the whole session, so switching from
// the visible sign-in window back to the hidden player must work without
// restarting the bridge. Earlier the mode check sat after an early return, so a
// connected bridge ignored the request and the window stayed on screen.
//
// Run from WSL or Windows:  node probe/mode-switch-probe.js
const childProcess = require('node:child_process');
const { execSync } = childProcess;
const path = require('node:path');

// Tee the bridge's stderr so a failing run explains itself.
const realSpawn = childProcess.spawn;
childProcess.spawn = (...args) => {
	const child = realSpawn(...args);
	child.stderr?.on('data', (chunk) => console.log('   [bridge]', chunk.toString().trim()));
	return child;
};

const { CdpBridge } = require(path.join(__dirname, '..', 'out', 'play', 'bridge.js'));

const PORT = 9281;
const START = 'https://beta.music.apple.com/jp/library/songs';

function ps(command) {
	try {
		return execSync(`powershell.exe -NoProfile -Command "${command}"`, {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim();
	} catch {
		return 'ERR';
	}
}

const visibleWindows = () =>
	ps(
		'Get-Process msedge -ErrorAction SilentlyContinue | ' +
			'Where-Object MainWindowHandle -ne 0 | Measure-Object | ' +
			'Select-Object -ExpandProperty Count',
	);

const killEdge = () =>
	ps('Get-Process msedge -ErrorAction SilentlyContinue | Stop-Process -Force');

(async () => {
	killEdge();
	await new Promise((r) => setTimeout(r, 2500));

	// ONE bridge for the whole scenario, exactly like the extension.
	const bridge = new CdpBridge(path.join(__dirname, '..', 'bridge', 'cdp-bridge.ps1'), {
		port: PORT,
		startUrl: START,
	});

	try {
		console.log('1. attach hidden');
		await bridge.attach('hidden');
		console.log('   visible windows:', visibleWindows());
		const hiddenCount = Number(visibleWindows());

		console.log('\n2. switch to visible (sign-in) using the SAME bridge');
		await bridge.attach('visible');
		await new Promise((r) => setTimeout(r, 1500));
		const visibleCount = Number(visibleWindows());
		console.log('   visible windows:', visibleCount);
		const auth = await bridge.evaluate(
			'(function(){try{return JSON.stringify({auth:window.MusicKit.getInstance().isAuthorized,storefront:window.MusicKit.getInstance().storefrontId})}catch(e){return "err"}})()',
		);
		console.log('   still usable   :', auth);

		console.log('\n3. switch back to hidden (what happens after a successful login)');
		await bridge.attach('hidden');
		await new Promise((r) => setTimeout(r, 1500));
		const backCount = Number(visibleWindows());
		console.log('   visible windows:', backCount);
		const href = await bridge.evaluate('location.href');
		console.log('   href           :', href);

		const problems = [];
		if (hiddenCount !== 0) {
			problems.push(`hidden attach left ${hiddenCount} window(s) visible`);
		}
		if (visibleCount < 1) {
			problems.push('visible attach did not create a window');
		}
		if (backCount !== 0) {
			problems.push(`switching back to hidden left ${backCount} window(s) visible`);
		}
		if (!String(href).includes('music.apple.com')) {
			problems.push('lost the page after the mode switch');
		}

		console.log('\nSUMMARY');
		console.log('  hidden start      :', hiddenCount === 0 ? 'no window' : `${hiddenCount} window(s)`);
		console.log('  visible switch    :', visibleCount > 0 ? `${visibleCount} window(s)` : 'FAILED');
		console.log('  back to hidden    :', backCount === 0 ? 'no window' : `${backCount} window(s)`);
		if (problems.length) {
			console.log('\nFAILED:');
			for (const problem of problems) {
				console.log('  -', problem);
			}
			process.exitCode = 1;
		} else {
			console.log('\nMODE SWITCHING WORKS IN ONE BRIDGE');
		}
	} catch (error) {
		console.error('\nFAILED:', error.message);
		process.exitCode = 1;
	} finally {
		bridge.dispose();
		killEdge();
	}
})();
