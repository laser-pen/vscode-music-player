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
import type { BackendMode, PlaybackBackend, ResolvedBackendId } from './backend';
import { CdpBridge, detectInstalledBrowsers } from './bridge';
import { isMacMusicAppInstalled } from './macos-jxa';
import { MacMusicAppBackend } from './macos-music-backend';
import { MusicKitBackend } from './musickit-backend';
import { WindowsMusicDaemonBackend } from './windows-music-daemon-backend';
import { WindowsMusicDaemonClient } from './windows-music-daemon-client';
import { isWindowsMusicAppInstalled } from './windows-music-client';

export interface MusicRuntime {
	readonly id: ResolvedBackendId;
	readonly backend: PlaybackBackend;
	readonly libraryProvider: LibraryProvider;
	readonly tokens?: TokenManager;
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

	if (resolved === 'macos-app') {
		const watcherScript = path.join(cfg.extensionPath, 'bridge', 'macos-music-watcher.js');
		const helperBinary = path.join(cfg.extensionPath, 'bridge', 'bin', 'macos-music-helper');
		const tokens = new TokenManager(cfg.storefront, cfg.devTokenStore, cfg.secrets);
		const backend = new MacMusicAppBackend(watcherScript, helperBinary, cfg.storefront);
		const libraryProvider = new MacMusicLibraryProvider(
			cfg.storefront,
			cfg.trackCache,
			cfg.macArtworkCache,
			tokens,
			cfg.metadataLanguage,
		);
		return {
			id: 'macos-app',
			backend,
			libraryProvider,
			tokens,
			dispose: () => {
				libraryProvider.dispose();
				backend.dispose();
			},
		};
	}

	const startLang = cfg.metadataLanguage();
	const startQuery = startLang !== 'storefront' ? `?l=${encodeURIComponent(startLang)}` : '';
	const bridge = new CdpBridge(path.join(cfg.extensionPath, 'bridge', 'cdp-bridge.ps1'), {
		port: cfg.debugPort,
		browserPath: cfg.browserPath,
		watchdogScriptPath: path.join(cfg.extensionPath, 'bridge', 'grace-watchdog.js'),
		startUrl: `${cfg.origin}/${cfg.storefront}/library/songs${startQuery}`,
		graceSeconds: cfg.graceSeconds,
	});
	const tokens = new TokenManager(cfg.storefront, cfg.devTokenStore, cfg.secrets);
	const localizer = new MetadataLocalizer({
		tryDeveloperToken: () => tokens.developerToken().catch(() => undefined),
		cache: cfg.metaLocaleCache,
		artistCache: cfg.artistLocaleCache,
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
