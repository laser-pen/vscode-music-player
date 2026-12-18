// Verify the hidden/visible window behaviour end to end.
//
// Checks, in order:
//   1. attach('hidden') starts Edge with no visible window
//   2. library playback still works headless (DRM licence + time advancing)
//   3. attach('visible') switches the same profile to a windowed instance
//   4. attach('hidden') switches back
//
// Run from WSL or Windows:  node probe/window-mode-probe.js
const { execSync } = require('node:child_process');
const https = require('node:https');
const path = require('node:path');
const fs = require('node:fs');

const { CdpBridge } = require(path.join(__dirname, '..', 'out', 'play', 'bridge.js'));

const PORT = 9273;
const START = 'https://beta.music.apple.com/jp/library/songs';
const UA =
	'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';

// Commands avoid `$` entirely so the POSIX shell in execSync cannot expand them.
function psInline(command) {
	try {
		return execSync(`powershell.exe -NoProfile -Command "${command}"`, {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim();
	} catch (error) {
		return 'ERR';
	}
}

/** Top-level Edge windows that are actually shown to the user. */
function visibleWindowCount() {
	return psInline(
		'Get-Process msedge -ErrorAction SilentlyContinue | ' +
			'Where-Object MainWindowHandle -ne 0 | Measure-Object | ' +
			'Select-Object -ExpandProperty Count',
	);
}

function edgeProcessCount() {
	return psInline(
		'Get-Process msedge -ErrorAction SilentlyContinue | Measure-Object | ' +
			'Select-Object -ExpandProperty Count',
	);
}

function killEdge() {
	psInline('Get-Process msedge -ErrorAction SilentlyContinue | Stop-Process -Force');
}

function fetchText(url, headers, redirects = 5) {
	return new Promise((resolve, reject) => {
		const request = https.get(url, { headers }, (response) => {
			const status = response.statusCode ?? 0;
			const location = response.headers.location;
			if (status >= 300 && status < 400 && location && redirects > 0) {
				response.resume();
				resolve(fetchText(new URL(location, url).toString(), headers, redirects - 1));
				return;
			}
			let body = '';
			response.setEncoding('utf8');
			response.on('data', (chunk) => (body += chunk));
			response.on('end', () => resolve(body));
		});
		request.on('error', reject);
		request.setTimeout(20000, () => request.destroy(new Error('timeout')));
	});
}

async function developerToken() {
	const html = await fetchText('https://music.apple.com/jp', { 'User-Agent': UA });
	for (const src of [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1])) {
		let body;
		try {
			body = await fetchText(src.startsWith('http') ? src : 'https://music.apple.com' + src, {
				'User-Agent': UA,
			});
		} catch {
			continue;
		}
		for (const token of body.match(/eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g) ?? []) {
			try {
				const payload = JSON.parse(
					Buffer.from(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'),
				);
				if (typeof payload.exp === 'number') {
					return token;
				}
			} catch {
				// ignore
			}
		}
	}
	throw new Error('no developer token');
}

const STATE = `(function(){
	const mk = window.MusicKit.getInstance();
	const a = document.querySelector('audio');
	return JSON.stringify({
		playing: mk.isPlaying, time: Math.round((mk.currentPlaybackTime||0)*10)/10,
		duration: Math.round(mk.currentPlaybackDuration||0),
		mediaKeys: a ? !!a.mediaKeys : false,
	});
})()`;

(async () => {
	killEdge();
	await new Promise((r) => setTimeout(r, 2500));

	const bridge = new CdpBridge(path.join(__dirname, '..', 'bridge', 'cdp-bridge.ps1'), {
		port: PORT,
		startUrl: START,
	});

	try {
		// song ids through the same bridge (needs the session cookie)
		console.log('0. session + library');
		await bridge.attach('hidden');
		const cookies = await bridge.send('Network.getCookies', { urls: ['https://music.apple.com'] }).catch(() => null);
		const user = cookies ? (cookies.cookies ?? []).find((c) => c.name === 'media-user-token') : undefined;
		if (!user) {
			throw new Error('not signed in; run Music: Sign In first');
		}
		const dev = await developerToken();
		const body = JSON.parse(
			await fetchText('https://api.music.apple.com/v1/me/library/songs?limit=2', {
				Authorization: `Bearer ${dev}`,
				'Music-User-Token': user.value,
				Origin: 'https://music.apple.com',
				'User-Agent': UA,
			}),
		);
		const ids = body.data.map((row) => row.id);
		console.log('   ids:', ids.length);

		console.log('\n1. hidden attach');
		console.log('   edge processes:', edgeProcessCount(), ' visible windows:', visibleWindowCount());

		console.log('\n2. play headless');
		await bridge.evaluate(
			`(async()=>{const mk=window.MusicKit.getInstance();await mk.setQueue({songs:${JSON.stringify(ids)}});await mk.play();})()`,
		);
		let last = null;
		for (let i = 0; i < 10; i++) {
			await new Promise((r) => setTimeout(r, 1500));
			last = JSON.parse(await bridge.evaluate(STATE));
			console.log(
				`   t+${((i + 1) * 1.5).toFixed(1)}s playing=${last.playing} time=${last.time} dur=${last.duration} mediaKeys=${last.mediaKeys}`,
			);
			if (last.time > 4) {
				break;
			}
		}
		const headlessPlays = last && last.time > 0 && last.duration > 60;
		console.log('   headless playback:', headlessPlays ? 'OK' : 'FAILED');
		console.log('   visible windows while playing:', visibleWindowCount());

		console.log('\n3. switch to visible (what sign-in does)');
		bridge.dispose();
		const visibleBridge = new CdpBridge(path.join(__dirname, '..', 'bridge', 'cdp-bridge.ps1'), {
			port: PORT,
			startUrl: START,
		});
		await visibleBridge.attach('visible');
		await new Promise((r) => setTimeout(r, 1500));
		const visibleCount = visibleWindowCount();
		console.log('   visible windows:', visibleCount);
		const authVisible = await visibleBridge.evaluate(
			'(function(){try{return window.MusicKit.getInstance().isAuthorized}catch(e){return "err"}})()',
		);
		console.log('   authorized on visible instance:', authVisible);

		console.log('\n4. switch back to hidden');
		visibleBridge.dispose();
		const hiddenBridge = new CdpBridge(path.join(__dirname, '..', 'bridge', 'cdp-bridge.ps1'), {
			port: PORT,
			startUrl: START,
		});
		await hiddenBridge.attach('hidden');
		await new Promise((r) => setTimeout(r, 1500));
		console.log('   visible windows:', visibleWindowCount());

		console.log('\nSUMMARY');
		console.log('  headless plays library tracks :', headlessPlays ? 'YES' : 'NO');
		console.log('  windows hidden while playing  :', visibleWindowCount() === '0' ? 'YES' : 'NO');
		console.log('  sign-in opens a window        :', Number(visibleCount) > 0 ? 'YES' : 'NO');
		hiddenBridge.dispose();
	} catch (error) {
		console.error('\nFAILED:', error.message);
		process.exitCode = 1;
	} finally {
		bridge.dispose();
		killEdge();
	}
})();
