import * as path from 'node:path';
import { LibrarySource } from '../api/library';
import { MacMusicLibraryProvider } from '../api/macos-music-library';
import { MetadataLocalizer, type MetadataLocaleCacheEntry } from '../api/metadata-localize';
import type { LibraryProvider } from '../api/provider';
import { TokenManager, type SecretBox } from '../api/tokens';
import type { JsonCache } from '../cache';
import type { Track } from '../core/model';
import { diagnostics } from '../diagnostics';
import { isWsl } from '../shared-paths';
import type { AuthState, BackendMode, PlaybackBackend, ResolvedBackendId } from './backend';
import { CdpBridge, detectInstalledBrowsers } from './bridge';
import { isMacMusicAppInstalled } from './macos-jxa';
import { MacMusicAppBackend } from './macos-music-backend';
import { MusicKitBackend } from './musickit-backend';
import { WindowsMusicDaemonBackend } from './windows-music-daemon-backend';
import { WindowsMusicDaemonClient } from './windows-music-daemon-client';
import { isWindowsMusicAppInstalled } from './windows-music-client';

export interface CloudAuthController {
	/** Opens the Apple Music web login window to capture a `media-user-token`. */
	signIn(): Promise<void>;
	/** Checks whether the login window completed authorization and caches the token when ready. */
	pollAuth(): Promise<AuthState>;
	/** Closes the temporary login browser window once token capture finishes. */
	closeWindow(): Promise<void>;
	/** Clears the cached cloud token and any browser cookies. */
	signOut(): Promise<void>;
	/** Returns true when a cached `media-user-token` is available. */
	isConnected(): Promise<boolean>;
	dispose(): void;
}

export interface MusicRuntime {
	readonly id: ResolvedBackendId;
	readonly backend: PlaybackBackend;
	readonly libraryProvider: LibraryProvider;
	readonly tokens?: TokenManager;
	readonly cloudAuth?: CloudAuthController;
	dispose(): void;
}

export interface RuntimeConfig {
	mode: BackendMode;
	extensionPath: string;
	storefront: string;
	origin: string;
	debugPort: number;
	graceSeconds: number;
	sharedCacheDir: string;
	browserPath?: string;
	metadataLanguage: () => string;
	trackCache: JsonCache<Track[]>;
	macArtworkCache: JsonCache<string | null>;
	metaLocaleCache?: JsonCache<MetadataLocaleCacheEntry>;
	artistLocaleCache?: JsonCache<string>;
	devTokenStore: {
		get<T>(key: string): T | undefined;
		set(key: string, value: unknown): void;
	};
	secrets?: SecretBox;
}

export interface BackendOptionInfo {
	id: ResolvedBackendId;
	label: string;
	detail: string;
	available: boolean;
}

export function resolveBackendId(mode: BackendMode): ResolvedBackendId {
	if (mode === 'macos-app') {
		if (process.platform === 'darwin' && isMacMusicAppInstalled()) {
			return 'macos-app';
		}
		diagnostics.warn(
			'runtime',
			'music.backend is set to macos-app, but Music.app is unavailable on this host; falling back to browser',
		);
		return 'browser';
	}
	if (mode === 'windows-app') {
		if ((process.platform === 'win32' || isWsl()) && isWindowsMusicAppInstalled()) {
			return 'windows-app';
		}
		diagnostics.warn(
			'runtime',
			'music.backend is set to windows-app, but the Apple Music Windows client is unavailable on this host; falling back to browser',
		);
		return 'browser';
	}
	if (mode === 'browser') {
		return 'browser';
	}
	// auto: macOS prefers native Music.app (Option B); Windows/WSL uses browser CDP (Option A).
	if (process.platform === 'darwin' && isMacMusicAppInstalled()) {
		return 'macos-app';
	}
	return 'browser';
}

export function listBackendOptions(customBrowserPath?: string): BackendOptionInfo[] {
	const browsers = detectInstalledBrowsers(customBrowserPath);
	const browserSummary = browsers.length
		? `检测到 ${browsers.map((b) => b.name).join(' / ')}`
		: process.platform === 'linux'
			? '通过 WSL 桥接 Windows Edge'
			: '未检测到 Chrome / Edge / Brave（可在 music.browserPath 指定）';

	const options: BackendOptionInfo[] = [];
	if (process.platform === 'darwin') {
		const hasMacApp = isMacMusicAppInstalled();
		options.push({
			id: 'macos-app',
			label: 'macOS 原生 Music.app（方案 B）',
			detail: hasMacApp
				? '推荐：原生无损 ALAC / Hi-Res 音质、免网页登录、系统媒体键直连'
				: '未检测到 /System/Applications/Music.app',
			available: hasMacApp,
		});
	}
	options.push({
		id: 'browser',
		label: '网页引擎 Browser CDP（方案 A）',
		detail: `跨平台免装音乐 App，后台无窗口播放（${browserSummary}）`,
		available: browsers.length > 0 || process.platform === 'linux',
	});
	if (process.platform === 'win32' || isWsl()) {
		const hasWindowsClient = isWindowsMusicAppInstalled();
		options.push({
			id: 'windows-app',
			label: 'Apple Music Windows 客户端',
			detail: hasWindowsClient
				? '直接调用已安装的 Apple Music 客户端播放，绕开网页地区限制；资料库仍用网页登录'
				: '未检测到 Apple Music Windows 客户端',
			available: hasWindowsClient,
		});
	}
	return options;
}

export function createMusicRuntime(cfg: RuntimeConfig): MusicRuntime {
	const resolved = resolveBackendId(cfg.mode);
	const tokens = new TokenManager(cfg.storefront, cfg.devTokenStore, cfg.secrets);
	const localizer = new MetadataLocalizer({
		tryDeveloperToken: () => tokens.developerToken().catch(() => undefined),
		cache: cfg.metaLocaleCache,
		artistCache: cfg.artistLocaleCache,
	});
	const startLang = cfg.metadataLanguage();
	const startQuery = startLang !== 'storefront' ? `?l=${encodeURIComponent(startLang)}` : '';

	if (resolved === 'macos-app') {
		const watcherScript = path.join(cfg.extensionPath, 'bridge', 'macos-music-watcher.js');
		const helperBinary = path.join(cfg.extensionPath, 'bridge', 'bin', 'macos-music-helper');
		const backend = new MacMusicAppBackend(watcherScript, helperBinary, cfg.storefront);
		let cloudBridge: CdpBridge | undefined;
		let cloudBackend: MusicKitBackend | undefined;
		const ensureCloudAuth = (): { bridge: CdpBridge; auth: MusicKitBackend } => {
			if (!cloudBridge || !cloudBackend) {
				cloudBridge = new CdpBridge(path.join(cfg.extensionPath, 'bridge', 'cdp-bridge.ps1'), {
					port: cfg.debugPort,
					browserPath: cfg.browserPath,
					watchdogScriptPath: path.join(cfg.extensionPath, 'bridge', 'grace-watchdog.js'),
					startUrl: `${cfg.origin}/${cfg.storefront}/library/songs${startQuery}`,
					graceSeconds: 0,
				});
				cloudBackend = new MusicKitBackend(
					cloudBridge,
					cfg.storefront,
					cfg.origin,
					async (force = false) => {
						await tokens.getUserToken(cloudBridge!, force);
					},
				);
			}
			return { bridge: cloudBridge, auth: cloudBackend };
		};
		const refreshCloudUserToken = async (): Promise<string | undefined> => {
			const { bridge } = ensureCloudAuth();
			try {
				if (!bridge.isAttached) {
					await bridge.attach('hidden');
				}
				return await tokens.getUserToken(bridge, true);
			} catch (err) {
				diagnostics.warn(
					'auth',
					`macOS cloud token refresh skipped: ${err instanceof Error ? err.message : String(err)}`,
				);
				return undefined;
			} finally {
				await bridge.close().catch(() => undefined);
			}
		};
		const cloudAuth: CloudAuthController = {
			signIn: async () => {
				const { auth } = ensureCloudAuth();
				await auth.signIn();
			},
			pollAuth: async () => {
				if (!cloudBridge || !cloudBackend) {
					return { authorized: false, running: false };
				}
				const state = await cloudBackend.authState();
				if (state.authorized) {
					try {
						await tokens.getUserToken(cloudBridge, true);
					} catch (err) {
						diagnostics.warn(
							'auth',
							`macOS cloud token read failed: ${err instanceof Error ? err.message : String(err)}`,
						);
						return { ...state, authorized: false };
					}
				}
				return state;
			},
			closeWindow: async () => {
				if (cloudBridge) {
					await cloudBridge.close().catch(() => undefined);
				}
			},
			signOut: async () => {
				if (cloudBackend) {
					await cloudBackend.signOut().catch(() => undefined);
				}
				if (cloudBridge) {
					await cloudBridge.close().catch(() => undefined);
				}
				await tokens.clearUserToken();
			},
			isConnected: () => tokens.hasCachedUserToken(),
			dispose: () => {
				cloudBackend?.dispose();
				cloudBridge?.dispose();
				cloudBackend = undefined;
				cloudBridge = undefined;
			},
		};
		const libraryProvider = new MacMusicLibraryProvider(
			cfg.storefront,
			cfg.trackCache,
			cfg.macArtworkCache,
			tokens,
			cfg.metadataLanguage,
			localizer,
			refreshCloudUserToken,
		);
		return {
			id: 'macos-app',
			backend,
			libraryProvider,
			tokens,
			cloudAuth,
			dispose: () => {
				cloudAuth.dispose();
				libraryProvider.dispose();
				backend.dispose();
			},
		};
	}

	const bridge = new CdpBridge(path.join(cfg.extensionPath, 'bridge', 'cdp-bridge.ps1'), {
		port: cfg.debugPort,
		browserPath: cfg.browserPath,
		watchdogScriptPath: path.join(cfg.extensionPath, 'bridge', 'grace-watchdog.js'),
		startUrl: `${cfg.origin}/${cfg.storefront}/library/songs${startQuery}`,
		graceSeconds: cfg.graceSeconds,
	});
	if (resolved === 'windows-app') {
		const authBackend = new MusicKitBackend(bridge, cfg.storefront, cfg.origin, async (force = false) => {
			await tokens.getUserToken(bridge, force);
		});
		const userToken = async (force = false): Promise<string> => {
			if (!force && (await tokens.hasCachedUserToken())) {
				return tokens.getUserToken(bridge, false);
			}
			try {
				return await tokens.getUserToken(bridge, force);
			} catch (err) {
				if (!bridge.isAttached) {
					await bridge.attach('hidden').catch(() => undefined);
				}
				return tokens.getUserToken(bridge, true);
			}
		};
		const libraryProvider = new LibrarySource(
			tokens,
			userToken,
			cfg.trackCache,
			cfg.metadataLanguage,
			localizer,
		);
		const bridgeScriptPath = path.join(cfg.extensionPath, 'bridge', 'windows-music-bridge.ps1');
		const daemonClient = new WindowsMusicDaemonClient({
			daemonScriptPath: path.join(cfg.extensionPath, 'out', 'play', 'windows-music-daemon.js'),
			bridgeScriptPath,
			sharedCacheDir: cfg.sharedCacheDir,
			storefront: cfg.storefront,
		});
		const backend = new WindowsMusicDaemonBackend({
			storefront: cfg.storefront,
			daemonClient,
			tokens,
			webBridge: bridge,
			authDelegate: authBackend,
			resolveCatalogIds: (ids) => libraryProvider.catalogIdsOf(ids),
			resolveArtwork: (title, artist) => libraryProvider.artworkForTrack(title, artist),
		});
		return {
			id: 'windows-app',
			backend,
			libraryProvider,
			tokens,
			dispose: () => {
				backend.dispose();
			},
		};
	}
	const backend = new MusicKitBackend(bridge, cfg.storefront, cfg.origin, async (force = false) => {
		await tokens.getUserToken(bridge, force);
	});
	const libraryProvider = new LibrarySource(
		tokens,
		(forceRefresh) => tokens.getUserToken(bridge, !!forceRefresh),
		cfg.trackCache,
		cfg.metadataLanguage,
		localizer,
	);
	return {
		id: 'browser',
		backend,
		libraryProvider,
		tokens,
		dispose: () => {
			backend.dispose();
		},
	};
}
