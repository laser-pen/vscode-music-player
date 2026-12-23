import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { WindowsMusicBackend } = require('../out/play/windows-music-backend.js');
const { WindowsMusicBridge } = require('../out/play/windows-music-bridge.js');
const childProcess = require('node:child_process');

const rawState = (overrides = {}) => ({
	running: true,
	session: true,
	status: 'Playing',
	title: 'Song A',
	artist: 'Artist A',
	album: 'Album A',
	positionMs: 1000,
	durationMs: 200000,
	volume: 0.5,
	muted: false,
	audioBadge: '',
	...overrides,
});

const track = (n, overrides = {}) => ({
	id: `i.t${n}`,
	catalogId: `cat${n}`,
	title: `Song ${n}`,
	artist: `Artist ${n}`,
	album: `Album ${n}`,
	durationMs: 200000,
	trackNumber: n,
	...overrides,
});

class FakeBridge {
	constructor() {
		this.calls = [];
		this.handlers = new Map();
		this.eventHandlers = new Set();
		this.opCounts = new Map();
		this.started = 0;
		this.disposed = 0;
	}

	onEvent(handler) {
		this.eventHandlers.add(handler);
		return () => this.eventHandlers.delete(handler);
	}

	emit(event, value) {
		for (const handler of [...this.eventHandlers]) {
			handler(event, value);
		}
	}

	ensureStarted() {
		this.started += 1;
		return Promise.resolve();
	}

	dispose() {
		this.disposed += 1;
		this.eventHandlers.clear();
	}

	replace(op, handler) {
		this.handlers.set(op, handler);
		return this;
	}

	ops(op) {
		return this.calls.filter((call) => call.op === op);
	}

	async call(op, params = {}, timeoutMs) {
		const record = { op, params, timeoutMs };
		this.calls.push(record);
		const handler = this.handlers.get(op);
		if (!handler) {
			throw new Error(`unexpected bridge op: ${op}`);
		}
		const count = (this.opCounts.get(op) ?? 0) + 1;
		this.opCounts.set(op, count);
		return await handler(params, count, record);
	}
}

function createHarness(options = {}) {
	const bridge = new FakeBridge();
	bridge.replace('state', () => rawState());
	bridge.replace('play', () => rawState({ status: 'Playing' }));
	bridge.replace('pause', () => rawState({ status: 'Paused' }));
	bridge.replace('next', () => rawState({ title: 'Next Song', status: 'Playing' }));
	bridge.replace('previous', () => rawState({ title: 'Prev Song', status: 'Paused' }));
	bridge.replace('seek', (params) =>
		rawState({ status: 'Playing', positionMs: Math.round((params.seconds ?? 0) * 1000) }),
	);
	bridge.replace('volume', (params) => ({
		volume: params.level,
		muted: params.level <= 0.001,
		applied: true,
	}));
	bridge.replace('hide', () => true);
	bridge.replace('playTrack', () => rawState({ ok: true, title: 'Track' }));

	let webAttached = Boolean(options.webBridgeAttached);
	const webBridge = {
		get isAttached() {
			return webAttached;
		},
		set isAttached(value) {
			webAttached = value;
		},
		attach: async () => undefined,
	};
	const tokens = {
		hasCachedUserToken: async () => true,
		getUserToken: async () => 'token',
	};
	const authDelegate = {
		dispose() {},
		hideWindow: async () => {
			authDelegate.hideWindowCalls += 1;
		},
		hideWindowCalls: 0,
		authState: async () => ({ authorized: true, running: true }),
		attachHidden: async () => ({ authorized: true, running: true }),
	};
	const backend = new WindowsMusicBackend({
		storefront: 'jp',
		bridge,
		tokens,
		webBridge,
		authDelegate,
		...(options.resolveCatalogIds ? { resolveCatalogIds: options.resolveCatalogIds } : {}),
		...(options.resolveArtwork ? { resolveArtwork: options.resolveArtwork } : {}),
	});
	const pushes = [];
	backend.onStatePush((state, meta) => pushes.push({ state, meta }));
	return { backend, bridge, authDelegate, pushes };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function settle(n = 3) {
	for (let i = 0; i < n; i += 1) {
		await tick();
	}
}

async function waitFor(predicate, label, timeoutMs = 1500) {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (predicate()) {
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

async function primeManaged(h, tracks, currentIndex, repeat = 'off', positionMs = 20000) {
	h.backend.syncQueueContext(tracks, currentIndex, repeat);
	const active = tracks[currentIndex];
	h.bridge.emit(
		'state',
		rawState({
			status: 'Playing',
			title: active.title,
			artist: active.artist,
			album: active.album,
			positionMs,
			durationMs: active.durationMs,
			volume: 0.5,
		}),
	);
	await waitFor(() => h.pushes.length >= 1, 'primed state push');
	h.pushes.length = 0;
}

describe('WindowsMusicBackend', () => {
	it('play() pushes the Playing state returned by the bridge', async () => {
		const h = createHarness();
		await h.backend.play();

		assert.equal(h.bridge.ops('play').length, 1);
		assert.equal(h.bridge.ops('play')[0].timeoutMs, 8000);
		assert.equal(h.pushes.length, 1);
		assert.equal(h.pushes[0].state.title, 'Song A');
		assert.equal(h.pushes[0].state.paused, false);
		assert.equal(h.pushes[0].meta.stateCode, 2);
	});

	it('play() falls back to playTrack when the bridge reports no active session', async () => {
		const h = createHarness();
		const t1 = track(1);
		const t2 = track(2);
		h.bridge.replace('play', () =>
			rawState({ running: false, session: false, status: '', title: '', artist: '', album: '' }),
		);
		h.bridge.replace('playTrack', () =>
			rawState({ ok: true, title: t1.title, status: 'Playing', positionMs: 0 }),
		);
		h.backend.syncQueueContext([t1, t2], 0, 'off');

		await h.backend.play();

		assert.equal(h.bridge.ops('play').length, 1);
		assert.equal(h.bridge.ops('playTrack').length, 1);
		assert.deepEqual(h.bridge.ops('playTrack')[0].params, {
			catalogId: 'cat1',
			title: 'Song 1',
			artist: 'Artist 1',
			album: 'Album 1',
			albumCatalogId: '',
			trackNumber: 1,
			storefront: 'jp',
		});
		assert.equal(h.pushes.at(-1).state.title, 'Song 1');
		assert.equal(h.pushes.at(-1).meta.stateCode, 2);
	});

	it('play() falls back to playTrack when the bridge returns false', async () => {
		const h = createHarness();
		const t1 = track(1);
		h.bridge.replace('play', () => false);
		h.bridge.replace('playTrack', () =>
			rawState({ ok: true, title: t1.title, status: 'Playing', positionMs: 0 }),
		);
		h.backend.syncQueueContext([t1], 0, 'off');

		await h.backend.play();

		assert.equal(h.bridge.ops('playTrack').length, 1);
		assert.equal(h.bridge.ops('playTrack')[0].params.catalogId, 'cat1');
	});

	it('pause() pushes the Paused state returned by the bridge', async () => {
		const h = createHarness();
		await h.backend.play();
		h.pushes.length = 0;
		h.bridge.replace('pause', () =>
			rawState({ status: 'Paused', title: 'Song A', positionMs: 1200 }),
		);

		await h.backend.pause();

		assert.equal(h.bridge.ops('pause').length, 1);
		assert.equal(h.bridge.ops('pause')[0].timeoutMs, 8000);
		assert.equal(h.pushes.length, 1);
		assert.equal(h.pushes[0].state.paused, true);
		assert.equal(h.pushes[0].state.positionMs, 1200);
		assert.equal(h.pushes[0].meta.stateCode, 3);
	});

	it('pause() publishes a synthetic paused state when the bridge replies with a bare boolean', async () => {
		const h = createHarness();
		await h.backend.play();
		h.pushes.length = 0;
		h.bridge.replace('pause', () => true);

		await h.backend.pause();

		assert.equal(h.pushes.length, 1);
		assert.equal(h.pushes[0].state.paused, true);
		assert.equal(h.pushes[0].state.title, 'Song A');
		assert.equal(h.pushes[0].meta.stateCode, 3);
	});

	it('next() and previous() issue direct transport calls when the queue is empty', async () => {
		const h = createHarness();

		await h.backend.next();
		await h.backend.previous();

		assert.deepEqual(
			h.bridge.calls.map((call) => call.op),
			['next', 'previous'],
		);
		assert.deepEqual(h.bridge.ops('next')[0].params, {});
		assert.deepEqual(h.bridge.ops('previous')[0].params, {});
		assert.equal(h.pushes[0].state.title, 'Next Song');
		assert.equal(h.pushes[0].state.paused, false);
		assert.equal(h.pushes[0].meta.stateCode, 2);
		assert.equal(h.pushes[1].state.title, 'Prev Song');
		assert.equal(h.pushes[1].state.paused, true);
		assert.equal(h.pushes[1].meta.stateCode, 3);
	});

	it('seek(ms) converts to seconds, publishes the new position immediately, and syncs the response', async () => {
		const h = createHarness();
		await h.backend.play();
		h.pushes.length = 0;

		let releaseSeek;
		h.bridge.replace(
			'seek',
			(params) =>
				new Promise((resolve) => {
					releaseSeek = () =>
						resolve(
							rawState({
								status: 'Playing',
								title: 'Song A',
								positionMs: Math.round(params.seconds * 1000),
								durationMs: 200000,
							}),
						);
				}),
		);

		const pending = h.backend.seek(2500);
		assert.equal(h.bridge.ops('seek').length, 1);
		assert.deepEqual(h.bridge.ops('seek')[0].params, { seconds: 2.5 });
		assert.equal(h.bridge.ops('seek')[0].timeoutMs, 6000);
		assert.equal(h.pushes.length, 1);
		assert.equal(h.pushes[0].state.positionMs, 2500);
		assert.equal(h.pushes[0].meta.stateCode, 2);

		releaseSeek();
		await pending;
		assert.equal(h.pushes.length, 2);
		assert.equal(h.pushes[1].state.positionMs, 2500);
	});

	it('setVolume() clamps to [0,1] and maps muted responses to volume 0', async () => {
		const h = createHarness();
		await h.backend.play();
		h.pushes.length = 0;

		await h.backend.setVolume(1.7);
		assert.deepEqual(h.bridge.ops('volume').at(-1).params, { level: 1 });
		assert.equal(h.pushes.at(-1).state.volume, 1);

		await h.backend.setVolume(-0.4);
		assert.deepEqual(h.bridge.ops('volume').at(-1).params, { level: 0 });
		assert.equal(h.pushes.at(-1).state.volume, 0);

		h.bridge.replace('volume', () => ({ volume: 0.6, muted: true, applied: true }));
		await h.backend.setVolume(0.6);
		assert.deepEqual(h.bridge.ops('volume').at(-1).params, { level: 0.6 });
		assert.equal(h.pushes.at(-1).state.volume, 0);
	});

	it('setVolume() coalesces rapid slider drags so only the latest value executes without backlog', async () => {
		const h = createHarness();
		await h.backend.play();
		h.pushes.length = 0;

		const resolvers = [];
		h.bridge.replace('volume', (params, callNumber) => {
			if (callNumber === 1) {
				return new Promise((resolve) => resolvers.push(resolve));
			}
			return Promise.resolve({ volume: params.level, muted: false, applied: true });
		});

		const first = h.backend.setVolume(0.2);
		const second = h.backend.setVolume(0.4);
		const third = h.backend.setVolume(0.8);

		assert.equal(h.bridge.ops('volume').length, 1);
		assert.deepEqual(h.bridge.ops('volume')[0].params, { level: 0.2 });

		resolvers[0]({ volume: 0.2, muted: false, applied: true });
		await Promise.all([first, second, third]);

		assert.deepEqual(
			h.bridge.ops('volume').map((call) => call.params.level),
			[0.2, 0.8],
		);
		assert.equal(h.pushes.at(-1).state.volume, 0.8);
	});

	it('hideWindow() invokes the bridge hide operation and delegates web hide when attached', async () => {
		const h = createHarness({ webBridgeAttached: true });

		await h.backend.hideWindow();

		assert.equal(h.authDelegate.hideWindowCalls, 1);
		assert.equal(h.bridge.ops('hide').length, 1);
		assert.deepEqual(h.bridge.ops('hide')[0].params, {});
		assert.equal(h.bridge.ops('hide')[0].timeoutMs, 4000);
	});

	it('repeat one completion restarts the active track via seek(0) + play() when still on it', async () => {
		const h = createHarness();
		const t1 = track(1);
		h.bridge.replace('playTrack', () =>
			rawState({ ok: true, title: t1.title, status: 'Playing', positionMs: 200, durationMs: 200000 }),
		);
		await h.backend.setQueue([t1]);
		await h.backend.setRepeatMode('one');
		h.pushes.length = 0;

		h.bridge.replace('seek', () =>
			rawState({ status: 'Playing', title: t1.title, positionMs: 0, durationMs: 200000 }),
		);
		h.bridge.replace('play', () =>
			rawState({ status: 'Playing', title: t1.title, positionMs: 0, durationMs: 200000 }),
		);
		h.bridge.replace('state', () =>
			rawState({
				status: 'Paused',
				title: t1.title,
				positionMs: 198000,
				durationMs: 200000,
			}),
		);

		const snap = await h.backend.snapshot();
		assert.deepEqual(snap, { state: undefined, stateCode: 1 });

		await waitFor(() => h.bridge.ops('play').length === 1, 'repeat-one restart play call');
		await waitFor(
			() => h.pushes.some((entry) => entry.state?.paused === false),
			'repeat-one restart push',
		);

		assert.equal(h.bridge.ops('playTrack').length, 1);
		assert.equal(h.bridge.ops('seek').length, 1);
		assert.deepEqual(h.bridge.ops('seek')[0].params, { seconds: 0 });
		const last = h.pushes.at(-1);
		assert.equal(last.state.title, 'Song 1');
		assert.equal(last.state.paused, false);
		assert.equal(last.state.positionMs, 0);
		assert.equal(last.meta.stateCode, 2);
	});

	it('repeat one completion falls back to playTrack when the client already advanced', async () => {
		const h = createHarness();
		const t1 = track(1);
		const t2 = track(2);
		await primeManaged(h, [t1, t2], 0, 'one');

		h.bridge.replace('playTrack', () =>
			rawState({ ok: true, title: t1.title, status: 'Playing', positionMs: 0, durationMs: 200000 }),
		);
		h.bridge.replace('state', () =>
			rawState({ status: 'Playing', title: t2.title, positionMs: 5000, durationMs: 200000 }),
		);

		const snap = await h.backend.snapshot();
		assert.deepEqual(snap, { state: undefined, stateCode: 1 });

		await waitFor(() => h.bridge.ops('playTrack').length === 1, 'repeat-one fallback playTrack');
		const playCall = h.bridge.ops('playTrack')[0];
		assert.equal(playCall.params.catalogId, 'cat1');
		assert.equal(playCall.params.title, 'Song 1');
		assert.equal(playCall.timeoutMs, 45000);
		await waitFor(
			() => h.pushes.some((entry) => entry.state?.title === 'Song 1'),
			'repeat-one fallback publish',
		);
	});

	it('completion returns stateCode 10 when more queue items exist (repeat off and repeat all)', async () => {
		const off = createHarness();
		const offTracks = [track(1), track(2)];
		await primeManaged(off, offTracks, 0, 'off');
		off.bridge.replace('state', () =>
			rawState({ status: 'Playing', title: 'Song 2', positionMs: 1000, durationMs: 200000 }),
		);
		assert.deepEqual(await off.backend.snapshot(), { state: undefined, stateCode: 10 });
		assert.equal(off.bridge.ops('pause').length, 0);

		const all = createHarness();
		const allTracks = [track(1)];
		await primeManaged(all, allTracks, 0, 'all');
		all.bridge.replace('state', () =>
			rawState({ status: 'Playing', title: 'Next Album Song', positionMs: 1000, durationMs: 200000 }),
		);
		assert.deepEqual(await all.backend.snapshot(), { state: undefined, stateCode: 10 });
		assert.equal(all.bridge.ops('pause').length, 0);
	});

	it('completion at the end of the queue pauses cleanly when repeat is off', async () => {
		const h = createHarness();
		const t1 = track(1);
		await primeManaged(h, [t1], 0, 'off');
		h.bridge.replace('state', () =>
			rawState({ status: 'Playing', title: 'Next Album Song', positionMs: 1000, durationMs: 200000 }),
		);
		h.bridge.replace('pause', () => true);

		const snap = await h.backend.snapshot();
		assert.deepEqual(snap, { state: undefined, stateCode: 3 });
		assert.equal(h.bridge.ops('pause').length, 1);
		const last = h.pushes.at(-1);
		assert.equal(last.state.paused, true);
		assert.equal(last.meta.stateCode, 3);
	});

	it('early track mismatch does not trigger false auto-skip completion cascade', async () => {
		const h = createHarness();
		const t1 = track(1);
		const t2 = track(2);
		await primeManaged(h, [t1, t2], 0, 'off', 1000);
		h.bridge.replace('state', () =>
			rawState({ status: 'Playing', title: 'Unrelated Song', positionMs: 1000, durationMs: 200000 }),
		);
		const snap = await h.backend.snapshot();
		assert.notEqual(snap.stateCode, 10, 'must not trigger completion skip on early mismatch');
		assert.equal(snap.state?.title, 'Unrelated Song');
	});

	it('bridge state events push NowPlaying updates with audio quality mapped from audioBadge', async () => {
		const cases = [
			{
				badge: 'Lossless',
				expected: {
					codec: 'ALAC',
					sampleRateHz: 48000,
					bitDepth: 24,
					streamTier: 'lossless',
					catalogTraits: ['lossless'],
					catalogTier: 'lossless',
					webCapped: false,
				},
			},
			{
				badge: 'Hi-Res Lossless',
				expected: {
					codec: 'ALAC',
					sampleRateHz: 96000,
					bitDepth: 24,
					streamTier: 'hi-res-lossless',
					catalogTraits: ['hi-res-lossless'],
					catalogTier: 'hi-res-lossless',
					webCapped: false,
				},
			},
			{
				badge: 'Dolby Atmos',
				expected: {
					codec: 'ALAC',
					streamTier: 'lossy',
					catalogTraits: ['atmos'],
					catalogTier: 'atmos',
					webCapped: false,
				},
			},
		];

		for (const testCase of cases) {
			const h = createHarness();
			h.bridge.emit(
				'state',
				rawState({
					status: 'Playing',
					title: `Track ${testCase.badge}`,
					audioBadge: testCase.badge,
					volume: 0.5,
				}),
			);
			await waitFor(() => h.pushes.length === 1, `state push for ${testCase.badge}`);
			assert.equal(h.pushes[0].state.trackId, `win:Track ${testCase.badge}`);
			assert.deepEqual(h.pushes[0].state.audioQuality, testCase.expected);
			assert.equal(h.pushes[0].meta.stateCode, 2);
		}

		const h = createHarness();
		const muted = rawState({
			status: 'Playing',
			title: 'Muted Song',
			audioBadge: 'Spatial Audio',
			volume: 0.5,
			muted: true,
		});
		h.bridge.emit('state', muted);
		await waitFor(() => h.pushes.length === 1, 'muted state push');
		assert.equal(h.pushes[0].state.volume, 0);
		assert.equal(h.pushes[0].state.audioQuality, undefined);

		h.bridge.emit('state', muted);
		await settle();
		assert.equal(h.pushes.length, 1, 'duplicate state signatures should be deduplicated');
	});

	it('playTrackAt supersedes earlier navigation when the user clicks tracks rapidly', async () => {
		const h = createHarness();
		const t1 = track(1);
		const t2 = track(2);
		const pending = [];
		h.bridge.replace('playTrack', (params) =>
			new Promise((resolve) => {
				pending.push({ params, resolve });
			}),
		);

		const first = h.backend.jump(0, [t1, t2]);
		await settle(2);
		assert.equal(h.bridge.ops('playTrack').length, 1);
		assert.equal(h.bridge.ops('playTrack')[0].params.catalogId, 'cat1');

		const second = h.backend.jump(1);
		await settle(2);
		assert.equal(h.bridge.ops('playTrack').length, 2);
		assert.equal(h.bridge.ops('playTrack')[1].params.catalogId, 'cat2');

		pending[1].resolve(
			rawState({ ok: true, title: t2.title, status: 'Playing', positionMs: 0, durationMs: t2.durationMs }),
		);
		await second;
		await waitFor(() => h.pushes.length === 1, 'superseding track publish');
		assert.equal(h.pushes[0].state.title, 'Song 2');
		assert.equal(h.pushes[0].state.index, 1);

		pending[0].resolve(
			rawState({ ok: true, title: t1.title, status: 'Playing', positionMs: 0, durationMs: t1.durationMs }),
		);
		await first;
		await settle();

		assert.equal(h.pushes.length, 1);
		assert.equal(h.pushes[0].state.title, 'Song 2');
		assert.equal(h.pushes[0].meta.stateCode, 2);
	});

	it('playTrackAt ignores a stale catalog resolution after rapid clicks', async () => {
		const resolvers = {};
		const h = createHarness({
			resolveCatalogIds: (ids) =>
				new Promise((resolve) => {
					resolvers[ids[0]] = resolve;
				}),
		});
		h.bridge.replace('playTrack', (params) =>
			rawState({ ok: true, title: params.title, status: 'Playing', positionMs: 0, durationMs: 200000 }),
		);
		const t1 = track(1, { catalogId: undefined });
		const t2 = track(2, { catalogId: undefined });

		const first = h.backend.jump(0, [t1, t2]);
		await settle();
		const second = h.backend.jump(1);
		await settle();
		assert.equal(h.bridge.ops('playTrack').length, 0);

		resolvers['i.t2']({ 'i.t2': 'cat2' });
		await second;
		await waitFor(() => h.bridge.ops('playTrack').length === 1, 'second track playTrack call');

		resolvers['i.t1']({ 'i.t1': 'cat1' });
		await first;
		await settle();

		assert.equal(h.bridge.ops('playTrack').length, 1);
		assert.equal(h.bridge.ops('playTrack')[0].params.catalogId, 'cat2');
		assert.equal(h.pushes.length, 1);
		assert.equal(h.pushes[0].state.title, 'Song 2');
	});

	it('syncClientQueue() fetches the bridge queue and emits current plus upcoming tracks for client queues', async () => {
		const h = createHarness();
		h.bridge.replace('queue', () => ({
			items: [
				{ title: 'Song 2', artist: 'Artist 2', album: 'Album 2', durationMs: 210000 },
				{ title: 'Song 3', artist: 'Artist 3', album: 'Album 3', durationMs: 220000 },
			],
		}));
		const syncs = [];
		h.backend.onQueueSync((tracks, currentIndex) => syncs.push({ tracks, currentIndex }));

		await h.backend.syncClientQueue(
			rawState({ title: 'Song A', artist: 'Artist A', album: 'Album A', durationMs: 200000 }),
		);

		assert.equal(h.bridge.ops('queue').length, 1);
		assert.deepEqual(h.bridge.ops('queue')[0].params, {});
		assert.equal(syncs.length, 1);
		assert.equal(syncs[0].currentIndex, 0);
		assert.deepEqual(
			syncs[0].tracks.map((entry) => entry.title),
			['Song A', 'Song 2', 'Song 3'],
		);
		assert.equal(syncs[0].tracks[0].id, 'win:Song A');
		assert.deepEqual(
			syncs[0].tracks.slice(1).map((entry) => entry.id),
			['winq:0:song 2', 'winq:1:song 3'],
		);
	});

	it('jump(currentIndex + 1) fast-skips via SMTC next when the target matches the client upcoming track', async () => {
		const h = createHarness();
		h.bridge.replace('queue', () => ({
			items: [{ title: 'Song 2', artist: 'Artist 2', album: 'Album 2', durationMs: 200000 }],
		}));
		h.bridge.replace('next', () =>
			rawState({ title: 'Song 2', artist: 'Artist 2', album: 'Album 2', status: 'Playing', positionMs: 0 }),
		);
		await h.backend.syncClientQueue(
			rawState({ title: 'Song A', artist: 'Artist A', album: 'Album A', durationMs: 200000 }),
		);

		await h.backend.jump(1);

		assert.equal(h.bridge.ops('next').length, 1);
		assert.equal(h.bridge.ops('playTrack').length, 0);
		await waitFor(
			() => h.pushes.some((entry) => entry.state?.title === 'Song 2'),
			'fast SMTC skip publish',
		);
		assert.equal(h.pushes.at(-1).state.loading, false);
	});

	it('jump() falls back to playTrack when SMTC next lands on a non-matching track', async () => {
		const h = createHarness();
		const t1 = track(1);
		const t2 = track(2);
		h.backend.syncQueueContext([t1, t2], 0, 'off');
		h.bridge.replace('queue', () => ({
			items: [{ title: t2.title, artist: t2.artist, album: t2.album, durationMs: t2.durationMs }],
		}));
		await h.backend.syncClientQueue(rawState({ title: t1.title, artist: t1.artist, album: t1.album }));
		h.bridge.replace('next', () =>
			rawState({ title: 'Wrong Song', artist: 'Someone', status: 'Playing', positionMs: 0 }),
		);
		h.bridge.replace('playTrack', (params) =>
			rawState({ ok: true, title: params.title, status: 'Playing', positionMs: 0, durationMs: 200000 }),
		);

		await h.backend.jump(1);

		assert.equal(h.bridge.ops('next').length, 1);
		assert.equal(h.bridge.ops('playTrack').length, 1);
		assert.equal(h.bridge.ops('playTrack')[0].params.catalogId, 'cat2');
	});

	it('jump() falls back to playTrack when the target does not match the client queue', async () => {
		const h = createHarness();
		const t1 = track(1);
		const t2 = track(2);
		h.backend.syncQueueContext([t1, t2], 0, 'off');
		h.bridge.replace('playTrack', (params) =>
			rawState({ ok: true, title: params.title, status: 'Playing', positionMs: 0, durationMs: 200000 }),
		);

		await h.backend.jump(1);

		assert.equal(h.bridge.ops('next').length, 0);
		assert.equal(h.bridge.ops('playTrack').length, 1);
		assert.equal(h.bridge.ops('playTrack')[0].params.catalogId, 'cat2');
	});

	it('NowPlaying states produced by the backend always report loading: false', async () => {
		const h = createHarness();
		h.bridge.replace('queue', () => ({ items: [] }));

		h.bridge.emit('state', rawState({ title: 'Loaded Song', status: 'Playing' }));
		await waitFor(() => h.pushes.length >= 1, 'state push');
		assert.equal(h.pushes.at(-1).state.loading, false);

		const snap = await h.backend.snapshot();
		assert.ok(snap.state);
		assert.equal(snap.state.loading, false);

		h.pushes.length = 0;
		await h.backend.play();
		assert.equal(h.pushes.at(-1).state.loading, false);
	});

	it('keeps an unmanaged SMTC track stable across polls instead of reverting to the active queue item', async () => {
		const h = createHarness();
		const tracks = [track(1), track(2), track(3)];
		await primeManaged(h, tracks, 1, 'off');
		h.bridge.replace('state', () =>
			rawState({
				status: 'Playing',
				title: '風衣',
				artist: 'Unmanaged Artist',
				album: 'Unmanaged Album',
				positionMs: 42000,
				durationMs: 240000,
			}),
		);

		const first = await h.backend.snapshot();
		const second = await h.backend.snapshot();

		for (const snap of [first, second]) {
			assert.ok(snap.state, 'unmanaged track should be reported');
			assert.equal(snap.state.title, '風衣');
			assert.equal(snap.state.trackId, 'win:風衣');
			assert.equal(snap.state.index, -1);
			assert.equal(snap.stateCode, 2);
		}
	});

	it('syncQueueContext() does not fabricate activeTrackId onto an unrelated SMTC track', async () => {
		const h = createHarness();
		const tracks = [track(1), track(2), track(3)];
		await primeManaged(h, tracks, 1, 'off');
		h.bridge.replace('state', () =>
			rawState({
				status: 'Playing',
				title: '風衣',
				artist: 'Unmanaged Artist',
				album: 'Unmanaged Album',
				positionMs: 42000,
				durationMs: 240000,
			}),
		);
		const observed = await h.backend.snapshot();
		assert.equal(observed.state?.title, '風衣');
		assert.equal(observed.state?.index, -1);

		h.backend.syncQueueContext(tracks, 1, 'off');
		const after = await h.backend.snapshot();

		assert.ok(after.state);
		assert.equal(after.state.title, '風衣');
		assert.equal(after.state.trackId, 'win:風衣');
		assert.equal(after.state.index, -1);
	});

	it('ignores transient client loading titles without wiping managed playback or triggering completion', async () => {
		const h = createHarness();
		const tracks = [track(1), track(2)];
		await primeManaged(h, tracks, 0, 'off');

		for (const title of ['正在载入…', '正在连接…', 'Loading…']) {
			h.bridge.replace('state', () =>
				rawState({ status: 'Playing', title, positionMs: 0 }),
			);
			const snap = await h.backend.snapshot();
			assert.deepEqual(snap, { state: undefined, stateCode: 1 }, `transient title: ${title}`);
		}

		assert.equal(h.bridge.ops('playTrack').length, 0);
		assert.equal(h.bridge.ops('next').length, 0);
		assert.equal(h.bridge.ops('pause').length, 0);

		h.bridge.replace('state', () =>
			rawState({
				status: 'Playing',
				title: tracks[1].title,
				artist: tracks[1].artist,
				album: tracks[1].album,
				positionMs: 1000,
				durationMs: tracks[1].durationMs,
			}),
		);
		const completed = await h.backend.snapshot();
		assert.deepEqual(completed, { state: undefined, stateCode: 10 });
	});

	it('matches queued titles exactly instead of colliding on substrings', async () => {
		const tracks = [
			track(1, { title: 'Cry', artist: 'Singer', album: 'Album' }),
			track(2, { title: 'Cry For Me', artist: 'Singer', album: 'Album' }),
			track(3, { title: 'Cry Your Heart Out', artist: 'Singer', album: 'Album' }),
		];

		const longHarness = createHarness();
		longHarness.backend.syncQueueContext(tracks, 0, 'off');
		longHarness.bridge.replace('state', () =>
			rawState({ title: 'Cry For Me', artist: 'Singer', album: 'Album', positionMs: 1000 }),
		);
		const longMatch = await longHarness.backend.snapshot();
		assert.equal(longMatch.state?.title, 'Cry For Me');
		assert.equal(longMatch.state?.trackId, 'i.t2');
		assert.equal(longMatch.state?.index, 1);

		const shortHarness = createHarness();
		shortHarness.backend.syncQueueContext(tracks, 0, 'off');
		shortHarness.bridge.replace('state', () =>
			rawState({ title: 'Cry', artist: 'Singer', album: 'Album', positionMs: 1000 }),
		);
		const shortMatch = await shortHarness.backend.snapshot();
		assert.equal(shortMatch.state?.title, 'Cry');
		assert.equal(shortMatch.state?.trackId, 'i.t1');
		assert.equal(shortMatch.state?.index, 0);
	});

	it('does not let an Autoplay track in the extension queue hijack currentIndex', async () => {
		const h = createHarness();
		const tracks = Array.from({ length: 12 }, (_, index) => track(index + 1));
		await primeManaged(h, tracks, 1, 'off');

		h.bridge.replace('state', () =>
			rawState({
				status: 'Playing',
				title: 'Unmanaged Transition',
				artist: 'Someone Else',
				album: 'Other Album',
				positionMs: 42000,
				durationMs: 240000,
			}),
		);
		const cleared = await h.backend.snapshot();
		assert.equal(cleared.state?.index, -1);

		const distant = tracks[8];
		h.bridge.replace('state', () =>
			rawState({
				status: 'Playing',
				title: distant.title,
				artist: distant.artist,
				album: distant.album,
				positionMs: 30000,
				durationMs: distant.durationMs,
			}),
		);
		const first = await h.backend.snapshot();
		const second = await h.backend.snapshot();

		for (const snap of [first, second]) {
			assert.ok(snap.state);
			assert.equal(snap.state.title, distant.title);
			assert.equal(snap.state.trackId, `win:${distant.title}`);
			assert.equal(snap.state.index, -1);
		}

		h.bridge.replace('state', () =>
			rawState({
				status: 'Playing',
				title: tracks[1].title,
				artist: tracks[1].artist,
				album: tracks[1].album,
				positionMs: 30000,
				durationMs: tracks[1].durationMs,
			}),
		);
		const stillCurrent = await h.backend.snapshot();
		assert.equal(stillCurrent.state?.title, tracks[1].title);
		assert.equal(stillCurrent.state?.index, 1);
	});

	it('fast-skips multiple same-album steps via SMTC next without calling playTrack', async () => {
		const h = createHarness();
		const tracks = [1, 2, 3, 4].map((n) =>
			track(n, { album: 'Shared Album', artist: 'Shared Artist' }),
		);
		const target = tracks[3];
		await primeManaged(h, tracks, 1, 'off');
		h.bridge.replace('next', (params, count) =>
			rawState({
				title: count === 2 ? target.title : tracks[2].title,
				artist: target.artist,
				album: target.album,
				status: 'Playing',
				positionMs: 0,
				durationMs: target.durationMs,
			}),
		);

		await h.backend.jump(3);

		assert.equal(h.bridge.ops('next').length, 2);
		assert.equal(h.bridge.ops('playTrack').length, 0);
		const last = h.pushes.at(-1);
		assert.equal(last.state.title, 'Song 4');
		assert.equal(last.state.index, 3);
		assert.equal(last.meta.stateCode, 2);
	});

	it('falls back to playTrack when a same-album multi-step SMTC skip lands on the wrong track', async () => {
		const h = createHarness();
		const tracks = [1, 2, 3, 4].map((n) =>
			track(n, { album: 'Shared Album', artist: 'Shared Artist' }),
		);
		const target = tracks[3];
		await primeManaged(h, tracks, 1, 'off');
		h.bridge.replace('next', () =>
			rawState({ title: 'Wrong Song', artist: 'Wrong Artist', status: 'Playing', positionMs: 0 }),
		);
		h.bridge.replace('playTrack', (params) =>
			rawState({
				ok: true,
				title: params.title,
				album: params.album,
				status: 'Playing',
				positionMs: 0,
				durationMs: target.durationMs,
			}),
		);

		await h.backend.jump(3);

		assert.equal(h.bridge.ops('next').length, 2);
		assert.equal(h.bridge.ops('playTrack').length, 1);
		assert.equal(h.bridge.ops('playTrack')[0].params.catalogId, 'cat4');
	});

	it('does not treat a short track near its start as near-end completion', async () => {
		const h = createHarness();
		const tracks = [track(1, { durationMs: 10000 }), track(2, { durationMs: 10000 })];
		await primeManaged(h, tracks, 0, 'off', 3000);
		h.bridge.replace('state', () =>
			rawState({
				running: false,
				session: false,
				status: '',
				title: '',
				artist: '',
				album: '',
				positionMs: 0,
				durationMs: 0,
			}),
		);

		const snap = await h.backend.snapshot();
		assert.deepEqual(snap, { state: undefined, stateCode: 0 });
		assert.equal(h.bridge.ops('playTrack').length, 0);
	});

	it('playTrack requests include the target album metadata', async () => {
		const h = createHarness();
		const target = track(1, { album: 'A Custom Album' });
		h.bridge.replace('playTrack', (params) =>
			rawState({
				ok: true,
				title: params.title,
				album: params.album,
				status: 'Playing',
				positionMs: 0,
				durationMs: target.durationMs,
			}),
		);

		await h.backend.setQueue([target], 0);

		const call = h.bridge.ops('playTrack')[0];
		assert.ok(call);
		assert.equal(call.params.album, 'A Custom Album');
		assert.deepEqual(call.params, {
			catalogId: 'cat1',
			title: 'Song 1',
			artist: 'Artist 1',
			album: 'A Custom Album',
			albumCatalogId: '',
			trackNumber: 1,
			storefront: 'jp',
		});
	});

	it('emits stateCode 10 on back-to-back natural completions via bridge push events (never deduped)', async () => {
		const h = createHarness();
		const tracks = [track(1), track(2), track(3)];
		h.bridge.replace('playTrack', (params) =>
			rawState({
				ok: true,
				title: params.title,
				album: params.album,
				status: 'Playing',
				positionMs: 0,
				durationMs: 240000,
			}),
		);

		// Start Song 1, play near end, then let SMTC transition to Autoplay via push event.
		await h.backend.setQueue(tracks, 0);
		h.backend.lastCommandAt = Date.now() - 10_000;
		h.backend.lastKnownPositionMs = 236_000;
		h.backend.lastKnownDurationMs = 240_000;
		h.bridge.emit('state', rawState({ title: 'Autoplay A', status: 'Playing', positionMs: 500 }));
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(h.pushes.at(-1)?.meta?.stateCode, 10);

		// Advance to Song 2 (no intermediate bridge push events), play near end, then finish again via push event.
		await h.backend.setQueue(tracks, 1);
		h.backend.lastCommandAt = Date.now() - 10_000;
		h.backend.lastKnownPositionMs = 236_000;
		h.backend.lastKnownDurationMs = 240_000;
		const pushCountBefore = h.pushes.length;
		h.bridge.emit('state', rawState({ title: 'Autoplay B', status: 'Playing', positionMs: 500 }));
		await new Promise((r) => setTimeout(r, 20));

		assert.ok(h.pushes.length > pushCountBefore, 'second natural completion push must not be deduped');
		assert.equal(h.pushes.at(-1)?.meta?.stateCode, 10);
	});

	it('detects natural completion after seek-near-end even if bridge seek returns stale positionMs within 5s', async () => {
		const h = createHarness();
		const tracks = [track(1, { durationMs: 240000 }), track(2, { durationMs: 240000 })];
		h.bridge.replace('playTrack', (params) =>
			rawState({
				ok: true,
				title: params.title,
				album: params.album,
				status: 'Playing',
				positionMs: 0,
				durationMs: 240000,
			}),
		);
		h.bridge.replace('seek', () =>
			rawState({
				title: 'Song 1',
				status: 'Playing',
				positionMs: 1000, // stale pre-seek SMTC reading
				durationMs: 240000,
			}),
		);

		await h.backend.setQueue(tracks, 0);
		await h.backend.seek(237000);

		h.bridge.replace('state', () =>
			rawState({
				title: 'Album Track 2',
				artist: 'Other',
				status: 'Playing',
				positionMs: 400,
				durationMs: 210000,
			}),
		);
		const snap = await h.backend.snapshot();
		assert.deepEqual(snap, { state: undefined, stateCode: 10 });
	});

	it('passes artist and albumCatalogId to playTrack for strict bridge identity', async () => {
		const h = createHarness();
		const target = track(1, {
			title: 'Skyfall',
			artist: 'Adele',
			album: 'Skyfall - Single',
			albumCatalogId: '566322358',
		});
		h.bridge.replace('playTrack', (params) =>
			rawState({
				ok: true,
				title: params.title,
				artist: params.artist,
				album: params.album,
				status: 'Playing',
				positionMs: 0,
				durationMs: target.durationMs,
			}),
		);

		await h.backend.setQueue([target], 0);

		const call = h.bridge.ops('playTrack')[0];
		assert.ok(call);
		assert.equal(call.params.artist, 'Adele');
		assert.equal(call.params.albumCatalogId, '566322358');
		assert.deepEqual(call.params, {
			catalogId: target.catalogId,
			title: 'Skyfall',
			artist: 'Adele',
			album: 'Skyfall - Single',
			albumCatalogId: '566322358',
			trackNumber: 1,
			storefront: 'jp',
		});
	});

	it('jump() does not fast-skip identically named albums by different artists', async () => {
		const h = createHarness();
		const adele = track(1, {
			id: 'cat:566322365',
			catalogId: '566322365',
			title: 'Skyfall',
			artist: 'Adele',
			album: 'Skyfall - Single',
			trackNumber: 1,
			albumCatalogId: '566322358',
		});
		const damiano = track(2, {
			id: 'cat:940908629',
			catalogId: '940908629',
			title: 'Skyfall (feat. Minah)',
			artist: 'Damiano',
			album: 'Skyfall - Single',
			trackNumber: 2,
			albumCatalogId: '940908626',
		});
		await primeManaged(h, [adele, damiano], 0, 'off');
		h.bridge.replace('playTrack', (params) =>
			rawState({
				ok: true,
				title: params.title,
				artist: params.artist,
				album: params.album,
				status: 'Playing',
				positionMs: 0,
				durationMs: damiano.durationMs,
			}),
		);

		await h.backend.jump(1);

		assert.equal(h.bridge.ops('next').length, 0);
		assert.equal(h.bridge.ops('previous').length, 0);
		assert.equal(h.bridge.ops('playTrack').length, 1);
		assert.equal(h.bridge.ops('playTrack')[0].params.catalogId, damiano.catalogId);
		assert.equal(h.bridge.ops('playTrack')[0].params.artist, 'Damiano');
		assert.equal(h.bridge.ops('playTrack')[0].params.albumCatalogId, '940908626');
		assert.equal(h.pushes.at(-1).state.index, 1);
		assert.equal(h.pushes.at(-1).state.title, damiano.title);
	});

	it('jump() does not fast-skip same-titled albums by different artists without albumCatalogId', async () => {
		const h = createHarness();
		const adele = track(1, {
			id: 'cat:566322365',
			catalogId: '566322365',
			title: 'Skyfall',
			artist: 'Adele',
			album: 'Skyfall - Single',
			trackNumber: 1,
		});
		const damiano = track(2, {
			id: 'cat:940908629',
			catalogId: '940908629',
			title: 'Skyfall (feat. Minah)',
			artist: 'Damiano',
			album: 'Skyfall - Single',
			trackNumber: 2,
		});
		await primeManaged(h, [adele, damiano], 0, 'off');
		h.bridge.replace('playTrack', (params) =>
			rawState({
				ok: true,
				title: params.title,
				artist: params.artist,
				album: params.album,
				status: 'Playing',
				positionMs: 0,
				durationMs: damiano.durationMs,
			}),
		);

		await h.backend.jump(1);

		assert.equal(h.bridge.ops('next').length, 0);
		assert.equal(h.bridge.ops('playTrack').length, 1);
		assert.equal(h.bridge.ops('playTrack')[0].params.catalogId, damiano.catalogId);
		assert.equal(h.pushes.at(-1).state.index, 1);
	});

	it('keeps a track managed when cross-language playTrack navigation and duration are verified', async () => {
		const h = createHarness();
		const tracks = [
			track(1, { id: 'i.w1', catalogId: 'cat.w1', title: 'Problem' }),
			track(2, { id: 'i.w2', catalogId: 'cat.w2', title: 'Bang Bang' }),
			track(3, {
				id: 'i.w3',
				catalogId: 'cat.w3',
				title: 'Break Free',
				artist: 'Ariana Grande',
				album: 'My Everything',
				trackNumber: 3,
				durationMs: 214000,
			}),
		];
		const target = tracks[2];
		h.bridge.replace('playTrack', () =>
			rawState({
				ok: true,
				status: 'Playing',
				title: 'ブレイク・フリー (feat. Zedd)',
				artist: 'Ariana Grande',
				album: 'My Everything',
				positionMs: 0,
				durationMs: 214000,
				navigated: true,
				targetIdx: 2,
				landedIdx: 2,
			}),
		);

		await h.backend.setQueue(tracks, 2);

		assert.equal(h.backend.activeTrackId, target.id);
		assert.equal(h.backend.currentIndex, 2);
		assert.equal(h.backend.wasPlayingManagedTrack, true);
		assert.equal(h.pushes.at(-1).state.index, 2);
		assert.equal(h.pushes.at(-1).state.trackId, target.id);
		assert.equal(h.pushes.at(-1).state.title, target.title);
	});
});

describe('WindowsMusicBridge NDJSON protocol', () => {
	it('routes push events, reassembles partial chunks, and ignores malformed or unmatched lines', async () => {
		const scriptPath = path.resolve(
			path.dirname(fileURLToPath(import.meta.url)),
			'..',
			'bridge',
			'windows-music-bridge.ps1',
		);
		const child = new EventEmitter();
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		const writes = [];
		child.stdin = {
			write(chunk) {
				writes.push(chunk);
				return true;
			},
			on() {
				return this;
			},
		};
		child.kill = () => {
			child.killed = true;
		};
		const spawnCalls = [];
		const originalSpawn = childProcess.spawn;
		childProcess.spawn = (...args) => {
			spawnCalls.push(args);
			process.nextTick(() => child.emit('spawn'));
			return child;
		};

		const bridge = new WindowsMusicBridge(scriptPath);
		const events = [];
		bridge.onEvent((event, value) => events.push({ event, value }));
		bridge.onEvent(() => {
			throw new Error('listener failure');
		});

		try {
			await bridge.ensureStarted();
			assert.equal(spawnCalls.length, 1);
			assert.ok(spawnCalls[0][1].includes('-NoProfile'));
			assert.ok(spawnCalls[0][1].includes('-File'));

			const first = bridge.call('state');
			await waitFor(() => writes.length === 1, 'request 1 write');
			const request1 = JSON.parse(writes[0].trim());
			assert.deepEqual(request1, { id: 1, op: 'state' });

			child.stdout.emit(
				'data',
				Buffer.from('{"event":"state","value":{"title":"A"}}\n{"id":1,"ok":true,"va'),
			);
			assert.deepEqual(events, [{ event: 'state', value: { title: 'A' } }]);
			child.stdout.emit('data', Buffer.from('lue":{"title":"A"}}\n'));
			assert.deepEqual(await first, { title: 'A' });

			const failing = bridge.call('fail');
			await waitFor(() => writes.length === 2, 'request 2 write');
			child.stdout.emit(
				'data',
				Buffer.from(
					'not json at all\n\n{"id":999,"ok":true,"value":"orphan"}\n{"id":2,"ok":false,"error":"boom"}\n',
				),
			);
			await assert.rejects(failing, /boom/);

			const mixed = bridge.call('mixed');
			await waitFor(() => writes.length === 3, 'request 3 write');
			child.stdout.emit(
				'data',
				Buffer.from('{"event":"state","value":{"title":"B"}}\n{"id":3,"ok":true,"value":42}\n'),
			);
			assert.equal(await mixed, 42);
			assert.deepEqual(events.at(-1), { event: 'state', value: { title: 'B' } });
			assert.equal(events.length, 2);

			const pending = bridge.call('never');
			await waitFor(() => writes.length === 4, 'request 4 write');
			bridge.dispose();
			const quitRequest = JSON.parse(writes.at(-1).trim());
			assert.equal(quitRequest.op, 'quit');
			await assert.rejects(pending, /disposed/);

			const eventCount = events.length;
			child.stdout.emit('data', Buffer.from('{"event":"state","value":{"title":"after-dispose"}}\n'));
			assert.equal(events.length, eventCount);
			assert.ok(!child.killed, 'dispose should wait for a clean exit before killing');
			child.emit('exit', 0);
		} finally {
			childProcess.spawn = originalSpawn;
			try {
				bridge.dispose();
			} catch {
				// ignore
			}
			child.emit('exit', 0);
		}
	});
});
