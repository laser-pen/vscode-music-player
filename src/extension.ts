import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { assignPrimaryArtists, deriveArtists, enrichAndCleanAlbums } from './api/library';
import {
	normalizeMetadataLanguage,
	type MetadataLanguageMode,
	type MetadataLocaleCacheEntry,
} from './api/metadata-localize';
import type { LibraryProvider } from './api/provider';
import type { TokenManager } from './api/tokens';
import {
	LIBRARY_SCHEMA,
	type AudioTier,
	type CatalogArtistDetail,
	type ForYouData,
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
import type { AuthState, BackendMode, PlaybackBackend } from './play/backend';
import { createMusicRuntime, listBackendOptions, type MusicRuntime } from './play/runtime';
import { isValidTtsProvider } from './radio/tts-providers';
import { RadioController } from './radio/controller';
import { probeRadioService, type RadioProbeRequest } from './radio/probe';
import {
	inferLlmProviderName,
	inferTtsProviderName,
	mergeLlmProvidersPatch,
	mergeTtsProvidersPatch,
	normalizeLlmProviders,
	normalizeTtsProviders,
	testLlmConnection,
	type RadioLlmProviderPatch,
	type RadioLlmTestRequest,
	type RadioTtsProviderPatch,
} from './radio/script';
import {
	DEFAULT_RADIO_CONFIG,
	type RadioConfig,
	type RadioContextInfo,
	type RadioLlmProvider,
	type RadioStatus,
	type RadioTtsProvider,
	type RadioTtsProviderProfile,
} from './radio/types';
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
	ownerId?: string;
	ownerPid?: number;
	updatedAt: number;
}

const WINDOW_ID = crypto.randomBytes(6).toString('hex');

interface SavedViewState {
	page?: string;
	detail?: {
		kind: 'album' | 'playlist' | 'artist' | 'catalog-album' | 'catalog-playlist' | 'catalog-artist';
		id?: string;
		name?: string;
		label: string;
		artworkUrl?: string;
		subtitle?: string;
		isLibrary?: boolean;
	} | null;
	detailFrom?: string;
	scrollTop?: number;
	cfPos?: number;
	albumSort?: 'title' | 'artist' | 'year';
	albumView?: 'grid' | 'coverflow' | 'shelf' | 'tape' | 'crystal' | null;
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
let runtime: MusicRuntime | undefined;
let backend: PlaybackBackend | undefined;
let tokens: TokenManager | undefined;
let source: LibraryProvider | undefined;
let unsubBackendPush: (() => void) | undefined;
let unsubLibraryUpdated: (() => void) | undefined;
let unsubQueueSync: (() => void) | undefined;
let extensionCtx: vscode.ExtensionContext | undefined;
let isProbeMode = false;
let library: Library | undefined;
let lastState: NowPlaying | undefined;
let backendAuthOk = false;
let forYouCache: { data: ForYouData; fetchedAt: number } | undefined;
const fullAlbumCache = new Map<string, { catalogAlbumId: string; tracks: Track[] }>();
const resolvedCatalogArtistCache = new Map<string, CatalogArtistDetail>();
let pendingLibraryRefreshTimer: ReturnType<typeof setTimeout> | undefined;

const LIBRARY_TTL_MS = 24 * 60 * 60 * 1000;
const FOR_YOU_TTL_MS = 10 * 60_000;
let needsRefreshOnOpen = false;
let authWatcher: ReturnType<typeof setInterval> | undefined;
let cloudAuthWatcher: ReturnType<typeof setInterval> | undefined;
let cloudAccountConnected = false;
let resumePromise: Promise<void> | undefined;
let sharedCacheDir = '';
let session: SharedSession = {};
let lastQueueFileUpdatedAt = 0;
let lastQueueOwnerId: string | undefined;
let lastQueueOwnerPid: number | undefined;
/** True when PlayQueue order diverged from MusicKit's internal queue (e.g. live shuffle toggle). */
let queueResyncPending = false;
let autoRedirecting = false;
/** Short guard so stale push frames from the old track don't overwrite an optimistic skip. */
let optimisticTarget: { trackId: string; until: number } | undefined;
let pendingSkipTimer: ReturnType<typeof setTimeout> | undefined;
/** Adaptive safety timer while actively playing (2s steady, 500ms near track end; off when paused). */
let playingWatchdog: ReturnType<typeof setTimeout> | undefined;
let lastStateAt = 0;
let radioController: RadioController | undefined;
let currentContextMeta: { label: string; kind: RadioContextInfo['kind']; id: string } | undefined;

const queue = new PlayQueue();

let cache:
	| {
			lyrics: JsonCache<Lyrics | null>;
			tracks: JsonCache<Track[]>;
			covers: CoverStore;
			audioTraits: JsonCache<string[]>;
			macArtwork: JsonCache<string | null>;
			metaLocale: JsonCache<MetadataLocaleCacheEntry>;
			artistLocale: JsonCache<string>;
	  }
	| undefined;
let lyricsService: LyricsService | undefined;
const inFlightTraits = new Set<string>();
const failedTraitsUntil = new Map<string, number>();

function backendFileSuffix(): string {
	return runtime?.id === 'macos-app' ? '-macos-app' : '';
}

function libraryFile(): string {
	return path.join(sharedCacheDir, `library${backendFileSuffix()}.json`);
}

function sessionFile(): string {
	return path.join(sharedCacheDir, `session${backendFileSuffix()}.json`);
}

function queueFile(): string {
	return path.join(sharedCacheDir, `queue${backendFileSuffix()}.json`);
}

function saveSession(patch: Partial<SharedSession>): void {
	session = { ...session, ...patch };
	void writeJsonFileAtomic(sessionFile(), session);
}

function isProcessAlive(pid: number | undefined): boolean {
	if (!pid || pid <= 0) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException)?.code !== 'ESRCH';
	}
}

function isPlaybackOwner(): boolean {
	return (
		!lastQueueOwnerId ||
		lastQueueOwnerId === WINDOW_ID ||
		!isProcessAlive(lastQueueOwnerPid)
	);
}

function claimPlaybackOwnership(): void {
	lastQueueOwnerId = WINDOW_ID;
	lastQueueOwnerPid = process.pid;
}

function persistQueueSnapshot(): void {
	if (runtime?.id === 'windows-app') {
		// The shared Windows daemon owns queue.json persistence for windows-app.
		return;
	}
	const snap: SharedQueueSnapshot = {
		tracks: [...queue.items],
		original: [...queue.originalItems()],
		index: queue.currentIndex,
		repeat: queue.repeatMode,
		shuffled: queue.isShuffled,
		ownerId: lastQueueOwnerId ?? WINDOW_ID,
		ownerPid: lastQueueOwnerPid ?? process.pid,
		updatedAt: Date.now(),
	};
	lastQueueFileUpdatedAt = snap.updatedAt;
	void writeJsonFileAtomic(queueFile(), snap);
}

function reloadSharedQueueIfNewer(): boolean {
	const snap = readJsonFile<SharedQueueSnapshot>(queueFile());
	if (!snap || !Array.isArray(snap.tracks)) {
		return false;
	}
	if (snap.updatedAt <= lastQueueFileUpdatedAt) {
		return false;
	}
	lastQueueFileUpdatedAt = snap.updatedAt;
	lastQueueOwnerId = snap.ownerId;
	lastQueueOwnerPid = snap.ownerPid;
	const idx = Math.max(0, Math.min(snap.index, snap.tracks.length - 1));
	queue.reset(snap.tracks, idx, !!snap.shuffled, snap.original);
	queue.setRepeatMode(snap.repeat ?? 'off');
	return true;
}

function reloadSharedQueueIfNewerFromDisk(): boolean {
	if (runtime?.id === 'windows-app') {
		return false;
	}
	return reloadSharedQueueIfNewer();
}

function readBackendMode(): BackendMode {
	const raw = vscode.workspace.getConfiguration('music').get<string>('backend', 'auto');
	return raw === 'browser' || raw === 'macos-app' || raw === 'windows-app' ? raw : 'auto';
}

function currentMetadataLanguage(): MetadataLanguageMode {
	return normalizeMetadataLanguage(
		vscode.workspace.getConfiguration('music').get<string>('metadataLanguage', 'zh-en'),
	);
}

function readRadioConfig(): RadioConfig {
	const config = vscode.workspace.getConfiguration('music');
	const readBoolean = (key: string, fallback: boolean): boolean => {
		const value = config.get<boolean>(`radio.${key}`);
		return typeof value === 'boolean' ? value : fallback;
	};
	const readString = (key: string, fallback: string): string => {
		const value = config.get<string>(`radio.${key}`);
		return typeof value === 'string' ? value : fallback;
	};
	const readNumber = (key: string, fallback: number): number => {
		const value = config.get<number>(`radio.${key}`);
		return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
	};
	const rawStyle = config.get<string>('radio.transitionStyle');
	const transitionStyle: RadioConfig['transitionStyle'] =
		rawStyle === 'ducking'
			? 'ducking'
			: rawStyle === 'serial'
				? 'serial'
				: DEFAULT_RADIO_CONFIG.transitionStyle;
	const rawProvider = config.get<string>('radio.ttsProvider');
	const ttsProvider: RadioTtsProvider = isValidTtsProvider(rawProvider)
		? rawProvider
		: (DEFAULT_RADIO_CONFIG.ttsProvider ?? 'edge');
	const feeds = config.get<string[]>('radio.newsFeeds');
	const llmProviders = normalizeLlmProviders(config.get<unknown>('radio.llmProviders'));
	const storedActiveId = readString('activeLlmProviderId', '');
	const activeProvider: RadioLlmProvider | undefined =
		llmProviders.find((item) => item.id === storedActiveId) ?? llmProviders[0];
	const legacyBaseUrl = readString('llmBaseUrl', DEFAULT_RADIO_CONFIG.llmBaseUrl);
	const legacyApiKey = readString('llmApiKey', DEFAULT_RADIO_CONFIG.llmApiKey);
	const legacyModel = readString('llmModel', DEFAULT_RADIO_CONFIG.llmModel);

	const ttsProviders = normalizeTtsProviders(config.get<unknown>('radio.ttsProviders'));
	const storedActiveTtsId = readString('activeTtsProviderId', '');
	const activeTtsProvider: RadioTtsProviderProfile | undefined =
		ttsProviders.find((item) => item.id === storedActiveTtsId) ?? ttsProviders[0];
	const legacyTtsRegion = readString('ttsRegion', DEFAULT_RADIO_CONFIG.ttsRegion ?? 'eastasia');
	const legacyTtsStyle = readString('ttsStyle', DEFAULT_RADIO_CONFIG.ttsStyle ?? '');
	const legacyTtsBaseUrl = readString('ttsBaseUrl', DEFAULT_RADIO_CONFIG.ttsBaseUrl);
	const legacyTtsApiKey = readString('ttsApiKey', DEFAULT_RADIO_CONFIG.ttsApiKey);
	const legacyTtsModel = readString('ttsModel', DEFAULT_RADIO_CONFIG.ttsModel);
	const legacyTtsVoice = readString('ttsVoice', DEFAULT_RADIO_CONFIG.ttsVoice);
	return {
		enabled: readBoolean('enabled', DEFAULT_RADIO_CONFIG.enabled),
		transitionStyle,
		stationName: readString('stationName', DEFAULT_RADIO_CONFIG.stationName),
		hostName: readString('hostName', DEFAULT_RADIO_CONFIG.hostName),
		city: readString('city', DEFAULT_RADIO_CONFIG.city),
		includeNews: readBoolean('includeNews', DEFAULT_RADIO_CONFIG.includeNews),
		newsFeeds:
			Array.isArray(feeds) && feeds.length
				? feeds.filter((feed): feed is string => typeof feed === 'string' && !!feed.trim())
				: DEFAULT_RADIO_CONFIG.newsFeeds,
		llmBaseUrl: activeProvider ? activeProvider.baseUrl : legacyBaseUrl,
		llmApiKey: activeProvider ? activeProvider.apiKey : legacyApiKey,
		llmModel: activeProvider ? activeProvider.model || DEFAULT_RADIO_CONFIG.llmModel : legacyModel,
		llmProviders,
		activeLlmProviderId: activeProvider ? activeProvider.id : '',
		ttsProvider: activeTtsProvider ? activeTtsProvider.provider : ttsProvider,
		ttsRegion: activeTtsProvider ? activeTtsProvider.region || 'eastasia' : legacyTtsRegion,
		ttsStyle: activeTtsProvider ? activeTtsProvider.style : legacyTtsStyle,
		ttsBaseUrl: activeTtsProvider ? activeTtsProvider.baseUrl : legacyTtsBaseUrl,
		ttsApiKey: activeTtsProvider ? activeTtsProvider.apiKey : legacyTtsApiKey,
		ttsModel: activeTtsProvider ? activeTtsProvider.model || DEFAULT_RADIO_CONFIG.ttsModel : legacyTtsModel,
		ttsVoice: activeTtsProvider ? activeTtsProvider.voice : legacyTtsVoice,
		ttsProviders,
		activeTtsProviderId: activeTtsProvider ? activeTtsProvider.id : '',
		ttsSpeed: readNumber('ttsSpeed', DEFAULT_RADIO_CONFIG.ttsSpeed),
		voiceVolume: readNumber('voiceVolume', DEFAULT_RADIO_CONFIG.voiceVolume),
	};
}

function radioSettingsSnapshot(): SettingsSnapshot['radio'] {
	const cfg = readRadioConfig();
	const rawProviders = cfg.llmProviders ?? [];
	const llmProviders =
		rawProviders.length > 0
			? rawProviders.map((item) => ({
					id: item.id,
					name: item.name,
					baseUrl: item.baseUrl,
					model: item.model,
					hasApiKey: !!item.apiKey,
				}))
			: cfg.llmBaseUrl || cfg.llmApiKey
				? [
						{
							id: 'default',
							name: inferLlmProviderName(cfg.llmBaseUrl),
							baseUrl: cfg.llmBaseUrl,
							model: cfg.llmModel,
							hasApiKey: !!cfg.llmApiKey,
						},
					]
				: [];
	const activeLlmProviderId =
		rawProviders.length > 0
			? cfg.activeLlmProviderId || rawProviders[0].id
			: llmProviders.length > 0
				? 'default'
				: '';
	const rawTtsProviders = cfg.ttsProviders ?? [];
	const resolvedTtsKind = cfg.ttsProvider ?? DEFAULT_RADIO_CONFIG.ttsProvider ?? 'edge';
	const ttsProviders =
		rawTtsProviders.length > 0
			? rawTtsProviders.map((item) => ({
					id: item.id,
					name: item.name,
					provider: item.provider,
					baseUrl: item.baseUrl,
					region: item.region,
					model: item.model,
					voice: item.voice,
					style: item.style,
					hasApiKey: !!item.apiKey,
				}))
			: [
					{
						id: 'default-tts',
						name: inferTtsProviderName(resolvedTtsKind, cfg.ttsBaseUrl),
						provider: resolvedTtsKind,
						baseUrl: cfg.ttsBaseUrl,
						region: cfg.ttsRegion ?? 'eastasia',
						model: cfg.ttsModel,
						voice: cfg.ttsVoice,
						style: cfg.ttsStyle ?? '',
						hasApiKey: !!cfg.ttsApiKey,
					},
				];
	const activeTtsProviderId =
		rawTtsProviders.length > 0
			? cfg.activeTtsProviderId || rawTtsProviders[0].id
			: 'default-tts';
	return {
		enabled: cfg.enabled,
		transitionStyle: cfg.transitionStyle,
		stationName: cfg.stationName,
		hostName: cfg.hostName,
		city: cfg.city,
		includeNews: cfg.includeNews,
		llmBaseUrl: cfg.llmBaseUrl,
		llmModel: cfg.llmModel,
		hasLlmApiKey: !!cfg.llmApiKey,
		llmProviders,
		activeLlmProviderId,
		ttsProvider: resolvedTtsKind,
		ttsRegion: cfg.ttsRegion ?? DEFAULT_RADIO_CONFIG.ttsRegion ?? 'eastasia',
		ttsStyle: cfg.ttsStyle ?? DEFAULT_RADIO_CONFIG.ttsStyle ?? '',
		ttsBaseUrl: cfg.ttsBaseUrl,
		ttsModel: cfg.ttsModel,
		ttsVoice: cfg.ttsVoice,
		ttsProviders,
		activeTtsProviderId,
		ttsSpeed: cfg.ttsSpeed,
		voiceVolume: cfg.voiceVolume,
		hasTtsApiKey: !!cfg.ttsApiKey,
	};
}

function postRadioState(): void {
	const radioStatus: RadioStatus = radioController?.getStatus() ?? { enabled: false, phase: 'idle' };
	void panel?.webview.postMessage({ type: 'radioState', status: radioStatus });
}

function buildRadioContext(
	label: string,
	kind: RadioContextInfo['kind'],
	tracks: readonly Track[],
	isNewContext: boolean,
): RadioContextInfo {
	const sampleArtists: string[] = [];
	const sampleTitles: string[] = [];
	for (const track of tracks) {
		if (sampleArtists.length < 5) {
			const artist = (track.artist || '').trim();
			if (artist && !sampleArtists.includes(artist)) {
				sampleArtists.push(artist);
			}
		}
		if (sampleTitles.length < 5) {
			const title = (track.title || '').trim();
			if (title && !sampleTitles.includes(title)) {
				sampleTitles.push(title);
			}
		}
		if (sampleArtists.length >= 5 && sampleTitles.length >= 5) {
			break;
		}
	}
	let albumArtist: string | undefined;
	let albumYear: string | undefined;
	if (kind === 'album') {
		const normLabel = label.trim().toLowerCase();
		const matchedAlbum = (library?.albums ?? []).find(
			(a) => a.title.trim().toLowerCase() === normLabel,
		);
		albumArtist =
			matchedAlbum?.primaryArtist?.trim() ||
			matchedAlbum?.artist?.trim() ||
			sampleArtists[0] ||
			undefined;
		albumYear = matchedAlbum?.year?.trim() || undefined;
	}
	return {
		label,
		kind,
		trackCount: tracks.length,
		sampleArtists,
		sampleTitles,
		isNewContext,
		...(albumArtist ? { albumArtist } : {}),
		...(albumYear ? { albumYear } : {}),
	};
}

function initRuntime(context: vscode.ExtensionContext, isProbe: boolean): void {
	stopAuthWatcher();
	stopPlayingWatchdog();
	if (pendingSkipTimer) {
		clearTimeout(pendingSkipTimer);
		pendingSkipTimer = undefined;
	}
	if (pendingLibraryRefreshTimer) {
		clearTimeout(pendingLibraryRefreshTimer);
		pendingLibraryRefreshTimer = undefined;
	}
	forYouCache = undefined;
	fullAlbumCache.clear();
	resolvedCatalogArtistCache.clear();
	stopCloudAuthWatcher();
	cloudAccountConnected = false;
	unsubBackendPush?.();
	unsubBackendPush = undefined;
	unsubQueueSync?.();
	unsubQueueSync = undefined;
	unsubLibraryUpdated?.();
	unsubLibraryUpdated = undefined;
	runtime?.dispose();
	runtime = undefined;
	backend = undefined;
	source = undefined;
	tokens = undefined;
	resumePromise = undefined;
	lastState = undefined;
	lastStateAt = 0;
	lastMkState = undefined;
	backendAuthOk = false;
	library = undefined;
	needsRefreshOnOpen = false;
	lastQueueFileUpdatedAt = 0;
	lastQueueOwnerId = undefined;
	lastQueueOwnerPid = undefined;
	queue.reset([], 0, false);

	const config = vscode.workspace.getConfiguration('music');
	const mode = readBackendMode();
	const storefront = config.get<string>('storefront', 'jp') || 'jp';
	const metadataLanguage = () => currentMetadataLanguage();
	const graceSeconds = Math.max(0, config.get<number>('backgroundGraceSeconds', 300));
	const browserPath = (config.get<string>('browserPath', '') || '').trim() || undefined;

	const nextRuntime = createMusicRuntime({
		mode,
		extensionPath: context.extensionUri.fsPath,
		storefront,
		origin: MUSICKIT_ORIGIN,
		debugPort: config.get<number>('debugPort', 9223),
		graceSeconds,
		sharedCacheDir,
		browserPath,
		metadataLanguage,
		trackCache: cache!.tracks,
		macArtworkCache: cache!.macArtwork,
		metaLocaleCache: cache!.metaLocale,
		artistLocaleCache: cache!.artistLocale,
		devTokenStore: {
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
		secrets: context.secrets
			? {
					get: (k) => Promise.resolve(context.secrets.get(k)),
					set: (k, v) => Promise.resolve(context.secrets.store(k, v)),
					delete: (k) => Promise.resolve(context.secrets.delete(k)),
				}
			: undefined,
	});

	runtime = nextRuntime;
	backend = nextRuntime.backend;
	source = nextRuntime.libraryProvider;
	tokens = nextRuntime.tokens;
	session = readJsonFile<SharedSession>(sessionFile()) ?? {};
	if (nextRuntime.cloudAuth) {
		void nextRuntime.cloudAuth
			.isConnected()
			.then((connected) => {
				if (runtime === nextRuntime && cloudAccountConnected !== connected) {
					cloudAccountConnected = connected;
					void pushAuth();
				}
			})
			.catch(() => undefined);
	}

	diagnostics.info('runtime', `initialized backend=${nextRuntime.id} (configured=${mode})`);

	unsubBackendPush = backend.onStatePush((pushed, meta) => {
		if (typeof meta?.authorized === 'boolean' && meta.authorized !== backendAuthOk) {
			backendAuthOk = meta.authorized;
			if (meta.authorized) {
				saveSession({ wasAuthorized: true });
			}
			void pushAuth();
		}
		applyIncomingState(pushed, meta?.stateCode);
	});

	unsubQueueSync = backend.onQueueSync?.((clientTracks, currentIndex, meta) => {
		if (runtime !== nextRuntime) {
			return;
		}
		if (radioController?.isTransitioning()) {
			// Never let a stale Windows daemon queue broadcast overwrite a newly selected playlist
			// while AI Radio is speaking its intro before startMusic() updates the daemon queue.
			return;
		}
		if (meta?.origin === 'extension') {
			// Authoritative queue broadcast from the shared daemon: every window mirrors one list.
			optimisticTarget = undefined;
			queue.reset(clientTracks, currentIndex, !!meta.shuffled, meta.original);
			if (meta.repeat) {
				queue.setRepeatMode(meta.repeat);
			}
			queueResyncPending = false;
			pushQueue();
			return;
		}
		if (!clientTracks.length) {
			return;
		}
		// Never overwrite an active extension-owned library/playlist queue with Apple Music's album/autoplay queue.
		const currentIsExtensionQueue =
			queue.length > 0 && !queue.items.some((t) => t.id.startsWith('win:') || t.id.startsWith('winq:'));
		if (currentIsExtensionQueue) {
			return;
		}
		const enriched = clientTracks.map((track) => enrichClientTrack(track));
		queue.reset(enriched, currentIndex, false);
		backend?.syncQueueContext?.([...queue.items], queue.currentIndex, queue.repeatMode);
		pushQueue();
	});

	if (source.onLibraryUpdated) {
		unsubLibraryUpdated = source.onLibraryUpdated((updated) => {
			if (runtime !== nextRuntime) {
				return;
			}
			library = updated;
			void writeJsonFileAtomic(libraryFile(), updated);
			void panel?.webview.postMessage({ type: 'library', library: updated });
			if (lastState) {
				applyIncomingState(lastState, lastMkState);
			}
		});
	}

	// Restore shared library snapshot (with one-time migration from legacy globalState for browser).
	let cached = readJsonFile<Library>(libraryFile());
	let fromLegacy = false;
	if (!cached && nextRuntime.id === 'browser') {
		const legacy = context.globalState.get<Library>('library');
		if (legacy) {
			cached = legacy;
			fromLegacy = true;
		}
	}

	const expectedLang = isProbe
		? undefined
		: nextRuntime.id === 'macos-app'
			? 'macos-app-v2'
			: metadataLanguage();
	const restored = cached ? reviveLibrary(cached, expectedLang) : undefined;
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
		const macCoversMissing =
			nextRuntime.id === 'macos-app' &&
			restored.library.albums.length > 0 &&
			restored.library.albums.filter((a) => !!a.artworkUrl).length < restored.library.albums.length * 0.5;
		if (restored.stale || ageMs > LIBRARY_TTL_MS || macCoversMissing) {
			diagnostics.info(
				'cache',
				`snapshot is stale (${restored.stale ? 'schema' : macCoversMissing ? 'covers' : 'age'}); showing it, refreshing in background`,
			);
			needsRefreshOnOpen = true;
		} else {
			diagnostics.info('cache', `snapshot is fresh (${Math.round(ageMs / 60000)} min old)`);
		}
	} else if (cached) {
		diagnostics.warn('cache', 'cached library snapshot is unusable, refetching');
		if (nextRuntime.id === 'browser') {
			void context.globalState.update('library', undefined);
		}
		try {
			fs.rmSync(libraryFile(), { force: true });
		} catch {
			// ignore
		}
	}

	// Restore last shared queue so reopening a window immediately shows Up Next
	// and keeps MacMusicAppBackend synchronized with the active queue across reloads.
	reloadSharedQueueIfNewer();
	if (queue.length > 0) {
		backend.syncQueueContext?.([...queue.items], queue.currentIndex, queue.repeatMode);
	}
	setStatusText(undefined);

	// Probe quietly if already authorized (or backend needs no web sign-in) to sync status bar right away.
	if ((session.wasAuthorized || !backend.capabilities.requiresSignIn) && !isProbe) {
		void backend.authState().then((auth) => {
			if (runtime !== nextRuntime) {
				return;
			}
			if (auth.running && auth.authorized) {
				backendAuthOk = true;
				void refreshState();
			}
		});
	}
}

async function switchBackendInteractive(): Promise<void> {
	const config = vscode.workspace.getConfiguration('music');
	const currentMode = readBackendMode();
	const browserPath = (config.get<string>('browserPath', '') || '').trim() || undefined;
	const options = listBackendOptions(browserPath);

	interface BackendPickItem extends vscode.QuickPickItem {
		mode: BackendMode;
	}

	const items: BackendPickItem[] = [
		{
			label: `${currentMode === 'auto' ? '$(check) ' : ''}自动选择 (auto)`,
			description: process.platform === 'darwin' ? 'macOS 默认 Music.app' : 'Windows / WSL 默认网页引擎',
			detail: '根据当前操作系统自动选择最合适的播放引擎',
			mode: 'auto',
		},
		...options.map((opt) => ({
			label: `${currentMode === opt.id ? '$(check) ' : ''}${opt.label}`,
			description: opt.available ? '可用' : '未检测到',
			detail: opt.detail,
			mode: opt.id as BackendMode,
		})),
	];

	const picked = await vscode.window.showQuickPick(items, {
		title: '选择音乐播放后端',
		placeHolder: `当前激活：${backend?.capabilities.label ?? '未知'}`,
	});
	if (!picked || picked.mode === currentMode) {
		return;
	}
	await config.update('backend', picked.mode, vscode.ConfigurationTarget.Global);
}

export function activate(context: vscode.ExtensionContext): void {
	diagnostics.init();
	extensionCtx = context;
	const isProbe = context.extension.packageJSON?.version === '0.0.0-probe';
	isProbeMode = isProbe;
	windowViewState = isProbe ? undefined : context.workspaceState.get<SavedViewState>('viewState');
	sharedCacheDir = isProbe
		? context.globalStorageUri.fsPath
		: resolveSharedCacheDir(context.globalStorageUri.fsPath);

	cache = {
		lyrics: new JsonCache<Lyrics | null>(sharedCacheDir, 'lyrics', 400),
		tracks: new JsonCache<Track[]>(sharedCacheDir, 'tracks', 300),
		covers: new BinaryCoverCache(sharedCacheDir, 'covers', 80),
		audioTraits: new JsonCache<string[]>(sharedCacheDir, 'audio-traits', 1000),
		macArtwork: new JsonCache<string | null>(sharedCacheDir, 'mac-artwork-urls', 1500),
		metaLocale: new JsonCache<MetadataLocaleCacheEntry>(sharedCacheDir, 'metadata-locale', 8000),
		artistLocale: new JsonCache<string>(sharedCacheDir, 'artist-locale', 2000),
	};
	lyricsService = new LyricsService(cache.lyrics);
	useCoverCache(cache.covers);
	radioController = new RadioController({
		getConfig: readRadioConfig,
		getBackend: () => backend,
		getLastState: () => lastState,
		sharedCacheDir,
		windowsAudioScriptPath: path.join(context.extensionUri.fsPath, 'bridge', 'windows-radio-audio.ps1'),
		onStatusChange: (radioStatus) => {
			void panel?.webview.postMessage({ type: 'radioState', status: radioStatus });
			setStatusText(lastState);
		},
		onAutoAdvance: async () => {
			const previousTrack = queue.current;
			const nextIdx = queue.advance();
			if (nextIdx < 0) {
				return;
			}
			await advanceToTrackIndex(nextIdx, previousTrack);
		},
	});
	if (readRadioConfig().enabled) {
		radioController.warmUp();
	}
	diagnostics.info(
		'cache',
		`shared dir ${sharedCacheDir}; lyrics ${cache.lyrics.size}, tracks ${cache.tracks.size}, covers ${cache.covers.size}`,
	);
	diagnostics.info('activate', `extension ${context.extension.packageJSON.version} starting`);

	status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
	status.command = 'music.openPlayer';
	setStatusText(undefined);
	if (vscode.workspace.getConfiguration('music').get<boolean>('showStatusBar', true)) {
		status.show();
	}

	initRuntime(context, isProbe);

	context.subscriptions.push(
		status,
		{
			dispose: () => {
				stopPlayingWatchdog();
				if (pendingSkipTimer) {
					clearTimeout(pendingSkipTimer);
					pendingSkipTimer = undefined;
				}
				if (pendingLibraryRefreshTimer) {
					clearTimeout(pendingLibraryRefreshTimer);
					pendingLibraryRefreshTimer = undefined;
				}
				unsubBackendPush?.();
				unsubQueueSync?.();
				unsubLibraryUpdated?.();
				radioController?.dispose();
				radioController = undefined;
				runtime?.dispose();
			},
		},
		...(vscode.window.onDidChangeActiveColorTheme
			? [vscode.window.onDidChangeActiveColorTheme(() => setStatusText(lastState))]
			: []),
		vscode.workspace.onDidChangeConfiguration((ev) => {
			if (ev.affectsConfiguration('music.radio')) {
				if (!readRadioConfig().enabled) {
					void radioController?.cancelCurrent(true);
				}
				void pushAuth();
				postRadioState();
			}
			if (
				!extensionCtx ||
				(!ev.affectsConfiguration('music.backend') && !ev.affectsConfiguration('music.browserPath'))
			) {
				return;
			}
			const prevId = runtime?.id;
			initRuntime(extensionCtx, isProbeMode);
			const nextLabel = backend?.capabilities.label ?? runtime?.id ?? '';
			if (panel) {
				void panel.webview.postMessage(buildHydratePayload());
				if (session.wasAuthorized || !backend?.capabilities.requiresSignIn) {
					void silentResume();
				} else {
					void pushAuth();
				}
			}
			if (prevId !== runtime?.id) {
				void vscode.window.showInformationMessage(`音乐播放器已切换后端：${nextLabel}`);
			}
		}),
		vscode.commands.registerCommand('music.openPlayer', () => openPanel(context)),
		vscode.commands.registerCommand('music.playPause', () => togglePlayPause()),
		vscode.commands.registerCommand('music.next', () => skip(1)),
		vscode.commands.registerCommand('music.previous', () => skip(-1)),
		vscode.commands.registerCommand('music.refreshLibrary', () =>
			void refreshLibrary().then(() => vscode.window.showInformationMessage('资料库已刷新')),
		),
		vscode.commands.registerCommand('music.signIn', () => void signIn()),
		vscode.commands.registerCommand('music.logout', () => void signOut()),
		vscode.commands.registerCommand('music.switchBackend', () => void switchBackendInteractive()),
		vscode.commands.registerCommand('music.showDiagnostics', () => diagnostics.show()),
		vscode.commands.registerCommand('music.toggleRadio', async () => {
			const nextEnabled = !readRadioConfig().enabled;
			await vscode.workspace
				.getConfiguration('music')
				.update('radio.enabled', nextEnabled, vscode.ConfigurationTarget.Global);
			if (!nextEnabled) {
				await radioController?.cancelCurrent(true);
				radioController?.invalidatePrefetch();
			} else {
				radioController?.warmUp({
					queueItems: queue.items,
					queueIndex: queue.currentIndex,
					repeatMode: queue.repeatMode,
					contextLabel: currentContextMeta?.label,
					currentTrack: queue.current,
				});
			}
			void vscode.window.showInformationMessage(nextEnabled ? 'AI 电台模式已开启' : 'AI 电台模式已关闭');
			await pushAuth();
			postRadioState();
		}),
	);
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
	stopCloudAuthWatcher();
	stopMarquee();
	stopPlayingWatchdog();
	if (pendingSkipTimer) {
		clearTimeout(pendingSkipTimer);
		pendingSkipTimer = undefined;
	}
	if (pendingLibraryRefreshTimer) {
		clearTimeout(pendingLibraryRefreshTimer);
		pendingLibraryRefreshTimer = undefined;
	}
	radioController?.dispose();
	radioController = undefined;
	panel?.dispose();
	cache?.lyrics.flush();
	cache?.tracks.flush();
	cache?.covers.flush();
	cache?.macArtwork.flush();
	cache?.metaLocale.flush();
	cache?.artistLocale.flush();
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
	if (!backend || (!session.wasAuthorized && backend.capabilities.requiresSignIn)) {
		return;
	}
	if (resumePromise) {
		return resumePromise;
	}
	const activeBackend = backend;
	resumePromise = (async () => {
		try {
			// Fast path: already running (warm from grace period or another VS Code window).
			let auth = await activeBackend.authState();
			if (!auth.running) {
				diagnostics.info('auth', `silently waking ${activeBackend.capabilities.id} backend to restore session`);
				auth = await activeBackend.attachHidden();
			}
			if (backend !== activeBackend) {
				return;
			}
			backendAuthOk = auth.authorized;
			if (auth.authorized) {
				saveSession({
					wasAuthorized: true,
					storefront: auth.storefront ?? session.storefront,
					avatarUrl: auth.avatarUrl ?? session.avatarUrl,
				});
				// Warm media-user-token into SecretStorage so future library calls work without browser.
				void activeBackend.warmCredentials?.(false).catch(() => undefined);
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
				// Session genuinely expired or permission missing — clear flag and show gate.
				diagnostics.warn('auth', 'stored session expired or unauthorized; sign-in required');
				saveSession({ wasAuthorized: false });
				void tokens?.clearUserToken();
				void postAuthMessage({ authorized: false, running: auth.running, restoring: false });
			}
		} catch (e) {
			diagnostics.warn('auth', 'silent resume failed', e instanceof Error ? e.message : String(e));
			// Keep cached UI usable; if user clicks play, backend will retry.
			void postAuthMessage({
				authorized: !!session.wasAuthorized || !activeBackend.capabilities.requiresSignIn,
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
	if (!backend) {
		return;
	}
	try {
		if (!backend.capabilities.requiresSignIn) {
			postSignInStatus('正在连接 macOS「音乐」…', true);
			await backend.signIn();
			postSignInStatus(undefined);
			backendAuthOk = true;
			saveSession({ wasAuthorized: true });
			await pushAuth();
			if (!library || needsRefreshOnOpen) {
				needsRefreshOnOpen = false;
				await refreshLibrary();
			}
			return;
		}
		postSignInStatus('正在启动播放器，约 3 秒…', true);
		await backend.signIn();
		postSignInStatus('登录页已打开，完成登录后会自动进入资料库。');
		watchAuth();
	} catch (e) {
		postSignInStatus(
			backend.capabilities.requiresSignIn ? '登录页没有打开，请重试。' : '无法连接 macOS「音乐」，请检查系统自动化权限后重试。',
		);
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
	forYouCache = undefined;
	fullAlbumCache.clear();
	resolvedCatalogArtistCache.clear();
	if (pendingLibraryRefreshTimer) {
		clearTimeout(pendingLibraryRefreshTimer);
		pendingLibraryRefreshTimer = undefined;
	}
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
				void backend?.warmCredentials?.(true).catch(() => undefined);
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

function stopCloudAuthWatcher(): void {
	if (cloudAuthWatcher) {
		clearInterval(cloudAuthWatcher);
		cloudAuthWatcher = undefined;
	}
}

async function connectCloudAccount(): Promise<void> {
	const cloudAuth = runtime?.cloudAuth;
	if (!cloudAuth) {
		return;
	}
	if (cloudAuthWatcher) {
		void pushAuth();
		return;
	}
	try {
		void panel?.webview.postMessage({
			type: 'cloudAccountResult',
			connected: cloudAccountConnected,
			message: '正在打开 Apple Music 登录窗口…',
		});
		await cloudAuth.signIn();
		watchCloudAuth();
		void pushAuth();
	} catch (e) {
		stopCloudAuthWatcher();
		void pushAuth();
		void panel?.webview.postMessage({
			type: 'cloudAccountResult',
			connected: cloudAccountConnected,
			error: true,
			message: `无法打开 Apple Music 登录窗口：${errorMessage(e)}`,
		});
		report(e);
	}
}

function watchCloudAuth(): void {
	if (cloudAuthWatcher || !runtime?.cloudAuth) {
		return;
	}
	const activeRuntime = runtime;
	const startedAt = Date.now();
	const deadline = startedAt + 5 * 60_000;
	let inFlight = false;
	cloudAuthWatcher = setInterval(() => {
		if (inFlight) {
			return;
		}
		inFlight = true;
		void (async () => {
			try {
				if (runtime !== activeRuntime || !activeRuntime.cloudAuth) {
					stopCloudAuthWatcher();
					return;
				}
				const state = await activeRuntime.cloudAuth.pollAuth();
				if (state.authorized) {
					stopCloudAuthWatcher();
					cloudAccountConnected = true;
					forYouCache = undefined;
					saveSession({
						storefront: state.storefront ?? session.storefront,
						avatarUrl: state.avatarUrl ?? session.avatarUrl,
					});
					await activeRuntime.cloudAuth.closeWindow();
					await pushAuth();
					void panel?.webview.postMessage({
						type: 'cloudAccountResult',
						connected: true,
						message: '已绑定 Apple Music 账号，正在同步专属推荐…',
					});
					if (backend?.capabilities.supportsForYou && source?.loadForYou) {
						try {
							const data = await source.loadForYou(library);
							forYouCache = { data, fetchedAt: Date.now() };
							void panel?.webview.postMessage({ type: 'forYouData', data });
						} catch (err) {
							diagnostics.warn('catalog', `For You refresh after cloud sign-in failed: ${errorMessage(err)}`);
						}
					}
					return;
				}
				if (!state.running && Date.now() - startedAt > 12_000) {
					stopCloudAuthWatcher();
					await pushAuth();
					void panel?.webview.postMessage({
						type: 'cloudAccountResult',
						connected: cloudAccountConnected,
						message: '登录窗口已关闭，未完成绑定',
					});
					return;
				}
				if (Date.now() > deadline) {
					stopCloudAuthWatcher();
					await activeRuntime.cloudAuth.closeWindow();
					await pushAuth();
					void panel?.webview.postMessage({
						type: 'cloudAccountResult',
						connected: cloudAccountConnected,
						error: true,
						message: '等待登录超时，请重试',
					});
				}
			} finally {
				inFlight = false;
			}
		})();
	}, 1500);
}

async function disconnectCloudAccount(): Promise<void> {
	stopCloudAuthWatcher();
	if (runtime?.cloudAuth) {
		await runtime.cloudAuth.signOut().catch(() => undefined);
	}
	cloudAccountConnected = false;
	forYouCache = undefined;
	fullAlbumCache.clear();
	resolvedCatalogArtistCache.clear();
	await pushAuth();
	void panel?.webview.postMessage({
		type: 'cloudAccountResult',
		connected: false,
		message: '已解绑 Apple Music 网页账号',
	});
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

function scheduleLibraryRefresh(delayMs = 3500): void {
	if (pendingLibraryRefreshTimer) {
		clearTimeout(pendingLibraryRefreshTimer);
	}
	pendingLibraryRefreshTimer = setTimeout(() => {
		pendingLibraryRefreshTimer = undefined;
		void refreshLibrary();
	}, delayMs);
	if (typeof pendingLibraryRefreshTimer.unref === 'function') {
		pendingLibraryRefreshTimer.unref();
	}
}

async function pushAuth(): Promise<void> {
	if (runtime?.cloudAuth) {
		cloudAccountConnected = await runtime.cloudAuth.isConnected().catch(() => cloudAccountConnected);
	}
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
	const albumView: 'grid' | 'coverflow' | 'shelf' | 'tape' | 'crystal' =
		rawAlbumView === 'coverflow' || rawAlbumView === 'shelf' || rawAlbumView === 'tape' || rawAlbumView === 'crystal'
			? rawAlbumView
			: 'grid';
	const rawNowStyle = config.get<string>('nowPlayingStyle', 'cover');
	const nowPlayingStyle: 'cover' | 'cd' | 'tape' =
		rawNowStyle === 'cd' || rawNowStyle === 'tape' ? rawNowStyle : 'cover';
	const browserPath = (config.get<string>('browserPath', '') || '').trim() || undefined;
	return {
		storefront: config.get<string>('storefront', 'jp') || 'jp',
		metadataLanguage: currentMetadataLanguage(),
		showStatusBar: config.get<boolean>('showStatusBar', true),
		albumView,
		nowPlayingStyle,
		debugPort: config.get<number>('debugPort', 9223),
		origin: backend?.capabilities.engineLabel ?? MUSICKIT_ORIGIN,
		backendMode: readBackendMode(),
		backendId: runtime?.id ?? 'browser',
		capabilities: {
			libraryManage: !!backend?.capabilities.supportsLibraryManage,
			catalogSearch: !!backend?.capabilities.supportsCatalogSearch,
			forYou: !!backend?.capabilities.supportsForYou,
		},
		cloudAccount: {
			supported: !!runtime?.cloudAuth,
			connected: !!runtime?.cloudAuth && cloudAccountConnected,
			connecting: !!runtime?.cloudAuth && !!cloudAuthWatcher,
		},
		backendOptions: [
			{
				value: 'auto',
				label: process.platform === 'darwin' ? '自动 (默认 Music.app)' : '自动 (默认网页引擎)',
				available: true,
			},
			...listBackendOptions(browserPath).map((o) => ({
				value: o.id,
				label:
					o.id === 'macos-app'
						? 'macOS 原生 Music.app'
						: o.id === 'windows-app'
							? o.available
								? 'Apple Music Windows 客户端'
								: 'Apple Music Windows 客户端（未检测到）'
							: '网页引擎 (Browser CDP)',
				available: o.available,
			})),
		],
		library: library
			? {
					songs: library.songs.length,
					albums: library.albums.length,
					playlists: library.playlists.length,
					fetchedAt: library.fetchedAt,
				}
			: undefined,
		radio: radioSettingsSnapshot(),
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
	albumView: 'grid' | 'coverflow' | 'shelf' | 'tape' | 'crystal';
	nowPlayingStyle: 'cover' | 'cd' | 'tape';
	debugPort: number;
	origin: string;
	backendMode: BackendMode;
	backendId: 'browser' | 'macos-app' | 'windows-app';
	capabilities: {
		libraryManage: boolean;
		catalogSearch: boolean;
		forYou: boolean;
	};
	cloudAccount?: {
		supported: boolean;
		connected: boolean;
		connecting: boolean;
	};
	backendOptions: { value: BackendMode; label: string; available?: boolean }[];
	radio: {
		enabled: boolean;
		transitionStyle: 'serial' | 'ducking';
		stationName: string;
		hostName: string;
		city: string;
		includeNews: boolean;
		llmBaseUrl: string;
		llmModel: string;
		hasLlmApiKey: boolean;
		llmProviders: {
			id: string;
			name: string;
			baseUrl: string;
			model: string;
			hasApiKey: boolean;
		}[];
		activeLlmProviderId: string;
		ttsProvider: RadioTtsProvider;
		ttsRegion: string;
		ttsStyle: string;
		ttsBaseUrl: string;
		ttsModel: string;
		ttsVoice: string;
		ttsProviders: {
			id: string;
			name: string;
			provider: RadioTtsProvider;
			baseUrl: string;
			region: string;
			model: string;
			voice: string;
			style: string;
			hasApiKey: boolean;
		}[];
		activeTtsProviderId: string;
		ttsSpeed: number;
		voiceVolume: number;
		hasTtsApiKey: boolean;
	};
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
	if (!source?.songAudioTraits || !cache || inFlightTraits.has(catalogId)) {
		return;
	}
	const retryAfter = failedTraitsUntil.get(catalogId) ?? 0;
	if (retryAfter > Date.now()) {
		return;
	}
	inFlightTraits.add(catalogId);
	void source
		.songAudioTraits(catalogId)
		.then((traits) => {
			failedTraitsUntil.delete(catalogId);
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
		.catch(() => {
			failedTraitsUntil.set(catalogId, Date.now() + 10 * 60_000);
		})
		.finally(() => {
			inFlightTraits.delete(catalogId);
		});
}

function normalizeMatchText(value: string | undefined): string {
	return (value ?? '').trim().toLowerCase().normalize('NFKC');
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function preferLibraryTrack(track: Track): Track {
	const songs = library?.songs;
	if (!songs?.length) {
		return track;
	}
	const catalogId = track.catalogId ?? (track.id.startsWith('cat:') ? track.id.slice(4) : undefined);
	let match = catalogId ? songs.find((s) => s.catalogId === catalogId) : undefined;
	if (!match) {
		const titles = [normalizeMatchText(track.nativeTitle), normalizeMatchText(track.title)].filter(Boolean);
		const artists = [
			normalizeMatchText(track.nativeArtist),
			normalizeMatchText(track.artist),
			normalizeMatchText(track.primaryArtist),
		].filter(Boolean);
		if (titles.length) {
			const albums = [normalizeMatchText(track.nativeAlbum), normalizeMatchText(track.album)].filter(Boolean);
			const candidates = songs.filter((s) => {
				const sTitles = [normalizeMatchText(s.nativeTitle), normalizeMatchText(s.title)].filter(Boolean);
				const sArtists = [
					normalizeMatchText(s.nativeArtist),
					normalizeMatchText(s.artist),
					normalizeMatchText(s.primaryArtist),
				].filter(Boolean);
				const titleHit = titles.some((t) => sTitles.includes(t));
				if (!titleHit) {
					return false;
				}
				return !artists.length || artists.some((a) => sArtists.includes(a));
			});
			if (candidates.length > 1 && albums.length) {
				match =
					candidates.find((s) => {
						const sAlbums = [normalizeMatchText(s.nativeAlbum), normalizeMatchText(s.album)].filter(Boolean);
						return albums.some((a) => sAlbums.includes(a));
					}) ?? candidates[0];
			} else {
				match = candidates[0];
			}
		}
	}
	if (!match) {
		return track;
	}
	return {
		...match,
		catalogId: match.catalogId ?? track.catalogId ?? catalogId,
		albumCatalogId: match.albumCatalogId ?? track.albumCatalogId,
		artworkUrl: match.artworkUrl ?? track.artworkUrl,
	};
}

async function fetchCatalogCollectionTracks(
	kind: 'album' | 'playlist',
	id: string,
	isLibrary?: boolean,
): Promise<Track[]> {
	if (!source) {
		return [];
	}
	if (isLibrary) {
		return await source.tracksOf(kind, id);
	}
	const lang = currentMetadataLanguage();
	const catKey = `cat:${kind}:${id}:${lang}`;
	const cached = cache?.tracks.get(catKey);
	if (cached) {
		return cached;
	}
	const tracks = (await source.catalogTracksOf?.(kind, id)) ?? [];
	if (cache) {
		cache.tracks.set(catKey, tracks);
	}
	return tracks;
}

async function resolveFullAlbumTracks(
	albumId: string,
	meta?: { title?: string; artist?: string; year?: string },
): Promise<{ catalogAlbumId: string; tracks: Track[] } | undefined> {
	if (!backend?.capabilities.supportsCatalogSearch || !source?.resolveFullAlbum) {
		return undefined;
	}
	const lang = currentMetadataLanguage();
	const cacheKey = `${albumId}:${lang}`;
	const cached = fullAlbumCache.get(cacheKey);
	if (cached) {
		return {
			catalogAlbumId: cached.catalogAlbumId,
			tracks: cached.tracks.map((track) => {
				const preferred = preferLibraryTrack(track);
				return {
					...preferred,
					albumCatalogId: preferred.albumCatalogId ?? cached.catalogAlbumId,
					trackNumber: preferred.trackNumber ?? track.trackNumber,
				};
			}),
		};
	}
	const album = library?.albums.find((a) => a.id === albumId);
	let libraryTracks: Track[] = source.peekCachedTracks('album', albumId) ?? [];
	if (!libraryTracks.length) {
		try {
			libraryTracks = await source.tracksOf('album', albumId);
		} catch {
			libraryTracks = [];
		}
	}
	const title = (meta?.title || album?.title || libraryTracks[0]?.album || '').trim();
	const artist = (meta?.artist || album?.artist || libraryTracks[0]?.artist || '').trim();
	const year = meta?.year || album?.year;
	if (!title && !albumId.startsWith('l.') && !libraryTracks.length) {
		return undefined;
	}
	const resolved = await source.resolveFullAlbum({
		albumId,
		title,
		artist: artist || undefined,
		year,
		libraryTracks,
	});
	if (!resolved || !resolved.tracks.length) {
		return undefined;
	}
	const matchAlbumLibraryTrack = (track: Track): Track => {
		const preferred = preferLibraryTrack(track);
		if (!preferred.id.startsWith('cat:') || !libraryTracks.length) {
			return {
				...preferred,
				albumCatalogId: preferred.albumCatalogId ?? resolved.catalogAlbumId,
				trackNumber: preferred.trackNumber ?? track.trackNumber,
			};
		}
		// Cross-language fallback within the same album (e.g. localized "Michi" vs native "道"):
		// match by exact trackNumber + close durationMs.
		if (track.trackNumber && track.trackNumber > 0) {
			const numMatch = libraryTracks.find((lib) => {
				if (lib.trackNumber !== track.trackNumber) {
					return false;
				}
				if (lib.durationMs > 0 && track.durationMs > 0) {
					return Math.abs(lib.durationMs - track.durationMs) <= 3500;
				}
				return true;
			});
			if (numMatch) {
				return {
					...numMatch,
					catalogId: numMatch.catalogId ?? track.catalogId,
					albumCatalogId: numMatch.albumCatalogId ?? resolved.catalogAlbumId,
					artworkUrl: numMatch.artworkUrl ?? track.artworkUrl,
					trackNumber: numMatch.trackNumber ?? track.trackNumber,
				};
			}
		}
		return {
			...preferred,
			albumCatalogId: preferred.albumCatalogId ?? resolved.catalogAlbumId,
			trackNumber: preferred.trackNumber ?? track.trackNumber,
		};
	};
	const mapped = resolved.tracks.map(matchAlbumLibraryTrack);
	fullAlbumCache.set(cacheKey, {
		catalogAlbumId: resolved.catalogAlbumId,
		tracks: mapped,
	});
	return {
		catalogAlbumId: resolved.catalogAlbumId,
		tracks: mapped,
	};
}

function applyOptimisticLibraryAdd(track: Track, catalogId: string, libraryId?: string): void {
	if (!library) {
		return;
	}
	const newTrack: Track = {
		...track,
		id: libraryId || track.id || `cat:${catalogId}`,
		catalogId: catalogId || track.catalogId,
	};
	const songs = [...library.songs];
	const titleNorm = normalizeMatchText(newTrack.title);
	const artistNorm = normalizeMatchText(newTrack.artist);
	const alreadyPresent = songs.some(
		(song) =>
			song.id === newTrack.id ||
			(!!newTrack.catalogId && song.catalogId === newTrack.catalogId) ||
			(!!titleNorm &&
				normalizeMatchText(song.title) === titleNorm &&
				normalizeMatchText(song.artist) === artistNorm),
	);
	if (alreadyPresent) {
		return;
	}
	songs.push(newTrack);
	songs.sort((a, b) => a.title.localeCompare(b.title));
	const albums = library.albums.map((album) => ({ ...album }));
	assignPrimaryArtists(albums, songs);
	const artists = deriveArtists(albums, songs);
	const nextLibrary: Library = {
		...library,
		songs,
		albums,
		artists,
		fetchedAt: Date.now(),
	};
	library = nextLibrary;
	void writeJsonFileAtomic(libraryFile(), nextLibrary);
	void panel?.webview.postMessage({ type: 'library', library: nextLibrary });
}

function applyOptimisticLibraryRemove(
	resolvedSongId: string,
	meta: { catalogId?: string; title?: string; artist?: string },
): void {
	if (!library) {
		return;
	}
	const matchesRemoved = (song: Track) =>
		song.id === resolvedSongId || (!!meta.catalogId && song.catalogId === meta.catalogId);
	const removedSongs = library.songs.filter(matchesRemoved);
	const nextSongs = library.songs.filter((song) => !matchesRemoved(song));
	const albumMatchesSong = (albumTitle: string, albumArtist: string, song: Track): boolean => {
		const titleNorm = normalizeMatchText(song.album);
		if (!titleNorm || normalizeMatchText(albumTitle) !== titleNorm) {
			return false;
		}
		const albumArtistNorm = normalizeMatchText(albumArtist);
		if (!albumArtistNorm) {
			return true;
		}
		return (
			normalizeMatchText(song.artist) === albumArtistNorm ||
			normalizeMatchText(song.primaryArtist) === albumArtistNorm
		);
	};
	const affectedAlbumIds: string[] = [];
	const nextAlbums: Library['albums'] = [];
	for (const album of library.albums) {
		const matchingRemoved = removedSongs.filter((song) =>
			albumMatchesSong(album.title, album.artist, song),
		);
		if (!matchingRemoved.length) {
			nextAlbums.push({ ...album });
			continue;
		}
		affectedAlbumIds.push(album.id);
		const remainingSongs = nextSongs.filter((song) => albumMatchesSong(album.title, album.artist, song));
		if (!remainingSongs.length) {
			continue;
		}
		nextAlbums.push({
			...album,
			trackCount: Math.max(remainingSongs.length, Math.max(0, album.trackCount - matchingRemoved.length)),
		});
	}
	const lang = currentMetadataLanguage();
	for (const albumId of affectedAlbumIds) {
		cache?.tracks.delete(`album:${albumId}:${lang}`);
		cache?.tracks.delete(`mac:album:${albumId}`);
	}
	for (const song of removedSongs) {
		if (song.albumCatalogId) {
			cache?.tracks.delete(`cat:album:${song.albumCatalogId}:${lang}`);
		}
	}
	const cleanedAlbums = enrichAndCleanAlbums(nextAlbums, nextSongs);
	assignPrimaryArtists(cleanedAlbums, nextSongs);
	const nextLibrary: Library = {
		...library,
		songs: nextSongs,
		albums: cleanedAlbums,
		artists: deriveArtists(cleanedAlbums, nextSongs),
		fetchedAt: Date.now(),
	};
	library = nextLibrary;
	void writeJsonFileAtomic(libraryFile(), nextLibrary);
	void panel?.webview.postMessage({ type: 'library', library: nextLibrary });
}

function enrichClientTrack(track: Track): Track {
	const title = normalizeMatchText(track.title);
	if (!title) {
		return track;
	}
	const artist = normalizeMatchText(track.artist);
	const album = normalizeMatchText(track.album);
	const songs = library?.songs ?? [];
	let match = artist
		? songs.find(
				(s) =>
					normalizeMatchText(s.title) === title &&
					(normalizeMatchText(s.artist) === artist || normalizeMatchText(s.primaryArtist) === artist),
			)
		: undefined;
	if (!match && album) {
		match = songs.find(
			(s) => normalizeMatchText(s.title) === title && normalizeMatchText(s.album) === album,
		);
	}
	if (!match && !artist) {
		match = songs.find((s) => normalizeMatchText(s.title) === title);
	}
	if (!match) {
		return track;
	}
	return {
		...match,
		artworkUrl: match.artworkUrl ?? track.artworkUrl,
		album: match.album || track.album,
		artist: match.artist || track.artist,
		durationMs: match.durationMs > 0 ? match.durationMs : track.durationMs,
	};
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
		} else if (audioQuality.webCapped !== false) {
			fetchCatalogTraitsInBackground(state.catalogId);
		}
	}
	const qualityChanged = audioQuality !== state.audioQuality;
	if (state.trackId.startsWith('win:')) {
		// Unmanaged client tracks must keep their `win:` trackId so queue.currentIndex
		// is never hijacked; only enrich metadata on exact title + artist/album match.
		if (!state.title) {
			return qualityChanged ? { ...state, audioQuality } : state;
		}
		const title = normalizeMatchText(state.title);
		const artist = normalizeMatchText(state.artist);
		const album = normalizeMatchText(state.album);
		const song =
			(state.catalogId ? library?.songs.find((s) => s.catalogId === state.catalogId) : undefined) ??
			library?.songs.find((s) => {
				const titleMatches =
					normalizeMatchText(s.title) === title || normalizeMatchText(s.nativeTitle) === title;
				if (!titleMatches) {
					return false;
				}
				const artistMatches =
					!!artist &&
					(normalizeMatchText(s.artist) === artist ||
						normalizeMatchText(s.primaryArtist) === artist ||
						normalizeMatchText(s.nativeArtist) === artist);
				const albumMatches =
					!!album &&
					(normalizeMatchText(s.album) === album || normalizeMatchText(s.nativeAlbum) === album);
				return artistMatches || albumMatches;
			});
		if (!song) {
			return qualityChanged ? { ...state, audioQuality } : state;
		}
		return {
			...state,
			title: song.title || state.title,
			artist: song.artist || state.artist,
			album: song.album || state.album,
			artworkUrl: state.artworkUrl || song.artworkUrl,
			audioQuality,
		};
	}
	// Prefer our metadata-language-normalized library / queue entry over MusicKit's
	// storefront-localized katakana attributes so status bar, tooltip, and player
	// match the user's chosen metadataLanguage consistently.
	let match =
		library?.songs.find((s) => s.id === state.trackId) ??
		(state.catalogId ? library?.songs.find((s) => s.catalogId === state.catalogId) : undefined) ??
		queue.items.find((s) => s.id === state.trackId);
	if (!match && state.title) {
		const norm = (value: string | undefined) => (value ?? '').trim().toLowerCase().normalize('NFKC');
		const title = norm(state.title);
		const artist = norm(state.artist);
		const album = norm(state.album);
		const titleMatches = (s: Track) => norm(s.title) === title || norm(s.nativeTitle) === title;
		const artistMatches = (s: Track) =>
			!artist || norm(s.artist) === artist || norm(s.primaryArtist) === artist || norm(s.nativeArtist) === artist;
		const albumMatches = (s: Track) => norm(s.album) === album || norm(s.nativeAlbum) === album;
		match =
			library?.songs.find((s) => titleMatches(s) && artistMatches(s)) ??
			(album ? library?.songs.find((s) => titleMatches(s) && albumMatches(s)) : undefined) ??
			queue.items.find(
				(q) =>
					titleMatches(q) && (!artist || norm(q.artist) === artist || (album && albumMatches(q))),
			);
	}
	if (!match) {
		return qualityChanged ? { ...state, audioQuality } : state;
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
	const loading = !!lastState.loading;
	const elapsed = loading ? 0 : Date.now() - lastStateAt;
	const estPos = (lastState.positionMs || 0) + (lastState.paused || loading ? 0 : Math.max(0, elapsed));
	const remaining = lastState.durationMs > 0 ? lastState.durationMs - estPos : Infinity;
	// Native backends push state changes in real time (macOS via
	// NSDistributedNotificationCenter, Windows via bridge NDJSON events), so steady
	// polling only needs a gentle drift check instead of querying the backend every 2s.
	const steadyMs = runtime?.id === 'macos-app' || runtime?.id === 'windows-app' ? 5000 : 2000;
	const delay = loading || transient || remaining <= 4000 ? 600 : steadyMs;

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
	const normalized = normalizeNowPlayingMetadata(rawState);
	const state = normalized && !normalized.loading ? { ...normalized, loading: false } : normalized;

	// Ignore stale push frames for the previous track during a user-initiated skip.
	// On windows-app, WindowsMusicBackend already suppresses bridge events while `navigating > 0`,
	// so any non-loading state pushed after navigation settles is authoritative — except while
	// AI Radio is actively transitioning (speaking intro before startMusic() calls setQueue).
	const radioTransitioning = Boolean(radioController?.isTransitioning());
	if (optimisticTarget) {
		if (
			Date.now() > optimisticTarget.until ||
			state?.trackId === optimisticTarget.trackId ||
			(runtime?.id === 'windows-app' && !radioTransitioning && !!state && !state.loading)
		) {
			optimisticTarget = undefined;
		} else if (state?.trackId && state.trackId !== optimisticTarget.trackId) {
			return;
		}
	}

	// If MusicKit finished its current window (`PlaybackStates.completed === 10`)
	// while PlayQueue still has more songs, seamlessly continue into the next window.
	// On windows-app the shared daemon handles auto-advance atomically for all windows.
	if (
		!radioTransitioning &&
		runtime?.id !== 'windows-app' &&
		mkPlaybackState === 10 &&
		!autoRedirecting &&
		queue.length > 0 &&
		(queue.currentIndex + 1 < queue.length || queue.repeatMode === 'all')
	) {
		const reloaded = reloadSharedQueueIfNewerFromDisk();
		if (!isPlaybackOwner() || (reloaded && Date.now() - lastQueueFileUpdatedAt < 3000)) {
			if (reloaded) {
				backend?.syncQueueContext?.([...queue.items], queue.currentIndex, queue.repeatMode);
				pushQueue();
			}
			return;
		}
		const nextIdx = queue.advance();
		if (nextIdx >= 0 && backend) {
			autoRedirecting = true;
			const track = queue.items[nextIdx];
			if (radioController?.isEnabled() && track) {
				const previousTrack = lastState?.trackId
					? {
							id: lastState.trackId,
							title: lastState.title,
							artist: lastState.artist,
							album: lastState.album,
							durationMs: lastState.durationMs,
						}
					: undefined;
				void advanceToTrackIndex(nextIdx, previousTrack).finally(() => {
					autoRedirecting = false;
				});
				return;
			}
			queueResyncPending = false;
			persistQueueSnapshot();
			if (track) {
				emitOptimisticTrack(track, nextIdx);
			}
			void backend
				.setQueue([...queue.items], nextIdx)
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
		!radioTransitioning &&
		runtime?.id !== 'windows-app' &&
		queueResyncPending &&
		!autoRedirecting &&
		state?.trackId &&
		prevTrackId &&
		state.trackId !== prevTrackId
	) {
		const reloaded = reloadSharedQueueIfNewerFromDisk();
		if (!isPlaybackOwner() || (reloaded && Date.now() - lastQueueFileUpdatedAt < 3000)) {
			if (reloaded) {
				backend?.syncQueueContext?.([...queue.items], queue.currentIndex, queue.repeatMode);
				pushQueue();
			}
			return;
		}
		const expectedNext = queue.items[queue.currentIndex + 1];
		if (expectedNext && state.trackId !== expectedNext.id) {
			const nextIdx = queue.advance();
			if (nextIdx >= 0 && backend) {
				autoRedirecting = true;
				queueResyncPending = false;
				persistQueueSnapshot();
				pushQueue();
				void backend
					.setQueue([...queue.items], nextIdx)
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

	// Never wipe lastState during transient loading frames (stateCode 1 = loading)
	if (!state && mkPlaybackState === 1) {
		lastMkState = 1;
		schedulePlayingWatchdog();
		return;
	}
	if (!state && mkPlaybackState === 3 && lastState) {
		lastState = { ...lastState, paused: true };
		lastStateAt = Date.now();
		lastMkState = 3;
		radioController?.syncPlaybackState(
			lastState,
			queue.items,
			queue.currentIndex,
			queue.repeatMode,
			isPlaybackOwner(),
		);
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
		return;
	}

	lastState = state;
	lastStateAt = Date.now();
	lastMkState = mkPlaybackState;
	if (state?.trackId && !radioTransitioning) {
		const reloaded = reloadSharedQueueIfNewerFromDisk();
		if (reloaded) {
			backend?.syncQueueContext?.([...queue.items], queue.currentIndex, queue.repeatMode);
			pushQueue();
		} else {
			const idx = queue.indexOf(state.trackId);
			const allowed = runtime?.id === 'windows-app' ? state.index === idx : true;
			if (idx >= 0 && idx !== queue.currentIndex && allowed) {
				queue.jump(idx);
				if (isPlaybackOwner()) {
					persistQueueSnapshot();
				}
				backend?.syncQueueContext?.([...queue.items], queue.currentIndex, queue.repeatMode);
				pushQueue();
			}
		}
	}
	radioController?.syncPlaybackState(lastState, queue.items, queue.currentIndex, queue.repeatMode, isPlaybackOwner());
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
	// A Windows `music://` track switch needs 3-6s to activate the target row; keep
	// stale poll frames from overwriting the optimistic track while it settles.
	const optimisticMs = runtime?.id === 'windows-app' ? 8000 : 2800;
	optimisticTarget = { trackId: track.id, until: Date.now() + optimisticMs };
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
		loading: runtime?.id === 'windows-app',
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

function trackFromState(state: NowPlaying): Track {
	return {
		id: state.trackId ?? '',
		title: state.title,
		artist: state.artist,
		album: state.album,
		durationMs: state.durationMs,
	};
}

async function advanceToTrackIndex(nextIdx: number, previousTrack?: Track): Promise<void> {
	if (nextIdx < 0 || !backend) {
		return;
	}
	const track = queue.items[nextIdx];
	if (!track) {
		return;
	}
	claimPlaybackOwnership();
	queueResyncPending = false;
	persistQueueSnapshot();
	const wasPlaying = lastState ? !lastState.paused : true;
	const targetTracks = [...queue.items];
	const targetOriginal = [...queue.originalItems()];
	const startMusic = async () => {
		queue.jump(nextIdx);
		emitOptimisticTrack(track, nextIdx);
		await backend?.setQueue(targetTracks, nextIdx, {
			shuffled: queue.isShuffled,
			original: targetOriginal,
			repeat: queue.repeatMode,
		});
		if (runtime?.id !== 'windows-app') {
			void backend?.setRepeatMode(queue.repeatMode);
		}
		pushQueue();
	};
	const radio = radioController;
	if (radio?.isEnabled()) {
		try {
			await radio.transitionToTrack({
				track,
				previousTrack,
				context: buildRadioContext(
					currentContextMeta?.label || '当前播放列表',
					currentContextMeta?.kind || 'other',
					queue.items,
					false,
				),
				wasPlaying,
				startMusic,
				queueTracks: queue.items,
				trackIndex: nextIdx,
			});
		} catch (e) {
			optimisticTarget = undefined;
			postPlaying('failed');
			report(e);
		}
		return;
	}
	try {
		await startMusic();
	} catch (e) {
		optimisticTarget = undefined;
		postPlaying('failed');
		report(e);
	}
}

async function playContext(
	context: PlayContext,
	shuffled = false,
	contextKind: RadioContextInfo['kind'] = 'other',
): Promise<void> {
	const wasPlaying = !!(lastState && !lastState.paused);
	const previousTrack = queue.current ?? (lastState?.trackId ? trackFromState(lastState) : undefined);
	const first = queue.reset(context.tracks, context.startIndex, shuffled);
	if (!first) {
		return;
	}
	claimPlaybackOwnership();
	queueResyncPending = false;
	persistQueueSnapshot();
	currentContextMeta = {
		label: context.label,
		kind: contextKind,
		id: `${contextKind}:${context.label}:${Date.now()}`,
	};
	const radio = radioController;
	if (!radio || !radio.isEnabled()) {
		radio?.invalidatePrefetch();
		emitOptimisticTrack(first, queue.currentIndex);
		try {
			await backend?.setQueue([...queue.items], queue.currentIndex, {
				shuffled: queue.isShuffled,
				original: [...queue.originalItems()],
				repeat: queue.repeatMode,
			});
			if (runtime?.id !== 'windows-app') {
				void backend?.setRepeatMode(queue.repeatMode);
			}
			pushQueue();
		} catch (e) {
			optimisticTarget = undefined;
			postPlaying('failed');
			report(e);
		}
		return;
	}
	const targetIndex = queue.currentIndex;
	const targetTracks = [...queue.items];
	const targetOriginal = [...queue.originalItems()];
	const targetShuffled = queue.isShuffled;
	pushQueue();
	diagnostics.info(
		'playback',
		`playContext("${context.label}", kind=${contextKind}, tracks=${targetTracks.length}, startIndex=${targetIndex}, first="${first.title}" id=${first.id})`,
	);
	const startMusic = async () => {
		queue.jump(targetIndex);
		emitOptimisticTrack(first, targetIndex);
		await backend?.setQueue(targetTracks, targetIndex, {
			shuffled: targetShuffled,
			original: targetOriginal,
			repeat: queue.repeatMode,
		});
		if (runtime?.id !== 'windows-app') {
			void backend?.setRepeatMode(queue.repeatMode);
		}
		pushQueue();
	};
	try {
		radio.invalidatePrefetch();
		await radio.transitionToTrack({
			track: first,
			previousTrack,
			context: buildRadioContext(context.label, contextKind, targetTracks, true),
			wasPlaying,
			startMusic,
			queueTracks: targetTracks,
			trackIndex: targetIndex,
		});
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
	claimPlaybackOwnership();
	const cur = lastState ?? (await backend.state());
	// If backend is idle/stopped but PlayQueue already has a selected track, start playing that track
	// instead of letting Music.app resume whatever unrelated song was last in its own library.
	if (!cur && queue.current) {
		const idx = Math.max(0, queue.currentIndex);
		emitOptimisticTrack(queue.current, idx);
		try {
			await backend.setQueue([...queue.items], idx, {
				shuffled: queue.isShuffled,
				original: [...queue.originalItems()],
				repeat: queue.repeatMode,
			});
			if (runtime?.id !== 'windows-app') {
				void backend.setRepeatMode(queue.repeatMode);
			}
		} catch (e) {
			optimisticTarget = undefined;
			report(e);
		}
		return;
	}
	const radioPhase = radioController?.getStatus().phase;
	const willPause = !!(cur && !cur.paused);
	if (!willPause && radioPhase === 'speaking') {
		// In serial mode music is paused while the DJ speaks; resuming playback
		// would start the old track over the voice, so skip speech and let the
		// queued song start cleanly instead.
		radioController?.skipSpeech();
		return;
	}
	if (willPause && radioPhase && radioPhase !== 'idle') {
		void radioController?.cancelCurrent(true);
	}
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
	claimPlaybackOwnership();
	const livePos = lastState?.trackId
		? (lastState.positionMs || 0) +
			(lastState.paused || lastState.loading ? 0 : Math.max(0, Date.now() - lastStateAt))
		: 0;
	// Standard Apple Music behavior: pressing Previous more than 3.5s into a track restarts it from 0:00.
	if (delta === -1 && lastState?.trackId && livePos > 3500) {
		if (radioController?.isEnabled()) {
			await radioController.cancelCurrent(true).catch(() => undefined);
		}
		lastState = { ...lastState, positionMs: 0 };
		lastStateAt = Date.now();
		void panel?.webview.postMessage({
			type: 'state',
			state: lastState,
			queue: queue.items,
			index: queue.currentIndex,
			repeat: queue.repeatMode,
			shuffled: queue.isShuffled,
		});
		await backend.seek(0).catch((e) => report(e));
		return;
	}
	const wasPlaying = !!(lastState && !lastState.paused);
	const previousTrack = lastState?.trackId ? trackFromState(lastState) : queue.current;
	const next = delta === 1 ? queue.advance() : queue.back();
	if (next < 0) {
		if (!lastState?.trackId) {
			return;
		}
		if (delta === 1) {
			if (backend.next) {
				await backend.next().catch((e) => report(e));
			}
			return;
		}
		if (queue.length === 0 && backend.previous) {
			await backend.previous().catch((e) => report(e));
			return;
		}
		await backend.seek(0).catch((e) => report(e));
		return;
	}
	const targetIdx = next;
	const track = queue.items[targetIdx];
	persistQueueSnapshot();
	const radioEnabled = !!radioController?.isEnabled();
	if (track && !radioEnabled) {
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
		const activeTrack = queue.items[idx];
		const targetTracks = [...queue.items];
		const activeRadio = radioController;
		if (activeRadio?.isEnabled() && activeTrack) {
			void activeRadio
				.transitionToTrack({
					track: activeTrack,
					previousTrack,
					context: buildRadioContext(
						currentContextMeta?.label || '当前播放列表',
						currentContextMeta?.kind || 'other',
						targetTracks,
						false,
					),
					wasPlaying,
					startMusic: async () => {
						queue.jump(idx);
						emitOptimisticTrack(activeTrack, idx);
						await backend?.jump(idx, targetTracks);
						queueResyncPending = false;
					},
					queueTracks: targetTracks,
					trackIndex: idx,
				})
				.catch((e) => {
					optimisticTarget = undefined;
					report(e);
				});
			return;
		}
		void backend
			.jump(idx, [...queue.items])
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
		const snap = await backend.snapshot();
		if (snap.state || snap.stateCode !== undefined) {
			applyIncomingState(snap.state, snap.stateCode);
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
	const radioSpeaking = radioController?.getStatus().phase === 'speaking';
	const themeKind = vscode.window?.activeColorTheme?.kind ?? 0;
	const key = `${state ? `${state.trackId ?? ''}|${state.title}|${state.paused}|${themeKind}` : 'idle'}|${radioSpeaking ? 'speaking' : 'idle'}`;
	if (key === statusKey) {
		return;
	}
	statusKey = key;
	stopMarquee();
	const radioPrefix = radioSpeaking ? '$(broadcast) 播报中 · ' : '';

	if (!state) {
		status.text = `${radioPrefix}$(music) Music`;
		status.tooltip = radioSpeaking ? 'AI 电台播报中' : '打开音乐播放器';
		return;
	}

	const mark = state.paused ? '$(debug-pause)' : '$(play)';
	const title = (state.title || '').trim();
	const needsScroll = visualUnits(title) > STATUS_MAX_UNITS;

	if (!needsScroll) {
		status.text = `${radioPrefix}${mark} ${title}`;
	} else if (state.paused) {
		status.text = `${radioPrefix}${mark} ${clipTitleUnits(title, STATUS_MAX_UNITS)}`;
	} else {
		const loopChars = [...`${title}    `];
		let offset = 0;
		let hold = MARQUEE_HOLD_TICKS;
		status.text = `${radioPrefix}${mark} ${marqueeSlice(loopChars, 0, STATUS_MAX_UNITS)}`;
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
			status.text = `${radioPrefix}${mark} ${marqueeSlice(loopChars, offset, STATUS_MAX_UNITS)}`;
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
		if (backend?.isConnected) {
			void refreshState();
		}
	}, 10_000);
	panel.onDidDispose(() => clearInterval(interval));

	// Silently resume backend in the background (no login popup!).
	// The webview receives a single atomic `hydrate` snapshot once it signals `ready`,
	// avoiding duplicate pre-ready + post-ready message bursts that cause multi-frame flashes.
	if (session.wasAuthorized || (backend && !backend.capabilities.requiresSignIn)) {
		void silentResume();
	} else {
		void pushAuth().then(() => {
			if (backendAuthOk && !library) {
				void refreshLibrary();
			}
		});
		void refreshState();
	}
	if (runtime?.id === 'windows-app' && queue.length === 0) {
		void backend?.syncClientQueue?.();
	}
}

type RadioConfigPatch = {
	enabled?: boolean;
	transitionStyle?: 'serial' | 'ducking';
	stationName?: string;
	hostName?: string;
	city?: string;
	includeNews?: boolean;
	llmBaseUrl?: string;
	llmApiKey?: string;
	llmModel?: string;
	llmProviders?: RadioLlmProviderPatch[];
	activeLlmProviderId?: string;
	ttsProvider?: RadioTtsProvider;
	ttsRegion?: string;
	ttsStyle?: string;
	ttsBaseUrl?: string;
	ttsApiKey?: string;
	ttsModel?: string;
	ttsVoice?: string;
	ttsProviders?: RadioTtsProviderPatch[];
	activeTtsProviderId?: string;
	ttsSpeed?: number;
	voiceVolume?: number;
	clearLlmApiKey?: boolean;
	clearTtsApiKey?: boolean;
};

type InboundMessage =
	| { type: 'ready'; hydrated?: boolean }
	| { type: 'refresh' }
	| { type: 'signIn' }
	| { type: 'signOut' }
	| { type: 'connectCloudAccount' }
	| { type: 'disconnectCloudAccount' }
	| { type: 'setStatusBar'; value: boolean }
	| { type: 'setBackend'; value: BackendMode }
	| { type: 'setAlbumView'; value: 'grid' | 'coverflow' | 'shelf' | 'tape' | 'crystal' }
	| { type: 'setNowPlayingStyle'; value: 'cover' | 'cd' | 'tape' }
	| { type: 'setMetadataLanguage'; value: 'zh-en' | 'en-US' | 'storefront' }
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
	| { type: 'playAlbum'; albumId: string; title: string; shuffled?: boolean; scope?: 'library' | 'full' }
	| { type: 'fullAlbumTracks'; albumId: string; title?: string; artist?: string; year?: string }
	| { type: 'tracks'; kind: 'album' | 'playlist'; id: string }
	| { type: 'playPlaylist'; playlistId: string; title: string; shuffled?: boolean }
	| { type: 'repeat'; mode: RepeatMode }
	| { type: 'shuffle'; enabled: boolean }
	| { type: 'syncState' }
	| { type: 'viewState'; state: SavedViewState }
	| { type: 'jump'; index: number }
	| { type: 'catalogSearch'; query: string; requestId: number }
	| { type: 'loadForYou'; force?: boolean }
	| {
			type: 'catalogTracks';
			kind: 'album' | 'playlist';
			id: string;
			isLibrary?: boolean;
			title?: string;
			artist?: string;
			catalogSongId?: string;
	  }
	| {
			type: 'playCatalogCollection';
			kind: 'album' | 'playlist';
			id: string;
			title: string;
			artist?: string;
			isLibrary?: boolean;
			shuffled?: boolean;
	  }
	| {
			type: 'catalogArtist';
			id: string;
			name?: string;
			catalogSongId?: string;
			songTitle?: string;
	  }
	| {
			type: 'addToLibrary';
			kind: 'song' | 'album' | 'playlist';
			catalogId: string;
			label?: string;
			track?: Track;
	  }
	| {
			type: 'removeFromLibrary';
			songId: string;
			catalogId?: string;
			title?: string;
			artist?: string;
	  }
	| { type: 'toggleRadio'; enabled?: boolean }
	| { type: 'skipRadioSpeech' }
	| { type: 'testRadioBroadcast'; patch?: RadioConfigPatch }
	| { type: 'previewRadioVoice'; patch?: RadioConfigPatch; providerId?: string }
	| { type: 'probeRadioService'; request: RadioProbeRequest }
	| { type: 'stopRadioVoicePreview' }
	| { type: 'testRadioLlm'; request: RadioLlmTestRequest }
	| {
			type: 'setRadioConfig';
			patch: RadioConfigPatch;
	  };

async function applyRadioConfigPatch(patch: RadioConfigPatch): Promise<void> {
	const config = vscode.workspace.getConfiguration('music');
	const updates: Array<[string, unknown]> = [];
	if (typeof patch.enabled === 'boolean') {
		updates.push(['radio.enabled', patch.enabled]);
	}
	if (patch.transitionStyle === 'serial' || patch.transitionStyle === 'ducking') {
		updates.push(['radio.transitionStyle', patch.transitionStyle]);
	}
	if (typeof patch.stationName === 'string') {
		updates.push(['radio.stationName', patch.stationName]);
	}
	if (typeof patch.hostName === 'string') {
		updates.push(['radio.hostName', patch.hostName]);
	}
	if (typeof patch.city === 'string') {
		updates.push(['radio.city', patch.city]);
	}
	if (typeof patch.includeNews === 'boolean') {
		updates.push(['radio.includeNews', patch.includeNews]);
	}
	const hasProviderPatch =
		Array.isArray(patch.llmProviders) || typeof patch.activeLlmProviderId === 'string';
	const hasAnyLlmPatch =
		hasProviderPatch ||
		typeof patch.llmBaseUrl === 'string' ||
		typeof patch.llmModel === 'string' ||
		patch.llmApiKey !== undefined ||
		!!patch.clearLlmApiKey;
	if (hasProviderPatch) {
		const cur = readRadioConfig();
		const merged = mergeLlmProvidersPatch(
			{
				llmProviders: cur.llmProviders ?? [],
				activeLlmProviderId: cur.activeLlmProviderId ?? '',
				llmBaseUrl: cur.llmBaseUrl,
				llmApiKey: cur.llmApiKey,
				llmModel: cur.llmModel,
			},
			patch,
		);
		updates.push(['radio.llmProviders', merged.llmProviders]);
		updates.push(['radio.activeLlmProviderId', merged.activeLlmProviderId]);
		updates.push(['radio.llmBaseUrl', merged.llmBaseUrl]);
		updates.push(['radio.llmApiKey', merged.llmApiKey]);
		updates.push(['radio.llmModel', merged.llmModel]);
	} else {
		if (typeof patch.llmBaseUrl === 'string') {
			updates.push(['radio.llmBaseUrl', patch.llmBaseUrl]);
		}
		if (typeof patch.llmModel === 'string') {
			updates.push(['radio.llmModel', patch.llmModel]);
		}
	}
	const hasTtsProviderPatch =
		Array.isArray(patch.ttsProviders) || typeof patch.activeTtsProviderId === 'string';
	const hasAnyTtsPatch =
		hasTtsProviderPatch ||
		patch.ttsProvider !== undefined ||
		typeof patch.ttsRegion === 'string' ||
		typeof patch.ttsStyle === 'string' ||
		typeof patch.ttsBaseUrl === 'string' ||
		typeof patch.ttsModel === 'string' ||
		typeof patch.ttsVoice === 'string' ||
		patch.ttsApiKey !== undefined ||
		!!patch.clearTtsApiKey;
	if (hasTtsProviderPatch) {
		const cur = readRadioConfig();
		const mergedTts = mergeTtsProvidersPatch(
			{
				ttsProviders: cur.ttsProviders ?? [],
				activeTtsProviderId: cur.activeTtsProviderId ?? '',
				ttsProvider: cur.ttsProvider ?? 'edge',
				ttsBaseUrl: cur.ttsBaseUrl,
				ttsApiKey: cur.ttsApiKey,
				ttsRegion: cur.ttsRegion ?? 'eastasia',
				ttsModel: cur.ttsModel,
				ttsVoice: cur.ttsVoice,
				ttsStyle: cur.ttsStyle ?? '',
			},
			patch,
		);
		updates.push(['radio.ttsProviders', mergedTts.ttsProviders]);
		updates.push(['radio.activeTtsProviderId', mergedTts.activeTtsProviderId]);
		updates.push(['radio.ttsProvider', mergedTts.ttsProvider]);
		updates.push(['radio.ttsBaseUrl', mergedTts.ttsBaseUrl]);
		updates.push(['radio.ttsApiKey', mergedTts.ttsApiKey]);
		updates.push(['radio.ttsRegion', mergedTts.ttsRegion]);
		updates.push(['radio.ttsModel', mergedTts.ttsModel]);
		updates.push(['radio.ttsVoice', mergedTts.ttsVoice]);
		updates.push(['radio.ttsStyle', mergedTts.ttsStyle]);
	} else {
		if (isValidTtsProvider(patch.ttsProvider)) {
			updates.push(['radio.ttsProvider', patch.ttsProvider]);
		}
		if (typeof patch.ttsRegion === 'string') {
			updates.push(['radio.ttsRegion', patch.ttsRegion]);
		}
		if (typeof patch.ttsStyle === 'string') {
			updates.push(['radio.ttsStyle', patch.ttsStyle]);
		}
		if (typeof patch.ttsBaseUrl === 'string') {
			updates.push(['radio.ttsBaseUrl', patch.ttsBaseUrl]);
		}
		if (typeof patch.ttsModel === 'string') {
			updates.push(['radio.ttsModel', patch.ttsModel]);
		}
		if (typeof patch.ttsVoice === 'string') {
			updates.push(['radio.ttsVoice', patch.ttsVoice]);
		}
	}
	if (typeof patch.ttsSpeed === 'number' && Number.isFinite(patch.ttsSpeed)) {
		updates.push(['radio.ttsSpeed', patch.ttsSpeed]);
	}
	if (typeof patch.voiceVolume === 'number' && Number.isFinite(patch.voiceVolume)) {
		updates.push(['radio.voiceVolume', patch.voiceVolume]);
	}
	const secretUpdate = (
		key: string,
		value: unknown,
	): [string, string] | undefined => {
		if (value === undefined) {
			return undefined;
		}
		if (value === null) {
			return [key, ''];
		}
		if (typeof value !== 'string') {
			return undefined;
		}
		if (value === '') {
			return [key, ''];
		}
		const trimmed = value.trim();
		if (!trimmed) {
			// Whitespace-only input keeps the existing secret.
			return undefined;
		}
		if (trimmed === '__CLEAR__' || trimmed === '__clear__') {
			return [key, ''];
		}
		return [key, trimmed];
	};
	if (!hasProviderPatch) {
		const llmKeyUpdate = secretUpdate(
			'radio.llmApiKey',
			(patch as { llmApiKey?: unknown }).llmApiKey,
		);
		if (llmKeyUpdate) {
			updates.push(llmKeyUpdate);
		}
	}
	if (!hasTtsProviderPatch) {
		const ttsKeyUpdate = secretUpdate(
			'radio.ttsApiKey',
			(patch as { ttsApiKey?: unknown }).ttsApiKey,
		);
		if (ttsKeyUpdate) {
			updates.push(ttsKeyUpdate);
		}
	}
	const clearPatch = patch as { clearLlmApiKey?: boolean; clearTtsApiKey?: boolean };
	if (clearPatch.clearLlmApiKey) {
		updates.push(['radio.llmApiKey', '']);
	}
	if (!hasProviderPatch && hasAnyLlmPatch) {
		const cur = readRadioConfig();
		if (cur.llmProviders && cur.llmProviders.length > 0) {
			const merged = mergeLlmProvidersPatch(
				{
					llmProviders: cur.llmProviders,
					activeLlmProviderId: cur.activeLlmProviderId ?? '',
					llmBaseUrl: cur.llmBaseUrl,
					llmApiKey: cur.llmApiKey,
					llmModel: cur.llmModel,
				},
				patch,
			);
			updates.push(['radio.llmProviders', merged.llmProviders]);
			updates.push(['radio.activeLlmProviderId', merged.activeLlmProviderId]);
		}
	}
	if (clearPatch.clearTtsApiKey) {
		updates.push(['radio.ttsApiKey', '']);
	}
	if (!hasTtsProviderPatch && hasAnyTtsPatch) {
		const cur = readRadioConfig();
		if (cur.ttsProviders && cur.ttsProviders.length > 0) {
			const mergedTts = mergeTtsProvidersPatch(
				{
					ttsProviders: cur.ttsProviders,
					activeTtsProviderId: cur.activeTtsProviderId ?? '',
					ttsProvider: cur.ttsProvider ?? 'edge',
					ttsBaseUrl: cur.ttsBaseUrl,
					ttsApiKey: cur.ttsApiKey,
					ttsRegion: cur.ttsRegion ?? 'eastasia',
					ttsModel: cur.ttsModel,
					ttsVoice: cur.ttsVoice,
					ttsStyle: cur.ttsStyle ?? '',
				},
				patch,
			);
			updates.push(['radio.ttsProviders', mergedTts.ttsProviders]);
			updates.push(['radio.activeTtsProviderId', mergedTts.activeTtsProviderId]);
		}
	}
	for (const [key, value] of updates) {
		await config.update(key, value, vscode.ConfigurationTarget.Global);
	}
	if (hasAnyLlmPatch) {
		const updated = readRadioConfig();
		const activeName =
			updated.llmProviders?.find((p) => p.id === updated.activeLlmProviderId)?.name ||
			inferLlmProviderName(updated.llmBaseUrl);
		diagnostics.info(
			'radio-config',
			`LLM config updated: provider="${activeName}" model=${updated.llmModel} baseUrl=${updated.llmBaseUrl || '<empty>'} hasKey=${Boolean(updated.llmApiKey)} count=${updated.llmProviders?.length ?? 0}`,
		);
	}
	if (hasAnyTtsPatch) {
		const updated = readRadioConfig();
		const activeTtsName =
			updated.ttsProviders?.find((p) => p.id === updated.activeTtsProviderId)?.name ||
			inferTtsProviderName(updated.ttsProvider ?? 'edge', updated.ttsBaseUrl);
		diagnostics.info(
			'radio-config',
			`TTS config updated: profile="${activeTtsName}" engine=${updated.ttsProvider} model=${updated.ttsModel} voice=${updated.ttsVoice || '<auto>'} hasKey=${Boolean(updated.ttsApiKey)} count=${updated.ttsProviders?.length ?? 0}`,
		);
	}
	if (patch.enabled === false) {
		await radioController?.cancelCurrent(true);
		radioController?.invalidatePrefetch();
	} else {
		radioController?.invalidatePrefetch();
		if (readRadioConfig().enabled) {
			radioController?.warmUp({
				queueItems: queue.items,
				queueIndex: queue.currentIndex,
				repeatMode: queue.repeatMode,
				contextLabel: currentContextMeta?.label,
				currentTrack: queue.current,
			});
		}
	}
	void pushAuth();
	postRadioState();
}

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
			if (runtime?.id === 'windows-app' && queue.length === 0) {
				void backend.syncClientQueue?.();
			}
			if ((session.wasAuthorized || !backend.capabilities.requiresSignIn) && !backend.isConnected) {
				void silentResume();
			} else if (session.wasAuthorized || !backend.capabilities.requiresSignIn) {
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
		case 'connectCloudAccount':
			return connectCloudAccount();
		case 'disconnectCloudAccount':
			return disconnectCloudAccount();
		case 'setStatusBar': {
			await vscode.workspace
				.getConfiguration('music')
				.update('showStatusBar', message.value, vscode.ConfigurationTarget.Global);
			setStatusVisible(message.value);
			void pushAuth();
			return;
		}
		case 'setBackend': {
			const nextMode: BackendMode =
				message.value === 'macos-app' || message.value === 'windows-app' || message.value === 'browser'
					? message.value
					: 'auto';
			await vscode.workspace
				.getConfiguration('music')
				.update('backend', nextMode, vscode.ConfigurationTarget.Global);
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
			const nextLanguage: MetadataLanguageMode =
				message.value === 'en-US' || message.value === 'storefront' || message.value === 'zh-en'
					? message.value
					: 'zh-en';
			await vscode.workspace
				.getConfiguration('music')
				.update('metadataLanguage', nextLanguage, vscode.ConfigurationTarget.Global);
			forYouCache = undefined;
			fullAlbumCache.clear();
			resolvedCatalogArtistCache.clear();
			cache?.tracks.clear();
			void pushAuth();
			void refreshLibrary();
			return;
		}
		case 'clearCache': {
			cache?.lyrics.clear();
			cache?.tracks.clear();
			cache?.covers.clear();
			cache?.macArtwork.clear();
			cache?.metaLocale.clear();
			cache?.artistLocale.clear();
			forYouCache = undefined;
			fullAlbumCache.clear();
			resolvedCatalogArtistCache.clear();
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
		case 'toggleRadio': {
			const nextEnabled = typeof message.enabled === 'boolean' ? message.enabled : !readRadioConfig().enabled;
			await vscode.workspace
				.getConfiguration('music')
				.update('radio.enabled', nextEnabled, vscode.ConfigurationTarget.Global);
			if (!nextEnabled) {
				await radioController?.cancelCurrent(true);
				radioController?.invalidatePrefetch();
			} else {
				radioController?.warmUp({
					queueItems: queue.items,
					queueIndex: queue.currentIndex,
					repeatMode: queue.repeatMode,
					contextLabel: currentContextMeta?.label,
					currentTrack: queue.current,
				});
			}
			void pushAuth();
			postRadioState();
			return;
		}
		case 'skipRadioSpeech':
			radioController?.skipSpeech();
			return;
		case 'testRadioBroadcast':
			if (message.patch && Object.keys(message.patch).length > 0) {
				await applyRadioConfigPatch(message.patch);
			}
			void radioController?.testBroadcast().catch((e) => report(e));
			return;
		case 'setRadioConfig':
			await applyRadioConfigPatch(message.patch ?? {});
			return;
		case 'previewRadioVoice': {
			if (message.patch && Object.keys(message.patch).length > 0) {
				await applyRadioConfigPatch(message.patch);
			}
			let configOverride: Partial<RadioConfig> | undefined;
			const previewId = typeof message.providerId === 'string' ? message.providerId.trim() : '';
			if (previewId) {
				const cfgNow = readRadioConfig();
				const picked = (cfgNow.ttsProviders ?? []).find((p) => p.id === previewId);
				if (picked) {
					configOverride = {
						ttsProvider: picked.provider,
						ttsBaseUrl: picked.baseUrl,
						ttsApiKey: picked.apiKey,
						ttsRegion: picked.region,
						ttsStyle: picked.style,
						ttsModel: picked.model,
						ttsVoice: picked.voice,
					};
				}
			}
			void radioController
				?.previewVoice({
					configOverride,
					onProgress: (event) => {
						void panel?.webview.postMessage({ type: 'radioVoicePreview', ...event });
					},
				})
				.catch((e) => {
					void panel?.webview.postMessage({ type: 'radioVoicePreview', state: 'idle' });
					report(e);
				});
			return;
		}
		case 'probeRadioService': {
			void probeRadioService(message.request, readRadioConfig())
				.then((result) => {
					void panel?.webview.postMessage({ type: 'radioProbeResult', result });
				})
				.catch((error) => {
					const msg = error instanceof Error ? error.message : String(error);
					diagnostics.error('radio-probe', `probe uncaught error: ${msg}`);
					void panel?.webview.postMessage({
						type: 'radioProbeResult',
						result: {
							target: message.request?.target === 'llm' ? 'llm' : 'tts',
							provider: message.request?.provider,
							ok: false,
							models: [],
							recommendedModels: [],
							voices: [],
							modelsSource: 'none',
							voicesSource: 'none',
							summary: `探测失败：${msg}`,
							error: msg,
						},
					});
				});
			return;
		}
		case 'stopRadioVoicePreview':
			await radioController?.cancelCurrent(false);
			void panel?.webview.postMessage({ type: 'radioVoicePreview', state: 'idle' });
			return;
		case 'testRadioLlm': {
			void testLlmConnection(message.request ?? {}, readRadioConfig())
				.then((result) => {
					void panel?.webview.postMessage({ type: 'radioLlmTestResult', result });
				})
				.catch((error) => {
					const msg = error instanceof Error ? error.message : String(error);
					diagnostics.error('radio-llm', `testRadioLlm uncaught error: ${msg}`);
					void panel?.webview.postMessage({
						type: 'radioLlmTestResult',
						result: {
							ok: false,
							providerId: message.request?.providerId,
							model: message.request?.model || readRadioConfig().llmModel || 'deepseek-chat',
							latencyMs: 0,
							summary: `测试失败：${msg}`,
							error: msg,
						},
					});
				});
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
				lastStateAt = Date.now();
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
			await backend.seek(message.positionMs);
			return;
		case 'volume':
			radioController?.notifyUserVolume(message.volume);
			if (lastState) {
				lastState = { ...lastState, volume: message.volume };
			}
			await backend.setVolume(message.volume);
			return;
		case 'repeat':
			claimPlaybackOwnership();
			queue.setRepeatMode(message.mode);
			persistQueueSnapshot();
			void backend.setRepeatMode(message.mode).catch((e) => report(e));
			pushQueue();
			return;
		case 'shuffle':
			if (backend.setShuffleMode) {
				// Let the shared daemon perform the single canonical shuffle and broadcast to all windows.
				void backend.setShuffleMode(message.enabled).catch((e) => report(e));
				return;
			}
			if (queue.setShuffle(message.enabled)) {
				claimPlaybackOwnership();
				queueResyncPending = true;
				backend.invalidateQueueWindow();
				backend.syncQueueContext?.([...queue.items], queue.currentIndex, queue.repeatMode);
				persistQueueSnapshot();
				radioController?.invalidatePrefetch();
				if (radioController?.isEnabled()) {
					radioController.warmUp({
						queueItems: queue.items,
						queueIndex: queue.currentIndex,
						repeatMode: queue.repeatMode,
						contextLabel: currentContextMeta?.label,
						currentTrack: queue.current,
					});
				}
			}
			pushQueue();
			return;
		case 'syncState':
			await refreshState();
			return;
		case 'jump': {
			const wasPlaying = !!(lastState && !lastState.paused);
			const previousTrack = lastState?.trackId ? trackFromState(lastState) : queue.current;
			const index = queue.jump(message.index);
			if (index >= 0) {
				claimPlaybackOwnership();
				const track = queue.items[index];
				persistQueueSnapshot();
				if (radioController?.isEnabled() && track) {
					const targetTracks = [...queue.items];
					try {
						await radioController.transitionToTrack({
							track,
							previousTrack,
							context: buildRadioContext(
								currentContextMeta?.label || '当前播放列表',
								currentContextMeta?.kind || 'other',
								targetTracks,
								false,
							),
							wasPlaying,
							startMusic: async () => {
								queue.jump(index);
								emitOptimisticTrack(track, index);
								await backend?.jump(index, targetTracks);
								queueResyncPending = false;
							},
							queueTracks: targetTracks,
							trackIndex: index,
						});
					} catch (e) {
						optimisticTarget = undefined;
						report(e);
					}
					return;
				}
				if (track) {
					emitOptimisticTrack(track, index);
				}
				await backend.jump(index, [...queue.items]);
				queueResyncPending = false;
			}
			return;
		}
		case 'playSongs': {
			const songs = library?.songs ?? [];
			const start = message.trackId ? Math.max(0, songs.findIndex((s) => s.id === message.trackId)) : 0;
			return playContext({ label: message.label, tracks: songs, startIndex: start }, message.shuffled, 'songs');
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
			return playContext({ label: message.name, tracks: songs, startIndex: 0 }, message.shuffled, 'artist');
		}
		case 'playTrack': {
			const tracks = message.tracks.map(preferLibraryTrack);
			const index = tracks.findIndex(
				(t) =>
					t.id === message.trackId ||
					(!!t.catalogId && message.trackId === 'cat:' + t.catalogId),
			);
			const label = (message.label || '').trim();
			const normLabel = label.toLowerCase();
			const allSameAlbum =
				tracks.length > 0 &&
				Boolean(normLabel) &&
				tracks.every((t) => (t.album || '').trim().toLowerCase() === normLabel);
			const matchesLibraryAlbum =
				Boolean(normLabel) &&
				(library?.albums ?? []).some((a) => a.title.trim().toLowerCase() === normLabel);
			const kind: RadioContextInfo['kind'] =
				label.startsWith('搜索') || label.startsWith('Apple Music 搜索')
					? 'search'
					: allSameAlbum || matchesLibraryAlbum
						? 'album'
						: /歌单|播放列表|playlist/i.test(label)
							? 'playlist'
							: 'other';
			return playContext({ label: message.label, tracks, startIndex: Math.max(0, index) }, false, kind);
		}
		case 'playAlbum': {
			if (!source) {
				return;
			}
			const wantFull = message.scope === 'full' && backend.capabilities.supportsCatalogSearch;
			if (wantFull) {
				try {
					const resolved = await resolveFullAlbumTracks(message.albumId, { title: message.title });
					if (resolved && resolved.tracks.length > 0) {
						void panel?.webview.postMessage({
							type: 'fullAlbumTracksResult',
							albumId: message.albumId,
							catalogAlbumId: resolved.catalogAlbumId,
							tracks: resolved.tracks,
						});
						return playContext(
							{ label: message.title, tracks: resolved.tracks, startIndex: 0 },
							message.shuffled,
							'album',
						);
					}
					diagnostics.warn('catalog', `full album not found in catalog for "${message.title}" (${message.albumId}), falling back to library tracks`);
					void panel?.webview.postMessage({
						type: 'toast',
						message: '未在 Apple Music 目录中找到完整专辑，已改为播放资料库中的曲目',
					});
				} catch (e) {
					diagnostics.warn('catalog', `full album playback failed: ${errorMessage(e)}`);
					void panel?.webview.postMessage({
						type: 'toast',
						message: '加载完整专辑失败，已改为播放资料库中的曲目',
					});
				}
			}
			const tracks = await source.tracksOf('album', message.albumId);
			return playContext({ label: message.title, tracks, startIndex: 0 }, message.shuffled, 'album');
		}
		case 'fullAlbumTracks': {
			if (!backend.capabilities.supportsCatalogSearch || !source?.resolveFullAlbum) {
				void panel?.webview.postMessage({
					type: 'fullAlbumTracksResult',
					albumId: message.albumId,
					tracks: [],
					error: '当前播放模式不支持加载完整专辑',
				});
				return;
			}
			try {
				const resolved = await resolveFullAlbumTracks(message.albumId, {
					title: message.title,
					artist: message.artist,
					year: message.year,
				});
				if (!resolved || !resolved.tracks.length) {
					void panel?.webview.postMessage({
						type: 'fullAlbumTracksResult',
						albumId: message.albumId,
						tracks: [],
						error: '未在 Apple Music 目录中找到该专辑的完整曲目',
					});
					return;
				}
				void panel?.webview.postMessage({
					type: 'fullAlbumTracksResult',
					albumId: message.albumId,
					catalogAlbumId: resolved.catalogAlbumId,
					tracks: resolved.tracks,
				});
			} catch (e) {
				diagnostics.warn('catalog', `full album tracks load failed: ${errorMessage(e)}`);
				void panel?.webview.postMessage({
					type: 'fullAlbumTracksResult',
					albumId: message.albumId,
					tracks: [],
					error: errorMessage(e),
				});
			}
			return;
		}
		case 'playPlaylist': {
			if (!source) {
				return;
			}
			const tracks = await source.tracksOf('playlist', message.playlistId);
			return playContext({ label: message.title, tracks, startIndex: 0 }, message.shuffled, 'playlist');
		}
		case 'catalogSearch': {
			const activeSource = source;
			if (!backend.capabilities.supportsCatalogSearch || !activeSource?.searchCatalog) {
				void panel?.webview.postMessage({
					type: 'catalogSearchResult',
					requestId: message.requestId,
					query: message.query,
					error: '当前播放模式不支持全曲库搜索',
				});
				return;
			}
			try {
				const result = await activeSource.searchCatalog!(message.query);
				void panel?.webview.postMessage({
					type: 'catalogSearchResult',
					requestId: message.requestId,
					query: message.query,
					result,
				});
			} catch (e) {
				diagnostics.warn('catalog', `catalog search failed: ${errorMessage(e)}`);
				void panel?.webview.postMessage({
					type: 'catalogSearchResult',
					requestId: message.requestId,
					query: message.query,
					error: errorMessage(e),
				});
			}
			return;
		}
		case 'loadForYou': {
			const activeSource = source;
			if (!backend.capabilities.supportsForYou || !activeSource?.loadForYou) {
				void panel?.webview.postMessage({
					type: 'forYouData',
					error: '当前播放模式不支持为我推荐',
				});
				return;
			}
			if (!message.force && forYouCache && Date.now() - forYouCache.fetchedAt < FOR_YOU_TTL_MS) {
				void panel?.webview.postMessage({ type: 'forYouData', data: forYouCache.data });
				return;
			}
			try {
				const data = await activeSource.loadForYou!(library);
				forYouCache = { data, fetchedAt: Date.now() };
				void panel?.webview.postMessage({ type: 'forYouData', data });
			} catch (e) {
				diagnostics.warn('catalog', `For You load failed: ${errorMessage(e)}`);
				void panel?.webview.postMessage({ type: 'forYouData', error: errorMessage(e) });
			}
			return;
		}
		case 'catalogTracks': {
			if (
				(!backend.capabilities.supportsCatalogSearch && !backend.capabilities.supportsForYou) ||
				!source
			) {
				void panel?.webview.postMessage({
					type: 'catalogTracksResult',
					kind: message.kind,
					id: message.id,
					tracks: [],
				});
				return;
			}
			try {
				if (message.kind === 'album' && message.id.startsWith('lookup:')) {
					if (!backend.capabilities.supportsCatalogSearch || !source.resolveFullAlbum) {
						void panel?.webview.postMessage({
							type: 'catalogTracksResult',
							kind: 'album',
							id: message.id,
							tracks: [],
							error: '当前播放模式不支持加载目录专辑',
						});
						return;
					}
					const resolved = await source.resolveFullAlbum({
						title: message.title || message.id.slice(7),
						artist: message.artist,
						libraryTracks: message.catalogSongId
							? [
									{
										id: `cat:${message.catalogSongId}`,
										catalogId: message.catalogSongId,
										title: message.title || '',
										artist: message.artist || '',
										album: message.title || '',
										durationMs: 0,
									},
								]
							: undefined,
					});
					if (!resolved || !resolved.tracks.length) {
						void panel?.webview.postMessage({
							type: 'catalogTracksResult',
							kind: 'album',
							id: message.id,
							tracks: [],
							error: '未在 Apple Music 目录中找到该专辑',
						});
						return;
					}
					const mapped = resolved.tracks.map((t) => {
						const pref = preferLibraryTrack(t);
						return {
							...pref,
							albumCatalogId: pref.albumCatalogId ?? resolved.catalogAlbumId,
							trackNumber: pref.trackNumber ?? t.trackNumber,
						};
					});
					const lang = currentMetadataLanguage();
					cache?.tracks.set(`cat:album:${message.id}:${lang}`, mapped);
					void panel?.webview.postMessage({
						type: 'catalogTracksResult',
						kind: 'album',
						id: message.id,
						resolvedId: resolved.catalogAlbumId,
						tracks: mapped,
					});
					return;
				}
				const tracks = await fetchCatalogCollectionTracks(message.kind, message.id, message.isLibrary);
				void panel?.webview.postMessage({
					type: 'catalogTracksResult',
					kind: message.kind,
					id: message.id,
					tracks,
				});
			} catch (e) {
				diagnostics.warn('catalog', `catalog tracks failed: ${errorMessage(e)}`);
				void panel?.webview.postMessage({
					type: 'catalogTracksResult',
					kind: message.kind,
					id: message.id,
					tracks: [],
					error: errorMessage(e),
				});
			}
			return;
		}
		case 'playCatalogCollection': {
			if (!backend.capabilities.supportsCatalogSearch && !backend.capabilities.supportsForYou) {
				return;
			}
			try {
				let tracks: Track[];
				if (message.kind === 'album' && message.id.startsWith('lookup:')) {
					const lang = currentMetadataLanguage();
					const cached = cache?.tracks.get(`cat:album:${message.id}:${lang}`);
					if (cached?.length) {
						tracks = cached;
					} else if (backend.capabilities.supportsCatalogSearch && source?.resolveFullAlbum) {
						const resolved = await source.resolveFullAlbum({
							title: message.title || message.id.slice(7),
							artist: message.artist,
						});
						tracks = resolved?.tracks ?? [];
					} else {
						tracks = [];
					}
				} else {
					tracks = await fetchCatalogCollectionTracks(
						message.kind,
						message.id,
						message.isLibrary,
					);
				}
				const mapped = tracks.map(preferLibraryTrack);
				if (mapped.length) {
					return playContext(
						{ label: message.title, tracks: mapped, startIndex: 0 },
						message.shuffled,
						message.kind,
					);
				}
			} catch (e) {
				diagnostics.warn('catalog', `catalog collection playback failed: ${errorMessage(e)}`);
			}
			return;
		}
		case 'catalogArtist': {
			const activeSource = source;
			if (
				(!backend.capabilities.supportsCatalogSearch && !backend.capabilities.supportsForYou) ||
				!activeSource?.catalogArtistDetail
			) {
				void panel?.webview.postMessage({
					type: 'catalogArtistResult',
					id: message.id,
					error: '当前播放模式不支持目录艺人详情',
				});
				return;
			}
			try {
				let detail: CatalogArtistDetail | undefined;
				if (message.id.startsWith('name:')) {
					const lang = currentMetadataLanguage();
					const cacheKey = `${message.id}:${lang}`;
					detail = resolvedCatalogArtistCache.get(cacheKey);
					if (!detail && activeSource.resolveCatalogArtist) {
						detail = await activeSource.resolveCatalogArtist({
							name: message.name || message.id.slice(5),
							catalogSongId: message.catalogSongId,
							songTitle: message.songTitle,
						});
						if (detail) {
							resolvedCatalogArtistCache.set(cacheKey, detail);
						}
					}
					if (!detail) {
						void panel?.webview.postMessage({
							type: 'catalogArtistResult',
							id: message.id,
							error: '未在 Apple Music 目录中找到该艺人',
						});
						return;
					}
				} else {
					detail = await activeSource.catalogArtistDetail!(message.id);
				}
				const mappedDetail: CatalogArtistDetail = {
					...detail,
					topSongs: detail.topSongs.map(preferLibraryTrack),
				};
				void panel?.webview.postMessage({
					type: 'catalogArtistResult',
					id: message.id,
					detail: mappedDetail,
				});
			} catch (e) {
				diagnostics.warn('catalog', `catalog artist detail failed: ${errorMessage(e)}`);
				void panel?.webview.postMessage({
					type: 'catalogArtistResult',
					id: message.id,
					error: errorMessage(e),
				});
			}
			return;
		}
		case 'addToLibrary': {
			const activeSource = source;
			if (!backend.capabilities.supportsLibraryManage || !activeSource?.addToLibrary) {
				void panel?.webview.postMessage({
					type: 'libraryMutated',
					action: 'add',
					kind: message.kind,
					catalogId: message.catalogId,
					ok: false,
					error: '当前播放模式不支持资料库管理',
				});
				return;
			}
			try {
				const res = await activeSource.addToLibrary!(message.kind, message.catalogId);
				if (message.kind === 'song' && message.track) {
					applyOptimisticLibraryAdd(message.track, message.catalogId, res?.libraryId);
				}
				scheduleLibraryRefresh(3500);
				void panel?.webview.postMessage({
					type: 'libraryMutated',
					action: 'add',
					kind: message.kind,
					catalogId: message.catalogId,
					ok: true,
					label: message.label || message.track?.title || '',
				});
			} catch (e) {
				report(e);
				void panel?.webview.postMessage({
					type: 'libraryMutated',
					action: 'add',
					kind: message.kind,
					catalogId: message.catalogId,
					ok: false,
					label: message.label,
					error: errorMessage(e),
				});
			}
			return;
		}
		case 'removeFromLibrary': {
			const activeSource = source;
			if (!backend.capabilities.supportsLibraryManage || !activeSource?.removeFromLibrary) {
				void panel?.webview.postMessage({
					type: 'libraryMutated',
					action: 'remove',
					kind: 'song',
					songId: message.songId,
					catalogId: message.catalogId,
					ok: false,
					error: '当前播放模式不支持资料库管理',
				});
				return;
			}
			let resolvedSongId = message.songId;
			if (message.songId.startsWith('cat:') && library) {
				const catalogId = message.catalogId || message.songId.slice(4);
				const titleNorm = normalizeMatchText(message.title);
				const artistNorm = normalizeMatchText(message.artist);
				const match = library.songs.find((song) => {
					if (catalogId && song.catalogId === catalogId) {
						return true;
					}
					if (!titleNorm || !artistNorm) {
						return false;
					}
					return (
						normalizeMatchText(song.title) === titleNorm &&
						normalizeMatchText(song.artist) === artistNorm
					);
				});
				if (match) {
					resolvedSongId = match.id;
				}
			}
			try {
				await activeSource.removeFromLibrary!(resolvedSongId, {
					title: message.title,
					artist: message.artist,
					catalogId: message.catalogId,
				});
				applyOptimisticLibraryRemove(resolvedSongId, {
					catalogId: message.catalogId,
					title: message.title,
					artist: message.artist,
				});
				void panel?.webview.postMessage({
					type: 'libraryMutated',
					action: 'remove',
					kind: 'song',
					songId: resolvedSongId,
					catalogId: message.catalogId,
					ok: true,
					label: message.title || '',
				});
			} catch (e) {
				report(e);
				void panel?.webview.postMessage({
					type: 'libraryMutated',
					action: 'remove',
					kind: 'song',
					songId: message.songId,
					catalogId: message.catalogId,
					ok: false,
					label: message.title,
					error: errorMessage(e),
				});
			}
			return;
		}
	}
}

function buildHydratePayload() {
	const connected = !!backend?.isConnected;
	const authPayload =
		session.wasAuthorized || (backend && !backend.capabilities.requiresSignIn)
			? {
					authorized: true,
					running: connected,
					restoring: !connected,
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
		? !lastState.paused && !lastState.loading && lastStateAt > 0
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
		radioState: radioController?.getStatus() ?? { enabled: false, phase: 'idle' as const },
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
