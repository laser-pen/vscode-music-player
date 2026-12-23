import { PlayQueue } from '../core/queue';
import type { AudioQualityInfo, NowPlaying, RepeatMode, Track } from '../core/model';
import { readJsonFile, writeJsonFileAtomic } from '../shared-paths';
import type { PlaybackSnapshot, SharedQueueState } from './backend';
import type { DaemonHelloPayload, DaemonOp } from './windows-music-daemon-protocol';

export interface DaemonBridgeLike {
	onEvent(handler: (event: string, value: unknown) => void): () => void;
	ensureStarted(): Promise<void>;
	call<T>(op: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
	dispose(): void;
}

export interface WindowsMusicDaemonCoreDeps {
	storefront: string;
	bridge: DaemonBridgeLike;
	queueFilePath?: string;
	/** Optional override for timers in tests. */
	isolateDelayMs?: number;
	preNavLeadMs?: number;
	pollIntervalMs?: number;
}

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

interface WinPlayResult extends WinRawState {
	ok?: boolean;
	requestedTitle?: string;
	navigated?: boolean;
	targetIdx?: number;
	landedIdx?: number;
}

interface WinQueueItem {
	title: string;
	artist: string;
	album: string;
	durationMs: number;
	source?: 'upnext' | 'autoplay';
}

interface WinQueueResult {
	items: WinQueueItem[];
}

interface TrackMetadataUpdate {
	id: string;
	catalogId?: string;
	artworkUrl?: string;
	album?: string;
	artist?: string;
}

export type DaemonStateListener = (state: NowPlaying | undefined, stateCode?: number) => void;
export type DaemonQueueListener = (queue: SharedQueueState) => void;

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

function parseRepeatMode(value: unknown): RepeatMode | undefined {
	return value === 'off' || value === 'one' || value === 'all' ? value : undefined;
}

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

export class WindowsMusicDaemonCore {
	readonly storefront: string;
	readonly bridge: DaemonBridgeLike;
	readonly queueFilePath?: string;
	readonly queue = new PlayQueue();
	readonly isolateDelayMs: number;
	readonly preNavLeadMs: number;
	readonly pollIntervalMs: number;

	queueOrigin: 'extension' | 'client' = 'client';
	queueVersion = 0;
	lastState: NowPlaying | undefined;
	lastStateCode: number | undefined;
	activeTrackId: string | undefined;
	activeTrackTitle: string | undefined;
	activeTrackNativeTitle: string | undefined;
	activeSmtcTitle: string | undefined;
	previousTrackId: string | undefined;
	wasPlayingManagedTrack = false;
	userPaused = false;
	lastKnownPositionMs = 0;
	lastKnownDurationMs = 0;
	lastPlayingTimestamp = 0;
	lastVolume = 1;
	lastMuted = false;
	navigating = 0;
	navSeq = 0;
	endedQueue = false;
	clientUpNextCleared = false;
	preparedCatalogId: string | undefined;
	preNavInFlight = false;
	lastCommandAt = 0;
	completionInFlightUntil = 0;

	private readonly stateListeners = new Set<DaemonStateListener>();
	private readonly queueListeners = new Set<DaemonQueueListener>();
	private pushChainTail: Promise<void> = Promise.resolve();
	private publishCount = 0;
	private unsubBridgeEvents: (() => void) | undefined;
	private lastPushSignature = '';
	private clientUpcoming: WinQueueItem[] = [];
	private pendingSeekMs: number | undefined;
	private seekInFlight = false;
	private pendingVolume: number | undefined;
	private volumeInFlight = false;
	private isolateTimer: ReturnType<typeof setTimeout> | undefined;
	private isolateToken = 0;
	private preNavSeq = 0;
	private pollTimer: ReturnType<typeof setInterval> | undefined;
	private persistChain: Promise<void> = Promise.resolve();
	private disposed = false;

	constructor(private readonly deps: WindowsMusicDaemonCoreDeps) {
		this.storefront = deps.storefront;
		this.bridge = deps.bridge;
		this.queueFilePath = deps.queueFilePath;
		this.isolateDelayMs = deps.isolateDelayMs ?? 350;
		this.preNavLeadMs = deps.preNavLeadMs ?? 15_000;
		this.pollIntervalMs = deps.pollIntervalMs ?? 1500;

		this.unsubBridgeEvents = this.bridge.onEvent((event, value) => {
			this.handleBridgeEvent(event, value);
		});
		this.restoreQueue();

		if (this.pollIntervalMs > 0) {
			this.pollTimer = setInterval(() => {
				void this.maybePreNavigateNext();
			}, this.pollIntervalMs);
			this.pollTimer.unref?.();
		}
	}

	get isDisposed(): boolean {
		return this.disposed;
	}

	onState(handler: DaemonStateListener): () => void {
		this.stateListeners.add(handler);
		return () => this.stateListeners.delete(handler);
	}

	onQueue(handler: DaemonQueueListener): () => void {
		this.queueListeners.add(handler);
		return () => this.queueListeners.delete(handler);
	}

	dispose(): void {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
		this.cancelTrackIsolation();
		this.cancelPreNavigation();
		this.unsubBridgeEvents?.();
		this.unsubBridgeEvents = undefined;
		this.stateListeners.clear();
		this.queueListeners.clear();
		try {
			this.bridge.dispose();
		} catch {
			// best effort
		}
	}

	queueSnapshot(): SharedQueueState {
		return {
			tracks: [...this.queue.items],
			original: [...this.queue.originalItems()],
			index: this.queue.currentIndex,
			repeat: this.queue.repeatMode,
			shuffled: this.queue.isShuffled,
			origin: this.queueOrigin,
			version: this.queueVersion,
		};
	}

	liveLastState(): NowPlaying | undefined {
		const state = this.lastState;
		if (!state) {
			return undefined;
		}
		const durationMs = this.lastKnownDurationMs || state.durationMs || 0;
		const positionMs =
			state.paused || state.loading ? state.positionMs : this.estimateLivePositionMs();
		return {
			...state,
			positionMs:
				durationMs > 0 ? Math.max(0, Math.min(durationMs, positionMs)) : Math.max(0, positionMs),
			index: this.queue.currentIndex >= 0 ? this.queue.currentIndex : state.index,
			queueLength: this.queue.length || state.queueLength,
			volume: this.lastMuted ? 0 : this.lastVolume,
		};
	}

	getHelloPayload(): DaemonHelloPayload {
		return {
			queue: this.queueSnapshot(),
			state: this.liveLastState(),
			stateCode: this.lastStateCode,
		};
	}

	// ------------------------------------------------------------ persistence

	private restoreQueue(): void {
		if (!this.queueFilePath) {
			return;
		}
		const saved = readJsonFile<Partial<SharedQueueState>>(this.queueFilePath);
		if (!saved || !Array.isArray(saved.tracks)) {
			return;
		}
		const tracks = saved.tracks.filter((t): t is Track => !!t && typeof t === 'object');
		const original = Array.isArray(saved.original)
			? saved.original.filter((t): t is Track => !!t && typeof t === 'object')
			: undefined;
		const index = typeof saved.index === 'number' ? saved.index : 0;
		const shuffled = !!saved.shuffled;
		this.queue.reset(tracks, index, shuffled, original);
		const repeat = parseRepeatMode(saved.repeat);
		if (repeat) {
			this.queue.setRepeatMode(repeat);
		}
		const isClientQueue =
			tracks.length === 0 || tracks.some((t) => t.id.startsWith('win:') || t.id.startsWith('winq:'));
		this.queueOrigin = isClientQueue ? 'client' : 'extension';
		if (typeof saved.version === 'number') {
			this.queueVersion = saved.version;
		}
	}

	private persistQueue(): Promise<void> {
		if (!this.queueFilePath) {
			return Promise.resolve();
		}
		const filePath = this.queueFilePath;
		const snapshot = this.queueSnapshot();
		this.persistChain = this.persistChain
			.then(() => writeJsonFileAtomic(filePath, snapshot))
			.catch(() => undefined);
		return this.persistChain;
	}

	private broadcastQueue(): void {
		if (this.disposed) {
			return;
		}
		const snapshot = this.queueSnapshot();
		for (const handler of [...this.queueListeners]) {
			try {
				handler(snapshot);
			} catch {
				// isolate listener failures
			}
		}
	}

	private publish(state: NowPlaying | undefined, stateCode?: number): void {
		if (this.disposed) {
			return;
		}
		this.lastState = state;
		this.lastStateCode = stateCode;
		this.publishCount += 1;
		this.lastPushSignature = '';
		for (const handler of [...this.stateListeners]) {
			try {
				handler(state, stateCode);
			} catch {
				// isolate listener failures
			}
		}
	}

	private publishSynthetic(overrides: Partial<NowPlaying>, stateCode: number): void {
		if (!this.lastState) {
			this.publish(undefined, stateCode);
			return;
		}
		this.publish({ ...this.lastState, ...overrides }, stateCode);
	}

	// ------------------------------------------------------------ bridge events

	private handleBridgeEvent(event: string, value: unknown): void {
		if (this.disposed || event !== 'state' || !value || typeof value !== 'object') {
			return;
		}
		const raw = value as WinRawState;
		this.pushChainTail = this.pushChainTail
			.then(async () => {
				if (this.disposed || this.navigating > 0) {
					return;
				}
				const publishCountBefore = this.publishCount;
				const snap = await this.toSnapshot(raw);
				if (
					this.disposed ||
					this.navigating > 0 ||
					this.publishCount !== publishCountBefore
				) {
					return;
				}
				void this.maybePreNavigateNext();
				const signature = this.pushSignature(snap);
				if (snap.stateCode !== 10 && signature === this.lastPushSignature) {
					return;
				}
				this.publish(snap.state, snap.stateCode);
				this.lastPushSignature = snap.stateCode === 10 ? '' : signature;
			})
			.catch(() => undefined);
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

	private async emitRawState(raw: WinRawState, fallbackCode: number): Promise<void> {
		const snap = await this.toSnapshot(raw);
		if (this.disposed) {
			return;
		}
		this.publish(snap.state, snap.stateCode ?? fallbackCode);
	}

	// ------------------------------------------------------------ public operations

	async handleOp(op: DaemonOp | string, params: Record<string, unknown> = {}): Promise<unknown> {
		if (this.disposed && op !== 'shutdown') {
			throw new Error('Windows music daemon core is disposed');
		}
		switch (op) {
			case 'getSnapshot':
				return this.handleGetSnapshot();
			case 'setQueue':
				return this.handleSetQueue(params);
			case 'jump':
				return this.handleJump(params);
			case 'next':
				return this.handleNext();
			case 'previous':
				return this.handlePrevious(params);
			case 'setShuffle':
				return this.handleSetShuffle(params);
			case 'setRepeat':
				return this.handleSetRepeat(params);
			case 'play':
				return this.handlePlay();
			case 'pause':
				return this.handlePause();
			case 'toggle':
				return this.handleToggle();
			case 'seek':
				return this.handleSeek(params);
			case 'volume':
				return this.handleVolume(params);
			case 'hide':
				return this.handleHide();
			case 'syncClientQueue':
				return this.handleSyncClientQueue();
			case 'updateTrackMetadata':
				return this.handleUpdateTrackMetadata(params);
			case 'shutdown':
				return true;
			default:
				throw new Error(`unknown daemon op: ${op}`);
		}
	}

	async handleGetSnapshot(): Promise<PlaybackSnapshot & { queue: SharedQueueState }> {
		const queue = this.queueSnapshot();
		if (this.disposed) {
			return { queue, state: undefined };
		}
		if (this.navigating > 0) {
			return { queue, state: undefined, stateCode: 1 };
		}
		let raw: WinRawState;
		try {
			raw = await this.bridge.call<WinRawState>('state', {}, 10_000);
		} catch {
			return { queue, state: undefined };
		}
		const snap = await this.toSnapshot(raw);
		return { queue: this.queueSnapshot(), state: snap.state, stateCode: snap.stateCode };
	}

	private emitOptimisticLoading(track: Track | undefined, index: number): void {
		const target = track ?? this.queue.current;
		const state: NowPlaying = {
			trackId: target?.id,
			catalogId: target?.catalogId,
			title: target?.title ?? '',
			artist: target?.artist ?? '',
			album: target?.album ?? '',
			artworkUrl: target?.artworkUrl,
			positionMs: 0,
			durationMs: target?.durationMs ?? 0,
			paused: false,
			index: target ? index : -1,
			queueLength: this.queue.length,
			volume: this.lastMuted ? 0 : this.lastVolume,
			loading: true,
		};
		this.publish(state, 1);
	}

	private cancelPreNavigation(): void {
		this.preNavSeq += 1;
		this.preparedCatalogId = undefined;
		this.preNavInFlight = false;
	}

	private async handleSetQueue(params: Record<string, unknown>): Promise<unknown> {
		const tracks = Array.isArray(params.tracks)
			? (params.tracks as Track[]).filter((t): t is Track => !!t && typeof t === 'object')
			: [];
		const startAt =
			typeof params.startAt === 'number' && Number.isFinite(params.startAt) ? params.startAt : 0;
		const shuffled = !!params.shuffled;
		const original = Array.isArray(params.original)
			? (params.original as Track[]).filter((t): t is Track => !!t && typeof t === 'object')
			: undefined;
		const repeat = parseRepeatMode(params.repeat);

		this.cancelTrackIsolation();
		this.cancelPreNavigation();

		if (original && original.length === tracks.length) {
			this.queue.reset(tracks, startAt, shuffled, original);
		} else {
			this.queue.reset(tracks, startAt, shuffled);
		}
		if (repeat) {
			this.queue.setRepeatMode(repeat);
		}
		this.queueOrigin = tracks.length ? 'extension' : 'client';
		this.clientUpNextCleared = false;
		this.queueVersion += 1;

		await this.persistQueue();
		this.broadcastQueue();

		if (tracks.length && this.queue.current) {
			this.emitOptimisticLoading(this.queue.current, this.queue.currentIndex);
			await this.playTrackAt(this.queue.currentIndex);
		}
		return this.liveLastState();
	}

	private async handleJump(params: Record<string, unknown>): Promise<unknown> {
		const requested = typeof params.index === 'number' ? params.index : Number(params.index);
		const prevIndex = this.queue.currentIndex;
		const index = this.queue.jump(Number.isFinite(requested) ? requested : -1);
		if (index < 0) {
			return this.liveLastState();
		}
		this.cancelTrackIsolation();
		this.cancelPreNavigation();
		await this.persistQueue();
		this.broadcastQueue();
		const target = this.queue.items[index];
		this.emitOptimisticLoading(target, index);
		await this.jumpToIndex(index, prevIndex);
		return this.liveLastState();
	}

	private async handleNext(): Promise<unknown> {
		if (this.queue.length > 0) {
			const prevIndex = this.queue.currentIndex;
			const nextIdx = this.queue.advance();
			if (nextIdx < 0) {
				return this.liveLastState();
			}
			this.cancelTrackIsolation();
			this.cancelPreNavigation();
			await this.persistQueue();
			this.broadcastQueue();
			this.emitOptimisticLoading(this.queue.items[nextIdx], nextIdx);
			await this.jumpToIndex(nextIdx, prevIndex);
			return this.liveLastState();
		}
		return this.directTransport('next');
	}

	private async handlePrevious(params: Record<string, unknown>): Promise<unknown> {
		const suppliedPos = params.livePosMs;
		const livePos =
			typeof suppliedPos === 'number' && Number.isFinite(suppliedPos)
				? suppliedPos
				: this.estimateLivePositionMs();
		if (livePos > 3500) {
			await this.performSeek(0);
			return this.liveLastState();
		}
		if (this.queue.length > 0) {
			const prevIndex = this.queue.currentIndex;
			const prevIdx = this.queue.back();
			if (prevIdx < 0) {
				await this.performSeek(0);
				return this.liveLastState();
			}
			this.cancelTrackIsolation();
			this.cancelPreNavigation();
			await this.persistQueue();
			this.broadcastQueue();
			this.emitOptimisticLoading(this.queue.items[prevIdx], prevIdx);
			await this.jumpToIndex(prevIdx, prevIndex);
			return this.liveLastState();
		}
		return this.directTransport('previous');
	}

	private async handleSetShuffle(params: Record<string, unknown>): Promise<unknown> {
		this.queue.setShuffle(!!params.enabled);
		this.queueVersion += 1;
		this.cancelPreNavigation();
		await this.persistQueue();
		this.broadcastQueue();
		this.scheduleTrackIsolation(true);
		return this.queueSnapshot();
	}

	private async handleSetRepeat(params: Record<string, unknown>): Promise<unknown> {
		const mode = parseRepeatMode(params.mode) ?? 'off';
		this.queue.setRepeatMode(mode);
		this.queueVersion += 1;
		this.cancelPreNavigation();
		await this.persistQueue();
		this.broadcastQueue();
		this.scheduleTrackIsolation(true);
		return this.queueSnapshot();
	}

	private async handlePlay(): Promise<unknown> {
		if (this.endedQueue && this.queue.current && this.queue.currentIndex >= 0) {
			await this.playTrackAt(this.queue.currentIndex);
			return this.liveLastState();
		}
		let res: WinRawState | boolean;
		try {
			res = await this.bridge.call<WinRawState | boolean>('play', {}, 8_000);
		} catch (err) {
			if (this.queue.current && this.queue.currentIndex >= 0) {
				await this.playTrackAt(this.queue.currentIndex);
				return this.liveLastState();
			}
			throw err;
		}
		this.lastCommandAt = Date.now();
		this.completionInFlightUntil = 0;
		this.userPaused = false;
		this.lastPlayingTimestamp = Date.now();
		if (res && typeof res === 'object') {
			if (!res.running || !res.session) {
				if (this.queue.current && this.queue.currentIndex >= 0) {
					await this.playTrackAt(this.queue.currentIndex);
					return this.liveLastState();
				}
			}
			if (this.activeTrackId) {
				this.wasPlayingManagedTrack = true;
			}
			await this.emitRawState(res, 2);
			return this.liveLastState();
		}
		if (res === false) {
			if (this.queue.current && this.queue.currentIndex >= 0) {
				await this.playTrackAt(this.queue.currentIndex);
				return this.liveLastState();
			}
			return this.liveLastState();
		}
		if (this.activeTrackId) {
			this.wasPlayingManagedTrack = true;
		}
		this.publishSynthetic({ paused: false }, 2);
		return this.liveLastState();
	}

	private async handlePause(): Promise<unknown> {
		const res = await this.bridge.call<WinRawState | boolean>('pause', {}, 8_000);
		this.userPaused = true;
		this.lastCommandAt = Date.now();
		this.completionInFlightUntil = 0;
		if (res && typeof res === 'object') {
			await this.emitRawState(res, 3);
			return this.liveLastState();
		}
		if (this.lastState) {
			this.lastKnownPositionMs = this.lastState.positionMs;
			this.lastPlayingTimestamp = Date.now();
			this.publishSynthetic({ paused: true }, 3);
		} else {
			this.publish(undefined, 3);
		}
		return this.liveLastState();
	}

	private async handleToggle(): Promise<unknown> {
		const state = this.liveLastState();
		if (state && !state.paused) {
			return this.handlePause();
		}
		return this.handlePlay();
	}

	private async handleHide(): Promise<unknown> {
		await this.bridge.call('hide', {}, 4_000).catch(() => undefined);
		return true;
	}

	private async directTransport(op: 'next' | 'previous'): Promise<unknown> {
		this.lastCommandAt = Date.now();
		this.completionInFlightUntil = 0;
		const res = await this.bridge.call<WinRawState | boolean>(op, {}, 8_000);
		if (!res || typeof res !== 'object') {
			return this.liveLastState();
		}
		this.userPaused = res.status === 'Paused';
		if (res.status === 'Playing') {
			this.lastPlayingTimestamp = Date.now();
		}
		if (this.activeTrackId && res.title && !this.matchesActive(res.title)) {
			const match = this.findQueuedTrack(res.title, res.artist, res.album);
			if (match) {
				const prevId = this.activeTrackId;
				this.setActiveTrack(match.track, res.title);
				if (match.index !== this.queue.currentIndex) {
					this.previousTrackId = prevId;
					this.queue.jump(match.index);
					void this.persistQueue();
					this.broadcastQueue();
				}
			} else {
				this.clearActiveTrack();
				this.wasPlayingManagedTrack = false;
				this.previousTrackId = undefined;
			}
		}
		await this.emitRawState(res, res.status === 'Playing' ? 2 : 3);
		return this.liveLastState();
	}

	private async handleSeek(params: Record<string, unknown>): Promise<unknown> {
		const positionMs = Number(params.positionMs);
		await this.performSeek(Number.isFinite(positionMs) ? positionMs : 0);
		return this.liveLastState();
	}

	private async performSeek(positionMs: number): Promise<void> {
		const targetMs = Math.max(0, Number.isFinite(positionMs) ? positionMs : 0);
		this.lastKnownPositionMs = targetMs;
		this.lastPlayingTimestamp = Date.now();
		if (this.lastState) {
			const durationMs = this.lastState.durationMs;
			const clamped = durationMs > 0 ? Math.min(durationMs, targetMs) : targetMs;
			this.publish(
				{ ...this.lastState, positionMs: clamped },
				this.lastState.paused ? 3 : 2,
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
					const res = await this.bridge.call<WinRawState | boolean>(
						'seek',
						{ seconds: target / 1000 },
						6_000,
					);
					if (res && typeof res === 'object') {
						const adjusted =
							Math.abs((res.positionMs || 0) - target) > 4000
								? { ...res, positionMs: target }
								: res;
						await this.emitRawState(adjusted, this.lastState?.paused ? 3 : 2);
					} else if (this.pendingSeekMs === undefined) {
						this.lastKnownPositionMs = target;
						this.lastPlayingTimestamp = Date.now();
					}
				} catch {
					// transient seek failure, keep the optimistic position
				}
			}
		} finally {
			this.seekInFlight = false;
		}
		await this.maybePreNavigateNext();
	}

	private async handleVolume(params: Record<string, unknown>): Promise<unknown> {
		const rawLevel = Number(params.level);
		const level = Math.max(
			0,
			Math.min(1, Number.isFinite(rawLevel) ? rawLevel : this.lastVolume),
		);
		this.lastVolume = level;
		this.pendingVolume = level;
		if (!this.volumeInFlight) {
			this.volumeInFlight = true;
			try {
				while (this.pendingVolume !== undefined) {
					const target = this.pendingVolume;
					this.pendingVolume = undefined;
					try {
						const res = await this.bridge.call<WinVolumeResult | boolean>(
							'volume',
							{ level: target },
							6_000,
						);
						if (res && typeof res === 'object') {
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
					} catch {
						// volume is best-effort
					}
				}
			} finally {
				this.volumeInFlight = false;
			}
		}
		return this.liveLastState();
	}

	private publishVolume(level: number): void {
		if (!this.lastState) {
			return;
		}
		const volume = this.lastMuted ? 0 : level;
		const paused = this.lastState.paused;
		this.publish({ ...this.lastState, volume }, paused ? 3 : 2);
	}

	private async handleSyncClientQueue(): Promise<unknown> {
		if (this.queueOrigin === 'client' || this.queue.length === 0) {
			await this.refreshClientQueue();
		}
		this.broadcastQueue();
		return this.queueSnapshot();
	}

	private async refreshClientQueue(): Promise<void> {
		if (this.disposed) {
			return;
		}
		let res: WinQueueResult;
		try {
			res = await this.bridge.call<WinQueueResult>('queue', {}, 8_000);
		} catch {
			return;
		}
		if (this.disposed) {
			return;
		}
		this.clientUpcoming = Array.isArray(res?.items) ? res.items : [];
		if (!(this.queueOrigin === 'client' || this.queue.length === 0)) {
			return;
		}
		const tracks = this.buildClientQueue();
		if (!tracks.length) {
			return;
		}
		this.queueOrigin = 'client';
		this.queue.reset(tracks, 0, false);
		this.queueVersion += 1;
		const current = tracks[0];
		this.setActiveTrack(current, this.lastState?.title || current.title);
		await this.persistQueue();
	}

	private buildClientQueue(): Track[] {
		const rawTitle = this.lastState?.title || this.activeTrackTitle || '';
		if (!rawTitle) {
			return [];
		}
		const rawArtist = this.lastState?.artist || '';
		const split = splitClientArtist(rawArtist);
		const published = this.lastState;
		const publishedMatches = !!published && normalizeText(published.title) === normalizeText(rawTitle);
		const existing =
			this.findQueuedTrack(rawTitle, rawArtist, published?.album)?.track ??
			this.queue.items.find((t) => t.id === this.activeTrackId || t.id === published?.trackId);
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
				rawArtist ||
				'',
			primaryArtist: existing?.primaryArtist,
			album:
				(publishedMatches ? published?.album : undefined) ||
				existing?.album ||
				split.album ||
				'',
			durationMs:
				(publishedMatches ? published?.durationMs : undefined) ||
				existing?.durationMs ||
				0,
			artworkUrl:
				(publishedMatches ? published?.artworkUrl : undefined) ?? existing?.artworkUrl,
			trackNumber: existing?.trackNumber,
		};
		const upcomingTracks: Track[] = this.clientUpcoming.map((item, idx) => ({
			id: `winq:${idx}:${normalizeText(item.title)}`,
			title: item.title || '',
			artist: item.artist || '',
			album: item.album || '',
			durationMs: Number(item.durationMs) > 0 ? Number(item.durationMs) : 0,
		}));
		return [currentTrack, ...upcomingTracks];
	}

	private async handleUpdateTrackMetadata(params: Record<string, unknown>): Promise<unknown> {
		const updates = Array.isArray(params.updates)
			? (params.updates as TrackMetadataUpdate[]).filter(
					(u): u is TrackMetadataUpdate => !!u && typeof u === 'object' && typeof u.id === 'string',
				)
			: [];
		if (!updates.length) {
			return this.queueSnapshot();
		}
		const byId = new Map<string, TrackMetadataUpdate>();
		for (const update of updates) {
			byId.set(update.id, update);
		}
		const applyList = (list: readonly Track[]): { items: Track[]; changed: boolean } => {
			let changed = false;
			const items = list.map((track) => {
				const update = byId.get(track.id);
				if (!update) {
					return track;
				}
				let next = track;
				let trackChanged = false;
				if (typeof update.catalogId === 'string' && update.catalogId && update.catalogId !== track.catalogId) {
					next = { ...next, catalogId: update.catalogId };
					trackChanged = true;
				}
				if (
					typeof update.artworkUrl === 'string' &&
					update.artworkUrl &&
					update.artworkUrl !== track.artworkUrl
				) {
					next = { ...next, artworkUrl: update.artworkUrl };
					trackChanged = true;
				}
				if (typeof update.album === 'string' && update.album && update.album !== track.album) {
					next = { ...next, album: update.album };
					trackChanged = true;
				}
				if (typeof update.artist === 'string' && update.artist && update.artist !== track.artist) {
					next = { ...next, artist: update.artist };
					trackChanged = true;
				}
				if (trackChanged) {
					changed = true;
				}
				return next;
			});
			return { items, changed };
		};

		const current = applyList(this.queue.items);
		const original = applyList(this.queue.originalItems());
		if (!current.changed && !original.changed) {
			return this.queueSnapshot();
		}
		const index = this.queue.currentIndex;
		const shuffled = this.queue.isShuffled;
		this.queue.reset(
			current.items,
			index,
			shuffled,
			original.items.length === current.items.length ? original.items : undefined,
		);
		if (this.lastState && this.activeTrackId) {
			const updated = this.queue.items.find((t) => t.id === this.activeTrackId);
			if (updated) {
				this.lastState = {
					...this.lastState,
					catalogId: updated.catalogId ?? this.lastState.catalogId,
					artworkUrl: updated.artworkUrl ?? this.lastState.artworkUrl,
					album: updated.album || this.lastState.album,
					artist: updated.artist || this.lastState.artist,
				};
			}
		}
		await this.persistQueue();
		this.broadcastQueue();
		return this.queueSnapshot();
	}

	// ------------------------------------------------------------ active track helpers

	setActiveTrack(track: Track, smtcTitle?: string): void {
		this.activeTrackId = track.id;
		this.activeTrackTitle = track.title;
		this.activeTrackNativeTitle = track.nativeTitle;
		this.activeSmtcTitle = smtcTitle;
	}

	clearActiveTrack(): void {
		this.activeTrackId = undefined;
		this.activeTrackTitle = undefined;
		this.activeTrackNativeTitle = undefined;
		this.activeSmtcTitle = undefined;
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

	private findQueuedTrack(
		title: string,
		rawArtist?: string,
		rawAlbum?: string,
	): { track: Track; index: number } | undefined {
		const indices: number[] = [];
		for (let i = 0; i < this.queue.length; i += 1) {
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
		const items = this.queue.items;
		for (const index of indices) {
			const track = index >= 0 && index < items.length ? items[index] : undefined;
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
		const current = candidates.find((c) => c.index === this.queue.currentIndex);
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

	// ------------------------------------------------------------ queue isolation / pre-navigation

	isNextSequentialSameAlbum(): boolean {
		if (
			this.queueOrigin !== 'extension' ||
			this.queue.repeatMode === 'one' ||
			this.queue.isShuffled
		) {
			return false;
		}
		const cur = this.queue.current;
		const next = this.queue.items[this.queue.currentIndex + 1];
		if (!cur || !next) {
			return false;
		}
		if (!this.tracksShareAlbum(cur, next)) {
			return false;
		}
		if (!(typeof cur.trackNumber === 'number' && cur.trackNumber > 0)) {
			return false;
		}
		return typeof next.trackNumber === 'number' && next.trackNumber === cur.trackNumber + 1;
	}

	private cancelTrackIsolation(): void {
		if (this.isolateTimer) {
			clearTimeout(this.isolateTimer);
			this.isolateTimer = undefined;
		}
		this.isolateToken += 1;
	}

	private scheduleTrackIsolation(immediate = false): void {
		this.cancelTrackIsolation();
		if (
			this.disposed ||
			this.queueOrigin !== 'extension' ||
			!this.wasPlayingManagedTrack ||
			!this.activeTrackId ||
			!this.queue.current
		) {
			return;
		}
		const token = this.isolateToken;
		const run = () => {
			this.isolateTimer = undefined;
			if (token !== this.isolateToken || this.disposed) {
				return;
			}
			void this.executeTrackIsolation(token);
		};
		if (immediate || this.isolateDelayMs <= 0) {
			run();
			return;
		}
		this.isolateTimer = setTimeout(run, this.isolateDelayMs);
		this.isolateTimer.unref?.();
	}

	private async executeTrackIsolation(token: number): Promise<void> {
		if (token !== this.isolateToken || this.disposed) {
			return;
		}
		const keepUpNext = this.isNextSequentialSameAlbum();
		try {
			await this.bridge.call('clearQueue', { keepUpNext }, 6_000);
		} catch {
			// The bridge operation is best-effort on older clients.
		}
		if (token !== this.isolateToken || this.disposed) {
			return;
		}
		this.clientUpNextCleared = !keepUpNext;
	}

	async maybePreNavigateNext(): Promise<void> {
		if (this.disposed) {
			return;
		}
		if (this.queueOrigin !== 'extension') {
			return;
		}
		if (!this.wasPlayingManagedTrack || this.userPaused || this.navigating !== 0) {
			return;
		}
		if (this.queue.repeatMode === 'one') {
			return;
		}
		if (this.isNextSequentialSameAlbum()) {
			return;
		}
		let next: Track | undefined = this.queue.items[this.queue.currentIndex + 1];
		if (!next && this.queue.repeatMode === 'all') {
			next = this.queue.items[0];
		}
		if (!next || !next.catalogId) {
			return;
		}
		if (this.preparedCatalogId === next.catalogId || this.preNavInFlight) {
			return;
		}
		if (this.lastKnownDurationMs <= 0) {
			return;
		}
		const estPos = this.estimateLivePositionMs();
		const estRemaining = this.lastKnownDurationMs - estPos;
		const withinLead = estRemaining <= this.preNavLeadMs || this.lastKnownDurationMs <= 20_000;
		if (!(withinLead && estRemaining > 1200)) {
			return;
		}
		this.preNavInFlight = true;
		const token = ++this.preNavSeq;
		const catalogId = next.catalogId;
		try {
			const res = await this.bridge.call<{ prepared?: unknown } | boolean>(
				'prepareTrack',
				{
					catalogId,
					title: bridgeTitleOf(next),
					artist: bridgeArtistOf(next),
					album: bridgeAlbumOf(next),
					albumCatalogId: next.albumCatalogId ?? '',
					trackNumber: next.trackNumber ?? 0,
					storefront: this.storefront,
				},
				8_000,
			);
			if (token !== this.preNavSeq || this.disposed) {
				return;
			}
			const prepared = res === true || (!!res && typeof res === 'object' && !!res.prepared);
			if (prepared) {
				this.preparedCatalogId = catalogId;
			}
		} catch {
			// Pre-navigation is an optimisation; playback still works without it.
		} finally {
			if (token === this.preNavSeq) {
				this.preNavInFlight = false;
			}
		}
	}

	estimateLivePositionMs(): number {
		const durationMs = this.lastKnownDurationMs || this.lastState?.durationMs || 0;
		if (this.lastState?.paused) {
			return Math.max(0, this.lastKnownPositionMs || this.lastState.positionMs || 0);
		}
		const elapsed =
			this.lastPlayingTimestamp > 0 ? Math.max(0, Date.now() - this.lastPlayingTimestamp) : 0;
		let pos = this.lastKnownPositionMs + elapsed;
		if (durationMs > 0) {
			pos = Math.min(durationMs, pos);
		}
		return Math.max(0, pos);
	}

	// ------------------------------------------------------------ navigation / playback

	private async playTrackAt(index: number): Promise<void> {
		const track = this.queue.items[index];
		if (!track) {
			return;
		}
		this.cancelTrackIsolation();
		this.cancelPreNavigation();
		const seq = ++this.navSeq;
		const volumeAtStart = this.lastVolume;
		this.navigating += 1;
		try {
			const catalogId = track.catalogId;
			if (seq !== this.navSeq) {
				return;
			}
			if (!catalogId) {
				throw new Error(`曲目缺少目录 ID，请刷新资料库后重试：${track.title}`);
			}
			if (this.queue.currentIndex !== index) {
				this.queue.jump(index);
			}
			this.endedQueue = false;
			this.previousTrackId = this.activeTrackId;
			this.setActiveTrack(track, undefined);
			this.lastCommandAt = Date.now();
			this.completionInFlightUntil = 0;
			this.userPaused = false;
			let res = await this.bridge.call<WinPlayResult>(
				'playTrack',
				{
					catalogId,
					title: bridgeTitleOf(track),
					artist: bridgeArtistOf(track),
					album: bridgeAlbumOf(track),
					albumCatalogId: track.albumCatalogId ?? '',
					trackNumber: track.trackNumber ?? 0,
					storefront: this.storefront,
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
				await this.bridge
					.call<WinVolumeResult | boolean>('volume', { level: this.lastVolume }, 4_000)
					.catch(() => undefined);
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
						const polled = await this.bridge.call<WinRawState>('state', {}, 10_000);
						if (seq !== this.navSeq) {
							return;
						}
						if (polled && polled.running && polled.session && polled.title) {
							res = { ...res, ...polled };
							settledTitle = polled.title;
						}
					} catch {
						// keep polling until the settle window elapses
					}
				}
				if (seq !== this.navSeq) {
					return;
				}
				if (isTransientClientTitle(settledTitle)) {
					this.publish(undefined, 1);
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
				this.publish(this.makeState(track, res, status, index), status === 'Playing' ? 2 : 3);
				this.scheduleTrackIsolation();
				void this.maybePreNavigateNext();
			} else {
				console.error(
					`[windows-music-daemon] playTrack landed on "${res.title}" instead of "${track.title}" (navigated=${Boolean(res.navigated)}, targetIdx=${res.targetIdx ?? -1}, landedIdx=${res.landedIdx ?? -1})`,
				);
				this.clearActiveTrack();
				this.wasPlayingManagedTrack = false;
				this.publish(this.makeState(undefined, res, status, -1), status === 'Playing' ? 2 : 3);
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

	async jumpToIndex(index: number, prevIndex = this.queue.currentIndex): Promise<void> {
		const items = this.queue.items;
		const target = items[index];
		if (!target) {
			return;
		}
		let attemptedFast = false;
		if (index >= 0 && prevIndex >= 0 && this.navigating === 0 && !this.clientUpNextCleared) {
			const clientOrigin = this.queueOrigin === 'client';
			const isNext = index === prevIndex + 1;
			const isPrev = index === prevIndex - 1;
			const prevTrack = items[prevIndex];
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
						index,
						target,
					)
				) {
					return;
				}
			} else if (isNext && (matchesUpcoming || clientOrigin)) {
				attemptedFast = true;
				if (await this.fastSmtcSkip('next', 1, index, target)) {
					return;
				}
			} else if (isPrev && clientOrigin) {
				const matchesPrevious = !!this.previousTrackId && target.id === this.previousTrackId;
				if (!target.catalogId || matchesPrevious) {
					attemptedFast = true;
					if (await this.fastSmtcSkip('previous', 1, index, target)) {
						return;
					}
				}
			} else if ((clientOrigin || target.id.startsWith('winq:')) && index > prevIndex) {
				const steps = index - prevIndex;
				if (steps >= 1 && steps <= 10 && !target.catalogId) {
					attemptedFast = true;
					if (await this.fastSmtcSkip('next', steps, index, target)) {
						return;
					}
				}
			}
		}
		if (attemptedFast && target && !target.catalogId) {
			return;
		}
		await this.playTrackAt(index);
	}

	private async fastSmtcSkip(
		op: 'next' | 'previous',
		steps: number,
		clamped: number,
		target: Track,
	): Promise<boolean> {
		this.cancelTrackIsolation();
		this.cancelPreNavigation();
		const seq = ++this.navSeq;
		this.lastCommandAt = Date.now();
		this.completionInFlightUntil = 0;
		this.navigating += 1;
		let res: WinRawState | boolean | undefined;
		try {
			for (let i = 0; i < steps; i += 1) {
				res = await this.bridge.call<WinRawState | boolean>(op, {}, 8_000);
				if (seq !== this.navSeq || !res || typeof res !== 'object') {
					break;
				}
			}
		} catch {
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
		if (this.queue.currentIndex !== clamped) {
			this.queue.jump(clamped);
		}
		this.lastKnownPositionMs = Math.max(0, Number(res.positionMs) || 0);
		this.lastKnownDurationMs =
			Number(res.durationMs) > 0 ? Number(res.durationMs) : target.durationMs;
		if (res.status === 'Playing') {
			this.lastPlayingTimestamp = Date.now();
		}
		this.wasPlayingManagedTrack = true;
		const status = res.status || 'Playing';
		this.publish(this.makeState(target, res, status, clamped), status === 'Playing' ? 2 : 3);
		this.scheduleTrackIsolation();
		void this.maybePreNavigateNext();
		if (this.queueOrigin === 'client' || this.queue.length === 0) {
			void this.refreshClientQueue().catch(() => undefined);
		}
		return true;
	}

	private async restartCurrentTrack(index: number): Promise<void> {
		const track = this.queue.items[index];
		if (!track) {
			return;
		}
		this.cancelTrackIsolation();
		this.cancelPreNavigation();
		const seq = ++this.navSeq;
		this.navigating += 1;
		try {
			this.endedQueue = false;
			this.userPaused = false;
			this.completionInFlightUntil = 0;
			this.lastCommandAt = Date.now();
			const seekRes = await this.bridge.call<WinRawState | boolean>('seek', { seconds: 0 }, 6_000);
			if (seq !== this.navSeq) {
				return;
			}
			const playRes = await this.bridge.call<WinRawState | boolean>('play', {}, 8_000);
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
			this.scheduleTrackIsolation();
			void this.maybePreNavigateNext();
		} catch (err) {
			this.wasPlayingManagedTrack = false;
			throw err;
		} finally {
			this.navigating = Math.max(0, this.navigating - 1);
		}
	}

	// ------------------------------------------------------------ state machine

	private isNearActiveTrackEnd(): boolean {
		if (!this.wasPlayingManagedTrack || this.userPaused) {
			return false;
		}
		if (this.lastKnownDurationMs <= 0) {
			return false;
		}
		const elapsed =
			this.lastPlayingTimestamp > 0 ? Math.max(0, Date.now() - this.lastPlayingTimestamp) : 0;
		const estPos = this.lastKnownPositionMs + elapsed;
		const nearEndWindow = Math.min(8000, Math.max(2000, this.lastKnownDurationMs * 0.25));
		return (
			estPos >= this.lastKnownDurationMs - nearEndWindow ||
			this.lastKnownPositionMs >= this.lastKnownDurationMs - nearEndWindow
		);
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
			durationMs > 0
				? Math.max(0, Math.min(durationMs, raw.positionMs || 0))
				: Math.max(0, raw.positionMs || 0);
		const split = track ? undefined : splitClientArtist(raw.artist);
		return {
			trackId: track?.id ?? `win:${raw.title || 'unknown'}`,
			catalogId: track?.catalogId,
			title: track?.title || raw.title || '',
			artist: track?.artist || split?.artist || raw.artist || '',
			album: track?.album || raw.album || split?.album || '',
			artworkUrl: track?.artworkUrl,
			positionMs,
			durationMs,
			paused,
			index,
			queueLength: this.queue.length,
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

	private async pauseForEnd(): Promise<void> {
		let res: WinRawState | boolean | undefined;
		try {
			res = await this.bridge.call<WinRawState | boolean>('pause', {}, 8_000);
		} catch {
			res = undefined;
		}
		this.userPaused = true;
		this.lastCommandAt = Date.now();
		this.completionInFlightUntil = 0;
		if (res && typeof res === 'object') {
			await this.emitRawState(res, 3);
			return;
		}
		if (this.lastState) {
			this.lastKnownPositionMs = this.lastState.positionMs;
			this.lastPlayingTimestamp = Date.now();
			this.publishSynthetic({ paused: true }, 3);
		} else {
			this.publish(undefined, 3);
		}
	}

	async triggerAutoAdvance(
		stillOnActive: boolean,
	): Promise<'repeat-one' | 'advanced' | 'ended' | 'ignored'> {
		const now = Date.now();
		if (now < this.completionInFlightUntil || this.navigating > 0) {
			return 'ignored';
		}
		this.completionInFlightUntil = now + 2500;
		this.wasPlayingManagedTrack = false;

		if (this.queue.repeatMode === 'one' && this.queue.current) {
			const idx = this.queue.currentIndex;
			this.cancelTrackIsolation();
			this.cancelPreNavigation();
			if (stillOnActive) {
				void this.restartCurrentTrack(idx).catch(() => {
					if (!this.disposed) {
						void this.playTrackAt(idx).catch(() => undefined);
					}
				});
			} else {
				void this.playTrackAt(idx).catch(() => undefined);
			}
			return 'repeat-one';
		}

		const nextIdx = this.queue.advance();
		if (nextIdx >= 0) {
			const nextTrack = this.queue.items[nextIdx];
			this.cancelTrackIsolation();
			this.cancelPreNavigation();
			await this.persistQueue();
			this.broadcastQueue();
			this.emitOptimisticLoading(nextTrack, nextIdx);
			void this.playTrackAt(nextIdx).catch((err) => {
				console.error(
					`[windows-music-daemon] auto-advance playTrack failed: ${err instanceof Error ? err.message : String(err)}`,
				);
			});
			return 'advanced';
		}

		this.endedQueue = true;
		this.cancelTrackIsolation();
		this.cancelPreNavigation();
		await this.pauseForEnd();
		return 'ended';
	}

	async handleCompletion(stillOnActive = false): Promise<PlaybackSnapshot> {
		const now = Date.now();
		if (now < this.completionInFlightUntil || this.navigating > 0) {
			return { state: undefined, stateCode: 1 };
		}
		const outcome = await this.triggerAutoAdvance(stillOnActive);
		if (outcome === 'repeat-one') {
			return { state: undefined, stateCode: 1 };
		}
		if (outcome === 'advanced') {
			return { state: this.lastState, stateCode: 1 };
		}
		if (outcome === 'ended') {
			return { state: undefined, stateCode: 3 };
		}
		return { state: undefined, stateCode: 1 };
	}

	private async trySeamlessNext(raw: WinRawState): Promise<PlaybackSnapshot | undefined> {
		if (!this.isNextSequentialSameAlbum()) {
			return undefined;
		}
		const nextTrack = this.queue.items[this.queue.currentIndex + 1];
		if (!nextTrack || !this.titleMatchesTarget(raw.title, nextTrack)) {
			return undefined;
		}
		const prevId = this.activeTrackId;
		const nextIdx = this.queue.advance();
		if (nextIdx < 0) {
			return undefined;
		}
		const status = raw.status || 'Playing';
		const playing = status === 'Playing';
		this.cancelTrackIsolation();
		this.cancelPreNavigation();
		this.previousTrackId = prevId;
		this.setActiveTrack(nextTrack, raw.title);
		this.wasPlayingManagedTrack = true;
		this.userPaused = !playing;
		this.lastKnownPositionMs = Math.max(0, Number(raw.positionMs) || 0);
		this.lastKnownDurationMs =
			Number(raw.durationMs) > 0 ? Number(raw.durationMs) : nextTrack.durationMs;
		this.lastPlayingTimestamp = Date.now();
		this.lastCommandAt = Date.now();
		this.completionInFlightUntil = 0;
		await this.persistQueue();
		this.broadcastQueue();
		const state = this.makeState(nextTrack, raw, status, nextIdx);
		const stateCode = playing ? 2 : 3;
		this.publish(state, stateCode);
		this.scheduleTrackIsolation();
		void this.maybePreNavigateNext();
		return { state, stateCode };
	}

	async toSnapshot(raw: WinRawState): Promise<PlaybackSnapshot> {
		const status = raw.status || '';
		const playing = status === 'Playing';
		const paused = status === 'Paused';

		if (raw.running && raw.session && (playing || paused) && isTransientClientTitle(raw.title)) {
			return { state: undefined, stateCode: 1 };
		}

		const noSession =
			!raw.running ||
			!raw.session ||
			status === 'Stopped' ||
			status === 'Closed';
		if (noSession) {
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
			const idx = this.queue.items.findIndex((t) => t.id === this.activeTrackId);
			const track = idx >= 0 ? this.queue.items[idx] : this.queue.items[this.queue.currentIndex];
			if (playing || paused) {
				if (playing) {
					this.wasPlayingManagedTrack = true;
					this.userPaused = false;
					this.lastKnownPositionMs = raw.positionMs;
					this.lastKnownDurationMs = raw.durationMs || track?.durationMs || 0;
					this.lastPlayingTimestamp = Date.now();
					void this.maybePreNavigateNext();
				} else {
					const dur = raw.durationMs || track?.durationMs || 0;
					if (
						!this.userPaused &&
						((dur > 0 && raw.positionMs >= dur - 4000) ||
							(this.isNearActiveTrackEnd() &&
								raw.positionMs <= 1500 &&
								Date.now() - this.lastCommandAt >= 5000))
					) {
						return this.handleCompletion(true);
					}
					this.userPaused = true;
					this.lastKnownPositionMs = raw.positionMs;
					this.lastKnownDurationMs = dur || this.lastKnownDurationMs;
					this.lastPlayingTimestamp = Date.now();
				}
				return {
					state: this.makeState(track, raw, status, idx >= 0 ? idx : this.queue.currentIndex),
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
					const seamless = await this.trySeamlessNext(raw);
					if (seamless) {
						return seamless;
					}
					return this.handleCompletion(false);
				}
				if (Date.now() - this.lastCommandAt < 5000) {
					return { state: undefined, stateCode: 1 };
				}
				const naturallyEnded =
					nearEnd || (this.lastKnownPositionMs >= 15_000 && raw.positionMs < 15_000);
				if (raw.title && (playing || paused) && naturallyEnded) {
					const seamless = await this.trySeamlessNext(raw);
					if (seamless) {
						return seamless;
					}
					return this.handleCompletion(false);
				}
				if (nearEnd) {
					const seamless = await this.trySeamlessNext(raw);
					if (seamless) {
						return seamless;
					}
					return this.handleCompletion(this.matchesActive(raw.title));
				}
			}
		}

		if (raw.title && (playing || paused)) {
			let match: { track: Track; index: number } | undefined;
			if (this.queueOrigin === 'extension') {
				match = this.findQueuedTrackInIndices(raw.title, raw.artist, raw.album, [
					this.queue.currentIndex,
					this.queue.currentIndex + 1,
					this.queue.currentIndex - 1,
				]);
			} else {
				match = this.findQueuedTrack(raw.title, raw.artist, raw.album);
			}
			if (match) {
				const indexChanged = match.index !== this.queue.currentIndex;
				if (this.activeTrackId && this.activeTrackId !== match.track.id) {
					this.previousTrackId = this.activeTrackId;
				}
				this.setActiveTrack(match.track, raw.title);
				if (indexChanged) {
					this.queue.jump(match.index);
					void this.persistQueue();
					this.broadcastQueue();
				}
				this.lastKnownPositionMs = raw.positionMs;
				this.lastKnownDurationMs = raw.durationMs || match.track.durationMs;
				this.lastPlayingTimestamp = Date.now();
				this.wasPlayingManagedTrack = true;
				if (playing) {
					this.userPaused = false;
				}
				return {
					state: this.makeState(match.track, raw, status, match.index),
					stateCode: playing ? 2 : 3,
				};
			}
			if (this.queue.length === 0) {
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
}
