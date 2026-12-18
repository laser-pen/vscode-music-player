// End-to-end test of the compiled bridge: spawn PowerShell from Node, attach to
// Edge, evaluate JS, read cookies, then confirm the attach-only path refuses to
// launch a browser.
//
// Run from WSL or Windows:  node probe/bridge-e2e.js
const path = require('node:path');

const { CdpBridge } = require(path.join(__dirname, '..', 'out', 'play', 'bridge.js'));

const STOREFRONT = 'jp';
const ORIGIN = 'https://beta.music.apple.com';

function makeBridge(port) {
	return new CdpBridge(path.join(__dirname, '..', 'bridge', 'cdp-bridge.ps1'), {
		port,
		startUrl: `${ORIGIN}/${STOREFRONT}/library/songs`,
	});
}

(async () => {
	const port = 9265;
	const bridge = makeBridge(port);
	try {
		console.log('1. probe before any window exists (must be false, must not launch)');
		const first = await bridge.probe();
		console.log('   probe ->', first);
		if (first) {
			throw new Error('probe launched a browser or found a stale one');
		}

		console.log('2. evaluate without a window (must fail, must not launch)');
		let refused = false;
		try {
			await bridge.evaluate('1+1');
		} catch (error) {
			refused = true;
			console.log('   refused ->', error.message);
		}
		if (!refused) {
			throw new Error('evaluate should not succeed with no window');
		}

		console.log('3. attach (this launches Edge)');
		const started = Date.now();
		await bridge.attach();
		console.log(`   attached in ${Date.now() - started}ms`);

		console.log('4. evaluate in the page');
		const href = await bridge.evaluate('location.href');
		console.log('   href  ->', href);

		console.log('5. wait for MusicKit to load (what ensureReady polls for)');
		const waitStart = Date.now();
		let mkType = 'undefined';
		for (let i = 0; i < 40; i++) {
			mkType = await bridge.evaluate('typeof window.MusicKit');
			if (mkType === 'object') {
				break;
			}
			await new Promise((r) => setTimeout(r, 500));
		}
		console.log(`   typeof MusicKit -> ${mkType} (after ${Date.now() - waitStart}ms)`);
		if (mkType !== 'object') {
			console.log('   NOTE: page loaded but MusicKit never appeared');
		} else {
			const auth = await bridge.evaluate(
				'(function(){try{var m=window.MusicKit.getInstance();return JSON.stringify({auth:m.isAuthorized,storefront:m.storefrontId})}catch(e){return "err:"+e.message}})()',
			);
			console.log('   auth ->', auth);
		}

		console.log('6. cookies through CDP (this is how the user token is read)');
		const cookies = await bridge.send('Network.getCookies', { urls: ['https://music.apple.com'] });
		const names = (cookies.cookies ?? []).map((c) => c.name);
		console.log('   cookie count ->', names.length);
		console.log('   has media-user-token ->', names.includes('media-user-token'));

		console.log('7. JSON escaping survives the round trip');
		const tricky = await bridge.evaluate(
			'JSON.stringify({quote:"a\\"b", newline:"a\\nb", cjk:"日本語", back:"a\\\\b"})',
		);
		const parsed = JSON.parse(tricky);
		console.log('   parsed ->', JSON.stringify(parsed));
		if (parsed.quote !== 'a"b' || parsed.cjk !== '日本語') {
			throw new Error('JSON round trip corrupted the payload');
		}

		console.log('8. error propagation from the page');
		try {
			await bridge.evaluate('throw new Error("boom")');
			console.log('   PROBLEM: expected the page error to surface');
		} catch (error) {
			console.log('   surfaced ->', error.message.slice(0, 80));
		}

		console.log('\nALL CHECKS PASSED');
	} catch (error) {
		console.error('\nFAILED:', error.message);
		process.exitCode = 1;
	} finally {
		bridge.dispose();
	}
})();
