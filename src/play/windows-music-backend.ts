import type { AudioQualityInfo, NowPlaying, RepeatMode, Track } from '../core/model';
import type { TokenManager } from '../api/tokens';
import { diagnostics } from '../diagnostics';
import type {
	AuthState,
	BackendCapabilities,
	PlaybackBackend,
	PlaybackSnapshot,
	StatePushMeta,
} from './backend';
import type { CdpBridge } from './bridge';
import type { MusicKitBackend } from './musickit-backend';
import { isWindowsMusicAppInstalled } from './windows-music-client';
import type { WindowsMusicBridge } from './windows-music-bridge';

interface WinRawState {
	running: boolean;
	session: boolean;
	status: string;
	title: string;
	artist: string;
	album: string;
	positionMs: number;
	durationMs: number;
	volume?: number;
	muted?: boolean;
	audioBadge?: string;
}

interface WinVolumeResult {
	volume?: number;
	muted?: boolean;
	applied?: boolean;
}

interface ClientArtworkInfo {
	artworkUrl?: string;
	album?: string;
	artist?: string;
}

interface WinPlayResult extends WinRawState {
	ok?: boolean;
	requestedTitle?: string;
	navigated?: boolean;
	targetIdx?: number;
	landedIdx?: number;
}

export interface WinQueueItem {
	title: string;
	artist: string;
	album: string;
	durationMs: number;
	source?: 'upnext' | 'autoplay';
}

export interface WinQueueResult {
	items: WinQueueItem[];
}

export interface WindowsMusicBackendDeps {
	storefront: string;
	bridge: WindowsMusicBridge;
	tokens: TokenManager;
	webBridge: CdpBridge;
	authDelegate: MusicKitBackend;
	resolveCatalogIds?: (ids: string[]) => Promise<Record<string, string>>;
	resolveArtwork?: (
		title: string,
		artist: string,
	) => Promise<{ artworkUrl?: string; album?: string; artist?: string } | undefined>;
}

function normalizeText(value: string | undefined): string {
	return (value ?? '').trim().toLowerCase().normalize('NFKC');
}

function bridgeTitleOf(track: Track): string {
	return track.nativeTitle || track.title;
}

function bridgeArtistOf(track: Track): string {
	return track.nativeArtist || track.artist || '';
}

function bridgeAlbumOf(track: Track): string {
	return track.nativeAlbum || track.album;
}

function trackTitleKeys(track: Track): string[] {
	return Array.from(
		new Set(
			[track.title, track.nativeTitle]
				.map((value) => normalizeText(value))
				.filter((value) => !!value),
		),
	);
}

function splitClientArtist(rawArtist: string): { artist: string; album?: string } {
	const match = rawArtist.match(/^(.*?)\s+—\s+(.*)$/) ?? rawArtist.match(/^(.*?)\s+-\s+(.*)$/);
	if (match) {
		return { artist: match[1].trim(), album: match[2].trim() };
	}
	return { artist: rawArtist.trim() };
}

function isTransientClientTitle(title: string | undefined): boolean {
	const text = (title ?? '').trim();
	if (!text) {
		return true;
	}
	return /^(正在载入|正在加载|正在连接|正在缓冲|loading|connecting|buffering)[.…\s]*$/i.test(text);
}

/** Maps the Windows client's playback quality badge onto the shared NowPlaying quality shape. */
function parseClientAudioQuality(badge: string | undefined): AudioQualityInfo | undefined {
	const text = (badge ?? '').trim().toLowerCase();
	if (!text) {
		return undefined;
	}
	if (/杜比全景声|dolby\s*atmos|atmos/.test(text)) {
		return {
			codec: 'ALAC',
			streamTier: 'lossy',
			catalogTraits: ['atmos'],
			catalogTier: 'atmos',
			webCapped: false,
		};
	}
	if (/高解析度无损|高解析|hi-?res/.test(text)) {
		return {
			codec: 'ALAC',
			sampleRateHz: 96000,
			bitDepth: 24,
			streamTier: 'hi-res-lossless',
			catalogTraits: ['hi-res-lossless'],
			catalogTier: 'hi-res-lossless',
			webCapped: false,
		};
	}
	if (/无损|lossless/.test(text)) {
		return {
			codec: 'ALAC',
			sampleRateHz: 48000,
			bitDepth: 24,
			streamTier: 'lossless',
			catalogTraits: ['lossless'],
			catalogTier: 'lossless',
			webCapped: false,
		};
	}
	return undefined;
}

/**
 * Windows native Apple Music client backend.
 * - Playback data/controls come from SMTC (`Windows.Media.Control`).
 * - Track selection uses a `music://` deep link plus UI Automation to activate the row.
 * - Library data/sign-in still use the existing Apple Music REST + web login path.
 */
export class WindowsMusicBackend implements PlaybackBackend {
	readonly capabilities: BackendCapabilities = {
		id: 'windows-app',
		label: 'Apple Music Windows 客户端（客户端播放）',
		engineLabel: 'Apple Music Windows 客户端',
		requiresSignIn: true,
		supportsLossless: true,
		supportsLibraryManage: true,
		supportsCatalogSearch: true,
		supportsForYou: true,
	};

	private readonly pushHandlers = new Set<(state: NowPlaying | undefined, meta?: StatePushMeta) => void>();
	private readonly queueSyncHandlers = new Set<(tracks: Track[], currentIndex: number) => void>();
	private readonly catalogIdCache = new Map<string, string>();
	private readonly artworkCache = new Map<string, ClientArtworkInfo>();
	private readonly artworkPending = new Set<string>();
	private queueOrigin: 'extension' | 'client' = 'client';
	private clientUpcoming: WinQueueItem[] = [];
	private lastQueueSyncKey = '';
	private lastQueueSyncAt = 0;
	private pendingQueueSyncTimer: ReturnType<typeof setTimeout> | undefined;
	private pendingQueueSyncRaw: WinRawState | undefined;
	private queueSyncPromise: Promise<void> | undefined;
	private syncingClientQueue = false;
	private lastClientTrackKey = '';
	private queueTracks: Track[] = [];
	private currentIndex = -1;
	private repeatMode: RepeatMode = 'off';
	private activeTrackId: string | undefined;
	private activeTrackTitle: string | undefined;
	private activeTrackNativeTitle: string | undefined;
	private activeSmtcTitle: string | undefined;
	private previousTrackId: string | undefined;
	private lastCommandAt = 0;
	private completionInFlightUntil = 0;
	private wasPlayingManagedTrack = false;
	private userPaused = false;
	private lastKnownPositionMs = 0;
	private lastKnownDurationMs = 0;
	private lastPlayingTimestamp = 0;
	private lastVolume = 1;
	private lastMuted = false;
	private lastPublished: NowPlaying | undefined;
	private lastPushSignature = '';
	private pushChain: Promise<void> = Promise.resolve();
	private pendingSeekMs: number | undefined;
	private seekInFlight = false;
	private pendingVolume: number | undefined;
	private volumeInFlight = false;
	private bridgeStartRequested = false;
	private unsubBridgeEvents: (() => void) | undefined;
	private endedQueue = false;
	private navigating = 0;
	private navSeq = 0;
	private queueVersion = 0;
	private connected = false;
	private disposed = false;

	constructor(private readonly deps: WindowsMusicBackendDeps) {
		this.unsubBridgeEvents = this.deps.bridge.onEvent((event, value) => {
			this.handleBridgeEvent(event, value);
		});
	}

	get isConnected(): boolean {
		return this.connected && !this.disposed;
	}

	dispose(): void {
		this.disposed = true;
		this.connected = false;
		this.unsubBridgeEvents?.();
		this.unsubBridgeEvents = undefined;
		this.pushHandlers.clear();
		this.queueSyncHandlers.clear();
		if (this.pendingQueueSyncTimer) {
			clearTimeout(this.pendingQueueSyncTimer);
			this.pendingQueueSyncTimer = undefined;
		}
		this.pendingQueueSyncRaw = undefined;
		this.deps.bridge.dispose();
		this.deps.authDelegate.dispose();
	}

	onStatePush(handler: (state: NowPlaying | undefined, meta?: StatePushMeta) => void): () => void {
		this.pushHandlers.add(handler);
		return () => this.pushHandlers.delete(handler);
	}

	onQueueSync(handler: (tracks: Track[], currentIndex: number) => void): () => void {
		this.queueSyncHandlers.add(handler);
		return () => this.queueSyncHandlers.delete(handler);
	}

	private emitQueueSync(tracks: Track[], currentIndex: number): void {
		for (const fn of this.queueSyncHandlers) {
			try {
				fn([...tracks], currentIndex);
			} catch {
				// ignore listener errors
			}
		}
	}

	private emitPush(state: NowPlaying | undefined, meta?: StatePushMeta): void {
		for (const fn of this.pushHandlers) {
			try {
				fn(state, meta);
			} catch {
				// ignore listener errors
			}
		}
	}

	private publish(state: NowPlaying | undefined, meta?: StatePushMeta): void {
		this.lastPublished = state;
		if (meta?.stateCode !== 10) {
			this.lastPushSignature = '';
		}
		this.emitPush(state, meta);
	}

	private ensureBridgeStarted(): void {
		if (this.bridgeStartRequested || this.disposed) {
			return;
		}
		this.bridgeStartRequested = true;
		void this.deps.bridge.ensureStarted().catch((err) => {
			this.bridgeStartRequested = false;
			diagnostics.warn(
				'windows-music',
				`bridge start failed: ${err instanceof Error ? err.message : String(err)}`,
			);
		});
	}

	private pushSignature(snap: PlaybackSnapshot): string {
		const state = snap.state;
		return [
			snap.stateCode ?? '',
			state?.trackId ?? '',
			state?.paused ? '1' : '0',
			state?.title ?? '',
			state?.durationMs ?? 0,
			state ? Math.round((state.positionMs || 0) / 250) : 0,
			state ? Math.round((state.volume ?? 0) * 100) : 0,
		].join('|');
	}

	private handleBridgeEvent(event: string, value: unknown): void {
		if (this.disposed || event !== 'state' || !value || typeof value !== 'object') {
			return;
		}
		const raw = value as WinRawState;
		this.pushChain = this.pushChain
			.then(async () => {
				if (this.disposed || this.navigating > 0) {
					return;
				}
				const snap = await this.toSnapshot(raw);
				if (this.disposed || this.navigating > 0) {
					return;
				}
				this.maybeAutoSyncClientQueue(raw);
				const signature = this.pushSignature(snap);
				if (snap.stateCode !== 10 && signature === this.lastPushSignature) {
					return;
				}
				this.publish(snap.state, { stateCode: snap.stateCode, authorized: true });
				this.lastPushSignature = snap.stateCode === 10 ? '' : signature;
			})
			.catch(() => undefined);
	}

	private async emitRawState(raw: WinRawState, fallbackCode: number): Promise<void> {
		const snap = await this.toSnapshot(raw);
		if (this.disposed) {
			return;
		}
		this.publish(snap.state, { stateCode: snap.stateCode ?? fallbackCode, authorized: true });
	}

	private publishSynthetic(overrides: Partial<NowPlaying>, stateCode: number): void {
		if (!this.lastPublished) {
			return;
		}
		this.publish({ ...this.lastPublished, ...overrides }, { stateCode, authorized: true });
	}

	// ------------------------------------------------------------ auth (library web session)

	async authState(): Promise<AuthState> {
		if (!isWindowsMusicAppInstalled()) {
			this.connected = false;
			return { authorized: false, running: false, storefront: this.deps.storefront };
		}
		this.ensureBridgeStarted();
		if (await this.deps.tokens.hasCachedUserToken()) {
			this.connected = true;
			if (this.queueTracks.some((t) => !t.artworkUrl)) {
				this.ensureQueueArtworks(this.queueTracks);
			}
			return { authorized: true, running: true, storefront: this.deps.storefront };
		}
		const auth = await this.deps.authDelegate
			.authState()
			.catch(() => ({ authorized: false, running: false } as AuthState));
		if (auth.authorized) {
			await this.warmCredentials(true).catch(() => undefined);
			this.connected = true;
			return {
				...auth,
				authorized: true,
				running: true,
				storefront: auth.storefront ?? this.deps.storefront,
			};
		}
		this.connected = false;
		return { authorized: false, running: auth.running, storefront: this.deps.storefront };
	}

	async attachHidden(): Promise<AuthState> {
		if (!isWindowsMusicAppInstalled()) {
			throw new Error('当前系统未检测到 Apple Music Windows 客户端，请在设置中切换到网页引擎 (browser)。');
		}
		this.ensureBridgeStarted();
		if (await this.deps.tokens.hasCachedUserToken()) {
			this.connected = true;
			if (this.queueTracks.some((t) => !t.artworkUrl)) {
				this.ensureQueueArtworks(this.queueTracks);
			}
			return { authorized: true, running: true, storefront: this.deps.storefront };
		}
		const auth = await this.deps.authDelegate
			.attachHidden()
			.catch(() => ({ authorized: false, running: false } as AuthState));
		if (auth.authorized) {
			await this.warmCredentials(true).catch(() => undefined);
			this.connected = true;
			return {
				...auth,
				authorized: true,
				running: true,
				storefront: auth.storefront ?? this.deps.storefront,
			};
		}
		this.connected = false;
		return { authorized: false, running: auth.running, storefront: this.deps.storefront };
	}

	async warmCredentials(force = false): Promise<void> {
		if (!force && (await this.deps.tokens.hasCachedUserToken())) {
			return;
		}
		if (!this.deps.webBridge.isAttached) {
			await this.deps.webBridge.attach('hidden');
			await this.deps.authDelegate.authState().catch(() => undefined);
		}
		await this.deps.tokens.getUserToken(this.deps.webBridge, force);
	}

	async signIn(): Promise<void> {
		await this.deps.authDelegate.signIn();
	}

	private setActiveTrack(track: Track, smtcTitle?: string): void {
		this.activeTrackId = track.id;
		this.activeTrackTitle = track.title;
		this.activeTrackNativeTitle = track.nativeTitle;
		this.activeSmtcTitle = smtcTitle;
	}

	private clearActiveTrack(): void {
		this.activeTrackId = undefined;
		this.activeTrackTitle = undefined;
		this.activeTrackNativeTitle = undefined;
		this.activeSmtcTitle = undefined;
	}

	async signOut(): Promise<void> {
		await this.deps.authDelegate.signOut().catch(() => undefined);
		this.wasPlayingManagedTrack = false;
		this.clearActiveTrack();
		this.queueTracks = [];
		this.currentIndex = -1;
		this.queueOrigin = 'client';
		this.clientUpcoming = [];
		this.lastQueueSyncKey = '';
		this.lastQueueSyncAt = 0;
		this.lastClientTrackKey = '';
		if (this.pendingQueueSyncTimer) {
			clearTimeout(this.pendingQueueSyncTimer);
			this.pendingQueueSyncTimer = undefined;
		}
		this.pendingQueueSyncRaw = undefined;
		this.connected = false;
	}

	async hideWindow(): Promise<void> {
		if (this.deps.webBridge.isAttached) {
			await this.deps.authDelegate.hideWindow().catch(() => undefined);
		}
		await this.deps.bridge.call('hide', {}, 4_000).catch(() => undefined);
	}

	// ------------------------------------------------------------ queue / playback

	invalidateQueueWindow(): void {
		// The extension owns the queue; no remote queue window to invalidate.
	}

	syncQueueContext(tracks: Track[], currentIndex: number, repeat: RepeatMode): void {
		this.queueTracks = [...tracks];
		this.currentIndex = currentIndex;
		this.repeatMode = repeat;
		if (this.syncingClientQueue) {
			const cur = currentIndex >= 0 ? tracks[currentIndex] : undefined;
			if (cur) {
				const smtc = cur.id === this.activeTrackId ? this.activeSmtcTitle : cur.title;
				this.setActiveTrack(cur, smtc);
			}
		} else {
			this.queueVersion += 1;
			const isClientQueue = tracks.some((t) => t.id.startsWith('win:') || t.id.startsWith('winq:'));
			this.queueOrigin = tracks.length === 0 || isClientQueue ? 'client' : 'extension';
			if (tracks.some((t) => !t.artworkUrl)) {
				this.ensureQueueArtworks(this.queueTracks);
			}
		}
	}

	private currentClientTrackKey(raw?: WinRawState): string {
		const title = raw?.title || this.activeTrackTitle || this.lastPublished?.title || '';
		const artist = raw?.artist || this.lastPublished?.artist || '';
		return `${normalizeText(title)}\u0000${normalizeText(artist)}`;
	}

	private buildClientQueue(raw?: WinRawState): Track[] {
		const rawTitle = raw?.title || this.lastPublished?.title || this.activeTrackTitle || '';
		if (!rawTitle) {
			return [];
		}
		const split = splitClientArtist(raw?.artist || '');
		const published = this.lastPublished;
		const publishedMatches = !!published && normalizeText(published.title) === normalizeText(rawTitle);
		const existing =
			this.findQueuedTrack(rawTitle, raw?.artist, raw?.album)?.track ??
			this.queueTracks.find((t) => t.id === this.activeTrackId || t.id === published?.trackId);
		const currentArt = this.artworkCache.get(
			this.artworkKey(rawTitle, raw?.artist || published?.artist || ''),
		);
		const currentTrack: Track = {
			id:
				(publishedMatches ? published?.trackId : undefined) ??
				existing?.id ??
				`win:${rawTitle}`,
			catalogId: (publishedMatches ? published?.catalogId : undefined) ?? existing?.catalogId,
			title: publishedMatches ? published?.title || rawTitle : rawTitle,
			artist:
				(publishedMatches ? published?.artist : undefined) ||
				existing?.artist ||
				split.artist ||
				raw?.artist ||
				'',
			primaryArtist: existing?.primaryArtist,
			album:
				(publishedMatches ? published?.album : undefined) ||
				raw?.album ||
				existing?.album ||
				split.album ||
				'',
			durationMs:
				(publishedMatches ? published?.durationMs : undefined) ||
				Number(raw?.durationMs) ||
				existing?.durationMs ||
				0,
			artworkUrl:
				(publishedMatches ? published?.artworkUrl : undefined) ??
				existing?.artworkUrl ??
				currentArt?.artworkUrl,
			trackNumber: existing?.trackNumber,
		};
		const upcomingTracks: Track[] = this.clientUpcoming.map((item, idx) => {
			const cachedArt = this.artworkCache.get(this.artworkKey(item.title || '', item.artist || ''));
			return {
				id: `winq:${idx}:${normalizeText(item.title)}`,
				title: item.title || '',
				artist: item.artist || '',
				album: item.album || cachedArt?.album || '',
				durationMs: Number(item.durationMs) > 0 ? Number(item.durationMs) : 0,
				artworkUrl: cachedArt?.artworkUrl,
			};
		});
		return [currentTrack, ...upcomingTracks];
	}

	private ensureQueueArtworks(tracks: Track[]): void {
		const resolver = this.deps.resolveArtwork;
		if (!resolver || this.disposed) {
			return;
		}
		const missing: { title: string; artist: string; key: string }[] = [];
		for (const t of tracks) {
			if (!t.title || t.artworkUrl) {
				continue;
			}
			const key = this.artworkKey(t.title, t.artist || '');
			if (this.artworkCache.has(key) || this.artworkPending.has(key)) {
				continue;
			}
			this.artworkPending.add(key);
			missing.push({ title: t.title, artist: t.artist || '', key });
		}
		if (!missing.length) {
			return;
		}
		const versionAtStart = this.queueVersion;
		let flushTimer: ReturnType<typeof setTimeout> | undefined;
		const scheduleFlush = () => {
			if (flushTimer || this.disposed) {
				return;
			}
			flushTimer = setTimeout(() => {
				flushTimer = undefined;
				if (this.disposed || this.queueVersion !== versionAtStart || !this.queueTracks.length) {
					return;
				}
				let changed = false;
				const updated = this.queueTracks.map((t) => {
					if (t.artworkUrl) {
						return t;
					}
					const cached = this.artworkCache.get(this.artworkKey(t.title, t.artist || ''));
					if (!cached?.artworkUrl) {
						return t;
					}
					changed = true;
					return {
						...t,
						artworkUrl: cached.artworkUrl,
						album: t.album || cached.album || '',
					};
				});
				if (!changed) {
					return;
				}
				this.queueTracks = updated;
				this.syncingClientQueue = true;
				try {
					this.emitQueueSync(updated, Math.max(0, this.currentIndex));
				} finally {
					this.syncingClientQueue = false;
				}
			}, 200);
			if (typeof flushTimer.unref === 'function') {
				flushTimer.unref();
			}
		};
		let cursor = 0;
		const runNext = async (): Promise<void> => {
			while (!this.disposed && cursor < missing.length) {
				const item = missing[cursor++];
				const split = splitClientArtist(item.artist);
				try {
					const info = await resolver(item.title, split.artist);
					if (info && (info.artworkUrl || info.album || info.artist)) {
						this.artworkCache.set(item.key, {
							artworkUrl: info.artworkUrl,
							album: info.album ?? split.album,
							artist: info.artist ?? split.artist,
						});
						if (info.artworkUrl) {
							scheduleFlush();
						}
					} else {
						// Cache empty miss so we don't re-query the same track repeatedly.
						this.artworkCache.set(item.key, {});
					}
				} catch {
					// ignore transient lookup failure
				} finally {
					this.artworkPending.delete(item.key);
				}
			}
		};
		const concurrency = Math.min(3, missing.length);
		for (let i = 0; i < concurrency; i += 1) {
			void runNext();
		}
	}

	private async refreshClientUpcoming(): Promise<void> {
		if (this.disposed) {
			return;
		}
		try {
			const res = await this.deps.bridge.call<WinQueueResult>('queue', {}, 8_000);
			if (!this.disposed) {
				this.clientUpcoming = Array.isArray(res?.items) ? res.items : [];
			}
		} catch {
			// non-fatal; next jump can still fall back to playTrack
		}
	}

	async syncClientQueue(currentRaw?: WinRawState): Promise<void> {
		if (this.disposed) {
			return;
		}
		const explicit = !currentRaw;
		const now = Date.now();
		const key = this.currentClientTrackKey(currentRaw);
		const withinWindow = now - this.lastQueueSyncAt < 2000;
		if (this.lastQueueSyncKey === key && (withinWindow || !explicit)) {
			return;
		}
		if (!explicit && withinWindow) {
			if (key !== this.lastQueueSyncKey && !this.pendingQueueSyncTimer) {
				this.pendingQueueSyncRaw = currentRaw;
				this.pendingQueueSyncTimer = setTimeout(() => {
					this.pendingQueueSyncTimer = undefined;
					const raw = this.pendingQueueSyncRaw;
					this.pendingQueueSyncRaw = undefined;
					if (!this.disposed) {
						void this.syncClientQueue(raw);
					}
				}, Math.max(0, 2000 - (now - this.lastQueueSyncAt)));
				if (typeof this.pendingQueueSyncTimer.unref === 'function') {
					this.pendingQueueSyncTimer.unref();
				}
			}
			return;
		}
		if (!explicit && key === this.lastQueueSyncKey) {
			return;
		}
		if (this.pendingQueueSyncTimer) {
			clearTimeout(this.pendingQueueSyncTimer);
			this.pendingQueueSyncTimer = undefined;
			this.pendingQueueSyncRaw = undefined;
		}
		if (this.queueSyncPromise) {
			if (!explicit) {
				return this.queueSyncPromise;
			}
			await this.queueSyncPromise.catch(() => undefined);
		}
		this.lastQueueSyncKey = key;
		this.lastQueueSyncAt = now;
		const task = (async () => {
			let res: WinQueueResult | undefined;
			try {
				res = await this.deps.bridge.call<WinQueueResult>('queue', {}, 8_000);
			} catch (err) {
				if (this.lastQueueSyncKey === key) {
					this.lastQueueSyncKey = '';
					this.lastQueueSyncAt = 0;
				}
				diagnostics.warn(
					'windows-music',
					`queue sync failed: ${err instanceof Error ? err.message : String(err)}`,
				);
				return;
			}
			if (this.disposed) {
				return;
			}
			this.clientUpcoming = Array.isArray(res?.items) ? res.items : [];
			if (this.queueOrigin === 'client' || this.queueTracks.length === 0) {
				this.queueOrigin = 'client';
				const tracks = this.buildClientQueue(currentRaw);
				if (!tracks.length) {
					return;
				}
				this.queueTracks = tracks;
				this.currentIndex = 0;
				const current = tracks[0];
				this.setActiveTrack(current, currentRaw?.title || current.title);
				const titleKey = this.currentClientTrackKey(currentRaw);
				if (titleKey) {
					this.lastClientTrackKey = titleKey;
				}
				this.syncingClientQueue = true;
				try {
					this.emitQueueSync(tracks, 0);
				} finally {
					this.syncingClientQueue = false;
				}
				this.ensureQueueArtworks(this.queueTracks);
			}
		})();
		this.queueSyncPromise = task;
		try {
			await task;
		} finally {
			if (this.queueSyncPromise === task) {
				this.queueSyncPromise = undefined;
			}
		}
	}

	private maybeAutoSyncClientQueue(raw: WinRawState): void {
		if (this.disposed || !raw?.running || !raw.session) {
			return;
		}
		const status = raw.status || '';
		if (status !== 'Playing' && status !== 'Paused') {
			return;
		}
		const title = (raw.title || '').trim();
		if (!title || isTransientClientTitle(title)) {
			return;
		}
		const key = this.currentClientTrackKey(raw);
		const changed = !!this.lastClientTrackKey && this.lastClientTrackKey !== key;
		this.lastClientTrackKey = key;
		if (this.queueOrigin !== 'client') {
			return;
		}
		const matched = !!this.findQueuedTrack(title, raw.artist, raw.album);
		if (changed || this.queueTracks.length === 0 || !matched) {
			void this.syncClientQueue(raw);
		}
	}

	private async catalogIdFor(track: Track): Promise<string | undefined> {
		if (track.catalogId) {
			return track.catalogId;
		}
		const cached = this.catalogIdCache.get(track.id);
		if (cached) {
			track.catalogId = cached;
			return cached;
		}
		if (track.id.startsWith('win:') || track.id.startsWith('winq:')) {
			return undefined;
		}
		if (!this.deps.resolveCatalogIds) {
			return undefined;
		}
		try {
			const resolved = await this.deps.resolveCatalogIds([track.id]);
			const catalogId = resolved[track.id];
			if (catalogId) {
				this.catalogIdCache.set(track.id, catalogId);
				track.catalogId = catalogId;
				return catalogId;
			}
		} catch (err) {
			diagnostics.warn(
				'windows-music',
				`failed to resolve catalogId for ${track.id}: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		return undefined;
	}

	private async playTrackAt(index: number): Promise<void> {
		const track = this.queueTracks[index];
		if (!track) {
			return;
		}
		const seq = ++this.navSeq;
		const volumeAtStart = this.lastVolume;
		this.navigating += 1;
		try {
			const catalogId = await this.catalogIdFor(track);
			if (seq !== this.navSeq) {
				return;
			}
			if (!catalogId) {
				throw new Error(`曲目缺少目录 ID，请刷新资料库后重试：${track.title}`);
			}
			this.connected = true;
			this.endedQueue = false;
			this.previousTrackId = this.activeTrackId;
			this.currentIndex = index;
			this.setActiveTrack(track, undefined);
			this.lastCommandAt = Date.now();
			this.completionInFlightUntil = 0;
			this.userPaused = false;
			let res = await this.deps.bridge.call<WinPlayResult>(
				'playTrack',
				{
					catalogId,
					title: bridgeTitleOf(track),
					artist: bridgeArtistOf(track),
					album: bridgeAlbumOf(track),
					albumCatalogId: track.albumCatalogId ?? '',
					trackNumber: track.trackNumber ?? 0,
					storefront: this.deps.storefront,
				},
				45_000,
			);
			if (seq !== this.navSeq) {
				return;
			}
			if (!res?.ok) {
				throw new Error(`无法在 Apple Music 客户端播放：${track.title}`);
			}
			if (this.lastVolume !== volumeAtStart) {
				await this.deps.bridge
					.call<WinVolumeResult | boolean>('volume', { level: this.lastVolume }, 4_000)
					.catch((err) => {
						diagnostics.warn(
							'windows-music',
							`volume re-apply failed: ${err instanceof Error ? err.message : String(err)}`,
						);
					});
				if (seq !== this.navSeq) {
					return;
				}
			}
			const initialTitle = res.title;
			if (initialTitle && isTransientClientTitle(initialTitle)) {
				let settledTitle = initialTitle;
				for (let attempt = 0; attempt < 3 && isTransientClientTitle(settledTitle); attempt += 1) {
					await new Promise<void>((resolve) => setTimeout(resolve, 400));
					if (seq !== this.navSeq) {
						return;
					}
					try {
						const polled = await this.deps.bridge.call<WinRawState>('state', {}, 10_000);
						if (seq !== this.navSeq) {
							return;
						}
						if (polled && polled.running && polled.session && polled.title) {
							res = { ...res, ...polled };
							settledTitle = polled.title;
						}
					} catch {
						// Keep polling until the settle window elapses.
					}
				}
				if (seq !== this.navSeq) {
					return;
				}
				if (isTransientClientTitle(settledTitle)) {
					// Client is still loading; keep prior UI state and never publish a transient title.
					this.publish(undefined, { stateCode: 1, authorized: true });
					return;
				}
			}
			const status = res.status || 'Playing';
			const titleMatched = !res.title || this.titleMatchesTarget(res.title, track);
			const resDurationMs = Number(res.durationMs) || 0;
			const durationConsistent =
				!resDurationMs ||
				!track.durationMs ||
				Math.abs(resDurationMs - track.durationMs) <= 5000;
			const navigatedIndexVerified =
				res.navigated === true &&
				typeof res.targetIdx === 'number' &&
				res.targetIdx >= 0 &&
				typeof res.landedIdx === 'number' &&
				res.landedIdx === res.targetIdx &&
				durationConsistent;
			const matchedTarget = titleMatched || navigatedIndexVerified;
			this.lastKnownPositionMs = Math.max(0, Number(res.positionMs) || 0);
			this.lastKnownDurationMs =
				Number(res.durationMs) > 0 ? Number(res.durationMs) : track.durationMs;
			this.lastPlayingTimestamp = Date.now();
			if (matchedTarget) {
				this.setActiveTrack(track, res.title || track.title);
				this.wasPlayingManagedTrack = true;
				this.publish(this.makeState(track, res, status, index), {
					stateCode: status === 'Playing' ? 2 : 3,
					authorized: true,
				});
			} else {
				// Never misreport a different song as the requested track or trigger an auto-skip cascade.
				diagnostics.warn(
					'windows-music',
					`playTrack landed on "${res.title}" instead of "${track.title}"; syncing UI to actual client track`,
				);
				this.clearActiveTrack();
				this.wasPlayingManagedTrack = false;
				this.ensureClientArtwork(res.title, res.artist);
				this.publish(this.makeState(undefined, res, status, -1), {
					stateCode: status === 'Playing' ? 2 : 3,
					authorized: true,
				});
			}
		} catch (err) {
			if (seq === this.navSeq) {
				this.wasPlayingManagedTrack = false;
				this.clearActiveTrack();
			}
			throw err;
		} finally {
			this.navigating = Math.max(0, this.navigating - 1);
		}
	}

	async setQueue(tracks: Track[], startAt = 0): Promise<void> {
		if (!tracks.length) {
			this.queueOrigin = 'client';
			return;
		}
		this.queueVersion += 1;
		this.queueOrigin = 'extension';
		this.queueTracks = [...tracks];
		const clamped = Math.max(0, Math.min(tracks.length - 1, startAt));
		await this.playTrackAt(clamped);
	}

	async jump(index: number, tracks?: Track[]): Promise<void> {
		if (tracks && tracks.length) {
			this.queueTracks = [...tracks];
		}
		if (!this.queueTracks.length) {
			return;
		}
		const clamped = Math.max(0, Math.min(this.queueTracks.length - 1, index));
		const prevIndex = this.currentIndex;
		const target = this.queueTracks[clamped];
		let attemptedFast = false;
		if (target && prevIndex >= 0 && this.navigating === 0) {
			const clientOrigin = this.queueOrigin === 'client';
			const isNext = clamped === prevIndex + 1;
			const isPrev = clamped === prevIndex - 1;
			const prevTrack = this.queueTracks[prevIndex];
			const targetTitles = trackTitleKeys(target);
			const upcomingTitle = normalizeText(this.clientUpcoming[0]?.title);
			const matchesUpcoming = !!upcomingTitle && targetTitles.includes(upcomingTitle);
			const trackDelta =
				typeof prevTrack?.trackNumber === 'number' && typeof target.trackNumber === 'number'
					? target.trackNumber - prevTrack.trackNumber
					: 0;
			const sameAlbumStep =
				!!prevTrack &&
				trackDelta !== 0 &&
				Math.abs(trackDelta) <= 5 &&
				this.tracksShareAlbum(prevTrack, target) &&
				typeof prevTrack.trackNumber === 'number' &&
				typeof target.trackNumber === 'number' &&
				prevTrack.trackNumber > 0 &&
				target.trackNumber > 0 &&
				this.activeTrackId === prevTrack.id &&
				this.wasPlayingManagedTrack;
			if (sameAlbumStep) {
				attemptedFast = true;
				if (
					await this.fastSmtcSkip(
						trackDelta > 0 ? 'next' : 'previous',
						Math.abs(trackDelta),
						clamped,
						target,
					)
				) {
					return;
				}
			} else if (isNext && (matchesUpcoming || clientOrigin)) {
				attemptedFast = true;
				if (await this.fastSmtcSkip('next', 1, clamped, target)) {
					return;
				}
			} else if (isPrev && clientOrigin) {
				const matchesPrevious = !!this.previousTrackId && target.id === this.previousTrackId;
				if (!target.catalogId || matchesPrevious) {
					attemptedFast = true;
					if (await this.fastSmtcSkip('previous', 1, clamped, target)) {
						return;
					}
				}
			} else if ((clientOrigin || target.id.startsWith('winq:')) && clamped > prevIndex) {
				const steps = clamped - prevIndex;
				if (steps >= 1 && steps <= 10 && !target.catalogId) {
					attemptedFast = true;
					if (await this.fastSmtcSkip('next', steps, clamped, target)) {
						return;
					}
				}
			}
		}
		if (
			attemptedFast &&
			target &&
			!target.catalogId &&
			!this.catalogIdCache.get(target.id) &&
			(target.id.startsWith('win:') || target.id.startsWith('winq:') || !this.deps.resolveCatalogIds)
		) {
			return;
		}
		await this.playTrackAt(clamped);
	}

	private tracksShareAlbum(a: Track | undefined, b: Track | undefined): boolean {
		if (!a || !b) {
			return false;
		}
		if (a.albumCatalogId && b.albumCatalogId) {
			return a.albumCatalogId === b.albumCatalogId;
		}
		const albumMatches = (
			albumA: string | undefined,
			albumB: string | undefined,
			artistA: string | undefined,
			artistB: string | undefined,
		): boolean => {
			if (!albumA || !albumB) {
				return false;
			}
			if (normalizeText(albumA) !== normalizeText(albumB)) {
				return false;
			}
			const aArtist = normalizeText(artistA);
			const bArtist = normalizeText(artistB);
			if (aArtist && bArtist) {
				return aArtist === bArtist || aArtist.includes(bArtist) || bArtist.includes(aArtist);
			}
			return true;
		};
		if (albumMatches(a.album, b.album, a.primaryArtist || a.artist, b.primaryArtist || b.artist)) {
			return true;
		}
		if (
			(a.nativeAlbum || b.nativeAlbum) &&
			albumMatches(a.nativeAlbum, b.nativeAlbum, a.nativeArtist || a.artist, b.nativeArtist || b.artist)
		) {
			return true;
		}
		return false;
	}

	private titleMatchesTarget(rawTitle: string | undefined, target: Track): boolean {
		const actual = normalizeText(rawTitle);
		if (!actual) {
			return false;
		}
		const candidates = new Set<string>();
		const localized = normalizeText(target.title);
		const native = normalizeText(target.nativeTitle);
		if (localized) {
			candidates.add(localized);
		}
		if (native) {
			candidates.add(native);
		}
		// Require a delimiter-qualified suffix (e.g. "(Live)", "- Remix"), never a word continuation like "Cry" -> "Cry For Me".
		const boundary = (rest: string) => /^\s*[(\[\-–—:]/.test(rest);
		for (const expected of candidates) {
			if (actual === expected) {
				return true;
			}
			if (actual.length > expected.length && actual.startsWith(expected)) {
				if (boundary(actual.slice(expected.length))) {
					return true;
				}
			}
			if (expected.length > actual.length && expected.startsWith(actual)) {
				if (boundary(expected.slice(actual.length))) {
					return true;
				}
			}
		}
		return false;
	}

	private async fastSmtcSkip(
		op: 'next' | 'previous',
		steps: number,
		clamped: number,
		target: Track,
	): Promise<boolean> {
		const seq = ++this.navSeq;
		this.lastCommandAt = Date.now();
		this.completionInFlightUntil = 0;
		this.navigating += 1;
		let res: WinRawState | boolean | undefined;
		try {
			for (let i = 0; i < steps; i += 1) {
				res = await this.deps.bridge.call<WinRawState | boolean>(op, {}, 8_000);
				if (seq !== this.navSeq || !res || typeof res !== 'object') {
					break;
				}
			}
		} catch (err) {
			diagnostics.warn(
				'windows-music',
				`fast ${op} failed: ${err instanceof Error ? err.message : String(err)}`,
			);
			res = undefined;
		} finally {
			this.navigating = Math.max(0, this.navigating - 1);
		}
		if (seq !== this.navSeq || this.disposed) {
			return true;
		}
		if (!res || typeof res !== 'object') {
			return false;
		}
		if (isTransientClientTitle(res.title)) {
			return false;
		}
		const prevSmtc = normalizeText(this.activeSmtcTitle);
		const nextSmtc = normalizeText(res.title);
		const clientAdvanceOk =
			this.queueOrigin === 'client' && steps === 1 && !!nextSmtc && (!prevSmtc || nextSmtc !== prevSmtc);
		if (!this.titleMatchesTarget(res.title, target) && !clientAdvanceOk) {
			return false;
		}
		this.previousTrackId = this.activeTrackId;
		this.userPaused = res.status === 'Paused';
		this.setActiveTrack(target, res.title || target.title);
		this.currentIndex = clamped;
		this.lastKnownPositionMs = Math.max(0, Number(res.positionMs) || 0);
		this.lastKnownDurationMs =
			Number(res.durationMs) > 0 ? Number(res.durationMs) : target.durationMs;
		if (res.status === 'Playing') {
			this.lastPlayingTimestamp = Date.now();
		}
		this.wasPlayingManagedTrack = true;
		this.lastClientTrackKey = this.currentClientTrackKey(res);
		const status = res.status || 'Playing';
		this.publish(this.makeState(target, res, status, clamped), {
			stateCode: status === 'Playing' ? 2 : 3,
			authorized: true,
		});
		void this.syncClientQueue();
		return true;
	}

	async play(): Promise<void> {
		if (this.endedQueue && this.currentIndex >= 0 && this.queueTracks[this.currentIndex]) {
			await this.playTrackAt(this.currentIndex);
			return;
		}
		let res: WinRawState | boolean;
		try {
			res = await this.deps.bridge.call<WinRawState | boolean>('play', {}, 8_000);
		} catch (err) {
			if (this.currentIndex >= 0 && this.queueTracks[this.currentIndex]) {
				await this.playTrackAt(this.currentIndex);
				return;
			}
			throw err;
		}
		this.lastCommandAt = Date.now();
		this.completionInFlightUntil = 0;
		this.userPaused = false;
		this.lastPlayingTimestamp = Date.now();
		if (res && typeof res === 'object') {
			if (!res.running || !res.session) {
				if (this.currentIndex >= 0 && this.queueTracks[this.currentIndex]) {
					await this.playTrackAt(this.currentIndex);
					return;
				}
			}
			if (this.activeTrackId) {
				this.wasPlayingManagedTrack = true;
			}
			await this.emitRawState(res, 2);
			return;
		}
		if (res === false) {
			if (this.currentIndex >= 0 && this.queueTracks[this.currentIndex]) {
				await this.playTrackAt(this.currentIndex);
				return;
			}
			return;
		}
		if (this.activeTrackId) {
			this.wasPlayingManagedTrack = true;
		}
		this.publishSynthetic({ paused: false }, 2);
	}

	async pause(): Promise<void> {
		const res = await this.deps.bridge.call<WinRawState | boolean>('pause', {}, 8_000);
		this.userPaused = true;
		this.lastCommandAt = Date.now();
		this.completionInFlightUntil = 0;
		if (res && typeof res === 'object') {
			await this.emitRawState(res, 3);
			return;
		}
		if (this.lastPublished) {
			this.lastKnownPositionMs = this.lastPublished.positionMs;
			this.lastPlayingTimestamp = Date.now();
		}
		this.publishSynthetic({ paused: true }, 3);
	}

	async next(): Promise<void> {
		await this.stepTrack('next');
	}

	async previous(): Promise<void> {
		await this.stepTrack('previous');
	}

	private async stepTrack(op: 'next' | 'previous'): Promise<void> {
		this.lastCommandAt = Date.now();
		this.completionInFlightUntil = 0;
		const res = await this.deps.bridge.call<WinRawState | boolean>(op, {}, 8_000);
		if (!res || typeof res !== 'object') {
			if (res === false) {
				diagnostics.warn('windows-music', `${op} returned false`);
			}
			return;
		}
		this.userPaused = res.status === 'Paused';
		if (res.status === 'Playing') {
			this.lastPlayingTimestamp = Date.now();
		}
		if (this.activeTrackId && res.title && !this.matchesActive(res.title)) {
			// The client moved to a different track than our managed one.
			const match = this.findQueuedTrack(res.title, res.artist, res.album);
			if (match) {
				this.setActiveTrack(match.track, res.title);
				this.currentIndex = match.index;
			} else {
				this.clearActiveTrack();
				this.wasPlayingManagedTrack = false;
				this.previousTrackId = undefined;
			}
		}
		await this.emitRawState(res, res.status === 'Playing' ? 2 : 3);
		if (this.queueSyncHandlers.size > 0) {
			this.maybeAutoSyncClientQueue(res);
		}
	}

	async seek(positionMs: number): Promise<void> {
		const targetMs = Math.max(0, Number.isFinite(positionMs) ? positionMs : 0);
		this.lastKnownPositionMs = targetMs;
		this.lastPlayingTimestamp = Date.now();
		if (this.lastPublished) {
			const durationMs = this.lastPublished.durationMs;
			const clamped = durationMs > 0 ? Math.min(durationMs, targetMs) : targetMs;
			this.publish(
				{ ...this.lastPublished, positionMs: clamped },
				{ stateCode: this.lastPublished.paused ? 3 : 2, authorized: true },
			);
		}
		this.pendingSeekMs = targetMs;
		if (this.seekInFlight) {
			return;
		}
		this.seekInFlight = true;
		try {
			while (this.pendingSeekMs !== undefined) {
				const target = this.pendingSeekMs;
				this.pendingSeekMs = undefined;
				try {
					const res = await this.deps.bridge.call<WinRawState | boolean>(
						'seek',
						{ seconds: target / 1000 },
						6_000,
					);
					if (res && typeof res === 'object') {
						const adjusted =
							Math.abs((res.positionMs || 0) - target) > 4000
								? { ...res, positionMs: target }
								: res;
						await this.emitRawState(adjusted, this.lastPublished?.paused ? 3 : 2);
					} else if (this.pendingSeekMs === undefined) {
						this.lastKnownPositionMs = target;
						this.lastPlayingTimestamp = Date.now();
					}
				} catch (err) {
					diagnostics.warn(
						'windows-music',
						`seek failed: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			}
		} finally {
			this.seekInFlight = false;
		}
	}

	async setVolume(volume: number): Promise<void> {
		const level = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : this.lastVolume));
		this.lastVolume = level;
		this.pendingVolume = level;
		if (this.volumeInFlight) {
			return;
		}
		this.volumeInFlight = true;
		try {
			while (this.pendingVolume !== undefined) {
				const target = this.pendingVolume;
				this.pendingVolume = undefined;
				try {
					const res = await this.deps.bridge.call<WinVolumeResult | boolean>(
						'volume',
						{ level: target },
						6_000,
					);
					if (res && typeof res === 'object') {
						if (res.applied === false) {
							diagnostics.warn('windows-music', `volume change not applied (target ${target})`);
						}
						if (typeof res.muted === 'boolean') {
							this.lastMuted = res.muted;
						}
						const applied =
							typeof res.volume === 'number' && res.volume >= 0
								? Math.max(0, Math.min(1, res.volume))
								: target;
						this.lastVolume = applied;
						if (this.pendingVolume === undefined) {
							this.publishVolume(applied);
						}
					} else if (this.pendingVolume === undefined) {
						this.publishVolume(target);
					}
				} catch (err) {
					diagnostics.warn(
						'windows-music',
						`volume failed: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			}
		} finally {
			this.volumeInFlight = false;
		}
	}

	private publishVolume(level: number): void {
		if (!this.lastPublished) {
			return;
		}
		const volume = this.lastMuted ? 0 : level;
		const paused = this.lastPublished.paused;
		this.publish({ ...this.lastPublished, volume }, { stateCode: paused ? 3 : 2, authorized: true });
	}

	async setRepeatMode(mode: RepeatMode): Promise<void> {
		this.repeatMode = mode;
	}

	// ------------------------------------------------------------ state

	private isNearActiveTrackEnd(): boolean {
		if (!this.wasPlayingManagedTrack || this.userPaused) {
			return false;
		}
		if (this.lastKnownDurationMs <= 0) {
			return false;
		}
		const elapsed = this.lastPlayingTimestamp > 0 ? Math.max(0, Date.now() - this.lastPlayingTimestamp) : 0;
		const estPos = this.lastKnownPositionMs + elapsed;
		const nearEndWindow = Math.min(8000, Math.max(2000, this.lastKnownDurationMs * 0.25));
		return (
			estPos >= this.lastKnownDurationMs - nearEndWindow ||
			this.lastKnownPositionMs >= this.lastKnownDurationMs - nearEndWindow
		);
	}

	private matchesActive(rawTitle: string): boolean {
		const title = normalizeText(rawTitle);
		if (!title) {
			return false;
		}
		if (this.activeSmtcTitle && title === normalizeText(this.activeSmtcTitle)) {
			return true;
		}
		if (this.activeTrackTitle && title === normalizeText(this.activeTrackTitle)) {
			return true;
		}
		if (this.activeTrackNativeTitle && title === normalizeText(this.activeTrackNativeTitle)) {
			return true;
		}
		return false;
	}

	private trackMatchesMetadata(track: Track, rawArtist?: string, rawAlbum?: string): boolean {
		const split = splitClientArtist(rawArtist ?? '');
		const clientArtist = normalizeText(split.artist);
		const clientAlbum = normalizeText(rawAlbum || split.album || '');
		if (!clientArtist && !clientAlbum) {
			return false;
		}
		const trackArtists = [track.artist, track.primaryArtist, track.nativeArtist]
			.map(normalizeText)
			.filter((value) => !!value);
		const trackAlbums = [track.album, track.nativeAlbum]
			.map(normalizeText)
			.filter((value) => !!value);
		if (clientArtist && trackArtists.includes(clientArtist)) {
			return true;
		}
		if (clientAlbum && trackAlbums.includes(clientAlbum)) {
			return true;
		}
		return false;
	}

	private findQueuedTrack(
		title: string,
		rawArtist?: string,
		rawAlbum?: string,
	): { track: Track; index: number } | undefined {
		const indices: number[] = [];
		for (let i = 0; i < this.queueTracks.length; i += 1) {
			indices.push(i);
		}
		return this.findQueuedTrackInIndices(title, rawArtist, rawAlbum, indices);
	}

	private findQueuedTrackInIndices(
		title: string,
		rawArtist: string | undefined,
		rawAlbum: string | undefined,
		indices: number[],
	): { track: Track; index: number } | undefined {
		const target = normalizeText(title);
		if (!target || !indices.length) {
			return undefined;
		}
		const candidates: { track: Track; index: number }[] = [];
		for (const index of indices) {
			const track =
				index >= 0 && index < this.queueTracks.length ? this.queueTracks[index] : undefined;
			if (track) {
				candidates.push({ track, index });
			}
		}
		if (!candidates.length) {
			return undefined;
		}
		const exact = candidates.filter((c) => trackTitleKeys(c.track).includes(target));
		if (exact.length) {
			const preferred = exact.find((c) =>
				this.trackMatchesMetadata(c.track, rawArtist, rawAlbum),
			);
			return preferred ?? exact[0];
		}
		const current = candidates.find((c) => c.index === this.currentIndex);
		if (
			current &&
			this.titleMatchesTarget(title, current.track) &&
			this.trackMatchesMetadata(current.track, rawArtist, rawAlbum)
		) {
			return current;
		}
		for (const candidate of candidates) {
			if (
				this.titleMatchesTarget(title, candidate.track) &&
				this.trackMatchesMetadata(candidate.track, rawArtist, rawAlbum)
			) {
				return candidate;
			}
		}
		return undefined;
	}

	private artworkKey(title: string, artist: string): string {
		return `${normalizeText(title)}\u0000${normalizeText(artist)}`;
	}

	private ensureClientArtwork(title: string, rawArtist: string): void {
		if (!this.deps.resolveArtwork || !title) {
			return;
		}
		const key = this.artworkKey(title, rawArtist);
		if (this.artworkCache.has(key) || this.artworkPending.has(key)) {
			return;
		}
		const split = splitClientArtist(rawArtist);
		this.artworkPending.add(key);
		void this.deps
			.resolveArtwork(title, split.artist)
			.then((info) => {
				if (!info || (!info.artworkUrl && !info.album && !info.artist)) {
					return;
				}
				this.artworkCache.set(key, {
					artworkUrl: info.artworkUrl,
					album: info.album ?? split.album,
					artist: info.artist ?? split.artist,
				});
				void this.snapshot().then((snap) => {
					if (snap.state) {
						this.publish(snap.state, { stateCode: snap.stateCode, authorized: true });
					}
				});
			})
			.catch(() => undefined)
			.finally(() => this.artworkPending.delete(key));
	}

	private makeState(
		track: Track | undefined,
		raw: WinRawState,
		status: string,
		index: number,
	): NowPlaying {
		const paused = status !== 'Playing';
		const durationMs = raw.durationMs > 0 ? raw.durationMs : (track?.durationMs ?? 0);
		const positionMs =
			durationMs > 0 ? Math.max(0, Math.min(durationMs, raw.positionMs || 0)) : Math.max(0, raw.positionMs || 0);
		const split = track ? undefined : splitClientArtist(raw.artist);
		const clientArt = track ? undefined : this.artworkCache.get(this.artworkKey(raw.title, raw.artist));
		return {
			trackId: track?.id ?? `win:${raw.title || 'unknown'}`,
			catalogId: track?.catalogId,
			title: track?.title || raw.title || '',
			artist: track?.artist || clientArt?.artist || split?.artist || raw.artist || '',
			album: track?.album || raw.album || clientArt?.album || split?.album || '',
			artworkUrl: track?.artworkUrl || clientArt?.artworkUrl,
			positionMs,
			durationMs,
			paused,
			index,
			queueLength: this.queueTracks.length,
			volume:
				raw.muted === true
					? 0
					: typeof raw.volume === 'number' && raw.volume >= 0
						? raw.volume
						: this.lastVolume,
			audioQuality: parseClientAudioQuality(raw.audioBadge),
			loading: false,
		};
	}

	private async restartCurrentTrack(index: number): Promise<void> {
		const track = this.queueTracks[index];
		if (!track) {
			return;
		}
		const seq = ++this.navSeq;
		this.navigating += 1;
		try {
			this.endedQueue = false;
			this.userPaused = false;
			this.completionInFlightUntil = 0;
			this.lastCommandAt = Date.now();
			const seekRes = await this.deps.bridge.call<WinRawState | boolean>('seek', { seconds: 0 }, 6_000);
			if (seq !== this.navSeq) {
				return;
			}
			const playRes = await this.deps.bridge.call<WinRawState | boolean>('play', {}, 8_000);
			if (seq !== this.navSeq) {
				return;
			}
			this.setActiveTrack(track, this.activeSmtcTitle || track.title);
			this.wasPlayingManagedTrack = true;
			this.lastKnownPositionMs = 0;
			this.lastPlayingTimestamp = Date.now();
			if (playRes && typeof playRes === 'object') {
				await this.emitRawState(playRes, 2);
			} else if (seekRes && typeof seekRes === 'object' && seekRes.status === 'Playing') {
				await this.emitRawState(seekRes, 2);
			} else {
				this.publishSynthetic({ paused: false, positionMs: 0 }, 2);
			}
		} catch (err) {
			this.wasPlayingManagedTrack = false;
			throw err;
		} finally {
			this.navigating = Math.max(0, this.navigating - 1);
		}
	}

	private async handleCompletion(stillOnActive = false): Promise<PlaybackSnapshot> {
		const now = Date.now();
		if (now < this.completionInFlightUntil) {
			return { state: undefined, stateCode: 1 };
		}
		this.completionInFlightUntil = now + 2500;
		this.wasPlayingManagedTrack = false;

		if (this.repeatMode === 'one' && this.currentIndex >= 0 && this.queueTracks[this.currentIndex]) {
			const idx = this.currentIndex;
			if (stillOnActive) {
				void this.restartCurrentTrack(idx).catch((err) => {
					diagnostics.warn(
						'windows-music',
						`repeat-one fast restart failed: ${err instanceof Error ? err.message : String(err)}`,
					);
					void this.playTrackAt(idx).catch((e) => diagnostics.warn('windows-music', String(e)));
				});
			} else {
				void this.playTrackAt(idx).catch((err) => diagnostics.warn('windows-music', String(err)));
			}
			return { state: undefined, stateCode: 1 };
		}

		const hasMore =
			this.queueTracks.length > 0 &&
			(this.currentIndex + 1 < this.queueTracks.length || this.repeatMode === 'all');
		if (hasMore) {
			// Let extension.ts advance PlayQueue and call setQueue(next).
			return { state: undefined, stateCode: 10 };
		}

		this.endedQueue = true;
		await this.pause().catch(() => undefined);
		return { state: undefined, stateCode: 3 };
	}

	private async toSnapshot(raw: WinRawState): Promise<PlaybackSnapshot> {
		const status = raw.status || '';
		const playing = status === 'Playing';
		const paused = status === 'Paused';

		if (raw.running && raw.session && (playing || paused) && isTransientClientTitle(raw.title)) {
			return { state: undefined, stateCode: 1 };
		}

		if (!raw.running || !raw.session) {
			if (
				this.queueOrigin === 'extension' &&
				this.wasPlayingManagedTrack &&
				!this.userPaused &&
				this.isNearActiveTrackEnd()
			) {
				return this.handleCompletion(false);
			}
			return { state: undefined, stateCode: 0 };
		}

		if (this.endedQueue && !(this.activeTrackId && this.matchesActive(raw.title))) {
			return { state: undefined, stateCode: 3 };
		}

		if (typeof raw.volume === 'number' && raw.volume >= 0) {
			this.lastVolume = raw.volume;
		}
		if (typeof raw.muted === 'boolean') {
			this.lastMuted = raw.muted;
		}

		if (this.activeTrackId && this.matchesActive(raw.title)) {
			const idx = this.queueTracks.findIndex((t) => t.id === this.activeTrackId);
			const track = idx >= 0 ? this.queueTracks[idx] : this.queueTracks[this.currentIndex];
			if (playing || paused) {
				if (playing) {
					this.wasPlayingManagedTrack = true;
					this.userPaused = false;
					this.lastKnownPositionMs = raw.positionMs;
					this.lastKnownDurationMs = raw.durationMs || track?.durationMs || 0;
					this.lastPlayingTimestamp = Date.now();
				} else {
					const dur = raw.durationMs || track?.durationMs || 0;
					if (!this.userPaused && dur > 0 && raw.positionMs >= dur - 4000) {
						return this.handleCompletion(true);
					}
					this.userPaused = true;
					this.lastKnownPositionMs = raw.positionMs;
					this.lastPlayingTimestamp = Date.now();
				}
				return {
					state: this.makeState(track, raw, status, idx >= 0 ? idx : this.currentIndex),
					stateCode: playing ? 2 : 3,
				};
			}
			if (this.wasPlayingManagedTrack && !this.userPaused && this.isNearActiveTrackEnd()) {
				return this.handleCompletion(true);
			}
			return { state: undefined, stateCode: 0 };
		}

		if (this.activeTrackId && this.wasPlayingManagedTrack && !this.userPaused) {
			if (this.queueOrigin === 'extension') {
				const nearEnd = this.isNearActiveTrackEnd();
				if (raw.title && (playing || paused) && nearEnd && raw.positionMs < 15_000) {
					return this.handleCompletion(false);
				}
				if (Date.now() - this.lastCommandAt < 5000) {
					return { state: undefined, stateCode: 1 };
				}
				// Only treat a track change as natural completion when the managed track
				// actually played long enough or approached its end (prevents random skip cascades).
				const naturallyEnded =
					nearEnd ||
					(this.lastKnownPositionMs >= 15_000 && raw.positionMs < 15_000);
				if (raw.title && (playing || paused) && naturallyEnded) {
					return this.handleCompletion(false);
				}
				if (nearEnd) {
					return this.handleCompletion(this.matchesActive(raw.title));
				}
			}
		}

		if (raw.title && (playing || paused)) {
			let match: { track: Track; index: number } | undefined;
			if (this.queueOrigin === 'extension') {
				match = this.findQueuedTrackInIndices(raw.title, raw.artist, raw.album, [
					this.currentIndex,
					this.currentIndex + 1,
					this.currentIndex - 1,
				]);
			} else {
				match = this.findQueuedTrack(raw.title, raw.artist, raw.album);
			}
			if (match) {
				if (this.activeTrackId && this.activeTrackId !== match.track.id) {
					this.previousTrackId = this.activeTrackId;
				}
				this.setActiveTrack(match.track, raw.title);
				this.currentIndex = match.index;
				this.lastKnownPositionMs = raw.positionMs;
				this.lastKnownDurationMs = raw.durationMs || match.track.durationMs;
				this.lastPlayingTimestamp = Date.now();
				this.wasPlayingManagedTrack = true;
				return {
					state: this.makeState(match.track, raw, status, match.index),
					stateCode: playing ? 2 : 3,
				};
			}
			this.ensureClientArtwork(raw.title, raw.artist);
			if (this.queueTracks.length === 0) {
				this.queueOrigin = 'client';
			}
			this.clearActiveTrack();
			this.wasPlayingManagedTrack = false;
			return {
				state: this.makeState(undefined, raw, status, -1),
				stateCode: playing ? 2 : 3,
			};
		}

		return { state: undefined, stateCode: 0 };
	}

	async snapshot(): Promise<PlaybackSnapshot> {
		if (this.disposed) {
			return { state: undefined };
		}
		if (this.navigating > 0) {
			return { state: undefined, stateCode: 1 };
		}
		let raw: WinRawState;
		try {
			raw = await this.deps.bridge.call<WinRawState>('state', {}, 10_000);
		} catch {
			return { state: undefined };
		}
		const snap = await this.toSnapshot(raw);
		this.maybeAutoSyncClientQueue(raw);
		return snap;
	}

	async state(): Promise<NowPlaying | undefined> {
		return (await this.snapshot()).state;
	}
}
