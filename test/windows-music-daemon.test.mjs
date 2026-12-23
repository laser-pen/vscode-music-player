import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { WindowsMusicDaemonCore } = require('../out/play/windows-music-daemon-core.js');
const { WindowsMusicDaemonServer } = require('../out/play/windows-music-daemon.js');
const { WindowsMusicDaemonBackend } = require('../out/play/windows-music-daemon-backend.js');
const {
	computeDaemonVersion,
	daemonDiscoveryPath,
} = require('../out/play/windows-music-daemon-protocol.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, timeoutMs = 2000) {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (predicate()) {
			return;
		}
		await sleep(5);
	}
	throw new Error(`Timed out waiting for ${label}`);
}

const rawState = (overrides = {}) => ({
	running: true,
	session: true,
	status: 'Playing',
	title: '',
	artist: '',
	album: '',
	positionMs: 0,
	durationMs: 240000,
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
	durationMs: 240000,
	trackNumber: 1,
	...overrides,
});

const noSessionState = () =>
	rawState({
		running: false,
		session: false,
		status: '',
		title: '',
		artist: '',
		album: '',
		positionMs: 0,
		durationMs: 0,
	});

class FakeBridge {
	constructor(tracks = []) {
		this.calls = [];
		this.handlers = new Map();
		this.eventHandlers = new Set();
		this.opCounts = new Map();
		this.started = 0;
		this.disposed = 0;
		this.current = {
			title: '',
			artist: '',
			album: '',
			positionMs: 0,
			durationMs: 240000,
			status: 'Playing',
		};
		this.trackByCatalog = new Map(
			tracks.filter((t) => t.catalogId).map((t) => [t.catalogId, t]),
		);
		this.installDefaults();
	}

	installDefaults() {
		this.replace('state', () => this.raw());
		this.replace('playTrack', (params) => {
			const target = params.catalogId ? this.trackByCatalog.get(params.catalogId) : undefined;
			this.current = {
				title: params.title ?? target?.title ?? '',
				artist: target?.artist ?? params.artist ?? '',
				album: params.album ?? target?.album ?? '',
				positionMs: 0,
				durationMs: target?.durationMs ?? 240000,
				status: 'Playing',
			};
			return this.raw({ ok: true, title: this.current.title, album: this.current.album });
		});
		this.replace('seek', (params) => {
			this.current.positionMs = Math.round((Number(params.seconds) || 0) * 1000);
			return this.raw();
		});
		this.replace('play', () => {
			this.current.status = 'Playing';
			return this.raw();
		});
		this.replace('pause', () => {
			this.current.status = 'Paused';
			return this.raw();
		});
		this.replace('volume', (params) => ({
			volume: params.level,
			muted: params.level <= 0.001,
			applied: true,
		}));
		this.replace('clearQueue', () => true);
		this.replace('prepareTrack', () => ({ prepared: true }));
		this.replace('hide', () => true);
		this.replace('queue', () => ({ items: [] }));
	}

	raw(overrides = {}) {
		return rawState({
			title: this.current.title,
			artist: this.current.artist,
			album: this.current.album,
			positionMs: this.current.positionMs,
			durationMs: this.current.durationMs,
			status: this.current.status,
			...overrides,
		});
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
		this.calls.push({ op: 'quit', params: {}, timeoutMs: 0 });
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

function createCoreHarness(options = {}) {
	const bridge = new FakeBridge(options.tracks ?? []);
	const core = new WindowsMusicDaemonCore({
		storefront: 'jp',
		bridge,
		isolateDelayMs: options.isolateDelayMs ?? 10,
		preNavLeadMs: options.preNavLeadMs ?? 15000,
		pollIntervalMs: options.pollIntervalMs ?? 0,
	});
	const states = [];
	const queues = [];
	core.onState((state, stateCode) => states.push({ state, stateCode }));
	core.onQueue((queue) => queues.push(queue));
	return { core, bridge, states, queues };
}

async function createServerHarness(options = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'win-music-daemon-test-'));
	const bridge = new FakeBridge(options.tracks ?? []);
	const server = new WindowsMusicDaemonServer({
		bridge,
		sharedCacheDir: dir,
		storefront: 'jp',
		version: options.version ?? 'test-version',
		graceMs: options.graceMs ?? options.idleMs ?? 5000,
		isolateDelayMs: options.isolateDelayMs ?? 10,
		preNavLeadMs: options.preNavLeadMs ?? 15000,
		pollIntervalMs: options.pollIntervalMs ?? 0,
		onShutdown: options.onShutdown,
		onExit: options.onExit,
	});
	const record = await server.start();
	return { server, bridge, record, dir };
}

async function cleanupServer(h) {
	try {
		await h.server.shutdown();
	} catch {
		// ignore
	}
	try {
		fs.rmSync(h.dir, { recursive: true, force: true });
	} catch {
		// ignore
	}
}

class TestClient {
	constructor(socket) {
		this.socket = socket;
		this.events = [];
		this.pending = new Map();
		this.nextId = 1;
		this.closed = false;
		this.buffer = '';
		socket.on('data', (chunk) => this.onData(chunk));
		socket.on('error', () => undefined);
		socket.on('close', () => {
			this.closed = true;
			for (const [, entry] of this.pending) {
				clearTimeout(entry.timer);
				entry.reject(new Error('daemon socket closed'));
			}
			this.pending.clear();
		});
	}

	onData(chunk) {
		this.buffer += chunk.toString('utf8');
		let nl;
		while ((nl = this.buffer.indexOf('\n')) >= 0) {
			const line = this.buffer.slice(0, nl).trim();
			this.buffer = this.buffer.slice(nl + 1);
			if (!line) {
				continue;
			}
			let msg;
			try {
				msg = JSON.parse(line);
			} catch {
				continue;
			}
			if (msg && typeof msg.event === 'string') {
				this.events.push(msg);
				continue;
			}
			if (msg && typeof msg.id === 'number') {
				const entry = this.pending.get(msg.id);
				if (!entry) {
					continue;
				}
				this.pending.delete(msg.id);
				clearTimeout(entry.timer);
				if (msg.ok) {
					entry.resolve(msg.value);
				} else {
					entry.reject(new Error(String(msg.error ?? 'daemon request failed')));
				}
			}
		}
	}

	call(op, params = {}, timeoutMs = 5000) {
		if (this.closed) {
			return Promise.reject(new Error('daemon socket closed'));
		}
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`daemon request timeout: ${op}`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			this.socket.write(JSON.stringify({ ...params, id, op }) + '\n');
		});
	}

	waitForEvent(predicate, label, timeoutMs = 2000) {
		return waitFor(() => this.events.some(predicate), label, timeoutMs);
	}

	async waitClosed(timeoutMs = 2000) {
		await waitFor(() => this.closed, 'client socket close', timeoutMs);
	}
}

async function openClient(record, token = record.token) {
	const socket = net.createConnection({ host: record.host, port: record.port });
	const client = new TestClient(socket);
	await new Promise((resolve, reject) => {
		socket.once('connect', resolve);
		socket.once('error', reject);
	});
	socket.write(JSON.stringify({ auth: token }) + '\n');
	await waitFor(
		() => client.events.some((event) => event.event === 'hello') || client.closed,
		'daemon hello',
	);
	if (client.closed) {
		throw new Error('client closed before hello');
	}
	return client;
}

function eventsSince(client, from) {
	return client.events.slice(from);
}

describe('WindowsMusicDaemonServer multi-window broadcast', () => {
	it('broadcasts queue and state mutations across clients and survives one client closing', async () => {
		const t1 = track(1, { id: 'i.1', catalogId: 'cat1', album: 'Album A' });
		const t2 = track(2, { id: 'i.2', catalogId: 'cat2', album: 'Album B' });
		const t3 = track(3, { id: 'i.3', catalogId: 'cat3', album: 'Album C' });
		const h = await createServerHarness({ tracks: [t1, t2, t3], graceMs: 5000 });
		const clients = [];
		try {
			const a = await openClient(h.record);
			const b = await openClient(h.record);
			clients.push(a, b);
			assert.equal(a.events[0].event, 'hello');
			assert.equal(b.events[0].event, 'hello');
			assert.equal(a.events[0].value.queue.tracks.length, 0);
			assert.equal(h.server.connectedClients, 2);

			const aStateFrom = a.events.length;
			const bQueueFrom = b.events.length;
			const bStateFrom = b.events.length;
			await a.call('setQueue', {
				tracks: [t1, t2, t3],
				startAt: 0,
				shuffled: true,
				original: [t1, t2, t3],
			});

			await waitFor(
				() =>
					eventsSince(b, bQueueFrom).some(
						(event) =>
							event.event === 'queue' &&
							event.value.shuffled === true &&
							event.value.index === 0,
					),
				'client B queue broadcast',
			);
			const queueOnB = eventsSince(b, bQueueFrom).find(
				(event) => event.event === 'queue' && event.value.index === 0,
			);
			assert.deepEqual(queueOnB.value.tracks, [t1, t2, t3]);
			assert.equal(queueOnB.value.shuffled, true);
			assert.equal(queueOnB.value.index, 0);

			await waitFor(
				() =>
					eventsSince(b, bStateFrom).some(
						(event) =>
							event.event === 'state' &&
							event.value.state?.title === t1.title &&
							event.value.state?.index === 0,
					),
				'client B state broadcast',
			);
			assert.ok(eventsSince(a, aStateFrom).some((event) => event.event === 'state'));

			const aQueueFrom = a.events.length;
			await b.call('setShuffle', { enabled: false });
			await waitFor(
				() =>
					eventsSince(a, aQueueFrom).some(
						(event) => event.event === 'queue' && event.value.shuffled === false,
					),
				'client A unshuffled queue broadcast',
			);
			const unshuffled = eventsSince(a, aQueueFrom).find(
				(event) => event.event === 'queue' && event.value.shuffled === false,
			);
			assert.deepEqual(unshuffled.value.tracks, [t1, t2, t3]);
			assert.equal(unshuffled.value.index, 0);

			const aJumpQueueFrom = a.events.length;
			const aJumpStateFrom = a.events.length;
			await b.call('jump', { index: 2 });
			await waitFor(
				() =>
					eventsSince(a, aJumpQueueFrom).some(
						(event) => event.event === 'queue' && event.value.index === 2,
					),
				'client A jump queue broadcast',
			);
			await waitFor(
				() =>
					eventsSince(a, aJumpStateFrom).some(
						(event) =>
							event.event === 'state' &&
							event.value.state?.title === t3.title &&
							event.value.state?.index === 2,
					),
				'client A jump state broadcast',
			);
			const jumped = eventsSince(a, aJumpQueueFrom).find(
				(event) => event.event === 'queue' && event.value.index === 2,
			);
			assert.equal(jumped.value.index, 2);

			const bRepeatFrom = b.events.length;
			await a.call('setRepeat', { mode: 'one' });
			await waitFor(
				() =>
					eventsSince(b, bRepeatFrom).some(
						(event) =>
							event.event === 'queue' && event.value.repeat === 'one',
					),
				'client B repeat broadcast',
			);
			const repeatQueue = eventsSince(b, bRepeatFrom).find(
				(event) => event.event === 'queue' && event.value.repeat === 'one',
			);
			assert.equal(repeatQueue.value.repeat, 'one');

			a.socket.destroy();
			await waitFor(() => h.server.connectedClients === 1, 'connected client count');
			await sleep(60);
			assert.equal(h.bridge.disposed, 0, 'daemon must stay alive while a client remains');
			assert.equal(h.bridge.ops('quit').length, 0);
			const snapshot = await b.call('getSnapshot');
			assert.equal(snapshot.queue.index, 2);
			assert.equal(snapshot.queue.repeat, 'one');
			assert.equal(snapshot.queue.tracks.length, 3);
			await b.call('setRepeat', { mode: 'off' });
			const after = await b.call('getSnapshot');
			assert.equal(after.queue.repeat, 'off');
		} finally {
			for (const client of clients) {
				try {
					client.socket.destroy();
				} catch {
					// ignore
				}
			}
			await cleanupServer(h);
		}
	});

	it('rejects a client with the wrong auth token and never broadcasts to it', async () => {
		const t1 = track(1);
		const h = await createServerHarness({ tracks: [t1], graceMs: 5000 });
		const validClients = [];
		try {
			const bad = net.createConnection({ host: h.record.host, port: h.record.port });
			const chunks = [];
			let badClosed = false;
			bad.on('data', (chunk) => chunks.push(chunk.toString('utf8')));
			bad.on('error', () => undefined);
			bad.on('close', () => {
				badClosed = true;
			});
			await new Promise((resolve, reject) => {
				bad.once('connect', resolve);
				bad.once('error', reject);
			});
			bad.write(JSON.stringify({ auth: 'not-the-token' }) + '\n');
			await waitFor(() => badClosed, 'wrong-token disconnect');
			assert.equal(chunks.join('').trim(), '');

			const good = await openClient(h.record);
			validClients.push(good);
			await good.call('setQueue', { tracks: [t1], startAt: 0 });
			await good.waitForEvent(
				(event) => event.event === 'state' && event.value.state?.title === t1.title,
				'valid client state',
			);
			await sleep(60);
			assert.equal(h.server.connectedClients, 1);
			assert.equal(chunks.join('').trim(), '');
		} finally {
			for (const client of validClients) {
				client.socket.destroy();
			}
			await cleanupServer(h);
		}
	});

	it('records the daemon version in discovery and hashes source changes', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'win-music-daemon-version-'));
		const fileA = path.join(dir, 'a.js');
		const fileB = path.join(dir, 'b.ps1');
		fs.writeFileSync(fileA, 'one');
		fs.writeFileSync(fileB, 'two');
		const v1 = computeDaemonVersion([fileA, fileB]);
		const v1Again = computeDaemonVersion([fileA, fileB]);
		assert.equal(v1, v1Again);
		assert.equal(v1.length, 12);
		fs.writeFileSync(fileA, 'one-changed');
		const v2 = computeDaemonVersion([fileA, fileB]);
		assert.notEqual(v1, v2);

		const h = await createServerHarness({ version: 'version-a' });
		try {
			assert.equal(h.record.version, 'version-a');
			const saved = JSON.parse(fs.readFileSync(daemonDiscoveryPath(h.dir), 'utf8'));
			assert.equal(saved.version, 'version-a');
			assert.equal(saved.token, h.record.token);
		} finally {
			await cleanupServer(h);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('WindowsMusicDaemonCore single-song isolation', () => {
	const albumA1 = track(1, {
		id: 'i.a1',
		catalogId: 'cat.a1',
		title: 'Album A Track 1',
		artist: 'Artist A',
		album: 'Album A',
		trackNumber: 1,
	});
	const albumA2 = track(2, {
		id: 'i.a2',
		catalogId: 'cat.a2',
		title: 'Album A Track 2',
		artist: 'Artist A',
		album: 'Album A',
		trackNumber: 2,
	});
	const albumB1 = track(3, {
		id: 'i.b1',
		catalogId: 'cat.b1',
		title: 'Album B Track 1',
		artist: 'Artist B',
		album: 'Album B',
		trackNumber: 1,
	});

	it('clears Autoplay Up Next asynchronously when the next track is from another album', async () => {
		const h = createCoreHarness({ tracks: [albumA1, albumB1], isolateDelayMs: 25 });
		await h.core.handleOp('setQueue', { tracks: [albumA1, albumB1], startAt: 0 });
		assert.equal(h.bridge.ops('clearQueue').length, 0, 'isolation must be deferred');
		await waitFor(() => h.bridge.ops('clearQueue').length === 1, 'clearQueue call');
		assert.deepEqual(h.bridge.ops('clearQueue')[0].params, { keepUpNext: false });
		assert.equal(h.bridge.ops('clearQueue')[0].timeoutMs, 6000);
	});

	it('keeps native Up Next for a sequential same-album transition', async () => {
		const h = createCoreHarness({ tracks: [albumA1, albumA2], isolateDelayMs: 25 });
		await h.core.handleOp('setQueue', { tracks: [albumA1, albumA2], startAt: 0 });
		await waitFor(() => h.bridge.ops('clearQueue').length === 1, 'clearQueue call');
		assert.deepEqual(h.bridge.ops('clearQueue')[0].params, { keepUpNext: true });
	});

	it('turning shuffle ON immediately clears Up Next for a sequential album track', async () => {
		const h = createCoreHarness({ tracks: [albumA1, albumA2], isolateDelayMs: 25 });
		await h.core.handleOp('setQueue', { tracks: [albumA1, albumA2], startAt: 0 });
		await waitFor(() => h.bridge.ops('clearQueue').length === 1, 'initial isolation');
		assert.deepEqual(h.bridge.ops('clearQueue')[0].params, { keepUpNext: true });

		await h.core.handleOp('setShuffle', { enabled: true });
		assert.equal(h.bridge.ops('clearQueue').length, 2, 'shuffle isolation must be immediate');
		assert.deepEqual(h.bridge.ops('clearQueue')[1].params, { keepUpNext: false });
	});

	it('turning repeat one immediately clears Up Next for a sequential album track', async () => {
		const h = createCoreHarness({ tracks: [albumA1, albumA2], isolateDelayMs: 25 });
		await h.core.handleOp('setQueue', { tracks: [albumA1, albumA2], startAt: 0 });
		await waitFor(() => h.bridge.ops('clearQueue').length === 1, 'initial isolation');
		assert.deepEqual(h.bridge.ops('clearQueue')[0].params, { keepUpNext: true });

		await h.core.handleOp('setRepeat', { mode: 'one' });
		assert.equal(h.bridge.ops('clearQueue').length, 2, 'repeat-one isolation must be immediate');
		assert.deepEqual(h.bridge.ops('clearQueue')[1].params, { keepUpNext: false });
	});
});

describe('WindowsMusicDaemonCore silent pre-navigation', () => {
	const t1 = track(1, {
		id: 'i.p1',
		catalogId: 'cat.p1',
		title: 'Opening Track',
		artist: 'Artist A',
		album: 'Album A',
		trackNumber: 1,
		durationMs: 240000,
	});
	const t2 = track(2, {
		id: 'i.p2',
		catalogId: 'cat.p2',
		title: 'Next Album Track',
		artist: 'Artist B',
		album: 'Album B',
		trackNumber: 1,
		durationMs: 240000,
	});
	const t3 = track(3, {
		id: 'i.p3',
		catalogId: 'cat.p3',
		title: 'Next Album Track 2',
		artist: 'Artist B',
		album: 'Album B',
		trackNumber: 2,
		durationMs: 240000,
	});

	it('calls prepareTrack exactly once when near the end with a different-album next track', async () => {
		const h = createCoreHarness({
			tracks: [t1, t2],
			isolateDelayMs: 1000,
			preNavLeadMs: 15000,
		});
		await h.core.handleOp('setQueue', { tracks: [t1, t2], startAt: 0 });
		assert.equal(h.bridge.ops('prepareTrack').length, 0);

		await h.core.handleOp('seek', { positionMs: 230000 });
		await waitFor(() => h.bridge.ops('prepareTrack').length === 1, 'prepareTrack call');
		const call = h.bridge.ops('prepareTrack')[0];
		assert.equal(call.timeoutMs, 8000);
		assert.deepEqual(call.params, {
			catalogId: t2.catalogId,
			title: t2.title,
			artist: t2.artist,
			album: t2.album,
			albumCatalogId: '',
			trackNumber: t2.trackNumber,
			storefront: 'jp',
		});

		await h.core.maybePreNavigateNext();
		await h.core.handleOp('seek', { positionMs: 231000 });
		assert.equal(h.bridge.ops('prepareTrack').length, 1, 'must not prepare twice');
	});

	it('does not pre-navigate a sequential same-album track', async () => {
		const seq1 = track(4, {
			id: 'i.s1',
			catalogId: 'cat.s1',
			title: 'Sequential 1',
			artist: 'Sequential Artist',
			album: 'Same Album',
			trackNumber: 1,
			durationMs: 240000,
		});
		const seq2 = track(5, {
			id: 'i.s2',
			catalogId: 'cat.s2',
			title: 'Sequential 2',
			artist: 'Sequential Artist',
			album: 'Same Album',
			trackNumber: 2,
			durationMs: 240000,
		});
		const h = createCoreHarness({
			tracks: [seq1, seq2],
			isolateDelayMs: 1000,
			preNavLeadMs: 15000,
		});
		await h.core.handleOp('setQueue', { tracks: [seq1, seq2], startAt: 0 });
		await h.core.handleOp('seek', { positionMs: 230000 });
		await sleep(30);
		assert.equal(h.bridge.ops('prepareTrack').length, 0);
	});

	it('does not pre-navigate when repeat is one', async () => {
		const h = createCoreHarness({
			tracks: [t1, t2],
			isolateDelayMs: 1000,
			preNavLeadMs: 15000,
		});
		await h.core.handleOp('setQueue', { tracks: [t1, t2], startAt: 0 });
		await h.core.handleOp('setRepeat', { mode: 'one' });
		await h.core.handleOp('seek', { positionMs: 230000 });
		await sleep(30);
		assert.equal(h.bridge.ops('prepareTrack').length, 0);
		assert.equal(h.core.queue.repeatMode, 'one');
	});

	it('passes artist and albumCatalogId on both playTrack and prepareTrack', async () => {
		const first = track(1, {
			id: 'i.id1',
			catalogId: 'cat.id1',
			title: 'Identity One',
			artist: 'Identity Artist',
			album: 'Identity Album',
			albumCatalogId: 'alb.id1',
			trackNumber: 1,
			durationMs: 240000,
		});
		const second = track(2, {
			id: 'i.id2',
			catalogId: 'cat.id2',
			title: 'Identity Two',
			artist: 'Other Identity Artist',
			album: 'Other Identity Album',
			albumCatalogId: 'alb.id2',
			trackNumber: 1,
			durationMs: 240000,
		});
		const h = createCoreHarness({
			tracks: [first, second],
			isolateDelayMs: 1000,
			preNavLeadMs: 15000,
		});
		await h.core.handleOp('setQueue', { tracks: [first, second], startAt: 0 });
		const playCall = h.bridge.ops('playTrack')[0];
		assert.ok(playCall);
		assert.equal(playCall.params.artist, first.artist);
		assert.equal(playCall.params.albumCatalogId, first.albumCatalogId);

		await h.core.handleOp('seek', { positionMs: 230000 });
		await waitFor(() => h.bridge.ops('prepareTrack').length === 1, 'prepareTrack call');
		const prepareCall = h.bridge.ops('prepareTrack')[0];
		assert.equal(prepareCall.params.artist, second.artist);
		assert.equal(prepareCall.params.albumCatalogId, second.albumCatalogId);
	});
});

describe('WindowsMusicDaemonCore play-track identity and cross-language verification', () => {
	const adele = {
		id: 'cat:566322365',
		catalogId: '566322365',
		title: 'Skyfall',
		artist: 'Adele',
		album: 'Skyfall - Single',
		trackNumber: 1,
		albumCatalogId: '566322358',
		durationMs: 285000,
	};
	const damiano = {
		id: 'cat:940908629',
		catalogId: '940908629',
		title: 'Skyfall (feat. Minah)',
		artist: 'Damiano',
		album: 'Skyfall - Single',
		trackNumber: 2,
		albumCatalogId: '940908626',
		durationMs: 214000,
	};

	it('does not fast-skip identically named albums by different artists', async () => {
		const h = createCoreHarness({
			tracks: [adele, damiano],
			isolateDelayMs: 1000,
			preNavLeadMs: 15000,
		});
		await h.core.handleOp('setQueue', { tracks: [adele, damiano], startAt: 0 });
		assert.equal(h.core.isNextSequentialSameAlbum(), false);

		h.bridge.replace('playTrack', (params) => {
			const target = params.catalogId === damiano.catalogId ? damiano : adele;
			return rawState({
				ok: true,
				status: 'Playing',
				title: target.title,
				artist: target.artist,
				album: target.album,
				positionMs: 0,
				durationMs: target.durationMs,
			});
		});

		await h.core.handleOp('jump', { index: 1 });

		assert.equal(h.bridge.ops('next').length, 0);
		assert.equal(h.bridge.ops('previous').length, 0);
		assert.equal(h.bridge.ops('playTrack').length, 2);
		const jumpPlay = h.bridge.ops('playTrack').at(-1);
		assert.equal(jumpPlay.params.catalogId, damiano.catalogId);
		assert.equal(jumpPlay.params.artist, damiano.artist);
		assert.equal(jumpPlay.params.albumCatalogId, damiano.albumCatalogId);
		assert.equal(h.core.queue.currentIndex, 1);
		assert.equal(h.core.lastState?.index, 1);
	});

	it('does not fast-skip identically named albums by different artists without albumCatalogId', async () => {
		const adeleNoId = { ...adele };
		const damianoNoId = { ...damiano };
		delete adeleNoId.albumCatalogId;
		delete damianoNoId.albumCatalogId;
		const h = createCoreHarness({
			tracks: [adeleNoId, damianoNoId],
			isolateDelayMs: 1000,
			preNavLeadMs: 15000,
		});
		await h.core.handleOp('setQueue', {
			tracks: [adeleNoId, damianoNoId],
			startAt: 0,
		});
		assert.equal(h.core.isNextSequentialSameAlbum(), false);

		h.bridge.replace('playTrack', (params) =>
			rawState({
				ok: true,
				status: 'Playing',
				title: params.title,
				artist: params.artist,
				album: params.album,
				positionMs: 0,
				durationMs: damianoNoId.durationMs,
			}),
		);

		await h.core.handleOp('jump', { index: 1 });

		assert.equal(h.bridge.ops('next').length, 0);
		assert.equal(h.bridge.ops('playTrack').length, 2);
		assert.equal(h.core.queue.currentIndex, 1);
	});

	it('keeps a cross-language storefront title managed when navigation index and duration are verified', async () => {
		const tracks = [
			track(1, { id: 'i.x1', catalogId: 'cat.x1', title: 'Problem' }),
			track(2, { id: 'i.x2', catalogId: 'cat.x2', title: 'Bang Bang' }),
			track(3, {
				id: 'i.bf',
				catalogId: 'cat.bf',
				title: 'Break Free',
				artist: 'Ariana Grande',
				album: 'My Everything',
				trackNumber: 3,
				durationMs: 214000,
			}),
		];
		const target = tracks[2];
		const h = createCoreHarness({ tracks, isolateDelayMs: 1000 });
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

		await h.core.handleOp('setQueue', { tracks, startAt: 2 });

		assert.equal(h.core.activeTrackId, target.id);
		assert.equal(h.core.queue.currentIndex, 2);
		assert.equal(h.core.wasPlayingManagedTrack, true);
		assert.equal(h.core.lastState?.index, 2);
		assert.equal(h.core.lastState?.trackId, target.id);
		assert.equal(h.core.lastState?.title, target.title);
	});

	it('rejects a cross-language playTrack result with a wrong landed index', async () => {
		const tracks = [
			track(1, { id: 'i.y1', catalogId: 'cat.y1', title: 'Problem' }),
			track(2, { id: 'i.y2', catalogId: 'cat.y2', title: 'Bang Bang' }),
			track(3, {
				id: 'i.y3',
				catalogId: 'cat.y3',
				title: 'Break Free',
				artist: 'Ariana Grande',
				album: 'My Everything',
				trackNumber: 3,
				durationMs: 214000,
			}),
		];
		const h = createCoreHarness({ tracks, isolateDelayMs: 1000 });
		h.bridge.replace('playTrack', () =>
			rawState({
				ok: true,
				status: 'Playing',
				title: 'Completely Different Song',
				durationMs: 420000,
				navigated: true,
				targetIdx: 2,
				landedIdx: 0,
			}),
		);

		await h.core.handleOp('setQueue', { tracks, startAt: 2 });

		assert.equal(h.core.activeTrackId, undefined);
		assert.equal(h.core.wasPlayingManagedTrack, false);
		assert.equal(h.core.lastState?.index, -1);
	});

	it('rejects a cross-language playTrack result with mismatched duration', async () => {
		const tracks = [
			track(1, { id: 'i.z1', catalogId: 'cat.z1', title: 'Problem' }),
			track(2, { id: 'i.z2', catalogId: 'cat.z2', title: 'Bang Bang' }),
			track(3, {
				id: 'i.z3',
				catalogId: 'cat.z3',
				title: 'Break Free',
				artist: 'Ariana Grande',
				album: 'My Everything',
				trackNumber: 3,
				durationMs: 214000,
			}),
		];
		const h = createCoreHarness({ tracks, isolateDelayMs: 1000 });
		h.bridge.replace('playTrack', () =>
			rawState({
				ok: true,
				status: 'Playing',
				title: 'ブレイク・フリー (feat. Zedd)',
				durationMs: 420000,
				navigated: true,
				targetIdx: 2,
				landedIdx: 2,
			}),
		);

		await h.core.handleOp('setQueue', { tracks, startAt: 2 });

		assert.equal(h.core.activeTrackId, undefined);
		assert.equal(h.core.wasPlayingManagedTrack, false);
		assert.equal(h.core.lastState?.index, -1);
	});
});

describe('WindowsMusicDaemonCore autonomous completion', () => {
	it('advances queue and broadcasts optimistic loading state to all clients on clean stop', async () => {
		const t1 = track(1, {
			id: 'i.c1',
			catalogId: 'cat.c1',
			title: 'Track One',
			album: 'Album A',
			trackNumber: 1,
		});
		const t2 = track(2, {
			id: 'i.c2',
			catalogId: 'cat.c2',
			title: 'Track Two',
			album: 'Album B',
			trackNumber: 1,
		});
		const h = await createServerHarness({
			tracks: [t1, t2],
			graceMs: 5000,
			isolateDelayMs: 0,
			preNavLeadMs: 0,
		});
		const clients = [];
		try {
			const a = await openClient(h.record);
			const b = await openClient(h.record);
			clients.push(a, b);
			await a.call('setQueue', { tracks: [t1, t2], startAt: 0 });
			await a.waitForEvent(
				(event) =>
					event.event === 'state' &&
					event.value.state?.title === t1.title &&
					event.value.state?.loading === false,
				'initial playing state',
			);
			await waitFor(
				() =>
					b.events.some(
						(event) =>
							event.event === 'state' &&
							event.value.state?.title === t1.title &&
							event.value.state?.loading === false,
					),
				'client B initial state',
			);

			await a.call('seek', { positionMs: 236000 });
			await a.waitForEvent(
				(event) =>
					event.event === 'state' &&
					event.value.state?.positionMs === 236000,
				'seek near end state',
			);

			const aFrom = a.events.length;
			const bFrom = b.events.length;
			const playsBefore = h.bridge.ops('playTrack').length;
			h.bridge.emit('state', noSessionState());

			await waitFor(
				() =>
					eventsSince(a, aFrom).some(
						(event) =>
							event.event === 'state' &&
							event.value.state?.loading === true &&
							event.value.state?.index === 1 &&
							event.value.state?.title === t2.title,
					),
				'client A optimistic loading state',
			);
			await waitFor(
				() =>
					eventsSince(b, bFrom).some(
						(event) =>
							event.event === 'state' &&
							event.value.state?.loading === true &&
							event.value.state?.index === 1 &&
							event.value.state?.title === t2.title,
					),
				'client B optimistic loading state',
			);
			await waitFor(
				() =>
					eventsSince(a, aFrom).some(
						(event) => event.event === 'queue' && event.value.index === 1,
					),
				'client A queue advance',
			);
			await waitFor(
				() =>
					eventsSince(b, bFrom).some(
						(event) => event.event === 'queue' && event.value.index === 1,
					),
				'client B queue advance',
			);
			await waitFor(
				() => h.bridge.ops('playTrack').length === playsBefore + 1,
				'playTrack call for track two',
			);
			const playCall = h.bridge.ops('playTrack').at(-1);
			assert.equal(playCall.params.catalogId, t2.catalogId);
			assert.equal(playCall.params.title, t2.title);
			assert.equal(playCall.timeoutMs, 45000);
		} finally {
			for (const client of clients) {
				client.socket.destroy();
			}
			await cleanupServer(h);
		}
	});

	it('handles a seamless same-album SMTC transition without calling playTrack', async () => {
		const a1 = track(1, {
			id: 'i.g1',
			catalogId: 'cat.g1',
			title: 'Gapless One',
			artist: 'Gapless Artist',
			album: 'Gapless Album',
			trackNumber: 1,
		});
		const a2 = track(2, {
			id: 'i.g2',
			catalogId: 'cat.g2',
			title: 'Gapless Two',
			artist: 'Gapless Artist',
			album: 'Gapless Album',
			trackNumber: 2,
		});
		const h = await createServerHarness({
			tracks: [a1, a2],
			graceMs: 5000,
			isolateDelayMs: 0,
			preNavLeadMs: 0,
		});
		const clients = [];
		try {
			const a = await openClient(h.record);
			const b = await openClient(h.record);
			clients.push(a, b);
			await a.call('setQueue', { tracks: [a1, a2], startAt: 0 });
			await waitFor(
				() =>
					a.events.some(
						(event) => event.event === 'state' && event.value.state?.title === a1.title,
					) && b.events.some(
						(event) => event.event === 'state' && event.value.state?.title === a1.title,
					),
				'initial same-album state',
			);

			await a.call('seek', { positionMs: 236000 });
			const aFrom = a.events.length;
			const bFrom = b.events.length;
			const playsBefore = h.bridge.ops('playTrack').length;
			h.bridge.emit(
				'state',
				rawState({
					status: 'Playing',
					title: a2.title,
					artist: a2.artist,
					album: a2.album,
					positionMs: 500,
					durationMs: a2.durationMs,
				}),
			);

			await waitFor(
				() =>
					eventsSince(a, aFrom).some(
						(event) =>
							event.event === 'queue' &&
							event.value.index === 1 &&
							event.value.tracks[1]?.id === a2.id,
					),
				'client A seamless queue advance',
			);
			await waitFor(
				() =>
					eventsSince(b, bFrom).some(
						(event) =>
							event.event === 'queue' &&
							event.value.index === 1 &&
							event.value.tracks[1]?.id === a2.id,
					),
				'client B seamless queue advance',
			);
			await waitFor(
				() =>
					eventsSince(a, aFrom).some(
						(event) =>
							event.event === 'state' &&
							event.value.state?.title === a2.title &&
							event.value.state?.index === 1,
					),
				'client A seamless state',
			);
			await waitFor(
				() =>
					eventsSince(b, bFrom).some(
						(event) =>
							event.event === 'state' &&
							event.value.state?.title === a2.title &&
							event.value.state?.index === 1,
					),
				'client B seamless state',
			);
			assert.equal(h.bridge.ops('playTrack').length, playsBefore);
		} finally {
			for (const client of clients) {
				client.socket.destroy();
			}
			await cleanupServer(h);
		}
	});

	it('replays the current track on repeat-one completion', async () => {
		const t1 = track(1, { id: 'i.r1', catalogId: 'cat.r1', title: 'Repeat Me' });
		const t2 = track(2, { id: 'i.r2', catalogId: 'cat.r2', title: 'Next One' });
		const h = createCoreHarness({ tracks: [t1, t2], isolateDelayMs: 1000 });
		await h.core.handleOp('setQueue', { tracks: [t1, t2], startAt: 0 });
		await h.core.handleOp('setRepeat', { mode: 'one' });
		const playTracksBefore = h.bridge.ops('playTrack').length;

		h.bridge.emit(
			'state',
			rawState({
				status: 'Paused',
				title: t1.title,
				artist: t1.artist,
				album: t1.album,
				positionMs: 238000,
				durationMs: t1.durationMs,
			}),
		);

		await waitFor(
			() => h.bridge.ops('seek').some((call) => call.params.seconds === 0),
			'repeat-one seek to start',
		);
		await waitFor(() => h.bridge.ops('play').length === 1, 'repeat-one play');
		assert.equal(h.bridge.ops('playTrack').length, playTracksBefore);
		assert.equal(h.core.queue.currentIndex, 0);
		assert.equal(h.core.activeTrackId, t1.id);
	});

	it('stops cleanly at the end of the queue with repeat off', async () => {
		const t1 = track(1, { id: 'i.e1', catalogId: 'cat.e1', title: 'Last Song' });
		const h = createCoreHarness({ tracks: [t1], isolateDelayMs: 1000 });
		await h.core.handleOp('setQueue', { tracks: [t1], startAt: 0 });
		await h.core.handleOp('seek', { positionMs: 236000 });
		const statesBefore = h.states.length;

		h.bridge.emit('state', noSessionState());
		await waitFor(() => h.core.endedQueue === true, 'endedQueue flag');
		await waitFor(() => h.bridge.ops('pause').length === 1, 'pause at end');
		await waitFor(
			() =>
				h.states.slice(statesBefore).some(
					(entry) => entry.state?.paused === true && entry.stateCode === 3,
				),
			'paused end state',
		);
		assert.equal(h.bridge.ops('playTrack').length, 1);
		assert.equal(h.core.queue.currentIndex, 0);
	});

	it('advances cleanly across back-to-back natural completions Track 1 -> Track 2 -> Track 3', async () => {
		const tracks = [
			track(1, { id: 'i.b1', catalogId: 'cat.b1', title: 'Batch One', album: 'Album 1', trackNumber: 1 }),
			track(2, { id: 'i.b2', catalogId: 'cat.b2', title: 'Batch Two', album: 'Album 2', trackNumber: 1 }),
			track(3, { id: 'i.b3', catalogId: 'cat.b3', title: 'Batch Three', album: 'Album 3', trackNumber: 1 }),
		];
		const h = createCoreHarness({
			tracks,
			isolateDelayMs: 0,
			preNavLeadMs: 0,
		});
		await h.core.handleOp('setQueue', { tracks, startAt: 0 });
		await waitFor(
			() =>
				h.bridge.ops('playTrack').length === 1 &&
				h.core.lastState?.title === tracks[0].title &&
				h.core.navigating === 0,
			'first track playing',
		);

		h.core.lastKnownPositionMs = 236000;
		h.core.lastKnownDurationMs = 240000;
		h.core.lastPlayingTimestamp = Date.now();
		h.core.lastCommandAt = Date.now() - 10000;
		const queuesAfterFirst = h.queues.length;
		const statesAfterFirst = h.states.length;
		h.bridge.emit('state', noSessionState());

		await waitFor(() => h.bridge.ops('playTrack').length === 2, 'playTrack for track two');
		await waitFor(
			() =>
				h.core.queue.currentIndex === 1 &&
				h.core.lastState?.title === tracks[1].title &&
				h.core.navigating === 0,
			'track two playing',
		);
		assert.equal(h.bridge.ops('playTrack').at(-1).params.catalogId, tracks[1].catalogId);
		const firstAdvanceQueues = h.queues.slice(queuesAfterFirst);
		assert.ok(firstAdvanceQueues.some((queue) => queue.index === 1));
		const firstAdvanceStates = h.states.slice(statesAfterFirst);
		assert.ok(
			firstAdvanceStates.some(
				(entry) => entry.state?.loading === true && entry.state?.index === 1,
			),
		);

		h.core.lastKnownPositionMs = 236000;
		h.core.lastKnownDurationMs = 240000;
		h.core.lastPlayingTimestamp = Date.now();
		h.core.lastCommandAt = Date.now() - 10000;
		const queuesAfterSecond = h.queues.length;
		const statesAfterSecond = h.states.length;
		h.bridge.emit('state', noSessionState());

		await waitFor(() => h.bridge.ops('playTrack').length === 3, 'playTrack for track three');
		await waitFor(
			() =>
				h.core.queue.currentIndex === 2 &&
				h.core.lastState?.title === tracks[2].title &&
				h.core.navigating === 0,
			'track three playing',
		);
		assert.equal(h.bridge.ops('playTrack').at(-1).params.catalogId, tracks[2].catalogId);
		const secondAdvanceQueues = h.queues.slice(queuesAfterSecond);
		assert.ok(secondAdvanceQueues.some((queue) => queue.index === 2));
		const secondAdvanceStates = h.states.slice(statesAfterSecond);
		assert.ok(
			secondAdvanceStates.some(
				(entry) => entry.state?.loading === true && entry.state?.index === 2,
			),
		);
	});
});

describe('WindowsMusicDaemonServer shutdown lifecycle', () => {
	it('shuts down and quits the bridge after the last client disconnects and idleMs elapses', async () => {
		let shutdowns = 0;
		const h = await createServerHarness({
			graceMs: 120,
			onShutdown: () => {
				shutdowns += 1;
			},
		});
		let client;
		try {
			client = await openClient(h.record);
			await sleep(220);
			assert.equal(shutdowns, 0, 'idle timer must be cancelled while a client is connected');
			assert.equal(h.bridge.disposed, 0);

			client.socket.destroy();
			await waitFor(() => shutdowns === 1, 'idle shutdown', 1500);
			assert.equal(h.bridge.disposed, 1);
			assert.equal(h.bridge.ops('quit').length, 1);
			assert.equal(fs.existsSync(h.server.discoveryPath), false);
		} finally {
			if (client) {
				client.socket.destroy();
			}
			await cleanupServer(h);
		}
	});

	it('replies ok to the graceful shutdown op and shuts down cleanly', async () => {
		let shutdowns = 0;
		const h = await createServerHarness({
			graceMs: 5000,
			onShutdown: () => {
				shutdowns += 1;
			},
		});
		let client;
		try {
			client = await openClient(h.record);
			const reply = await client.call('shutdown');
			assert.equal(reply, true);
			await waitFor(() => shutdowns === 1, 'shutdown callback');
			await client.waitClosed();
			assert.equal(h.bridge.disposed, 1);
			assert.equal(h.bridge.ops('quit').length, 1);
			assert.equal(fs.existsSync(h.server.discoveryPath), false);
		} finally {
			if (client) {
				client.socket.destroy();
			}
			await cleanupServer(h);
		}
	});
});

describe('WindowsMusicDaemonBackend integration', () => {
	class FakeDaemonClient {
		constructor() {
			this.calls = [];
			this.handlers = new Set();
			this.opHandlers = new Map();
			this.opCounts = new Map();
			this.disposeCalls = 0;
			this.isConnected = true;
		}

		onEvent(handler) {
			this.handlers.add(handler);
			return () => this.handlers.delete(handler);
		}

		emit(event, value) {
			for (const handler of [...this.handlers]) {
				handler(event, value);
			}
		}

		replace(op, handler) {
			this.opHandlers.set(op, handler);
			return this;
		}

		ops(op) {
			return this.calls.filter((call) => call.op === op);
		}

		async ensureConnected() {
			this.isConnected = true;
		}

		async call(op, params = {}, timeoutMs) {
			const record = { op, params, timeoutMs };
			this.calls.push(record);
			const count = (this.opCounts.get(op) ?? 0) + 1;
			this.opCounts.set(op, count);
			const handler = this.opHandlers.get(op);
			return handler ? await handler(params, count, record) : undefined;
		}

		dispose() {
			this.disposeCalls += 1;
			this.handlers.clear();
		}
	}

	function createBackendHarness() {
		const daemonClient = new FakeDaemonClient();
		const tokens = {
			hasCachedUserToken: async () => true,
			getUserToken: async () => 'token',
		};
		const webBridge = {
			isAttached: false,
			attach: async () => undefined,
		};
		const authDelegate = {
			dispose() {},
			hideWindow: async () => undefined,
			authState: async () => ({ authorized: true, running: true }),
			attachHidden: async () => ({ authorized: true, running: true }),
		};
		const backend = new WindowsMusicDaemonBackend({
			storefront: 'jp',
			daemonClient,
			tokens,
			webBridge,
			authDelegate,
		});
		const pushes = [];
		const queueSyncs = [];
		backend.onStatePush((state, meta) => pushes.push({ state, meta }));
		backend.onQueueSync((tracks, currentIndex, meta) =>
			queueSyncs.push({ tracks, currentIndex, meta }),
		);
		return { backend, daemonClient, pushes, queueSyncs };
	}

	it('forwards queue/state events and all playback commands to the daemon client', async () => {
		const h = createBackendHarness();
		const t1 = track(1, { id: 'i.b1', catalogId: 'cat.b1', album: 'Album A', trackNumber: 1 });
		const t2 = track(2, { id: 'i.b2', catalogId: 'cat.b2', album: 'Album B', trackNumber: 1 });
		const playing = {
			trackId: t1.id,
			catalogId: t1.catalogId,
			title: t1.title,
			artist: t1.artist,
			album: t1.album,
			positionMs: 10000,
			durationMs: t1.durationMs,
			paused: false,
			index: 0,
			queueLength: 2,
			volume: 0.5,
		};

		h.daemonClient.emit('hello', {
			queue: {
				tracks: [t1, t2],
				original: [t1, t2],
				index: 0,
				repeat: 'off',
				shuffled: false,
				origin: 'extension',
				version: 1,
			},
			state: playing,
			stateCode: 2,
		});

		assert.equal(h.pushes.length, 1);
		assert.equal(h.pushes[0].state.title, t1.title);
		assert.equal(h.pushes[0].meta.stateCode, 2);
		assert.equal(h.queueSyncs.length, 1);
		assert.deepEqual(h.queueSyncs[0].tracks, [t1, t2]);
		assert.equal(h.queueSyncs[0].currentIndex, 0);
		assert.equal(h.queueSyncs[0].meta.version, 1);

		h.daemonClient.emit('queue', {
			tracks: [t2, t1],
			original: [t1, t2],
			index: 1,
			repeat: 'one',
			shuffled: true,
			origin: 'extension',
			version: 2,
		});
		assert.equal(h.queueSyncs.length, 2);
		assert.equal(h.queueSyncs[1].currentIndex, 1);
		assert.equal(h.queueSyncs[1].meta.repeat, 'one');
		assert.equal(h.queueSyncs[1].meta.shuffled, true);
		assert.deepEqual(h.queueSyncs[1].tracks, [t2, t1]);

		h.daemonClient.emit('state', {
			state: { ...playing, trackId: t2.id, title: t2.title, index: 1 },
			stateCode: 2,
		});
		assert.equal(h.pushes.length, 2);
		assert.equal(h.pushes[1].state.title, t2.title);
		assert.equal(h.pushes[1].state.index, 1);

		await h.backend.setQueue([t1, t2], 1, {
			shuffled: true,
			original: [t1, t2],
			repeat: 'all',
		});
		const setQueueCall = h.daemonClient.ops('setQueue')[0];
		assert.equal(setQueueCall.timeoutMs, 45000);
		assert.equal(setQueueCall.params.startAt, 1);
		assert.equal(setQueueCall.params.shuffled, true);
		assert.equal(setQueueCall.params.repeat, 'all');
		assert.equal(setQueueCall.params.tracks.length, 2);
		assert.equal(setQueueCall.params.original.length, 2);

		await h.backend.jump(1);
		const jumpCall = h.daemonClient.ops('jump')[0];
		assert.equal(jumpCall.timeoutMs, 45000);
		assert.deepEqual(jumpCall.params, { index: 1 });

		await h.backend.setShuffleMode(true);
		assert.equal(h.daemonClient.ops('setShuffle')[0].timeoutMs, 8000);
		assert.deepEqual(h.daemonClient.ops('setShuffle')[0].params, { enabled: true });

		await h.backend.setRepeatMode('one');
		assert.equal(h.daemonClient.ops('setRepeat')[0].timeoutMs, 8000);
		assert.deepEqual(h.daemonClient.ops('setRepeat')[0].params, { mode: 'one' });
	});

	it('publishes optimistic seek state and coalesces rapid volume changes', async () => {
		const h = createBackendHarness();
		const t1 = track(1, { id: 'i.v1', catalogId: 'cat.v1', title: 'Volume Song' });
		const playing = {
			trackId: t1.id,
			catalogId: t1.catalogId,
			title: t1.title,
			artist: t1.artist,
			album: t1.album,
			positionMs: 10000,
			durationMs: t1.durationMs,
			paused: false,
			index: 0,
			queueLength: 1,
			volume: 0.5,
		};
		h.daemonClient.emit('hello', {
			queue: {
				tracks: [t1],
				original: [t1],
				index: 0,
				repeat: 'off',
				shuffled: false,
				origin: 'extension',
				version: 1,
			},
			state: playing,
			stateCode: 2,
		});
		h.pushes.length = 0;

		h.daemonClient.replace('seek', (params) => ({
			...playing,
			positionMs: Math.round(params.positionMs),
		}));
		await h.backend.seek(30000);
		const seekCall = h.daemonClient.ops('seek')[0];
		assert.equal(seekCall.timeoutMs, 6000);
		assert.deepEqual(seekCall.params, { positionMs: 30000 });
		assert.ok(h.pushes.length >= 1);
		assert.equal(h.pushes[0].state.positionMs, 30000);
		assert.equal(h.pushes[0].meta.stateCode, 2);
		assert.equal(h.pushes.at(-1).state.positionMs, 30000);

		h.pushes.length = 0;
		const resolvers = [];
		h.daemonClient.replace('volume', (params, count) => {
			if (count === 1) {
				return new Promise((resolve) => resolvers.push(resolve));
			}
			return Promise.resolve({ ...playing, volume: params.level });
		});

		const first = h.backend.setVolume(0.2);
		const second = h.backend.setVolume(0.4);
		const third = h.backend.setVolume(0.8);
		assert.equal(h.daemonClient.ops('volume').length, 1);
		assert.equal(h.daemonClient.ops('volume')[0].timeoutMs, 6000);
		assert.equal(h.daemonClient.ops('volume')[0].params.level, 0.2);
		resolvers[0]({ ...playing, volume: 0.2 });
		await Promise.all([first, second, third]);
		assert.deepEqual(
			h.daemonClient.ops('volume').map((call) => call.params.level),
			[0.2, 0.8],
		);
		assert.equal(h.pushes.at(-1).state.volume, 0.8);
		assert.equal(h.pushes.at(-1).meta.stateCode, 2);
	});

	it('replaces daemon queue via setQueue when jump() is called against a drifted daemon queue', async () => {
		const h = createBackendHarness();
		const oldTrack = track(1, { id: 'i.old1', catalogId: 'cat.old1', title: 'Old Song' });
		const newTrack1 = track(2, { id: 'i.new1', catalogId: 'cat.new1', title: 'New Song 1' });
		const newTrack2 = track(3, { id: 'i.new2', catalogId: 'cat.new2', title: 'New Song 2' });
		h.daemonClient.emit('hello', {
			queue: {
				tracks: [oldTrack],
				original: [oldTrack],
				index: 0,
				repeat: 'off',
				shuffled: false,
				origin: 'extension',
				version: 1,
			},
			state: undefined,
			stateCode: 0,
		});

		await h.backend.jump(1, [newTrack1, newTrack2]);
		assert.equal(h.daemonClient.ops('jump').length, 0, 'must not jump into stale daemon queue');
		assert.equal(h.daemonClient.ops('setQueue').length, 1, 'must replace drifted daemon queue via setQueue');
		assert.equal(h.daemonClient.ops('setQueue')[0].params.startAt, 1);
		assert.deepEqual(
			h.daemonClient.ops('setQueue')[0].params.tracks.map((t) => t.id),
			[newTrack1.id, newTrack2.id],
		);
	});
});
