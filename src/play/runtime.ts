import * as path from 'node:path';
import { LibrarySource } from '../api/library';
import { MacMusicLibraryProvider } from '../api/macos-music-library';
import type { LibraryProvider } from '../api/provider';
import { TokenManager, type SecretBox } from '../api/tokens';
import type { JsonCache } from '../cache';
import type { Track } from '../core/model';
import { diagnostics } from '../diagnostics';
import type { BackendMode, PlaybackBackend, ResolvedBackendId } from './backend';
import { CdpBridge, detectInstalledBrowsers } from './bridge';
import { isMacMusicAppInstalled } from './macos-jxa';
import { MacMusicAppBackend } from './macos-music-backend';
import { MusicKitBackend } from './musickit-backend';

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
	browserPath?: string;
	metadataLanguage: () => string;
	trackCache: JsonCache<Track[]>;
	macArtworkCache: JsonCache<string | null>;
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
	return options;
}

export function createMusicRuntime(cfg: RuntimeConfig): MusicRuntime {
	const resolved = resolveBackendId(cfg.mode);

	if (resolved === 'macos-app') {
		const watcherScript = path.join(cfg.extensionPath, 'bridge', 'macos-music-watcher.js');
		const helperBinary = path.join(cfg.extensionPath, 'bridge', 'bin', 'macos-music-helper');
		const backend = new MacMusicAppBackend(watcherScript, helperBinary);
		const libraryProvider = new MacMusicLibraryProvider(
			cfg.storefront,
			cfg.trackCache,
			cfg.macArtworkCache,
		);
		return {
			id: 'macos-app',
			backend,
			libraryProvider,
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
	const backend = new MusicKitBackend(bridge, cfg.storefront, cfg.origin, async (force = false) => {
		await tokens.getUserToken(bridge, force);
	});
	const libraryProvider = new LibrarySource(
		tokens,
		(forceRefresh) => tokens.getUserToken(bridge, !!forceRefresh),
		cfg.trackCache,
		cfg.metadataLanguage,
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
