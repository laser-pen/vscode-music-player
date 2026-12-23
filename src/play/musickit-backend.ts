import type { NowPlaying, RepeatMode, Track } from '../core/model';
import type {
	AuthState,
	BackendCapabilities,
	PlaybackBackend,
	PlaybackSnapshot,
	StatePushMeta,
} from './backend';
import type { CdpBridge } from './bridge';

const SNAPSHOT_FN = `function __mpSnapshot() {
	const mk = window.MusicKit && window.MusicKit.getInstance ? window.MusicKit.getInstance() : undefined;
	if (!mk) { return { ready: false }; }
	const idx = typeof mk.nowPlayingItemIndex === 'number' ? mk.nowPlayingItemIndex : -1;
	// MusicKit v3 updates nowPlayingItemIndex and resets currentPlaybackTime=0 at
	// the exact gapless audio boundary, while mk.nowPlayingItem lags behind by
	// ~1.0-1.2s. Reading mk.queue.items[idx] switches track metadata at 0ms!
	const qItem = idx >= 0 && mk.queue && Array.isArray(mk.queue.items) ? mk.queue.items[idx] : undefined;
	const item = qItem || mk.nowPlayingItem;
	const attrs = item && item.attributes ? item.attributes : undefined;
	const mkItemStale = !!(qItem && mk.nowPlayingItem && qItem.id !== mk.nowPlayingItem.id);
	// Bluetooth headphones / Windows SMTC pause or resume the underlying <audio>
	// element directly; inspect <audio> ONLY (NEVER <video>, because
	// beta.music.apple.com renders muted looping animated cover <video> elements
	// that stay paused=false even when music is paused!).
	const mediaEls = document.querySelectorAll('audio');
	let activeEl = null;
	for (let i = 0; i < mediaEls.length; i++) {
		const el = mediaEls[i];
		if (el.currentSrc || el.src || el.readyState >= 1) {
			if (!el.paused && !el.ended) {
				activeEl = el;
				break;
			}
			if (!activeEl || (activeEl.ended && !el.ended)) {
				activeEl = el;
			}
		}
	}
	const mkPlaying = !!mk.isPlaying;
	const playing = activeEl && activeEl.readyState >= 2 && !activeEl.ended
		? !activeEl.paused
		: mkPlaying;
	const attrDuration = attrs && typeof attrs.durationInMillis === 'number' ? attrs.durationInMillis / 1000 : 0;
	const mkDur = typeof mk.currentPlaybackDuration === 'number' && mk.currentPlaybackDuration > 0
		? mk.currentPlaybackDuration
		: 0;
	// Prefer exact millisecond attrDuration whenever mk.nowPlayingItem is still
	// lagging behind qItem or mkDur is just an integer-rounded copy of attrDuration.
	const rawDur = attrDuration > 0 && (mkItemStale || !mkDur || Math.abs(mkDur - attrDuration) <= 2)
		? attrDuration
		: (mkDur || attrDuration);
	let time = typeof mk.currentPlaybackTime === 'number' && Number.isFinite(mk.currentPlaybackTime)
		? Math.max(0, mk.currentPlaybackTime)
		: 0;
	if (rawDur > 0 && time > rawDur + 1) {
		time = 0;
	}
	if (!window.__mpAudioSR && typeof (window.AudioContext || window.webkitAudioContext) === 'function') {
		try {
			const Ctx = window.AudioContext || window.webkitAudioContext;
			const ctx = new Ctx();
			window.__mpAudioSR = ctx.sampleRate || 44100;
			if (typeof ctx.close === 'function') { ctx.close().catch(() => {}); }
		} catch {
			window.__mpAudioSR = 44100;
		}
	}
	const playParams = attrs && attrs.playParams ? attrs.playParams : undefined;
	const catalogId = playParams && playParams.catalogId ? String(playParams.catalogId) : undefined;
	const bitrate = typeof mk.bitrate === 'number' && mk.bitrate > 0 ? mk.bitrate : 256;
	const flavor = item && item.flavor ? String(item.flavor) : undefined;
	return {
		ready: true,
		authorized: !!mk.isAuthorized,
		state: mk.playbackState,
		playing,
		time,
		duration: rawDur,
		index: idx,
		queueLength: mk.queue ? mk.queue.length : 0,
		volume: typeof mk.volume === 'number' ? mk.volume : (activeEl ? activeEl.volume : 1),
		id: item ? item.id : undefined,
		catalogId,
		bitrate,
		sampleRate: window.__mpAudioSR || 44100,
		flavor,
		title: attrs ? attrs.name : undefined,
		artist: attrs ? attrs.artistName : undefined,
		album: attrs ? attrs.albumName : undefined,
		artwork: attrs && attrs.artwork ? attrs.artwork.url : undefined,
	};
}`;

const READ_STATE = `(() => { ${SNAPSHOT_FN}; return JSON.stringify(__mpSnapshot()); })()`;

/**
 * Installs idempotent MusicKit + DOM <audio> capture listeners AND a zero-IPC
 * in-page state-diff watcher (including duration & time-jump detection) so
 * auto-advance to the next track, headphone pause/play, seek, and volume
 * changes push immediately via `__mpPush`.
 */
const INSTALL_PUSH_HOOK = `(() => {
	const mk = window.MusicKit && window.MusicKit.getInstance ? window.MusicKit.getInstance() : undefined;
	if (!mk || typeof window.__mpPush !== 'function') { return false; }
	${SNAPSHOT_FN}
	const HOOK_VER = 6;
	if (window.__mpHookVer === HOOK_VER && typeof window.__mpEmitNow === 'function') {
		window.__mpEmitNow();
		return true;
	}
	if (window.__mpPollTimer) {
		clearInterval(window.__mpPollTimer);
		window.__mpPollTimer = 0;
	}
	let pending = 0;
	let lastSig = '';
	let lastTrackId = '';
	let lastTime = 0;
	let lastTimeAt = 0;
	const makeSig = (snap) => [
		snap.authorized,
		snap.playing,
		snap.state,
		snap.id,
		snap.index,
		Math.round(snap.duration || 0),
		Math.round((snap.volume ?? 1) * 100),
	].join('|');
	const pushNow = () => {
		try {
			const snap = __mpSnapshot();
			lastSig = makeSig(snap);
			lastTrackId = snap.id || '';
			lastTime = snap.time || 0;
			lastTimeAt = performance.now();
			window.__mpPush(JSON.stringify(snap));
		} catch {}
	};
	const emit = () => {
		if (pending) { return; }
		pending = setTimeout(() => {
			pending = 0;
			pushNow();
		}, 20);
	};
	const emitTrackTransition = () => {
		emit();
		setTimeout(pushNow, 180);
		setTimeout(pushNow, 520);
	};
	if (!window.__mpMkBoundV3) {
		const stateEvents = [
			'playbackStateDidChange',
			'playbackVolumeDidChange',
			'playbackDurationDidChange',
			'authorizationStatusDidChange',
		];
		for (const ev of stateEvents) {
			try { mk.addEventListener(ev, emit); } catch {}
		}
		const trackEvents = [
			'nowPlayingItemDidChange',
			'mediaItemDidChange',
			'mediaItemStateDidChange',
			'queuePositionDidChange',
		];
		for (const ev of trackEvents) {
			try { mk.addEventListener(ev, emitTrackTransition); } catch {}
		}
		window.__mpMkBoundV3 = true;
	}
	if (!window.__mpDomBoundV3) {
		for (const ev of ['play', 'pause', 'playing', 'ended', 'seeked', 'volumechange']) {
			document.addEventListener(ev, emitTrackTransition, true);
		}
		window.__mpDomBoundV3 = true;
	}
	// Lightweight in-page diff watcher: zero CDP traffic while steady, catches
	// gapless track transitions, duration settlement, and unexpected time jumps
	// within <=120ms.
	window.__mpPollTimer = setInterval(() => {
		try {
			const snap = __mpSnapshot();
			const sig = makeSig(snap);
			const now = performance.now();
			const elapsed = (now - lastTimeAt) / 1000;
			const expectedTime = snap.playing ? lastTime + elapsed : lastTime;
			const timeJumped = Math.abs((snap.time || 0) - expectedTime) > 1.6;
			if (sig !== lastSig || timeJumped) {
				const trackChanged = (snap.id || '') !== lastTrackId;
				lastSig = sig;
				lastTrackId = snap.id || '';
				lastTime = snap.time || 0;
				lastTimeAt = now;
				window.__mpPush(JSON.stringify(snap));
				if (trackChanged) {
					setTimeout(pushNow, 250);
				}
			}
		} catch {}
	}, 120);
	window.__mpHookVer = HOOK_VER;
	window.__mpEmitNow = pushNow;
	pushNow();
	return true;
})()`;

const isAuthorized = `(() => {
	try {
		return !!window.MusicKit.getInstance().isAuthorized;
	} catch (e) { return false; }
})()`;

const isReady = `(() => {
	try {
		const mk = window.MusicKit.getInstance();
		return typeof mk.isAuthorized === 'boolean';
	} catch (e) { return false; }
})()`;

const AUTH_STATE = `(() => {
	try {
		const mk = window.MusicKit.getInstance();
		const trigger = document.querySelector('[data-testid="account-menu-trigger"]');
		const img = trigger ? trigger.querySelector('img') : null;
		return JSON.stringify({
			authorized: !!mk.isAuthorized,
			status: mk.authorizationStatus,
			canAuthorize: typeof mk.canAuthorize === 'function' ? !!mk.canAuthorize() : false,
			canUnauthorize: typeof mk.canUnauthorize === 'function' ? !!mk.canUnauthorize() : false,
			storefront: mk.storefrontId || null,
			avatarUrl: img ? img.src : null,
		});
	} catch (e) {
		return JSON.stringify({ authorized: false, status: -1, error: String(e) });
	}
})()`;

const AUTHORIZE = `(() => {
	try {
		const mk = window.MusicKit.getInstance();
		if (mk.isAuthorized) { return 'already'; }
		mk.authorize().catch(() => {});
		return 'opened';
	} catch (e) { return 'error:' + e.message; }
})()`;

export type { AuthState } from './backend';

export interface RawState {
	ready: boolean;
	authorized?: boolean;
	state?: number;
	playing?: boolean;
	time?: number;
	duration?: number;
	index?: number;
	queueLength?: number;
	volume?: number;
	id?: string;
	catalogId?: string;
	bitrate?: number;
	sampleRate?: number;
	bitDepth?: number;
	codec?: string;
	flavor?: string;
	title?: string;
	artist?: string;
	album?: string;
	artwork?: string;
}

/** Keep MusicKit's active queue compact so setQueue resolves fast instead of hydrating 100+ songs. */
const WINDOW_BACK = 5;
const WINDOW_AHEAD = 35;

export class MusicKitBackend implements PlaybackBackend {
	private queueWindow: { fullIds: string[]; offset: number; length: number } | undefined;
	private verifiedReady = false;
	private readonly pushHandlers = new Set<(state: NowPlaying | undefined, meta?: StatePushMeta) => void>();

	readonly capabilities: BackendCapabilities;

	constructor(
		private readonly bridge: CdpBridge,
		private readonly storefront: string,
		private readonly origin: string,
		private readonly onWarmToken?: (force?: boolean) => Promise<void>,
	) {
		this.capabilities = {
			id: 'browser',
			label: 'Apple Music 网页引擎 (Browser CDP)',
			engineLabel: origin,
			requiresSignIn: true,
			supportsLossless: false,
			supportsLibraryManage: false,
			supportsCatalogSearch: false,
			supportsForYou: false,
		};
		this.bridge.onPush((payload) => {
			try {
				const raw = JSON.parse(payload) as RawState;
				const parsed = this.toNowPlaying(raw);
				const meta: StatePushMeta = {
					stateCode: raw.state,
					authorized: typeof raw.authorized === 'boolean' ? raw.authorized : undefined,
				};
				for (const handler of this.pushHandlers) {
					handler(parsed, meta);
				}
			} catch {
				// Ignore malformed push frames.
			}
		});
	}

	get isConnected(): boolean {
		return this.bridge.isAttached;
	}

	dispose(): void {
		this.pushHandlers.clear();
		this.bridge.dispose();
	}

	async warmCredentials(force = false): Promise<void> {
		if (this.onWarmToken) {
			await this.onWarmToken(force);
		}
	}

	onStatePush(handler: (state: NowPlaying | undefined, meta?: StatePushMeta) => void): () => void {
		this.pushHandlers.add(handler);
		return () => this.pushHandlers.delete(handler);
	}

	private toNowPlaying(raw: RawState): NowPlaying | undefined {
		if (!raw.ready || !raw.id) {
			return undefined;
		}
		const rawIdx = typeof raw.index === 'number' ? raw.index : -1;
		const mappedIndex =
			rawIdx >= 0 && this.queueWindow ? rawIdx + this.queueWindow.offset : rawIdx;
		const codecRaw = (raw.codec || (raw.flavor && /alac|lossless/i.test(raw.flavor) ? 'ALAC' : 'AAC')).toUpperCase();
		const isLosslessCodec = /^(ALAC|FLAC|PCM|WAV|DSD)$/.test(codecRaw);
		const sampleRateHz = typeof raw.sampleRate === 'number' && raw.sampleRate > 0 ? raw.sampleRate : 44100;
		const bitDepth = typeof raw.bitDepth === 'number' && raw.bitDepth > 0 ? raw.bitDepth : isLosslessCodec ? 16 : undefined;
		const bitrateKbps = typeof raw.bitrate === 'number' && raw.bitrate > 0 ? raw.bitrate : 256;
		// Sony / JAS Hi-Res Audio standard: lossless codec + >= 88.2/96 kHz + >= 24-bit
		const streamTier: 'hi-res-lossless' | 'lossless' | 'lossy' = isLosslessCodec
			? sampleRateHz >= 88200 && (bitDepth ?? 16) >= 24
				? 'hi-res-lossless'
				: 'lossless'
			: 'lossy';
		return {
			trackId: raw.id,
			catalogId: raw.catalogId,
			title: raw.title ?? '',
			artist: raw.artist ?? '',
			album: raw.album ?? '',
			artworkUrl: raw.artwork,
			positionMs: Math.round((raw.time ?? 0) * 1000),
			durationMs: Math.round((raw.duration ?? 0) * 1000),
			paused: !raw.playing,
			index: mappedIndex,
			queueLength: this.queueWindow ? this.queueWindow.fullIds.length : (raw.queueLength ?? 0),
			volume: raw.volume ?? 1,
			audioQuality: {
				codec: codecRaw,
				bitrateKbps: isLosslessCodec ? undefined : bitrateKbps,
				sampleRateHz,
				bitDepth,
				streamTier,
				webCapped: !isLosslessCodec,
			},
		};
	}

	async installPushHook(): Promise<void> {
		try {
			await this.bridge.evaluate(INSTALL_PUSH_HOOK);
		} catch {
			// Fallback polling still keeps UI updated.
		}
	}

	async authState(): Promise<AuthState> {
		if (!(await this.bridge.probe())) {
			this.verifiedReady = false;
			return { authorized: false, running: false };
		}
		try {
			const raw = await this.bridge.evaluate<string>(AUTH_STATE);
			const parsed = JSON.parse(raw) as {
				authorized: boolean;
				storefront?: string;
				avatarUrl?: string;
			};
			if (parsed.authorized) {
				this.verifiedReady = true;
				void this.installPushHook();
			} else {
				this.verifiedReady = false;
			}
			return {
				authorized: parsed.authorized,
				running: true,
				storefront: parsed.storefront ?? undefined,
				avatarUrl: parsed.avatarUrl ?? undefined,
			};
		} catch {
			this.verifiedReady = false;
			return { authorized: false, running: true };
		}
	}

	async attachHidden(): Promise<AuthState> {
		this.verifiedReady = false;
		await this.bridge.attach('hidden');
		const auth = await this.authState();
		if (auth.authorized) {
			this.verifiedReady = true;
			await this.installPushHook();
		}
		return auth;
	}

	async signIn(): Promise<void> {
		this.verifiedReady = false;
		await this.bridge.attach('visible');
		const deadline = Date.now() + 30_000;
		while (Date.now() < deadline) {
			if (await this.bridge.evaluate<boolean>(isReady)) {
				break;
			}
			await new Promise((r) => setTimeout(r, 250));
		}
		const result = await this.bridge.evaluate<string>(AUTHORIZE);
		if (result.startsWith('error:')) {
			throw new Error(`无法打开 Apple Music 登录页（${result}）`);
		}
	}

	async signOut(): Promise<void> {
		this.queueWindow = undefined;
		this.verifiedReady = false;
		if (!(await this.bridge.probe())) {
			return;
		}
		try {
			await this.bridge.evaluate(
				`(async () => {
					const mk = window.MusicKit.getInstance();
					if (typeof mk.unauthorize === 'function') { await mk.unauthorize(); }
				})()`,
			);
		} catch {
			// fall through to cookie clearing
		}
		await this.bridge.send('Network.clearBrowserCookies').catch(() => undefined);
		await this.bridge.evaluate('location.reload()').catch(() => undefined);
	}

	async hideWindow(): Promise<void> {
		if (!this.bridge.isAttached) {
			return;
		}
		this.verifiedReady = false;
		await this.bridge.attach('hidden');
		await this.installPushHook();
		this.verifiedReady = true;
	}

	/**
	 * Fast-path readiness check: once authorized and attached, returns in 0ms
	 * with zero extra CDP roundtrips so Play/Pause/Next/Prev/Seek stay snappy.
	 */
	async ensureReady(): Promise<CdpBridge> {
		if (this.verifiedReady && this.bridge.isAttached) {
			return this.bridge;
		}
		if (!(await this.bridge.probe())) {
			await this.bridge.attach('hidden');
		} else if (!this.bridge.isAttached) {
			await this.bridge.attach('hidden');
		}
		const deadline = Date.now() + 30_000;
		while (Date.now() < deadline) {
			if (await this.bridge.evaluate<boolean>(isAuthorized)) {
				await this.installPushHook();
				this.verifiedReady = true;
				return this.bridge;
			}
			await new Promise((r) => setTimeout(r, 300));
		}
		throw new Error('MusicKit 未授权：请先登录 Apple Music');
	}

	/** Runs a page command with one automatic reconnect retry if the socket dropped. */
	private async runFast(expression: string): Promise<void> {
		const cdp = await this.ensureReady();
		try {
			await cdp.evaluate(expression);
		} catch (firstErr) {
			this.verifiedReady = false;
			const retryCdp = await this.ensureReady();
			await retryCdp.evaluate(expression).catch(() => {
				throw firstErr;
			});
		}
	}

	/**
	 * Starts directly at `startAt` inside a compact window using MusicKit's native
	 * `startWith` + `startPlaying`. Fires asynchronously inside the page with a
	 * sequence guard (`__mpNavSeq`) so rapid song clicks never block behind an
	 * earlier track's 1.5–2.5s DRM buffer handshake.
	 */
	async setQueue(tracksOrIds: Track[] | string[], startAt = 0): Promise<void> {
		const ids = tracksOrIds.map((item) => (typeof item === 'string' ? item : item.id));
		if (!ids.length) {
			return;
		}
		const clamped = Math.max(0, Math.min(ids.length - 1, startAt));
		const offset = Math.max(0, clamped - WINDOW_BACK);
		const end = Math.min(ids.length, clamped + WINDOW_AHEAD);
		const slice = ids.slice(offset, end);
		const localStart = clamped - offset;
		this.queueWindow = { fullIds: ids, offset, length: slice.length };

		await this.runFast(
			`(() => {
				const mk = window.MusicKit.getInstance();
				const seq = (window.__mpNavSeq = (window.__mpNavSeq || 0) + 1);
				Promise.resolve(mk.setQueue({ songs: ${JSON.stringify(slice)}, startWith: ${localStart}, startPlaying: true }))
					.then(() => {
						if (window.__mpNavSeq !== seq) { return; }
						if (mk.nowPlayingItemIndex !== ${localStart}) {
							return mk.changeToMediaAtIndex(${localStart});
						}
					})
					.then(() => {
						if (window.__mpNavSeq !== seq) { return; }
						if (!mk.isPlaying) { return mk.play(); }
					})
					.catch(() => {});
				return true;
			})()`,
		);
	}

	async play(): Promise<void> {
		await this.runFast(
			`(() => {
				const mk = window.MusicKit.getInstance();
				const el = document.querySelector('audio');
				if (el && el.paused && el.readyState >= 2 && mk.isPlaying) {
					Promise.resolve(el.play()).catch(() => {});
					return true;
				}
				Promise.resolve(mk.play()).catch(() => {});
				return true;
			})()`,
		);
	}

	async pause(): Promise<void> {
		await this.runFast(
			`(() => {
				const mk = window.MusicKit.getInstance();
				Promise.resolve(mk.pause()).catch(() => {});
				const el = document.querySelector('audio');
				if (el && !el.paused) { el.pause(); }
				return true;
			})()`,
		);
	}

	invalidateQueueWindow(): void {
		this.queueWindow = undefined;
	}

	async setRepeatMode(mode: RepeatMode): Promise<void> {
		if (!(await this.bridge.probe())) {
			return;
		}
		const mkMode = mode === 'one' ? 1 : mode === 'all' ? 2 : 0;
		await this.bridge
			.evaluate(`(() => { try { window.MusicKit.getInstance().repeatMode = ${mkMode}; } catch {} })()`)
			.catch(() => undefined);
	}

	async jump(index: number, tracksOrIds?: Track[] | string[]): Promise<void> {
		const fullIds = tracksOrIds?.map((item) => (typeof item === 'string' ? item : item.id));
		if (this.queueWindow) {
			const local = index - this.queueWindow.offset;
			const targetId = fullIds?.[index];
			const windowDrifted =
				!!fullIds &&
				fullIds.length > 0 &&
				(fullIds.length !== this.queueWindow.fullIds.length ||
					(!!targetId && this.queueWindow.fullIds[index] !== targetId));
			if (windowDrifted || local < 0 || local >= this.queueWindow.length) {
				await this.setQueue(fullIds ?? this.queueWindow.fullIds, index);
				return;
			}
			await this.runFast(
				`(() => {
					const mk = window.MusicKit.getInstance();
					const seq = (window.__mpNavSeq = (window.__mpNavSeq || 0) + 1);
					Promise.resolve(mk.changeToMediaAtIndex(${local}))
						.then(() => {
							if (window.__mpNavSeq !== seq) { return; }
							if (!mk.isPlaying) { return mk.play(); }
						})
						.catch(() => {});
					return true;
				})()`,
			);
			return;
		}
		if (fullIds && fullIds.length) {
			await this.setQueue(fullIds, index);
			return;
		}
		await this.runFast(
			`(() => {
				const mk = window.MusicKit.getInstance();
				Promise.resolve(mk.changeToMediaAtIndex(${index})).catch(() => {});
				return true;
			})()`,
		);
	}

	async seek(positionMs: number): Promise<void> {
		await this.runFast(
			`(() => {
				Promise.resolve(window.MusicKit.getInstance().seekToTime(${positionMs / 1000})).catch(() => {});
				return true;
			})()`,
		);
	}

	async setVolume(volume: number): Promise<void> {
		await this.runFast(
			`(() => { window.MusicKit.getInstance().volume = ${Math.max(0, Math.min(1, volume))}; return true; })()`,
		);
	}

	parseRawState(raw: RawState): NowPlaying | undefined {
		return this.toNowPlaying(raw);
	}

	async rawState(): Promise<RawState | undefined> {
		try {
			return JSON.parse(await this.bridge.evaluate<string>(READ_STATE)) as RawState;
		} catch {
			return undefined;
		}
	}

	async snapshot(): Promise<PlaybackSnapshot> {
		const raw = await this.rawState();
		return {
			state: raw ? this.toNowPlaying(raw) : undefined,
			stateCode: raw?.state,
		};
	}

	async state(): Promise<NowPlaying | undefined> {
		const raw = await this.rawState();
		return raw ? this.toNowPlaying(raw) : undefined;
	}
}
