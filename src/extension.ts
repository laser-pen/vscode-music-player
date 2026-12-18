import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { assignPrimaryArtists, deriveArtists, enrichAndCleanAlbums, LibrarySource } from './api/library';
import { TokenManager } from './api/tokens';
import {
	LIBRARY_SCHEMA,
	type AudioTier,
	type Library,
	type NowPlaying,
	type PlayContext,
	type RepeatMode,
	type Track,
} from './core/model';
import { PlayQueue } from './core/queue';
import { BinaryCoverCache, JsonCache, type CoverStore } from './cache';
import { diagnostics } from './diagnostics';
import type { Lyrics } from './lyrics/lrc';
import { LyricsService } from './lyrics/service';
import { CdpBridge } from './play/bridge';
import { MusicKitBackend, type AuthState } from './play/musickit-backend';
import {
	readJsonFile,
	resolveSharedCacheDir,
	writeJsonFileAtomic,
	writeJsonFileSync,
} from './shared-paths';
import { playingTooltip, useCoverCache } from './ui/tooltip';

const PANEL_VIEW_TYPE = 'music.panel';
/** beta is not geo-redirected, so it serves the account's own storefront. */
const MUSICKIT_ORIGIN = 'https://beta.music.apple.com';

interface SharedSession {
	wasAuthorized?: boolean;
	storefront?: string;
	avatarUrl?: string;
	devToken?: { token: string; exp: number };
}

interface SharedQueueSnapshot {
	tracks: Track[];
	original?: Track[];
	index: number;
	repeat: RepeatMode;
	shuffled?: boolean;
	updatedAt: number;
}

interface SavedViewState {
	page?: string;
	detail?: { kind: 'album' | 'playlist' | 'artist'; id?: string; name?: string; label: string } | null;
	detailFrom?: string;
	scrollTop?: number;
	cfPos?: number;
	albumSort?: 'title' | 'artist' | 'year';
	albumView?: 'grid' | 'coverflow' | 'shelf' | 'tape' | null;
	nowStyle?: 'cover' | 'cd' | null;
	navCollapsed?: boolean;
	nowVisible?: boolean;
	nowLyricsShown?: boolean;
	sideMode?: 'lyrics' | 'queue' | null;
	searchQuery?: string;
	searchFilter?: string;
	recentSearches?: string[];
}

let panel: vscode.WebviewPanel | undefined;
let status: vscode.StatusBarItem | undefined;
let windowViewState: SavedViewState | undefined;
let viewStateSaveTimer: ReturnType<typeof setTimeout> | undefined;
let bridge: CdpBridge | undefined;
let backend: MusicKitBackend | undefined;
let tokens: TokenManager | undefined;
let source: LibrarySource | undefined;
let library: Library | undefined;
let lastState: NowPlaying | undefined;
let backendAuthOk = false;

const LIBRARY_TTL_MS = 24 * 60 * 60 * 1000;
let needsRefreshOnOpen = false;
let authWatcher: ReturnType<typeof setInterval> | undefined;
let resumePromise: Promise<void> | undefined;
let sharedCacheDir = '';
let session: SharedSession = {};
let lastQueueFileUpdatedAt = 0;
/** True when PlayQueue order diverged from MusicKit's internal queue (e.g. live shuffle toggle). */
let queueResyncPending = false;
let autoRedirecting = false;
/** Short guard so stale push frames from the old track don't overwrite an optimistic skip. */
let optimisticTarget: { trackId: string; until: number } | undefined;
let pendingSkipTimer: ReturnType<typeof setTimeout> | undefined;
/** Adaptive safety timer while actively playing (2s steady, 500ms near track end; off when paused). */
let playingWatchdog: ReturnType<typeof setTimeout> | undefined;
let lastStateAt = 0;

const queue = new PlayQueue();

let cache:
	| {
			lyrics: JsonCache<Lyrics | null>;
			tracks: JsonCache<Track[]>;
			covers: CoverStore;
			audioTraits: JsonCache<string[]>;
	  }
	| undefined;
let lyricsService: LyricsService | undefined;
const inFlightTraits = new Set<string>();

function libraryFile(): string {
	return path.join(sharedCacheDir, 'library.json');
}

function sessionFile(): string {
	return path.join(sharedCacheDir, 'session.json');
}

function queueFile(): string {
	return path.join(sharedCacheDir, 'queue.json');
}

function saveSession(patch: Partial<SharedSession>): void {
	session = { ...session, ...patch };
	void writeJsonFileAtomic(sessionFile(), session);
}

function persistQueueSnapshot(): void {
	const snap: SharedQueueSnapshot = {
		tracks: [...queue.items],
		original: [...queue.originalItems()],
		index: queue.currentIndex,
		repeat: queue.repeatMode,
		shuffled: queue.isShuffled,
		updatedAt: Date.now(),
	};
	lastQueueFileUpdatedAt = snap.updatedAt;
	void writeJsonFileAtomic(queueFile(), snap);
}

function reloadSharedQueueIfNewer(playingTrackId?: string): boolean {
	const snap = readJsonFile<SharedQueueSnapshot>(queueFile());
	if (!snap || !Array.isArray(snap.tracks)) {
		return false;
	}
	const needSync =
		snap.updatedAt > lastQueueFileUpdatedAt ||
		(!!playingTrackId && queue.current?.id !== playingTrackId && snap.tracks.some((t) => t.id === playingTrackId));
	if (!needSync) {
		return false;
	}
	lastQueueFileUpdatedAt = snap.updatedAt;
	const idx = playingTrackId ? snap.tracks.findIndex((t) => t.id === playingTrackId) : snap.index;
	queue.reset(snap.tracks, idx >= 0 ? idx : Math.max(0, snap.index), !!snap.shuffled, snap.original);
	queue.setRepeatMode(snap.repeat ?? 'off');
	return true;
}

export function activate(context: vscode.ExtensionContext): void {
	diagnostics.init();
	const isProbe = context.extension.packageJSON?.version === '0.0.0-probe';
	windowViewState = isProbe ? undefined : context.workspaceState.get<SavedViewState>('viewState');
	sharedCacheDir = isProbe
		? context.globalStorageUri.fsPath
		: resolveSharedCacheDir(context.globalStorageUri.fsPath);
	session = readJsonFile<SharedSession>(sessionFile()) ?? {};

	cache = {
		lyrics: new JsonCache<Lyrics | null>(sharedCacheDir, 'lyrics', 400),
		tracks: new JsonCache<Track[]>(sharedCacheDir, 'tracks', 300),
		covers: new BinaryCoverCache(sharedCacheDir, 'covers', 80),
		audioTraits: new JsonCache<string[]>(sharedCacheDir, 'audio-traits', 1000),
	};
	lyricsService = new LyricsService(cache.lyrics);
	useCoverCache(cache.covers);
	diagnostics.info(
		'cache',
		`shared dir ${sharedCacheDir}; lyrics ${cache.lyrics.size}, tracks ${cache.tracks.size}, covers ${cache.covers.size}`,
	);
	diagnostics.info('activate', `extension ${context.extension.packageJSON.version} starting`);

	const config = vscode.workspace.getConfiguration('music');
	const storefront = config.get<string>('storefront', 'jp') || 'jp';
	const metadataLanguage = () =>
		vscode.workspace.getConfiguration('music').get<string>('metadataLanguage', 'en-US') || 'en-US';
	const graceSeconds = Math.max(0, config.get<number>('backgroundGraceSeconds', 300));
	const startLang = metadataLanguage();
	const startQuery = startLang !== 'storefront' ? `?l=${encodeURIComponent(startLang)}` : '';

	bridge = new CdpBridge(path.join(context.extensionUri.fsPath, 'bridge', 'cdp-bridge.ps1'), {
		port: config.get<number>('debugPort', 9223),
		startUrl: `${MUSICKIT_ORIGIN}/${storefront}/library/songs${startQuery}`,
		graceSeconds,
	});
	backend = new MusicKitBackend(bridge, storefront, MUSICKIT_ORIGIN);

	// Subscribe to real-time MusicKit push events (playbackState, track, volume)
	backend.onStatePush((pushed, raw) => {
		if (typeof raw.authorized === 'boolean' && raw.authorized !== backendAuthOk) {
			backendAuthOk = raw.authorized;
			if (raw.authorized) {
				saveSession({ wasAuthorized: true });
			}
			void pushAuth();
		}
		applyIncomingState(pushed, raw.state);
	});

	tokens = new TokenManager(
		storefront,
		{
			get: <T>(key: string) => {
				if (key === 'devToken') {
					return (session.devToken ?? context.globalState.get<T>(key)) as T | undefined;
				}
				return context.globalState.get<T>(key);
			},
			set: (key, value) => {
				if (key === 'devToken') {
					saveSession({ devToken: value as SharedSession['devToken'] });
				} else {
					void context.globalState.update(key, value);
				}
			},
		},
		context.secrets
			? {
					get: (k) => Promise.resolve(context.secrets.get(k)),
					set: (k, v) => Promise.resolve(context.secrets.store(k, v)),
					delete: (k) => Promise.resolve(context.secrets.delete(k)),
				}
			: undefined,
	);

	const activeBridge = bridge;
	const activeTokens = tokens;
	source = new LibrarySource(
		activeTokens,
		(forceRefresh) => activeTokens.getUserToken(activeBridge, !!forceRefresh),
		cache.tracks,
		metadataLanguage,
	);

	status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
	status.command = 'music.openPlayer';
	setStatusText(undefined);
	if (config.get<boolean>('showStatusBar', true)) {
		status.show();
	}

	context.subscriptions.push(
		status,
		{
			dispose: () => {
				stopPlayingWatchdog();
				if (pendingSkipTimer) {
					clearTimeout(pendingSkipTimer);
					pendingSkipTimer = undefined;
				}
				bridge?.dispose();
			},
		},
		...(vscode.window.onDidChangeActiveColorTheme
			? [vscode.window.onDidChangeActiveColorTheme(() => setStatusText(lastState))]
			: []),
		vscode.commands.registerCommand('music.openPlayer', () => openPanel(context)),
		vscode.commands.registerCommand('music.playPause', () => togglePlayPause()),
		vscode.commands.registerCommand('music.next', () => skip(1)),
		vscode.commands.registerCommand('music.previous', () => skip(-1)),
		vscode.commands.registerCommand('music.refreshLibrary', () =>
			void refreshLibrary().then(() => vscode.window.showInformationMessage('资料库已刷新')),
		),
		vscode.commands.registerCommand('music.signIn', () => void signIn()),
		vscode.commands.registerCommand('music.logout', () => void signOut()),
		vscode.commands.registerCommand('music.showDiagnostics', () => diagnostics.show()),
	);

	// Restore shared library snapshot (with one-time migration from legacy globalState).
	let cached = readJsonFile<Library>(libraryFile());
	let fromLegacy = false;
	if (!cached) {
		const legacy = context.globalState.get<Library>('library');
		if (legacy) {
			cached = legacy;
			fromLegacy = true;
		}
	}

	const restored = cached ? reviveLibrary(cached, isProbe ? undefined : metadataLanguage()) : undefined;
	if (restored) {
		library = restored.library;
		if (fromLegacy && !isProbe) {
			void writeJsonFileAtomic(libraryFile(), restored.library);
			diagnostics.info('cache', 'migrated library snapshot from globalState to shared cache');
		}
		if (session.wasAuthorized === undefined && !isProbe) {
			saveSession({ wasAuthorized: true });
		}
		const ageMs = Date.now() - (restored.library.fetchedAt || 0);
		if (restored.stale || ageMs > LIBRARY_TTL_MS) {
			diagnostics.info(
				'cache',
				`snapshot is stale (${restored.stale ? 'schema' : 'age'}); showing it, refreshing in background`,
			);
			needsRefreshOnOpen = true;
		} else {
			diagnostics.info('cache', `snapshot is fresh (${Math.round(ageMs / 60000)} min old)`);
		}
	} else if (cached) {
		diagnostics.warn('cache', 'cached library snapshot is unusable, refetching');
		void context.globalState.update('library', undefined);
		try {
			fs.rmSync(libraryFile(), { force: true });
		} catch {
			// ignore
		}
	}

	// Restore last shared queue so reopening a window immediately shows Up Next.
	reloadSharedQueueIfNewer();

	// If another window already has Edge warm, probe quietly to sync status bar right away.
	if (session.wasAuthorized && !isProbe) {
		void backend.authState().then((auth) => {
			if (auth.running && auth.authorized) {
				backendAuthOk = true;
				void refreshState();
			}
		});
	}
}

function needsRefresh(): boolean {
	return needsRefreshOnOpen;
}

function currentLibrary(): Library | undefined {
	return library;
}

function reviveLibrary(
	cached: Library,
	expectedLanguage?: string,
): { library: Library; stale: boolean } | undefined {
	if (!Array.isArray(cached.songs) || !Array.isArray(cached.albums)) {
		return undefined;
	}
	const rawAlbums = cached.albums.map((album) => ({
		...album,
		trackCount: typeof album.trackCount === 'number' ? album.trackCount : 0,
	}));
	const songs = cached.songs.map((song) => ({ ...song }));
	const albums = enrichAndCleanAlbums(rawAlbums, songs);
	assignPrimaryArtists(albums, songs);
	const artists = deriveArtists(albums, songs);
	const languageMismatch = !!expectedLanguage && cached.language !== expectedLanguage;
	return {
		library: {
			songs,
			albums,
			playlists: Array.isArray(cached.playlists) ? cached.playlists : [],
			artists,
			fetchedAt: cached.fetchedAt ?? 0,
			schema: LIBRARY_SCHEMA,
			language: cached.language,
		},
		stale: cached.schema !== LIBRARY_SCHEMA || languageMismatch,
	};
}

export function deactivate(): void {
	stopAuthWatcher();
	stopMarquee();
	stopPlayingWatchdog();
	if (pendingSkipTimer) {
		clearTimeout(pendingSkipTimer);
		pendingSkipTimer = undefined;
	}
	panel?.dispose();
	cache?.lyrics.flush();
	cache?.tracks.flush();
	cache?.covers.flush();
	if (session.wasAuthorized !== undefined) {
		writeJsonFileSync(sessionFile(), session);
	}
}

function postSignInStatus(text: string | undefined, waiting = false): void {
	void panel?.webview.postMessage({ type: 'signInStatus', text, waiting });
}

/**
 * Silently resumes an existing Apple Music session in headless mode without
 * flashing a visible browser window or wiping the library UI.
 */
async function silentResume(): Promise<void> {
	if (!backend || !session.wasAuthorized) {
		return;
	}
	if (resumePromise) {
		return resumePromise;
	}
	resumePromise = (async () => {
		try {
			// Fast path: already running (warm from grace period or another VS Code window).
			let auth = await backend!.authState();
			if (!auth.running) {
				diagnostics.info('auth', 'silently waking headless player to restore session');
				auth = await backend!.attachHidden();
			}
			backendAuthOk = auth.authorized;
			if (auth.authorized) {
				saveSession({
					wasAuthorized: true,
					storefront: auth.storefront ?? session.storefront,
					avatarUrl: auth.avatarUrl ?? session.avatarUrl,
				});
				// Warm media-user-token into SecretStorage so future library calls work without Edge.
				if (bridge && tokens) {
					void tokens.getUserToken(bridge, false).catch(() => undefined);
				}
				void postAuthMessage({
					authorized: true,
					running: true,
					restoring: false,
					storefront: auth.storefront ?? session.storefront,
					avatarUrl: auth.avatarUrl ?? session.avatarUrl,
				});
				await refreshState();
				if (!library || needsRefreshOnOpen) {
					needsRefreshOnOpen = false;
					void refreshLibrary();
				}
			} else {
				// Session genuinely expired in Edge profile — clear flag and show login gate.
				diagnostics.warn('auth', 'stored session expired; sign-in required');
				saveSession({ wasAuthorized: false });
				void tokens?.clearUserToken();
				void postAuthMessage({ authorized: false, running: auth.running, restoring: false });
			}
		} catch (e) {
			diagnostics.warn('auth', 'silent resume failed', e instanceof Error ? e.message : String(e));
			// Keep cached UI usable; if user clicks play, ensureReady() will retry.
			void postAuthMessage({
				authorized: !!session.wasAuthorized,
				running: false,
				restoring: false,
				storefront: session.storefront,
				avatarUrl: session.avatarUrl,
			});
		} finally {
			resumePromise = undefined;
		}
	})();
	return resumePromise;
}

async function signIn(): Promise<void> {
	try {
		postSignInStatus('正在启动播放器，约 3 秒…', true);
		await backend?.signIn();
		postSignInStatus('登录页已打开，完成登录后会自动进入资料库。');
		watchAuth();
	} catch (e) {
		postSignInStatus('登录页没有打开，请重试。');
		report(e);
	}
}

async function signOut(): Promise<void> {
	try {
		await backend?.signOut();
	} catch (e) {
		report(e);
	}
	library = undefined;
	backendAuthOk = false;
	queue.reset([], 0, false);
	saveSession({ wasAuthorized: false, avatarUrl: undefined });
	await tokens?.clearUserToken();
	try {
		fs.rmSync(libraryFile(), { force: true });
		fs.rmSync(queueFile(), { force: true });
	} catch {
		// ignore
	}
	postSignInStatus(undefined);
	await pushAuth();
	void panel?.webview.postMessage({ type: 'library', library: undefined });
}

function watchAuth(): void {
	if (authWatcher) {
		return;
	}
	const deadline = Date.now() + 5 * 60_000;
	authWatcher = setInterval(() => {
		void (async () => {
			const auth = await backend?.authState();
			if (!auth) {
				return;
			}
			void pushAuth();
			if (auth.authorized) {
				stopAuthWatcher();
				postSignInStatus(undefined);
				saveSession({
					wasAuthorized: true,
					storefront: auth.storefront ?? session.storefront,
					avatarUrl: auth.avatarUrl ?? session.avatarUrl,
				});
				if (bridge && tokens) {
					void tokens.getUserToken(bridge, true).catch(() => undefined);
				}
				await backend?.hideWindow();
				// Only refetch the entire library if missing or stale.
				if (!library || needsRefreshOnOpen) {
					needsRefreshOnOpen = false;
					await refreshLibrary();
				} else {
					void pushAuth();
				}
				return;
			}
			if (Date.now() > deadline) {
				stopAuthWatcher();
			}
		})();
	}, 1500);
}

function stopAuthWatcher(): void {
	if (authWatcher) {
		clearInterval(authWatcher);
		authWatcher = undefined;
	}
}

async function refreshLibrary(): Promise<Library | undefined> {
	if (!source) {
		return undefined;
	}
	try {
		library = await source.load();
		void writeJsonFileAtomic(libraryFile(), library);
		void panel?.webview.postMessage({ type: 'library', library });
		if (lastState) {
			applyIncomingState(lastState);
		}
		void pushAuth();
		return library;
	} catch (e) {
		report(e);
		return undefined;
	}
}

function postAuthMessage(auth: AuthState): void {
	void panel?.webview.postMessage({ type: 'auth', auth, settings: settingsSnapshot() });
}

async function pushAuth(): Promise<void> {
	const live: AuthState = (await backend?.authState()) ?? { authorized: false, running: false };
	if (live.running && live.authorized) {
		backendAuthOk = true;
		saveSession({
			wasAuthorized: true,
			storefront: live.storefront ?? session.storefront,
			avatarUrl: live.avatarUrl ?? session.avatarUrl,
		});
		postAuthMessage({
			...live,
			restoring: false,
			storefront: live.storefront ?? session.storefront,
			avatarUrl: live.avatarUrl ?? session.avatarUrl,
		});
		return;
	}
	// If Edge isn't running yet but we have a saved session, keep the UI open optimistically
	// while silentResume() wakes headless Edge in the background!
	if (!live.running && session.wasAuthorized) {
		postAuthMessage({
			authorized: true,
			running: false,
			restoring: !!resumePromise,
			storefront: session.storefront,
			avatarUrl: session.avatarUrl,
		});
		return;
	}
	backendAuthOk = live.authorized;
	postAuthMessage(live);
}

function settingsSnapshot(): SettingsSnapshot {
	const config = vscode.workspace.getConfiguration('music');
	const rawAlbumView = config.get<string>('albumView', 'grid');
	const albumView: 'grid' | 'coverflow' | 'shelf' | 'tape' =
		rawAlbumView === 'coverflow' || rawAlbumView === 'shelf' || rawAlbumView === 'tape' ? rawAlbumView : 'grid';
	const rawNowStyle = config.get<string>('nowPlayingStyle', 'cover');
	const nowPlayingStyle: 'cover' | 'cd' | 'tape' =
		rawNowStyle === 'cd' || rawNowStyle === 'tape' ? rawNowStyle : 'cover';
	return {
		storefront: config.get<string>('storefront', 'jp') || 'jp',
		metadataLanguage: config.get<string>('metadataLanguage', 'en-US') || 'en-US',
		showStatusBar: config.get<boolean>('showStatusBar', true),
		albumView,
		nowPlayingStyle,
		debugPort: config.get<number>('debugPort', 9223),
		origin: MUSICKIT_ORIGIN,
		library: library
			? {
					songs: library.songs.length,
					albums: library.albums.length,
					playlists: library.playlists.length,
					fetchedAt: library.fetchedAt,
				}
			: undefined,
		failures: diagnostics.recentFailures(),
		cache: cache
			? {
					lyrics: cache.lyrics.size,
					tracks: cache.tracks.size,
					covers: cache.covers.size,
					bytes: cache.lyrics.fileSize() + cache.tracks.fileSize() + cache.covers.fileSize(),
				}
			: undefined,
	};
}

interface SettingsSnapshot {
	storefront: string;
	metadataLanguage: string;
	showStatusBar: boolean;
	albumView: 'grid' | 'coverflow' | 'shelf' | 'tape';
	nowPlayingStyle: 'cover' | 'cd' | 'tape';
	debugPort: number;
	origin: string;
	library?: { songs: number; albums: number; playlists: number; fetchedAt: number };
	failures: { at: number; scope: string; message: string }[];
	cache?: { lyrics: number; tracks: number; covers: number; bytes: number };
}

function catalogTierFromTraits(traits: string[]): AudioTier {
	if (traits.includes('hi-res-lossless')) {
		return 'hi-res-lossless';
	}
	if (traits.includes('lossless')) {
		return 'lossless';
	}
	if (traits.includes('atmos') || traits.includes('spatial')) {
		return 'atmos';
	}
	return 'lossy';
}

function fetchCatalogTraitsInBackground(catalogId: string): void {
	if (!source || !cache || inFlightTraits.has(catalogId)) {
		return;
	}
	inFlightTraits.add(catalogId);
	void source
		.songAudioTraits(catalogId)
		.then((traits) => {
			cache?.audioTraits.set(catalogId, traits);
			if (lastState && lastState.catalogId === catalogId) {
				lastState = normalizeNowPlayingMetadata(lastState);
				void panel?.webview.postMessage({
					type: 'state',
					state: lastState,
					queue: queue.items,
					index: queue.currentIndex,
					repeat: queue.repeatMode,
					shuffled: queue.isShuffled,
				});
			}
		})
		.catch(() => undefined)
		.finally(() => {
			inFlightTraits.delete(catalogId);
		});
}

function normalizeNowPlayingMetadata(state: NowPlaying | undefined): NowPlaying | undefined {
	if (!state?.trackId) {
		return state;
	}
	let audioQuality = state.audioQuality;
	if (audioQuality && state.catalogId && cache) {
		const traits = cache.audioTraits.get(state.catalogId);
		if (traits) {
			audioQuality = {
				...audioQuality,
				catalogTraits: traits,
				catalogTier: catalogTierFromTraits(traits),
			};
		} else {
			fetchCatalogTraitsInBackground(state.catalogId);
		}
	}
	// Prefer our metadata-language-normalized library / queue entry over MusicKit's
	// storefront-localized katakana attributes so status bar, tooltip, and player
	// match the user's chosen metadataLanguage consistently.
	const match =
		library?.songs.find((s) => s.id === state.trackId) ??
		queue.items.find((s) => s.id === state.trackId);
	if (!match) {
		return audioQuality !== state.audioQuality ? { ...state, audioQuality } : state;
	}
	return {
		...state,
		title: match.title || state.title,
		artist: match.artist || state.artist,
		album: match.album || state.album,
		artworkUrl: state.artworkUrl || match.artworkUrl,
		audioQuality,
	};
}

let lastMkState: number | undefined;

function stopPlayingWatchdog(): void {
	if (playingWatchdog) {
		clearTimeout(playingWatchdog);
		playingWatchdog = undefined;
	}
}

function isTransientPlaybackState(mkState: number | undefined): boolean {
	// MusicKit.PlaybackStates: 1=loading, 5=ended, 6=seeking, 8=waiting, 9=stalled
	return mkState === 1 || mkState === 5 || mkState === 6 || mkState === 8 || mkState === 9;
}

/**
 * Keeps playback state 100% synchronized even when the Music webview tab is
 * hidden or closed, or if a gapless track transition happens silently. Runs
 * while playing or transitioning between tracks (2s normal, 500ms near track
 * end or during transitions) and stops when cleanly paused or idle.
 */
function schedulePlayingWatchdog(): void {
	stopPlayingWatchdog();
	if (!lastState || !lastState.trackId || !backend) {
		return;
	}
	const transient = isTransientPlaybackState(lastMkState);
	if (lastState.paused && !transient) {
		return;
	}
	const elapsed = Date.now() - lastStateAt;
	const estPos = (lastState.positionMs || 0) + (lastState.paused ? 0 : Math.max(0, elapsed));
	const remaining = lastState.durationMs > 0 ? lastState.durationMs - estPos : Infinity;
	const delay = transient || remaining <= 4000 ? 500 : 2000;

	playingWatchdog = setTimeout(() => {
		playingWatchdog = undefined;
		if (!lastState || (lastState.paused && !isTransientPlaybackState(lastMkState))) {
			return;
		}
		void refreshState().finally(() => {
			schedulePlayingWatchdog();
		});
	}, delay);
	if (typeof playingWatchdog.unref === 'function') {
		playingWatchdog.unref();
	}
}

function applyIncomingState(rawState: NowPlaying | undefined, mkPlaybackState?: number): void {
	const prevTrackId = lastState?.trackId;
	const state = normalizeNowPlayingMetadata(rawState);

	// Ignore stale push frames for the previous track during a user-initiated skip.
	if (optimisticTarget) {
		if (Date.now() > optimisticTarget.until || state?.trackId === optimisticTarget.trackId) {
			optimisticTarget = undefined;
		} else if (state?.trackId && state.trackId !== optimisticTarget.trackId) {
			return;
		}
	}

	// If MusicKit finished its current window (`PlaybackStates.completed === 10`)
	// while PlayQueue still has more songs, seamlessly continue into the next window.
	if (
		mkPlaybackState === 10 &&
		!autoRedirecting &&
		queue.length > 0 &&
		(queue.currentIndex + 1 < queue.length || queue.repeatMode === 'all')
	) {
		const nextIdx = queue.advance();
		if (nextIdx >= 0 && backend) {
			autoRedirecting = true;
			queueResyncPending = false;
			persistQueueSnapshot();
			const track = queue.items[nextIdx];
			if (track) {
				emitOptimisticTrack(track, nextIdx);
			}
			void backend
				.setQueue(queue.ids(), nextIdx)
				.catch((e) => report(e))
				.finally(() => {
					autoRedirecting = false;
				});
			return;
		}
	}

	// If user toggled shuffle live while a song was playing, MusicKit still holds
	// the old upcoming order. The moment MusicKit auto-advances to another track,
	// redirect playback immediately to our reordered PlayQueue's true next track!
	if (
		queueResyncPending &&
		!autoRedirecting &&
		state?.trackId &&
		prevTrackId &&
		state.trackId !== prevTrackId
	) {
		const expectedNext = queue.items[queue.currentIndex + 1];
		if (expectedNext && state.trackId !== expectedNext.id) {
			const nextIdx = queue.advance();
			if (nextIdx >= 0 && backend) {
				autoRedirecting = true;
				queueResyncPending = false;
				persistQueueSnapshot();
				pushQueue();
				void backend
					.setQueue(queue.ids(), nextIdx)
					.then(() => refreshState())
					.catch((e) => report(e))
					.finally(() => {
						autoRedirecting = false;
					});
				return;
			}
		}
		queueResyncPending = false;
	}

	lastState = state;
	lastStateAt = Date.now();
	lastMkState = mkPlaybackState;
	if (state?.trackId) {
		const reloaded = reloadSharedQueueIfNewer(state.trackId);
		if (!reloaded) {
			const idx = queue.indexOf(state.trackId);
			if (idx >= 0 && idx !== queue.currentIndex) {
				queue.jump(idx);
				persistQueueSnapshot();
				pushQueue();
			}
		}
	}
	setStatusText(state);
	schedulePlayingWatchdog();
	void panel?.webview.postMessage({
		type: 'state',
		state,
		queue: queue.items,
		index: queue.currentIndex,
		repeat: queue.repeatMode,
		shuffled: queue.isShuffled,
	});
}

function emitOptimisticTrack(track: Track, index: number): void {
	optimisticTarget = { trackId: track.id, until: Date.now() + 1800 };
	const optimistic: NowPlaying = {
		trackId: track.id,
		title: track.title,
		artist: track.artist,
		album: track.album,
		artworkUrl: track.artworkUrl,
		positionMs: 0,
		durationMs: track.durationMs,
		paused: false,
		index,
		queueLength: queue.length,
		volume: lastState?.volume ?? 1,
	};
	lastState = optimistic;
	lastStateAt = Date.now();
	setStatusText(optimistic);
	schedulePlayingWatchdog();
	void panel?.webview.postMessage({
		type: 'state',
		state: optimistic,
		queue: queue.items,
		index: queue.currentIndex,
		repeat: queue.repeatMode,
		shuffled: queue.isShuffled,
	});
}

async function playContext(context: PlayContext, shuffled = false): Promise<void> {
	const first = queue.reset(context.tracks, context.startIndex, shuffled);
	if (!first) {
		return;
	}
	queueResyncPending = false;
	persistQueueSnapshot();
	emitOptimisticTrack(first, queue.currentIndex);
	try {
		await backend?.setQueue(queue.ids(), queue.currentIndex);
		void backend?.setRepeatMode(queue.repeatMode);
		pushQueue();
	} catch (e) {
		optimisticTarget = undefined;
		postPlaying('failed');
		report(e);
	}
}

function postPlaying(phase: 'loading' | 'playing' | 'failed', first?: Track): void {
	void panel?.webview.postMessage({
		type: 'playing',
		phase,
		trackId: first?.id,
		title: first?.title,
		artist: first?.artist,
	});
}

async function togglePlayPause(): Promise<void> {
	if (!backend) {
		return;
	}
	const cur = lastState ?? (await backend.state());
	const willPause = !!(cur && !cur.paused);
	if (cur) {
		lastState = { ...cur, paused: willPause };
		lastStateAt = Date.now();
		lastMkState = willPause ? 3 : 2;
		setStatusText(lastState);
		schedulePlayingWatchdog();
		void panel?.webview.postMessage({
			type: 'state',
			state: lastState,
			queue: queue.items,
			index: queue.currentIndex,
			repeat: queue.repeatMode,
			shuffled: queue.isShuffled,
		});
	}
	try {
		if (willPause) {
			await backend.pause();
		} else {
			await backend.play();
		}
	} catch (e) {
		report(e);
	}
}

async function skip(delta: 1 | -1): Promise<void> {
	if (!backend) {
		return;
	}
	const next = delta === 1 ? queue.advance() : queue.back();
	const targetIdx = next >= 0 ? next : Math.max(0, queue.currentIndex);
	const track = queue.items[targetIdx];
	persistQueueSnapshot();
	if (track) {
		emitOptimisticTrack(track, targetIdx);
	}
	// Coalesce rapid Next/Prev clicks (60ms) so skipping 3 songs only fires 1 MusicKit jump!
	if (pendingSkipTimer) {
		clearTimeout(pendingSkipTimer);
	}
	pendingSkipTimer = setTimeout(() => {
		pendingSkipTimer = undefined;
		const idx = queue.currentIndex;
		if (idx < 0 || !backend) {
			return;
		}
		void backend
			.jump(idx, queue.ids())
			.then(() => {
				queueResyncPending = false;
			})
			.catch((e) => {
				optimisticTarget = undefined;
				report(e);
			});
	}, 60);
}

async function refreshState(): Promise<void> {
	if (!backend) {
		return;
	}
	try {
		const raw = await backend.rawState();
		if (raw) {
			applyIncomingState(backend.parseRawState(raw), raw.state);
		}
	} catch {
		// Transient poll failure must not wipe lastState or flicker the status bar tooltip.
	}
}

function pushQueue(): void {
	void panel?.webview.postMessage({
		type: 'queue',
		queue: queue.items,
		index: queue.currentIndex,
		repeat: queue.repeatMode,
		shuffled: queue.isShuffled,
	});
}

function setStatusVisible(visible: boolean): void {
	if (!status) {
		return;
	}
	if (visible) {
		status.show();
	} else {
		status.hide();
	}
}

let statusKey: string | undefined;
let marqueeTimer: ReturnType<typeof setInterval> | undefined;

/** Max visual width for status bar song title (10 CJK chars or 20 ASCII chars). */
const STATUS_MAX_UNITS = 20;
const MARQUEE_INTERVAL_MS = 450;
const MARQUEE_HOLD_TICKS = 4;

function charUnits(ch: string): number {
	const code = ch.codePointAt(0) ?? 0;
	if (
		(code >= 0x1100 && code <= 0x11ff) ||
		(code >= 0x2e80 && code <= 0xa4cf) ||
		(code >= 0xac00 && code <= 0xd7af) ||
		(code >= 0xf900 && code <= 0xfaff) ||
		(code >= 0xfe10 && code <= 0xfe6f) ||
		(code >= 0xff00 && code <= 0xff60) ||
		(code >= 0x1f300 && code <= 0x1faff) ||
		(code >= 0x20000 && code <= 0x2fa1f)
	) {
		return 2;
	}
	return 1;
}

function visualUnits(text: string): number {
	let total = 0;
	for (const ch of text) {
		total += charUnits(ch);
	}
	return total;
}

function clipTitleUnits(text: string, maxUnits: number): string {
	let units = 0;
	let out = '';
	for (const ch of text) {
		const w = charUnits(ch);
		if (units + w > maxUnits - 1) {
			return out.trimEnd() + '…';
		}
		units += w;
		out += ch;
	}
	return out;
}

function marqueeSlice(chars: string[], offset: number, maxUnits: number): string {
	let units = 0;
	let out = '';
	for (let i = 0; i < chars.length; i++) {
		const ch = chars[(offset + i) % chars.length];
		const w = charUnits(ch);
		if (units + w > maxUnits) {
			break;
		}
		units += w;
		out += ch;
	}
	return out;
}

function stopMarquee(): void {
	if (marqueeTimer) {
		clearInterval(marqueeTimer);
		marqueeTimer = undefined;
	}
}

function setStatusText(state: NowPlaying | undefined): void {
	if (!status) {
		return;
	}
	const themeKind = vscode.window?.activeColorTheme?.kind ?? 0;
	const key = state ? `${state.trackId ?? ''}|${state.title}|${state.paused}|${themeKind}` : 'idle';
	if (key === statusKey) {
		return;
	}
	statusKey = key;
	stopMarquee();

	if (!state) {
		status.text = '$(music) Music';
		status.tooltip = '打开音乐播放器';
		return;
	}

	const mark = state.paused ? '$(debug-pause)' : '$(play)';
	const title = (state.title || '').trim();
	const needsScroll = visualUnits(title) > STATUS_MAX_UNITS;

	if (!needsScroll) {
		status.text = `${mark} ${title}`;
	} else if (state.paused) {
		status.text = `${mark} ${clipTitleUnits(title, STATUS_MAX_UNITS)}`;
	} else {
		const loopChars = [...`${title}    `];
		let offset = 0;
		let hold = MARQUEE_HOLD_TICKS;
		status.text = `${mark} ${marqueeSlice(loopChars, 0, STATUS_MAX_UNITS)}`;
		marqueeTimer = setInterval(() => {
			if (!status || statusKey !== key) {
				stopMarquee();
				return;
			}
			if (hold > 0) {
				hold -= 1;
				return;
			}
			offset = (offset + 1) % loopChars.length;
			if (offset === 0) {
				hold = MARQUEE_HOLD_TICKS;
			}
			status.text = `${mark} ${marqueeSlice(loopChars, offset, STATUS_MAX_UNITS)}`;
		}, MARQUEE_INTERVAL_MS);
		if (typeof marqueeTimer.unref === 'function') {
			marqueeTimer.unref();
		}
	}

	void playingTooltip(state).then((md) => {
		if (status && statusKey === key) {
			status.tooltip = md;
		}
	});
}

function openPanel(context: vscode.ExtensionContext): void {
	if (panel) {
		panel.reveal();
		return;
	}

	const mediaRoot = vscode.Uri.joinPath(context.extensionUri, 'media');
	panel = vscode.window.createWebviewPanel(PANEL_VIEW_TYPE, 'Music', vscode.ViewColumn.Active, {
		enableScripts: true,
		retainContextWhenHidden: true,
		localResourceRoots: [mediaRoot],
	});
	panel.webview.html = renderShell(panel.webview, mediaRoot);

	panel.webview.onDidReceiveMessage((message: InboundMessage) => void handleMessage(message, context));
	panel.onDidDispose(() => {
		panel = undefined;
		if (viewStateSaveTimer) {
			clearTimeout(viewStateSaveTimer);
			viewStateSaveTimer = undefined;
		}
		if (windowViewState) {
			void context.workspaceState.update('viewState', windowViewState);
		}
	});

	// Push events handle track/pause/volume transitions in <20ms; a gentle 10s
	// heartbeat only guards against clock drift while attached.
	const interval = setInterval(() => {
		if (!panel) {
			clearInterval(interval);
			return;
		}
		if (bridge?.isAttached) {
			void refreshState();
		}
	}, 10_000);
	panel.onDidDispose(() => clearInterval(interval));

	// Silently resume headless Edge in the background (no login popup!).
	// The webview receives a single atomic `hydrate` snapshot once it signals `ready`,
	// avoiding duplicate pre-ready + post-ready message bursts that cause multi-frame flashes.
	if (session.wasAuthorized) {
		void silentResume();
	} else {
		void pushAuth().then(() => {
			if (backendAuthOk && !library) {
				void refreshLibrary();
			}
		});
		void refreshState();
	}
}

type InboundMessage =
	| { type: 'ready'; hydrated?: boolean }
	| { type: 'refresh' }
	| { type: 'signIn' }
	| { type: 'signOut' }
	| { type: 'setStatusBar'; value: boolean }
	| { type: 'setAlbumView'; value: 'grid' | 'coverflow' | 'shelf' | 'tape' }
	| { type: 'setNowPlayingStyle'; value: 'cover' | 'cd' | 'tape' }
	| { type: 'setMetadataLanguage'; value: 'en-US' | 'storefront' }
	| { type: 'clearCache' }
	| { type: 'openSettings' }
	| { type: 'showDiagnostics' }
	| { type: 'lyrics'; trackId: string; title: string; artist: string; album: string; durationMs: number }
	| { type: 'toggle' }
	| { type: 'seek'; positionMs: number }
	| { type: 'volume'; volume: number }
	| { type: 'next' }
	| { type: 'previous' }
	| { type: 'playSongs'; trackId?: string; label: string; shuffled?: boolean }
	| { type: 'playArtist'; name: string; shuffled?: boolean }
	| { type: 'playTrack'; trackId: string; tracks: Track[]; label: string }
	| { type: 'playAlbum'; albumId: string; title: string; shuffled?: boolean }
	| { type: 'tracks'; kind: 'album' | 'playlist'; id: string }
	| { type: 'playPlaylist'; playlistId: string; title: string; shuffled?: boolean }
	| { type: 'repeat'; mode: RepeatMode }
	| { type: 'shuffle'; enabled: boolean }
	| { type: 'syncState' }
	| { type: 'viewState'; state: SavedViewState }
	| { type: 'jump'; index: number };

async function handleMessage(message: InboundMessage, context: vscode.ExtensionContext): Promise<void> {
	if (!backend || !panel) {
		return;
	}
	switch (message.type) {
		case 'viewState': {
			windowViewState = message.state;
			if (viewStateSaveTimer) {
				clearTimeout(viewStateSaveTimer);
			}
			viewStateSaveTimer = setTimeout(() => {
				viewStateSaveTimer = undefined;
				void context.workspaceState.update('viewState', windowViewState);
			}, 250);
			return;
		}
		case 'ready': {
			// Only push an async hydrate if the webview did not already synchronously
			// hydrate from the HTML-inlined window.__INITIAL_HYDRATE__ payload.
			if (!message.hydrated) {
				void panel.webview.postMessage(buildHydratePayload());
			}
			if (session.wasAuthorized && !bridge?.isAttached) {
				void silentResume();
			} else if (session.wasAuthorized) {
				void refreshState();
			} else {
				void pushAuth();
				void refreshState();
			}
			return;
		}
		case 'refresh':
			void refreshLibrary();
			return;
		case 'signIn':
			return signIn();
		case 'signOut':
			return signOut();
		case 'setStatusBar': {
			await vscode.workspace
				.getConfiguration('music')
				.update('showStatusBar', message.value, vscode.ConfigurationTarget.Global);
			setStatusVisible(message.value);
			void pushAuth();
			return;
		}
		case 'openSettings':
			void vscode.commands.executeCommand('workbench.action.openSettings', '@ext:local.music-player');
			return;
		case 'setAlbumView': {
			await vscode.workspace
				.getConfiguration('music')
				.update('albumView', message.value, vscode.ConfigurationTarget.Global);
			void pushAuth();
			return;
		}
		case 'setNowPlayingStyle': {
			await vscode.workspace
				.getConfiguration('music')
				.update('nowPlayingStyle', message.value, vscode.ConfigurationTarget.Global);
			void pushAuth();
			return;
		}
		case 'setMetadataLanguage': {
			await vscode.workspace
				.getConfiguration('music')
				.update('metadataLanguage', message.value, vscode.ConfigurationTarget.Global);
			void pushAuth();
			await refreshLibrary();
			await refreshState();
			return;
		}
		case 'clearCache': {
			cache?.lyrics.clear();
			cache?.tracks.clear();
			cache?.covers.clear();
			void pushAuth();
			return;
		}
		case 'showDiagnostics':
			diagnostics.show();
			return;
		case 'lyrics': {
			const lyrics = await lyricsService?.forTrack(message.trackId, {
				title: message.title,
				artist: message.artist,
				album: message.album,
				durationMs: message.durationMs,
			});
			void panel?.webview.postMessage({ type: 'lyrics', trackId: message.trackId, lyrics });
			return;
		}
		case 'toggle':
			return togglePlayPause();
		case 'next':
			return skip(1);
		case 'previous':
			return skip(-1);
		case 'seek':
			if (lastState) {
				lastState = { ...lastState, positionMs: message.positionMs };
			}
			await backend.seek(message.positionMs);
			return;
		case 'volume':
			await backend.setVolume(message.volume);
			return;
		case 'repeat':
			queue.setRepeatMode(message.mode);
			persistQueueSnapshot();
			void backend.setRepeatMode(message.mode);
			pushQueue();
			return;
		case 'shuffle':
			if (queue.setShuffle(message.enabled)) {
				queueResyncPending = true;
				backend.invalidateQueueWindow();
				persistQueueSnapshot();
			}
			pushQueue();
			return;
		case 'syncState':
			await refreshState();
			return;
		case 'jump': {
			const index = queue.jump(message.index);
			if (index >= 0) {
				const track = queue.items[index];
				persistQueueSnapshot();
				if (track) {
					emitOptimisticTrack(track, index);
				}
				await backend.jump(index, queue.ids());
				queueResyncPending = false;
			}
			return;
		}
		case 'playSongs': {
			const songs = library?.songs ?? [];
			const start = message.trackId ? Math.max(0, songs.findIndex((s) => s.id === message.trackId)) : 0;
			return playContext({ label: message.label, tracks: songs, startIndex: start }, message.shuffled);
		}
		case 'tracks': {
			if (!source) {
				return;
			}
			try {
				const tracks = await source.tracksOf(message.kind, message.id);
				void panel?.webview.postMessage({ type: 'tracks', kind: message.kind, id: message.id, tracks });
			} catch (e) {
				report(e);
				void panel?.webview.postMessage({ type: 'tracks', kind: message.kind, id: message.id, tracks: [] });
			}
			return;
		}
		case 'playArtist': {
			const songs = (library?.songs ?? []).filter((s) => (s.primaryArtist || s.artist || '').trim() === message.name);
			return playContext({ label: message.name, tracks: songs, startIndex: 0 }, message.shuffled);
		}
		case 'playTrack': {
			const index = message.tracks.findIndex((t) => t.id === message.trackId);
			return playContext({ label: message.label, tracks: message.tracks, startIndex: Math.max(0, index) });
		}
		case 'playAlbum': {
			if (!source) {
				return;
			}
			const tracks = await source.tracksOf('album', message.albumId);
			return playContext({ label: message.title, tracks, startIndex: 0 }, message.shuffled);
		}
		case 'playPlaylist': {
			if (!source) {
				return;
			}
			const tracks = await source.tracksOf('playlist', message.playlistId);
			return playContext({ label: message.title, tracks, startIndex: 0 }, message.shuffled);
		}
	}
}

function buildHydratePayload() {
	const authPayload = session.wasAuthorized
		? {
				authorized: true,
				running: !!bridge?.isAttached,
				restoring: !bridge?.isAttached,
				storefront: session.storefront,
				avatarUrl: session.avatarUrl,
			}
		: null;
	let cachedDetailTracks: { kind: 'album' | 'playlist'; id: string; tracks: Track[] } | undefined;
	const savedDetail = windowViewState?.detail;
	if (savedDetail && (savedDetail.kind === 'album' || savedDetail.kind === 'playlist') && savedDetail.id) {
		const cached = source?.peekCachedTracks(savedDetail.kind, savedDetail.id);
		if (cached) {
			cachedDetailTracks = { kind: savedDetail.kind, id: savedDetail.id, tracks: cached };
		}
	}
	let cachedLyricsPayload: { trackId: string; lyrics: Lyrics | null } | undefined;
	if (lastState?.trackId) {
		const cachedLyrics = lyricsService?.peekCached(lastState.trackId);
		if (cachedLyrics?.hit) {
			cachedLyricsPayload = { trackId: lastState.trackId, lyrics: cachedLyrics.lyrics };
		}
	}
	const liveState = lastState
		? !lastState.paused && lastStateAt > 0
			? {
					...lastState,
					positionMs: Math.min(
						lastState.durationMs || Infinity,
						lastState.positionMs + Math.max(0, Date.now() - lastStateAt),
					),
				}
			: lastState
		: null;
	return {
		type: 'hydrate' as const,
		viewState: windowViewState ?? null,
		auth: authPayload,
		settings: settingsSnapshot(),
		library: library ?? null,
		detailTracks: cachedDetailTracks ?? null,
		lyrics: cachedLyricsPayload ?? null,
		state: liveState,
		queue: queue.items,
		index: queue.currentIndex,
		repeat: queue.repeatMode,
		shuffled: queue.isShuffled,
	};
}

function escapeInlineJson(value: unknown): string {
	return JSON.stringify(value)
		.replace(/</g, '\\u003c')
		.replace(/>/g, '\\u003e')
		.replace(/&/g, '\\u0026')
		.replace(/\u2028/g, '\\u2028')
		.replace(/\u2029/g, '\\u2029');
}

function renderShell(webview: vscode.Webview, mediaRoot: vscode.Uri): string {
	const viewDir = vscode.Uri.joinPath(mediaRoot, 'view');
	const htmlFile = vscode.Uri.joinPath(viewDir, 'index.html').fsPath;
	const cssFile = vscode.Uri.joinPath(viewDir, 'style.css').fsPath;
	const jsFile = vscode.Uri.joinPath(viewDir, 'main.js').fsPath;
	const nonce = crypto.randomBytes(16).toString('base64');

	// Inline CSS, initial hydrate state, and JS directly into the HTML document so
	// VS Code's webview performs 0 external resource fetches and 0 IPC round-trips
	// before First Paint — eliminating any blank frame, FOUC, or Now Playing flash.
	const cssText = fs.readFileSync(cssFile, 'utf8').replace(/<\/style/gi, '<\\/style');
	const jsText = fs.readFileSync(jsFile, 'utf8').replace(/<\/script/gi, '<\\/script');
	const inlineStyle = `<style nonce="${nonce}">${cssText}</style>`;
	const hydrateScript = `<script nonce="${nonce}">window.__INITIAL_HYDRATE__=${escapeInlineJson(buildHydratePayload())};</script>`;
	const inlineScript = `<script nonce="${nonce}">${jsText}</script>`;

	let html = fs
		.readFileSync(htmlFile, 'utf8')
		.replace(/__CSP_SOURCE__/g, webview.cspSource)
		.replace(/__NONCE__/g, nonce)
		.replace('__INLINE_STYLE__', () => inlineStyle)
		.replace('__INITIAL_HYDRATE_SCRIPT__', () => hydrateScript)
		.replace('__INLINE_SCRIPT__', () => inlineScript);
	if (windowViewState?.navCollapsed) {
		html = html.replace('<div class="app">', '<div class="app nav-collapsed">');
	}
	if (windowViewState?.nowVisible) {
		html = html.replace(
			'<section id="now" class="now" hidden aria-hidden="true">',
			'<section id="now" class="now is-open no-anim" aria-hidden="false">',
		);
	}
	return html;
}

function report(error: unknown): void {
	const message = error instanceof Error ? error.message : String(error);
	diagnostics.error('extension', message, error instanceof Error ? error.stack : undefined);
	void vscode.window.showErrorMessage(`音乐播放器：${message}`);
}

export { currentLibrary, needsRefresh, refreshLibrary, setStatusText };
