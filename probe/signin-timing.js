// Measure time from "sign-in clicked" to "window visible", using the real
// CdpBridge so the numbers reflect what the extension does.
//
// Run from WSL or Windows:  node probe/signin-timing.js
const { execSync } = require('node:child_process');
const path = require('node:path');

const { CdpBridge } = require(path.join(__dirname, '..', 'out', 'play', 'bridge.js'));

const PORT = 9296;
const START = 'https://beta.music.apple.com/jp/library/songs';

function visibleWindows() {
	try {
		return Number(
			execSync(
				'powershell.exe -NoProfile -Command "Get-Process msedge -ErrorAction SilentlyContinue | ' +
					'Where-Object MainWindowHandle -ne 0 | Measure-Object | Select-Object -ExpandProperty Count"',
				{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
			).trim(),
		);
	} catch {
		return 0;
	}
}

(async () => {
	try {
		execSync(
			'powershell.exe -NoProfile -Command "Get-Process msedge -ErrorAction SilentlyContinue | Stop-Process -Force"',
			{ stdio: 'ignore' },
		);
	} catch {
		// nothing running
	}
	await new Promise((r) => setTimeout(r, 2000));

	const bridge = new CdpBridge(path.join(__dirname, '..', 'bridge', 'cdp-bridge.ps1'), {
		port: PORT,
		startUrl: START,
	});

	const t0 = process.hrtime.bigint();
	const marks = {};

	try {
		// Mirror signIn(): attach visible, then the caller polls for MusicKit.
		bridge.stderrTailHook = (line) => {
			if (line.includes('launching edge') && !marks['edge spawn requested']) {
				marks['edge spawn requested'] = Number(process.hrtime.bigint() - t0) / 1e6;
			}
			if (line.includes('attaching to') && !marks['page target found']) {
				marks['page target found'] = Number(process.hrtime.bigint() - t0) / 1e6;
			}
		};

		await bridge.attach('visible');
		marks['attach returned'] = Number(process.hrtime.bigint() - t0) / 1e6;

		// wait until Windows actually shows the window
		for (let i = 0; i < 600; i++) {
			if (visibleWindows() > 0) {
				marks['window visible'] = Number(process.hrtime.bigint() - t0) / 1e6;
				break;
			}
			await new Promise((r) => setTimeout(r, 100));
		}

		// MusicKit readiness, which signIn() needs before calling authorize()
		for (let i = 0; i < 200; i++) {
			const ready = await bridge
				.evaluate('(function(){try{var m=window.MusicKit.getInstance();return !!(m && typeof m.isAuthorized === "boolean")}catch(e){return false}})()')
				.catch(() => false);
			if (ready) {
				marks['musickit ready'] = Number(process.hrtime.bigint() - t0) / 1e6;
				break;
			}
			await new Promise((r) => setTimeout(r, 250));
		}

		console.log('\n--- time from click (ms) ---');
		let previous = 0;
		for (const [name, value] of Object.entries(marks)) {
			console.log(
				`  ${name.padEnd(22)} ${Math.round(value).toString().padStart(6)}   (+${Math.round(value - previous)})`,
			);
			previous = value;
		}
		console.log(`\n  window visible after ${Math.round(marks['window visible'] ?? NaN)}ms`);
		console.log(`  authorize()-able after ${Math.round(marks['musickit ready'] ?? NaN)}ms`);
	} catch (error) {
		console.error('FAILED:', error.message);
		process.exitCode = 1;
	} finally {
		bridge.dispose();
		try {
			execSync(
				'powershell.exe -NoProfile -Command "Get-Process msedge -ErrorAction SilentlyContinue | Stop-Process -Force"',
				{ stdio: 'ignore' },
			);
		} catch {
			// ignore
		}
	}
})();
