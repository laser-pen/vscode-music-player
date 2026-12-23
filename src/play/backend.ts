import type { NowPlaying, RepeatMode, Track } from '../core/model';

export type BackendMode = 'auto' | 'browser' | 'macos-app' | 'windows-app';
export type ResolvedBackendId = 'browser' | 'macos-app' | 'windows-app';

export interface AuthState {
	authorized: boolean;
	running: boolean;
	/** True while silently restoring a previously authorized session in headless mode. */
	restoring?: boolean;
	storefront?: string;
	avatarUrl?: string;
}

export interface BackendCapabilities {
	id: ResolvedBackendId;
	label: string;
	/** Display value shown in the Settings "engine" row without changing frontend UI. */
	engineLabel: string;
	requiresSignIn: boolean;
	supportsLossless: boolean;
	supportsLibraryManage: boolean;
	supportsCatalogSearch: boolean;
	supportsForYou: boolean;
}

export interface StatePushMeta {
	/**
	 * Numeric playback state compatible with MusicKit.PlaybackStates:
	 * 1=loading, 2=playing, 3=paused, 5=ended, 6=seeking, 8=waiting, 9=stalled, 10=completed.
	 */
	stateCode?: number;
	authorized?: boolean;
}

export interface PlaybackSnapshot {
	state: NowPlaying | undefined;
	stateCode?: number;
}

export interface SharedQueueState {
	tracks: Track[];
	original?: Track[];
	index: number;
	repeat: RepeatMode;
	shuffled: boolean;
	origin?: 'extension' | 'client';
	version?: number;
}

/**
 * Unified playback backend interface. Both the cross-platform browser CDP engine
 * (MusicKit Web) and the native macOS Music.app engine implement this contract,
 * keeping `extension.ts` and the webview frontend completely backend-agnostic.
 */
export interface PlaybackBackend {
	readonly capabilities: BackendCapabilities;
	readonly isConnected: boolean;

	authState(): Promise<AuthState>;
	attachHidden(): Promise<AuthState>;
	signIn(): Promise<void>;
	signOut(): Promise<void>;
	hideWindow(): Promise<void>;
	dispose(): void;

	/** Optional hook to warm cached credentials (e.g. browser media-user-token). */
	warmCredentials?(force?: boolean): Promise<void>;

	onStatePush(handler: (state: NowPlaying | undefined, meta?: StatePushMeta) => void): () => void;
	snapshot(): Promise<PlaybackSnapshot>;
	state(): Promise<NowPlaying | undefined>;

	setQueue(
		tracks: Track[],
		startAt?: number,
		meta?: { shuffled?: boolean; original?: Track[]; repeat?: RepeatMode },
	): Promise<void>;
	/** Optional live shuffle toggle for the authoritative shared queue. */
	setShuffleMode?(enabled: boolean): Promise<void>;
	jump(index: number, tracks?: Track[]): Promise<void>;
	play(): Promise<void>;
	pause(): Promise<void>;
	/** Optional direct transport skip used when the extension PlayQueue is empty. */
	next?(): Promise<void>;
	/** Optional direct transport skip-back used when the extension PlayQueue is empty. */
	previous?(): Promise<void>;
	seek(positionMs: number): Promise<void>;
	setVolume(volume: number): Promise<void>;
	setRepeatMode(mode: RepeatMode): Promise<void>;
	invalidateQueueWindow(): void;
	/** Optional hook to keep backend aware of restored or live-shuffled PlayQueue state. */
	syncQueueContext?(tracks: Track[], currentIndex: number, repeat: RepeatMode): void;
	/** Optional subscription for live queue updates (e.g. Apple Music Windows). */
	onQueueSync?(
		handler: (tracks: Track[], currentIndex: number, meta?: Partial<SharedQueueState>) => void,
	): () => void;
	/** Optional request to refresh the client-owned queue from the native player. */
	syncClientQueue?(): Promise<void>;
}
