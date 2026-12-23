import type { NowPlaying, RepeatMode, Track } from '../core/model';
import type { TokenManager } from '../api/tokens';
import { diagnostics } from '../diagnostics';
import type {
	AuthState,
	BackendCapabilities,
	PlaybackBackend,
	PlaybackSnapshot,
	SharedQueueState,
	StatePushMeta,
} from './backend';
import type { CdpBridge } from './bridge';
import type { MusicKitBackend } from './musickit-backend';
import { isWindowsMusicAppInstalled } from './windows-music-client';
import type { WindowsMusicDaemonClient } from './windows-music-daemon-client';
import type {
	DaemonHelloPayload,
	DaemonStateEventValue,
} from './windows-music-daemon-protocol';

interface ClientArtworkInfo {
	artworkUrl?: string;
	album?: string;
	artist?: string;
}

interface TrackMetadataUpdate {
	id: string;
	catalogId?: string;
	artworkUrl?: string;
	album?: string;
	artist?: string;
}

export interface WindowsMusicDaemonBackendDeps {
	storefront: string;
	daemonClient: WindowsMusicDaemonClient;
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

function splitClientArtist(rawArtist: string): { artist: string; album?: string } {
	const match = rawArtist.match(/^(.*?)\s+—\s+(.*)$/) ?? rawArtist.match(/^(.*?)\s+-\s+(.*)$/);
	if (match) {
		return { artist: match[1].trim(), album: match[2].trim() };
	}
	return { artist: rawArtist.trim() };
}

/**
 * Thin VS Code client of the single shared Windows Apple Music daemon.
 * All playback and queue state is owned by the daemon so every VS Code window
 * mirrors the same queue and playback state in real time.
 */
export class WindowsMusicDaemonBackend implements PlaybackBackend {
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

	private readonly pushHandlers = new Set<
		(state: NowPlaying | undefined, meta?: StatePushMeta) => void
	>();
	private readonly queueSyncHandlers = new Set<
		(tracks: Track[], currentIndex: number, meta?: Partial<SharedQueueState>) => void
	>();
	private readonly catalogIdCache = new Map<string, string>();
	private readonly artworkCache = new Map<string, ClientArtworkInfo>();
	private readonly artworkPending = new Set<string>();
	private readonly sentMetadata = new Map<string, string>();
	private readonly pendingMetadata = new Map<string, string>();
	private unsubDaemonEvents: (() => void) | undefined;
	private latestQueue: SharedQueueState | undefined;
	private latestDaemonState: NowPlaying | undefined;
	private lastPublished: NowPlaying | undefined;
	private lastStateCode: number | undefined;
	private lastVolume = 1;
	private pendingSeekMs: number | undefined;
	private seekInFlight = false;
	private pendingVolume: number | undefined;
	private volumeInFlight = false;
	private metadataPushChain: Promise<void> = Promise.resolve();
	private connected = false;
	private disposed = false;

	constructor(private readonly deps: WindowsMusicDaemonBackendDeps) {
		this.unsubDaemonEvents = this.deps.daemonClient.onEvent((event, value) => {
			this.handleDaemonEvent(event, value);
		});
	}

	get isConnected(): boolean {
		return (
			!this.disposed && (this.connected || this.deps.daemonClient.isConnected === true)
		);
	}

	dispose(): void {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		this.connected = false;
		this.unsubDaemonEvents?.();
		this.unsubDaemonEvents = undefined;
		this.pushHandlers.clear();
		this.queueSyncHandlers.clear();
		this.metadataPushChain = Promise.resolve();
		try {
			this.deps.daemonClient.dispose();
		} catch {
			// ignore
		}
		try {
			(this.deps.authDelegate as { dispose?: () => void })?.dispose?.();
		} catch {
			// ignore
		}
	}

	onStatePush(handler: (state: NowPlaying | undefined, meta?: StatePushMeta) => void): () => void {
		this.pushHandlers.add(handler);
		return () => this.pushHandlers.delete(handler);
	}

	onQueueSync(
		handler: (tracks: Track[], currentIndex: number, meta?: Partial<SharedQueueState>) => void,
	): () => void {
		this.queueSyncHandlers.add(handler);
		return () => this.queueSyncHandlers.delete(handler);
	}

	private emitPush(state: NowPlaying | undefined, meta?: StatePushMeta): void {
		for (const fn of [...this.pushHandlers]) {
			try {
				fn(state, meta);
			} catch {
				// ignore listener errors
			}
		}
	}

	private emitQueueSync(
		tracks: Track[],
		currentIndex: number,
		meta?: Partial<SharedQueueState>,
	): void {
		for (const fn of [...this.queueSyncHandlers]) {
			try {
				fn([...tracks], currentIndex, meta);
			} catch {
				// ignore listener errors
			}
		}
	}

	private publish(state: NowPlaying | undefined, meta?: StatePushMeta): void {
		this.lastPublished = state;
		this.lastStateCode = meta?.stateCode;
		if (state && typeof state.volume === 'number') {
			this.lastVolume = state.volume;
		}
		this.emitPush(state, meta);
	}

	private ensureDaemonConnected(): void {
		if (this.disposed) {
			return;
		}
		void this.deps.daemonClient.ensureConnected().then(
			() => {
				if (!this.disposed) {
					this.connected = true;
				}
			},
			(err) => {
				diagnostics.warn(
					'windows-music',
					`daemon connect failed: ${err instanceof Error ? err.message : String(err)}`,
				);
			},
		);
	}

	// ------------------------------------------------------------ daemon events

	private handleDaemonEvent(event: string, value: unknown): void {
		if (this.disposed) {
			return;
		}
		if (event === 'hello') {
			this.handleHelloEvent(value);
			return;
		}
		if (event === 'queue') {
			this.handleQueueEvent(value);
			return;
		}
		if (event === 'state') {
			this.handleStateEvent(value);
		}
	}

	private handleHelloEvent(value: unknown): void {
		this.connected = true;
		this.sentMetadata.clear();
		const payload = (value && typeof value === 'object' ? value : {}) as Partial<DaemonHelloPayload>;
		if (payload.queue) {
			this.handleQueueEvent(payload.queue);
		}
		this.handleStateEvent({ state: payload.state, stateCode: payload.stateCode });
	}

	private handleQueueEvent(value: unknown): void {
		if (!value || typeof value !== 'object') {
			return;
		}
		const raw = value as SharedQueueState;
		if (!Array.isArray(raw.tracks)) {
			return;
		}
		// Track the un-enriched daemon snapshot so cached/resolved artwork can be
		// pushed back via updateTrackMetadata and reach every window.
		this.latestQueue = raw;
		this.sentMetadata.clear();
		const tracks = raw.tracks.map((track) => this.enrichTrackFromCache(track));
		const original = Array.isArray(raw.original)
			? raw.original.map((track) => this.enrichTrackFromCache(track))
			: undefined;
		const emitted: SharedQueueState = {
			...raw,
			tracks,
			...(original ? { original } : {}),
		};
		this.emitQueueSync(emitted.tracks, emitted.index, emitted);
		this.ensureQueueArtworks(raw.tracks);
		this.flushMetadataUpdates();
	}

	private handleStateEvent(value: unknown): void {
		if (!value || typeof value !== 'object') {
			return;
		}
		const raw = value as DaemonStateEventValue;
		const rawState = raw.state;
		this.latestDaemonState = rawState;
		let state = rawState;
		if (state && state.trackId?.startsWith('win:')) {
			state = this.enrichWinStateFromCache(state);
			this.ensureWinArtwork(rawState!);
		}
		this.publish(state, { stateCode: raw.stateCode, authorized: true });
		if (state && state.artworkUrl && rawState && !rawState.artworkUrl) {
			this.flushMetadataUpdates();
		}
	}

	private enrichTrackFromCache(track: Track): Track {
		if (!track || track.artworkUrl || !track.title) {
			return track;
		}
		const cached = this.artworkCache.get(this.artworkKey(track.title, track.artist || ''));
		if (!cached) {
			return track;
		}
		if (!cached.artworkUrl && !cached.album && !cached.artist) {
			return track;
		}
		return {
			...track,
			artworkUrl: cached.artworkUrl ?? track.artworkUrl,
			album: track.album || cached.album || '',
			artist: track.artist || cached.artist || '',
		};
	}

	private enrichWinStateFromCache(state: NowPlaying): NowPlaying {
		if (!state || state.artworkUrl || !state.title) {
			return state;
		}
		const cached = this.artworkCache.get(this.artworkKey(state.title, state.artist || ''));
		if (!cached || (!cached.artworkUrl && !cached.album && !cached.artist)) {
			return state;
		}
		return {
			...state,
			artworkUrl: state.artworkUrl ?? cached.artworkUrl,
			album: state.album || cached.album || '',
			artist: state.artist || cached.artist || '',
		};
	}

	private artworkKey(title: string, artist: string): string {
		return `${normalizeText(title)}\u0000${normalizeText(artist)}`;
	}

	private ensureQueueArtworks(tracks: Track[]): void {
		const resolver = this.deps.resolveArtwork;
		if (!resolver || this.disposed) {
			return;
		}
		const missing: { title: string; artist: string; key: string }[] = [];
		for (const t of tracks) {
			if (!t || !t.title || t.artworkUrl) {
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
			this.flushMetadataUpdates();
			return;
		}
		let cursor = 0;
		const runNext = async (): Promise<void> => {
			while (!this.disposed && cursor < missing.length) {
				const item = missing[cursor++];
				const split = splitClientArtist(item.artist);
				try {
					const info = await resolver(item.title, split.artist);
					if (this.disposed) {
						return;
					}
					if (info && (info.artworkUrl || info.album || info.artist)) {
						this.artworkCache.set(item.key, {
							artworkUrl: info.artworkUrl,
							album: info.album ?? split.album,
							artist: info.artist ?? split.artist,
						});
					} else {
						// Cache empty misses so the same track is not queried repeatedly.
						this.artworkCache.set(item.key, {});
					}
				} catch {
					// ignore transient lookup failure
				} finally {
					this.artworkPending.delete(item.key);
				}
			}
		};
		const workers: Promise<void>[] = [];
		const concurrency = Math.min(3, missing.length);
		for (let i = 0; i < concurrency; i += 1) {
			workers.push(runNext());
		}
		void Promise.all(workers).then(() => {
			if (!this.disposed) {
				this.flushMetadataUpdates();
			}
		});
	}

	private ensureWinArtwork(state: NowPlaying): void {
		const resolver = this.deps.resolveArtwork;
		if (!resolver || this.disposed || !state?.title) {
			return;
		}
		const key = this.artworkKey(state.title, state.artist || '');
		if (this.artworkCache.has(key) || this.artworkPending.has(key)) {
			return;
		}
		const split = splitClientArtist(state.artist || '');
		this.artworkPending.add(key);
		void resolver(state.title, split.artist)
			.then((info) => {
				if (this.disposed) {
					return;
				}
				if (info && (info.artworkUrl || info.album || info.artist)) {
					this.artworkCache.set(key, {
						artworkUrl: info.artworkUrl,
						album: info.album ?? split.album,
						artist: info.artist ?? split.artist,
					});
				} else {
					this.artworkCache.set(key, {});
				}
				this.flushMetadataUpdates();
				const current = this.lastPublished;
				if (
					current &&
					current.trackId?.startsWith('win:') &&
					!current.artworkUrl &&
					this.artworkKey(current.title, current.artist || '') === key
				) {
					const enriched = this.enrichWinStateFromCache(current);
					if (enriched !== current) {
						this.publish(enriched, {
							stateCode: this.lastStateCode,
							authorized: true,
						});
					}
				}
			})
			.catch(() => undefined)
			.finally(() => this.artworkPending.delete(key));
	}

	private buildMetadataUpdate(track: Track): TrackMetadataUpdate | undefined {
		if (!track || !track.id || !track.title) {
			return undefined;
		}
		const cached = this.artworkCache.get(this.artworkKey(track.title, track.artist || ''));
		if (!cached || (!cached.artworkUrl && !cached.album && !cached.artist)) {
			return undefined;
		}
		const update: TrackMetadataUpdate = { id: track.id };
		let changed = false;
		if (cached.artworkUrl && !track.artworkUrl) {
			update.artworkUrl = cached.artworkUrl;
			changed = true;
		}
		if (cached.album && !track.album) {
			update.album = cached.album;
			changed = true;
		}
		if (cached.artist && !track.artist) {
			update.artist = cached.artist;
			changed = true;
		}
		return changed ? update : undefined;
	}

	private metadataSignature(update: TrackMetadataUpdate): string {
		return [
			update.id,
			update.catalogId ?? '',
			update.artworkUrl ?? '',
			update.album ?? '',
			update.artist ?? '',
		].join('|');
	}

	private flushMetadataUpdates(): void {
		if (this.disposed) {
			return;
		}
		const updates: TrackMetadataUpdate[] = [];
		const seen = new Set<string>();
		const consider = (track: Track) => {
			if (!track || !track.id || seen.has(track.id)) {
				return;
			}
			const update = this.buildMetadataUpdate(track);
			if (!update) {
				return;
			}
			const signature = this.metadataSignature(update);
			if (
				this.sentMetadata.get(update.id) === signature ||
				this.pendingMetadata.get(update.id) === signature
			) {
				return;
			}
			seen.add(update.id);
			updates.push(update);
		};
		const queue = this.latestQueue;
		if (queue) {
			for (const track of queue.tracks) {
				consider(track);
			}
			for (const track of queue.original ?? []) {
				consider(track);
			}
		}
		const state = this.latestDaemonState;
		if (state?.trackId?.startsWith('win:')) {
			consider({
				id: state.trackId,
				catalogId: state.catalogId,
				title: state.title,
				artist: state.artist,
				album: state.album,
				durationMs: state.durationMs,
				artworkUrl: state.artworkUrl,
			});
		}
		if (!updates.length) {
			return;
		}
		for (const update of updates) {
			this.pendingMetadata.set(update.id, this.metadataSignature(update));
		}
		this.metadataPushChain = this.metadataPushChain
			.then(async () => {
				if (this.disposed) {
					for (const update of updates) {
						this.pendingMetadata.delete(update.id);
					}
					return;
				}
				try {
					await this.deps.daemonClient.call('updateTrackMetadata', { updates }, 8_000);
					for (const update of updates) {
						const signature = this.metadataSignature(update);
						this.sentMetadata.set(update.id, signature);
						this.pendingMetadata.delete(update.id);
					}
				} catch (err) {
					for (const update of updates) {
						this.pendingMetadata.delete(update.id);
					}
					diagnostics.warn(
						'windows-music',
						`metadata update failed: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			})
			.catch(() => undefined);
	}

	// ------------------------------------------------------------ auth (library web session)

	async authState(): Promise<AuthState> {
		if (!isWindowsMusicAppInstalled()) {
			this.connected = false;
			return { authorized: false, running: false, storefront: this.deps.storefront };
		}
		this.ensureDaemonConnected();
		if (await this.deps.tokens.hasCachedUserToken()) {
			this.connected = true;
			if (this.latestQueue?.tracks.some((t) => !t.artworkUrl)) {
				this.ensureQueueArtworks(this.latestQueue.tracks);
			}
			return { authorized: true, running: true, storefront: this.deps.storefront };
		}
		const auth = await this.deps.authDelegate
			.authState()
			.catch(() => ({ authorized: false, running: false } as AuthState));
		if (auth.authorized) {
			await this.warmCredentials(true).catch(() => undefined);
			this.connected = true;
			this.ensureDaemonConnected();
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
		this.ensureDaemonConnected();
		if (await this.deps.tokens.hasCachedUserToken()) {
			this.connected = true;
			if (this.latestQueue?.tracks.some((t) => !t.artworkUrl)) {
				this.ensureQueueArtworks(this.latestQueue.tracks);
			}
			return { authorized: true, running: true, storefront: this.deps.storefront };
		}
		const auth = await this.deps.authDelegate
			.attachHidden()
			.catch(() => ({ authorized: false, running: false } as AuthState));
		if (auth.authorized) {
			await this.warmCredentials(true).catch(() => undefined);
			this.connected = true;
			this.ensureDaemonConnected();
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
			this.ensureDaemonConnected();
			return;
		}
		if (!this.deps.webBridge.isAttached) {
			await this.deps.webBridge.attach('hidden');
			await this.deps.authDelegate.authState().catch(() => undefined);
		}
		await this.deps.tokens.getUserToken(this.deps.webBridge, force);
		this.ensureDaemonConnected();
	}

	async signIn(): Promise<void> {
		await this.deps.authDelegate.signIn();
		this.ensureDaemonConnected();
	}

	async signOut(): Promise<void> {
		await this.deps.authDelegate.signOut().catch(() => undefined);
		this.lastPublished = undefined;
		this.lastStateCode = undefined;
		this.latestQueue = undefined;
		this.latestDaemonState = undefined;
		this.connected = false;
	}

	async hideWindow(): Promise<void> {
		if (this.deps.webBridge.isAttached) {
			await this.deps.authDelegate.hideWindow().catch(() => undefined);
		}
		await this.deps.daemonClient.call('hide', {}, 4_000).catch(() => undefined);
	}

	// ------------------------------------------------------------ queue / playback

	private async resolveTrackCatalogId(track: Track): Promise<string | undefined> {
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
			const catalogId = resolved?.[track.id];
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

	private resolveUpcomingCatalogIds(tracks: Track[], startAt: number): void {
		const resolver = this.deps.resolveCatalogIds;
		if (!resolver || this.disposed) {
			return;
		}
		const upcoming: Track[] = [];
		for (let offset = 1; offset <= 2; offset += 1) {
			const track = tracks[startAt + offset];
			if (!track || track.catalogId) {
				continue;
			}
			if (track.id.startsWith('win:') || track.id.startsWith('winq:')) {
				continue;
			}
			upcoming.push(track);
		}
		if (!upcoming.length) {
			return;
		}
		const applyResolved = (resolved?: Record<string, string>) => {
			if (this.disposed) {
				return;
			}
			const updates: TrackMetadataUpdate[] = [];
			for (const track of upcoming) {
				const catalogId =
					track.catalogId ??
					resolved?.[track.id] ??
					this.catalogIdCache.get(track.id);
				if (!catalogId) {
					continue;
				}
				this.catalogIdCache.set(track.id, catalogId);
				track.catalogId = catalogId;
				updates.push({ id: track.id, catalogId });
			}
			if (updates.length) {
				void this.pushCatalogUpdates(updates);
			}
		};
		const missing = upcoming.filter((t) => !this.catalogIdCache.has(t.id));
		if (!missing.length) {
			applyResolved();
			return;
		}
		void resolver(missing.map((t) => t.id)).then(
			(resolved) => applyResolved(resolved),
			(err) => {
				diagnostics.warn(
					'windows-music',
					`failed to resolve upcoming catalogIds: ${err instanceof Error ? err.message : String(err)}`,
				);
			},
		);
	}

	private async pushCatalogUpdates(updates: TrackMetadataUpdate[]): Promise<void> {
		if (this.disposed || !updates.length) {
			return;
		}
		this.metadataPushChain = this.metadataPushChain
			.then(async () => {
				if (this.disposed) {
					return;
				}
				try {
					await this.deps.daemonClient.call('updateTrackMetadata', { updates }, 8_000);
				} catch (err) {
					diagnostics.warn(
						'windows-music',
						`catalogId update failed: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			})
			.catch(() => undefined);
	}

	async setQueue(
		tracks: Track[],
		startAt = 0,
		meta?: { shuffled?: boolean; original?: Track[]; repeat?: RepeatMode },
	): Promise<void> {
		const target = tracks.length
			? tracks[Math.max(0, Math.min(tracks.length - 1, startAt))]
			: undefined;
		if (target && !target.catalogId) {
			const catalogId = await this.resolveTrackCatalogId(target);
			if (catalogId) {
				target.catalogId = catalogId;
			}
		}
		const clamped = tracks.length ? Math.max(0, Math.min(tracks.length - 1, startAt)) : 0;
		const callPromise = this.deps.daemonClient.call(
			'setQueue',
			{
				tracks,
				startAt,
				shuffled: meta?.shuffled,
				original: meta?.original,
				repeat: meta?.repeat,
			},
			45_000,
		);
		this.resolveUpcomingCatalogIds(tracks, clamped);
		await callPromise;
	}

	async jump(index: number, tracks?: Track[]): Promise<void> {
		if (tracks && tracks.length) {
			const target = tracks[index];
			const daemonTrack = this.latestQueue?.tracks?.[index];
			if (target && this.latestQueue && (!daemonTrack || daemonTrack.id !== target.id)) {
				// Daemon queue drifted or hasn't received this tracklist yet; replace atomically
				// so we never jump to the wrong index in a stale daemon queue.
				await this.setQueue(tracks, index);
				return;
			}
			if (target && !target.catalogId) {
				const catalogId = await this.resolveTrackCatalogId(target);
				if (catalogId) {
					target.catalogId = catalogId;
					try {
						await this.deps.daemonClient.call(
							'updateTrackMetadata',
							{ updates: [{ id: target.id, catalogId }] },
							8_000,
						);
					} catch (err) {
						diagnostics.warn(
							'windows-music',
							`catalogId update failed: ${err instanceof Error ? err.message : String(err)}`,
						);
					}
				}
			}
		}
		await this.deps.daemonClient.call('jump', { index }, 45_000);
	}

	async next(): Promise<void> {
		await this.deps.daemonClient.call('next', {}, 45_000);
	}

	async previous(): Promise<void> {
		await this.deps.daemonClient.call('previous', {}, 45_000);
	}

	async setShuffleMode(enabled: boolean): Promise<void> {
		await this.deps.daemonClient.call('setShuffle', { enabled }, 8_000);
	}

	async setRepeatMode(mode: RepeatMode): Promise<void> {
		await this.deps.daemonClient.call('setRepeat', { mode }, 8_000);
	}

	async play(): Promise<void> {
		await this.deps.daemonClient.call('play', {}, 8_000);
	}

	async pause(): Promise<void> {
		await this.deps.daemonClient.call('pause', {}, 8_000);
	}

	async seek(positionMs: number): Promise<void> {
		const targetMs = Math.max(0, Number.isFinite(positionMs) ? positionMs : 0);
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
					const res = await this.deps.daemonClient.call<NowPlaying | undefined>(
						'seek',
						{ positionMs: target },
						6_000,
					);
					if (res && typeof res === 'object' && this.pendingSeekMs === undefined) {
						const adjusted =
							Math.abs((res.positionMs || 0) - target) > 4000
								? { ...res, positionMs: target }
								: res;
						this.publish(adjusted, {
							stateCode: adjusted.paused ? 3 : 2,
							authorized: true,
						});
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
					const res = await this.deps.daemonClient.call<NowPlaying | undefined>(
						'volume',
						{ level: target },
						6_000,
					);
					if (this.pendingVolume === undefined) {
						const applied =
							res && typeof res === 'object' && typeof res.volume === 'number' && res.volume >= 0
								? Math.max(0, Math.min(1, res.volume))
								: target;
						this.lastVolume = applied;
						this.publishVolume(applied);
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
		const paused = this.lastPublished.paused;
		this.publish(
			{ ...this.lastPublished, volume: level },
			{ stateCode: paused ? 3 : 2, authorized: true },
		);
	}

	async syncClientQueue(): Promise<void> {
		await this.deps.daemonClient.call('syncClientQueue', {}, 10_000);
	}

	async snapshot(): Promise<PlaybackSnapshot> {
		if (this.disposed) {
			return { state: undefined };
		}
		try {
			const snap = await this.deps.daemonClient.call<
				(PlaybackSnapshot & { queue?: SharedQueueState }) | undefined
			>('getSnapshot', {}, 12_000);
			if (!snap || typeof snap !== 'object') {
				return { state: undefined };
			}
			if (
				snap.queue &&
				Array.isArray(snap.queue.tracks) &&
				(!this.latestQueue ||
					(typeof snap.queue.version === 'number' &&
						snap.queue.version > (this.latestQueue.version ?? -1)))
			) {
				this.handleQueueEvent(snap.queue);
			}
			let state = snap.state;
			if (state && state.trackId?.startsWith('win:')) {
				state = this.enrichWinStateFromCache(state);
				this.ensureWinArtwork(snap.state!);
			}
			return { state, stateCode: snap.stateCode };
		} catch (err) {
			diagnostics.warn(
				'windows-music',
				`snapshot failed: ${err instanceof Error ? err.message : String(err)}`,
			);
			return { state: undefined };
		}
	}

	async state(): Promise<NowPlaying | undefined> {
		return (await this.snapshot()).state;
	}

	invalidateQueueWindow(): void {
		// The daemon owns the single authoritative queue; nothing to invalidate.
	}

	syncQueueContext(_tracks: Track[], _currentIndex: number, _repeat: RepeatMode): void {
		// The daemon is the single source of truth for the shared queue.
	}
}
