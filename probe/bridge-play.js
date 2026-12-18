// Playback through the bridge: this is the full path the extension uses.
//   WSL/Windows Node -> PowerShell bridge -> Edge CDP -> MusicKit -> audio
//
// Run from WSL or Windows:  node probe/bridge-play.js
const path = require('node:path');
const https = require('node:https');

const { CdpBridge } = require(path.join(__dirname, '..', 'out', 'play', 'bridge.js'));

const ORIGIN_NAME = 'https://music.apple.com';
const UA =
	'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';

// Node's https.get does not follow redirects, and music.apple.com answers with a
// 302 to the IP-resolved storefront, so follow them manually.
function fetchText(url, headers, redirects = 5) {
	return new Promise((resolve, reject) => {
		const request = https.get(url, { headers }, (response) => {
			const status = response.statusCode ?? 0;
			const location = response.headers.location;
			if (status >= 300 && status < 400 && location && redirects > 0) {
				response.resume();
				const next = location.startsWith('http')
					? location
					: new URL(location, url).toString();
				resolve(fetchText(next, headers, redirects - 1));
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

/** Same scrape the extension does: pull a developer token out of the web bundle. */
async function developerToken() {
	const html = await fetchText('https://music.apple.com/jp', { 'User-Agent': UA });
	const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
	for (const src of scripts) {
		const url = src.startsWith('http') ? src : 'https://music.apple.com' + src;
		let body;
		try {
			body = await fetchText(url, { 'User-Agent': UA });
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
				// not a token we can use
			}
		}
	}
	throw new Error('could not scrape a developer token');
}

const STATE = `(function () {
	const mk = window.MusicKit.getInstance();
	const item = mk.nowPlayingItem;
	return JSON.stringify({
		auth: mk.isAuthorized,
		state: mk.playbackState,
		playing: mk.isPlaying,
		time: Math.round((mk.currentPlaybackTime || 0) * 10) / 10,
		duration: Math.round(mk.currentPlaybackDuration || 0),
		index: mk.nowPlayingItemIndex,
		queue: mk.queue ? mk.queue.length : 0,
		title: item && item.attributes ? item.attributes.name : null,
		artist: item && item.attributes ? item.attributes.artistName : null,
	});
})()`;

(async () => {
	const bridge = new CdpBridge(path.join(__dirname, '..', 'bridge', 'cdp-bridge.ps1'), {
		port: 9266,
		startUrl: 'https://beta.music.apple.com/jp/library/songs',
	});
	try {
		console.log('1. attach');
		await bridge.attach();
		console.log('   ok');

		console.log('2. read the session cookie through CDP');
		const cookieReply = await bridge.send('Network.getCookies', { urls: [ORIGIN_NAME] });
		const userToken = (cookieReply.cookies ?? []).find((c) => c.name === 'media-user-token');
		if (!userToken) {
			throw new Error('no media-user-token: sign in first');
		}
		console.log('   media-user-token present');

		console.log('3. fetch three library songs from the REST API');
		const dev = await developerToken();
		const body = JSON.parse(
			await fetchText('https://api.music.apple.com/v1/me/library/songs?limit=3', {
				Authorization: `Bearer ${dev}`,
				'Music-User-Token': userToken.value,
				Origin: 'https://music.apple.com',
				'User-Agent': UA,
			}),
		);
		const tracks = body.data.map((row) => ({ id: row.id, title: row.attributes.name }));
		console.log('   ids ->', tracks.map((t) => t.title).join(' | '));

		console.log('4. setQueue + play through MusicKit');
		await bridge.evaluate(
			`(async () => {
				const mk = window.MusicKit.getInstance();
				await mk.setQueue({ songs: ${JSON.stringify(tracks.map((t) => t.id))} });
				await mk.play();
			})()`,
		);

		console.log('5. poll playback state (this is what the UI shows)');
		let last = null;
		for (let i = 0; i < 16; i++) {
			await new Promise((r) => setTimeout(r, 1500));
			last = JSON.parse(await bridge.evaluate(STATE));
			console.log(
				`   t+${((i + 1) * 1.5).toFixed(1)}s  playing=${last.playing} ` +
					`time=${last.time} dur=${last.duration} idx=${last.index}/${last.queue}`,
			);
			if (last.time > 5) {
				break;
			}
		}

		console.log('\n   now playing ->', `${last.title} / ${last.artist}`);
		if (!last.playing || last.time <= 0) {
			throw new Error('playback did not advance');
		}
		if (last.duration < 60) {
			throw new Error(`duration ${last.duration}s looks like a preview, not a licensed track`);
		}

		console.log('\n6. next track through the queue');
		const before = last.index;
		await bridge.evaluate('window.MusicKit.getInstance().changeToMediaAtIndex(1)');
		await new Promise((r) => setTimeout(r, 4000));
		const after = JSON.parse(await bridge.evaluate(STATE));
		console.log(`   index ${before} -> ${after.index}, now ${after.title}`);
		if (after.index !== 1) {
			throw new Error('queue navigation failed');
		}

		console.log('\n7. pause and seek');
		await bridge.evaluate('window.MusicKit.getInstance().pause()');
		await new Promise((r) => setTimeout(r, 900));
		const paused = JSON.parse(await bridge.evaluate(STATE));
		console.log('   paused ->', paused.playing === false);
		await bridge.evaluate('window.MusicKit.getInstance().seekToTime(60)');
		await new Promise((r) => setTimeout(r, 1200));
		const sought = JSON.parse(await bridge.evaluate(STATE));
		console.log('   seek to 60s -> time', sought.time);

		console.log('\nFULL PLAYBACK PATH WORKS');
	} catch (error) {
		console.error('\nFAILED:', error.message);
		process.exitCode = 1;
	} finally {
		bridge.dispose();
	}
})();
