import { execFile, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AudioQualityInfo, NowPlaying, RepeatMode, Track } from '../core/model';
import { diagnostics } from '../diagnostics';
import type {
	AuthState,
	BackendCapabilities,
	PlaybackBackend,
	PlaybackSnapshot,
	StatePushMeta,
} from './backend';
import {
	ensureMacMusicAppRunning,
	isMacMusicAppInstalled,
	MacAutomationPermissionError,
	runJxaJson,
} from './macos-jxa';
import { MacNativeBridge } from './macos-native-bridge';

interface RawMacState {
	running: boolean;
	playerState: 'playing' | 'paused' | 'stopped' | 'fast forwarding' | 'rewinding';
	position: number;
	volume: number;
	prefs?: {
		losslessEnabled: boolean;
		streamQuality: number;
		deviceSampleRate?: number;
	};
	track?: {
		id: string;
		name: string;
		artist: string;
		album: string;
		duration: number;
		sampleRate: number;
		bitRate: number;
		kind: string;
	};
}

const JXA_READ_STATE = `
const app = Application("Music");
if (!app.running()) {
	return JSON.stringify({ running: false, playerState: "stopped", position: 0, volume: 100 });
}
const ps = String(app.playerState() || "stopped");
let pos = 0;
try { pos = Number(app.playerPosition() || 0); } catch (e) {}
let vol = 100;
try { vol = Number(app.soundVolume()); } catch (e) {}
let track = undefined;
if (ps !== "stopped") {
	try {
		const t = app.currentTrack;
		const id = String(t.persistentID() || "");
		if (id) {
			track = {
				id: id,
				name: String(t.name() || ""),
				artist: String(t.artist() || ""),
				album: String(t.album() || ""),
				duration: Number(t.duration() || 0),
				sampleRate: Number(t.sampleRate() || 44100),
				bitRate: Number(t.bitRate() || 256),
				kind: String(t.kind() || "")
			};
		}
	} catch (e) {}
}
return JSON.stringify({ running: true, playerState: ps, position: pos, volume: vol, track: track });
`;

const JXA_PLAY_TRACK = `
const targetId = argv[0] || "";
const fallbackTitle = argv[1] || "";
const fallbackArtist = argv[2] || "";
const nativeTitle = argv[3] || "";
const nativeArtist = argv[4] || "";
const app = Application("Music");
const lib = app.libraryPlaylists[0];
let track = null;
function findByIdIn(playlist) {
	try {
		const matches = playlist.tracks.whose({ persistentID: targetId })();
		if (matches && matches.length > 0) {
			return matches[0];
		}
	} catch (e) {}
	return null;
}
function findByNameIn(playlist, name, artist) {
	if (!name) { return null; }
	try {
		const matches = artist
			? playlist.tracks.whose({ name: name, artist: artist })()
			: playlist.tracks.whose({ name: name })();
		if (matches && matches.length > 0) {
			return matches[0];
		}
	} catch (e) {}
	return null;
}
if (targetId && !targetId.startsWith("cat:")) {
	track = findByIdIn(lib);
	if (!track) {
		try {
			const pls = app.playlists();
			for (let i = 0; i < pls.length; i++) {
				const cls = String(pls[i].class() || "");
				if (cls !== "subscriptionPlaylist" && cls !== "userPlaylist") { continue; }
				track = findByIdIn(pls[i]);
				if (track) { break; }
			}
		} catch (e) {}
	}
}
const titlePairs = [];
if (nativeTitle) { titlePairs.push([nativeTitle, nativeArtist || fallbackArtist]); }
if (fallbackTitle && fallbackTitle !== nativeTitle) { titlePairs.push([fallbackTitle, fallbackArtist]); }
if (!track && titlePairs.length > 0) {
	for (let p = 0; p < titlePairs.length && !track; p++) {
		track = findByNameIn(lib, titlePairs[p][0], titlePairs[p][1]);
	}
	if (!track) {
		try {
			const pls = app.playlists();
			for (let i = 0; i < pls.length && !track; i++) {
				const cls = String(pls[i].class() || "");
				if (cls !== "subscriptionPlaylist" && cls !== "userPlaylist") { continue; }
				for (let p = 0; p < titlePairs.length && !track; p++) {
					track = findByNameIn(pls[i], titlePairs[p][0], titlePairs[p][1]);
				}
			}
		} catch (e) {}
	}
}
if (!track) {
	return JSON.stringify({ ok: false, error: "track-not-found" });
}
app.play(track, { once: true });
return JSON.stringify({ ok: true, id: String(track.persistentID()) });
`;

const JXA_OPEN_CATALOG_SONG = `
const url = argv[0] || "";
const app = Application("Music");
let beforeId = "";
try {
	if (String(app.playerState() || "") !== "stopped") {
		beforeId = String(app.currentTrack.persistentID() || "");
	}
} catch (e) {}
try {
	app.openLocation(url);
} catch (e) {
	return JSON.stringify({ ok: false, error: String(e) });
}
let switched = false;
let ps = "";
let afterId = beforeId;
for (let attempt = 0; attempt < 8; attempt++) {
	try { delay(0.25); } catch (e) {}
	try { ps = String(app.playerState() || ""); } catch (e) { ps = ""; }
	try {
		afterId = ps !== "stopped" ? String(app.currentTrack.persistentID() || "") : "";
	} catch (e) { afterId = ""; }
	if (afterId && afterId !== beforeId) {
		switched = true;
		break;
	}
}
if (switched && ps !== "playing") {
	try { app.play(); } catch (e) {}
}
return JSON.stringify({ ok: switched, openedPageOnly: !switched, playerState: ps, id: afterId });
`;

const JXA_CHECK_AUTH = `
const app = Application("Music");
if (!app.running()) {
	return JSON.stringify({ running: false, authorized: true });
}
const count = app.libraryPlaylists.length;
return JSON.stringify({ running: true, authorized: count > 0 });
`;

interface MacMusicAudioPrefs {
	losslessEnabled: boolean;
	/** 10 = High Quality AAC, 20 = Lossless (24-bit/48 kHz), 30 = Hi-Res Lossless (24-bit/192 kHz). */
	streamQuality: number;
	readAt: number;
}

let cachedMacAvatar: { loaded: boolean; dataUrl?: string } = { loaded: false };
let cachedAudioPrefs: MacMusicAudioPrefs | undefined;

function execFileQuiet(file: string, args: string[], timeoutMs = 4000): Promise<string> {
	return new Promise((resolve) => {
		execFile(file, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
			resolve(err ? '' : (stdout ?? ''));
		});
	});
}

/**
 * Reads the current macOS account avatar (`dscl . -read /Users/$USER JPEGPhoto`),
 * scales it to 128px JPEG via macOS `sips`, and returns a compact `data:` URI.
 */
async function loadMacUserAvatar(): Promise<string | undefined> {
	if (cachedMacAvatar.loaded) {
		return cachedMacAvatar.dataUrl;
	}
	cachedMacAvatar.loaded = true;
	if (process.platform !== 'darwin') {
		return undefined;
	}
	try {
		const user = os.userInfo().username;
		const out = await execFileQuiet('dscl', ['.', '-read', `/Users/${user}`, 'JPEGPhoto'], 4000);
		const lines = out.split('\n').slice(1);
		const hex = lines.join('').replace(/[^0-9a-fA-F]/g, '');
		if (hex.length < 64) {
			return undefined;
		}
		const rawJpg = Buffer.from(hex, 'hex');
		const tmpIn = path.join(os.tmpdir(), `mp-avatar-in-${process.pid}.jpg`);
		const tmpOut = path.join(os.tmpdir(), `mp-avatar-out-${process.pid}.jpg`);
		try {
			fs.writeFileSync(tmpIn, rawJpg);
			await execFileQuiet('sips', ['-Z', '128', '-s', 'format', 'jpeg', '-s', 'formatOptions', '80', tmpIn, '--out', tmpOut], 4000);
			const finalBuf = fs.existsSync(tmpOut) ? fs.readFileSync(tmpOut) : rawJpg;
			cachedMacAvatar.dataUrl = `data:image/jpeg;base64,${finalBuf.toString('base64')}`;
		} finally {
			fs.rmSync(tmpIn, { force: true });
			fs.rmSync(tmpOut, { force: true });
		}
		return cachedMacAvatar.dataUrl;
	} catch {
		return undefined;
	}
}

/**
 * Reads macOS Music.app's real streaming quality preferences (`defaults read com.apple.Music`).
 * AppleScript's `track.kind` / `track.bitRate` always reports the static catalog stub
 * (`Apple Music AAC`, `256`, `44100`) even when Music.app is streaming ALAC Lossless.
 */
async function readMacMusicAudioPrefs(): Promise<MacMusicAudioPrefs> {
	const now = Date.now();
	if (cachedAudioPrefs && now - cachedAudioPrefs.readAt < 30_000) {
		return cachedAudioPrefs;
	}
	const [losslessRaw, qualityRaw] = await Promise.all([
		execFileQuiet('defaults', ['read', 'com.apple.Music', 'losslessEnabled'], 2000),
		execFileQuiet('defaults', ['read', 'com.apple.Music', 'preferredStreamPlaybackAudioQuality'], 2000),
	]);
	const losslessEnabled = losslessRaw.trim() === '1' || losslessRaw.trim().toLowerCase() === 'true';
	const streamQuality = Number(qualityRaw.trim()) || 10;
	cachedAudioPrefs = { losslessEnabled, streamQuality, readAt: now };
	return cachedAudioPrefs;
}

function parseAudioQuality(
	raw: NonNullable<RawMacState['track']>,
	prefs?: MacMusicAudioPrefs,
): AudioQualityInfo {
	const kind = raw.kind || '';
	const rawSampleRate = Number.isFinite(raw.sampleRate) && raw.sampleRate > 0 ? raw.sampleRate : 44100;
	const bitRate = Number.isFinite(raw.bitRate) && raw.bitRate > 0 ? raw.bitRate : 256;

	// Apple Music cloud tracks report static "Apple Music AAC" / 256kbps metadata via
	// AppleScript even when Music.app is actively streaming Lossless / Hi-Res ALAC.
	const isAppleMusicStream = /apple music/i.test(kind);
	const streamingHiRes = isAppleMusicStream && !!prefs?.losslessEnabled && prefs.streamQuality >= 30;
	const streamingLossless = isAppleMusicStream && !!prefs?.losslessEnabled && prefs.streamQuality >= 20;

	const isLocalLossless = /alac|lossless|无损|aiff|wav|flac/i.test(kind) || bitRate >= 700;
	const isLossless = isLocalLossless || streamingLossless;

	const codec = isLossless
		? /flac/i.test(kind)
			? 'FLAC'
			: /wav/i.test(kind)
				? 'WAV'
				: /aiff/i.test(kind)
					? 'AIFF'
					: 'ALAC'
		: /mp3|mpeg/i.test(kind)
			? 'MP3'
			: 'AAC';

	const sampleRateHz = streamingHiRes
		? Math.max(rawSampleRate, 96000)
		: streamingLossless
			? Math.max(rawSampleRate, 48000)
			: rawSampleRate;

	const bitDepth = isLossless
		? streamingHiRes || streamingLossless || sampleRateHz >= 88200
			? 24
			: 16
		: undefined;

	const streamTier: 'hi-res-lossless' | 'lossless' | 'lossy' = isLossless
		? streamingHiRes || (sampleRateHz >= 88200 && (bitDepth ?? 16) >= 24)
			? 'hi-res-lossless'
			: 'lossless'
		: 'lossy';

	return {
		codec,
		bitrateKbps: isLossless ? undefined : bitRate,
		sampleRateHz,
		bitDepth,
		streamTier,
		webCapped: false,
	};
}

/**
 * Native macOS Apple Music.app backend.
 * - Uses JXA (`osascript -l JavaScript`) for fast playback control & state snapshots
 * - Uses `bridge/macos-music-watcher.js` (`NSDistributedNotificationCenter` for
 *   `com.apple.Music.playerInfo`) for <20ms real-time event push
 * - Plays tracks via `app.play(track, { once: true })` so the extension's own
 *   `PlayQueue` stays the single source of truth for shuffle/repeat/Up Next.
 */
export class MacMusicAppBackend implements PlaybackBackend {
	readonly capabilities: BackendCapabilities = {
		id: 'macos-app',
		label: 'macOS 原生 Music.app（无损音质 / 免网页登录）',
		engineLabel: 'macOS 原生 Music.app',
		requiresSignIn: false,
		supportsLossless: true,
		supportsLibraryManage: true,
		supportsCatalogSearch: true,
		supportsForYou: true,
	};

	private watcher: ChildProcess | undefined;
	private watcherBuf = '';
	private readonly nativeBridge: MacNativeBridge | undefined;
	private unsubNativeInfo: (() => void) | undefined;
	private connected = false;
	private disposed = false;
	private navSeq = 0;
	private repeatMode: RepeatMode = 'off';
	private queueTracks: Track[] = [];
	private currentIndex = -1;
	private activeTrackId: string | undefined;
	private activeTrackTitle: string | undefined;
	private previousTrackId: string | undefined;
	private lastCommandAt = 0;
	private completionInFlightUntil = 0;
	private wasPlayingManagedTrack = false;
	private userPaused = false;
	private lastKnownPlayingPosMs = 0;
	private lastKnownDurationMs = 0;
	private lastPlayingTimestamp = 0;
	private navInFlight = false;
	private activeCatalogAlbumId: string | undefined;
	private promptedAccessibility = false;
	private readonly pushHandlers = new Set<(state: NowPlaying | undefined, meta?: StatePushMeta) => void>();

	constructor(
		private readonly watcherScriptPath: string,
		helperBinaryPath?: string,
		private readonly storefront = 'us',
	) {
		if (helperBinaryPath) {
			const bridge = new MacNativeBridge(helperBinaryPath);
			if (bridge.isAvailable) {
				this.nativeBridge = bridge;
				this.unsubNativeInfo = bridge.onPlayerInfo((info) => {
					void this.handlePlayerInfoEvent(info);
				});
			}
		}
	}

	get isConnected(): boolean {
		return this.connected;
	}

	onStatePush(handler: (state: NowPlaying | undefined, meta?: StatePushMeta) => void): () => void {
		this.pushHandlers.add(handler);
		return () => this.pushHandlers.delete(handler);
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

	private startWatcher(): void {
		if (this.disposed) {
			return;
		}
		if (this.nativeBridge) {
			void this.nativeBridge.ensureStarted().catch(() => undefined);
			return;
		}
		if (this.watcher || !fs.existsSync(this.watcherScriptPath)) {
			return;
		}
		try {
			const child = spawn('osascript', ['-l', 'JavaScript', this.watcherScriptPath], {
				stdio: ['ignore', 'pipe', 'pipe'],
			});
			this.watcher = child;
			child.stdout?.on('data', (chunk: Buffer) => {
				this.watcherBuf += chunk.toString('utf8');
				let idx: number;
				while ((idx = this.watcherBuf.indexOf('\n')) >= 0) {
					const line = this.watcherBuf.slice(0, idx).trim();
					this.watcherBuf = this.watcherBuf.slice(idx + 1);
					if (!line) {
						continue;
					}
					let msg: { event?: string; info?: Record<string, unknown> };
					try {
						msg = JSON.parse(line);
					} catch {
						continue;
					}
					if (msg.event === 'playerInfo') {
						void this.handlePlayerInfoEvent(msg.info ?? {});
					}
				}
			});
			child.on('exit', () => {
				if (this.watcher === child) {
					this.watcher = undefined;
				}
			});
			child.on('error', () => {
				if (this.watcher === child) {
					this.watcher = undefined;
				}
			});
		} catch {
			// Fallback polling watchdog still keeps state in sync.
		}
	}

	private isNearActiveTrackEnd(): boolean {
		if (!this.wasPlayingManagedTrack || this.userPaused) {
			return false;
		}
		if (this.lastKnownDurationMs <= 0) {
			return false;
		}
		const elapsed = this.lastPlayingTimestamp > 0 ? Math.max(0, Date.now() - this.lastPlayingTimestamp) : 0;
		const estPos = this.lastKnownPlayingPosMs + elapsed;
		return estPos >= this.lastKnownDurationMs - 7000 || this.lastKnownPlayingPosMs >= this.lastKnownDurationMs - 7000;
	}

	private async handlePlayerInfoEvent(info: Record<string, unknown>): Promise<void> {
		if (this.disposed || this.navInFlight) {
			return;
		}
		const now = Date.now();
		if (now < this.completionInFlightUntil) {
			return;
		}
		const rawState = String(info['Player State'] ?? '').toLowerCase();
		const infoName = typeof info['Name'] === 'string' ? info['Name'] : '';

		// Ignore stale transition notifications from the track we just left.
		if (now - this.lastCommandAt < 1800 && this.activeTrackTitle && infoName && infoName !== this.activeTrackTitle) {
			return;
		}

		if (rawState === 'stopped' && this.wasPlayingManagedTrack && !this.userPaused) {
			await this.handleNaturalCompletion();
			return;
		}

		// macOS Music.app often ignores `play ... once true` and auto-advances into its own
		// library/shuffle playlist! Detect an unexpected track change right at track end and
		// immediately steer playback back onto our extension's PlayQueue.
		if (
			rawState === 'playing' &&
			this.wasPlayingManagedTrack &&
			!this.userPaused &&
			this.activeTrackTitle &&
			infoName &&
			infoName !== this.activeTrackTitle &&
			this.isNearActiveTrackEnd()
		) {
			const snap = await this.snapshot();
			if (snap.stateCode === 10 || snap.stateCode === 1) {
				this.emitPush(snap.state, { stateCode: snap.stateCode, authorized: true });
			} else if (snap.state) {
				this.emitPush(snap.state, { stateCode: snap.stateCode, authorized: true });
			}
			return;
		}

		const snap = await this.snapshot();
		this.emitPush(snap.state, { stateCode: snap.stateCode, authorized: true });
	}

	private async handleNaturalCompletion(strayTrackId?: string): Promise<void> {
		const now = Date.now();
		if (now < this.completionInFlightUntil) {
			return;
		}
		const nearEnd = this.isNearActiveTrackEnd() || (this.lastKnownDurationMs <= 0 && !strayTrackId);
		this.wasPlayingManagedTrack = false;

		if (!nearEnd) {
			this.emitPush(undefined, { stateCode: 3, authorized: true });
			return;
		}

		this.completionInFlightUntil = now + 2200;

		if (this.repeatMode === 'one' && this.currentIndex >= 0 && this.queueTracks[this.currentIndex]) {
			await this.playTrackAt(this.currentIndex);
			return;
		}

		const hasMore =
			this.queueTracks.length > 0 &&
			(this.currentIndex + 1 < this.queueTracks.length || this.repeatMode === 'all');

		if (hasMore) {
			// Emit MusicKit-compatible PlaybackStates.completed (10) so extension.ts advances PlayQueue.
			this.emitPush(undefined, { stateCode: 10, authorized: true });
			return;
		}

		// Reached the end of PlayQueue with repeat=off: stop Music.app from wandering into random library tracks.
		if (strayTrackId) {
			await this.pause().catch(() => undefined);
		}
		this.emitPush(undefined, { stateCode: 3, authorized: true });
	}

	dispose(): void {
		this.disposed = true;
		this.connected = false;
		this.pushHandlers.clear();
		this.unsubNativeInfo?.();
		this.unsubNativeInfo = undefined;
		this.nativeBridge?.dispose();
		if (this.watcher) {
			try {
				this.watcher.kill();
			} catch {
				// ignore
			}
			this.watcher = undefined;
		}
	}

	async authState(): Promise<AuthState> {
		if (!isMacMusicAppInstalled()) {
			this.connected = false;
			return { authorized: false, running: false };
		}
		try {
			const [res, avatarUrl] = await Promise.all([
				this.nativeBridge
					? this.nativeBridge.call<{ running: boolean; authorized: boolean }>('checkAuth', {}, 8_000)
					: runJxaJson<{ running: boolean; authorized: boolean }>(JXA_CHECK_AUTH, [], 8_000),
				loadMacUserAvatar(),
			]);
			this.connected = res.running && res.authorized;
			if (this.connected) {
				this.startWatcher();
			}
			return {
				authorized: res.authorized,
				running: res.running,
				avatarUrl,
			};
		} catch (err) {
			if (err instanceof MacAutomationPermissionError) {
				diagnostics.error('macos-music', err.message);
			}
			this.connected = false;
			return { authorized: false, running: false };
		}
	}

	async attachHidden(): Promise<AuthState> {
		if (!isMacMusicAppInstalled()) {
			throw new Error('当前系统未找到 macOS 原生「音乐 (Music.app)」，请在设置中切换到网页引擎 (browser)。');
		}
		await ensureMacMusicAppRunning();
		this.startWatcher();
		const auth = await this.authState();
		if (!auth.authorized) {
			throw new MacAutomationPermissionError();
		}
		this.connected = true;
		return { authorized: true, running: true, avatarUrl: auth.avatarUrl };
	}

	async signIn(): Promise<void> {
		await this.attachHidden();
	}

	async signOut(): Promise<void> {
		this.wasPlayingManagedTrack = false;
		this.navInFlight = false;
		this.activeTrackId = undefined;
		this.activeCatalogAlbumId = undefined;
		this.connected = false;
	}

	async hideWindow(): Promise<void> {
		// Nothing to hide; Music.app was launched with `-g -j` (hidden).
	}

	invalidateQueueWindow(): void {
		// Managed per-track; no remote queue window to invalidate.
	}

	syncQueueContext(tracks: Track[], currentIndex: number, repeat: RepeatMode): void {
		this.queueTracks = [...tracks];
		this.currentIndex = currentIndex;
		this.repeatMode = repeat;
		const cur = currentIndex >= 0 ? tracks[currentIndex] : undefined;
		if (cur && !this.activeTrackId) {
			this.activeTrackId = cur.id;
			this.activeTrackTitle = cur.title;
		}
	}

	private async playTrackAt(index: number): Promise<void> {
		const track = this.queueTracks[index];
		if (!track) {
			return;
		}
		const seq = ++this.navSeq;
		const prevIndex = this.currentIndex;
		const prevCatalogAlbumId = this.activeCatalogAlbumId;
		this.navInFlight = true;
		this.wasPlayingManagedTrack = false;
		this.lastKnownPlayingPosMs = 0;
		this.lastKnownDurationMs = track.durationMs;
		this.lastPlayingTimestamp = 0;
		this.previousTrackId = this.activeTrackId;
		this.currentIndex = index;
		this.activeTrackId = track.id;
		this.activeTrackTitle = track.nativeTitle || track.title;
		this.lastCommandAt = Date.now();
		this.completionInFlightUntil = 0;
		this.userPaused = false;

		try {
			await ensureMacMusicAppRunning();
			this.startWatcher();
			this.connected = true;

			const res = this.nativeBridge
				? await this.nativeBridge.call<{ ok: boolean; id?: string; error?: string }>(
						'playTrack',
						{
							trackId: track.id,
							title: track.title,
							artist: track.artist,
							nativeTitle: track.nativeTitle || '',
							nativeArtist: track.nativeArtist || '',
						},
						12_000,
					)
				: await runJxaJson<{ ok: boolean; id?: string; error?: string }>(
						JXA_PLAY_TRACK,
						[
							track.id,
							track.title,
							track.artist,
							track.nativeTitle || '',
							track.nativeArtist || '',
						],
						12_000,
					);
			if (seq !== this.navSeq) {
				return;
			}
			let openedInCatalog = false;
			let catalogOpenedId: string | undefined;
			let catalogOpenedName: string | undefined;
			if (!res?.ok) {
				if (!track.catalogId) {
					diagnostics.error(
						'macos-music',
						`playTrack failed (not in library/playlists, no catalogId): title="${track.title}" id=${track.id}`,
					);
					throw new Error(`未在 macOS「音乐」资料库中找到曲目：${track.title}`);
				}

				// Fast-path: advancing to the immediate next track on the same active catalog album
				// uses Music.app's native Up Next queue via AppleScript `next track` (~150ms, zero UI focus change).
				const normTitle = (s: string | undefined) =>
					(s ?? '')
						.replace(/\s*[\(\[](?:feat\.?|ft\.?|featuring|with)\s+[^\)\]]+[\)\]]/gi, '')
						.trim()
						.toLowerCase()
						.replace(/\s+/g, ' ')
						.normalize('NFKC');
				const targetNorms = [normTitle(track.nativeTitle), normTitle(track.title)].filter(Boolean);
				if (
					this.nativeBridge &&
					prevIndex >= 0 &&
					index === prevIndex + 1 &&
					track.albumCatalogId &&
					prevCatalogAlbumId === track.albumCatalogId
				) {
					try {
						await this.nativeBridge.call<boolean>('nextTrack', {}, 4_000);
						for (let attempt = 0; attempt < 5; attempt++) {
							await new Promise((r) => setTimeout(r, 110));
							if (seq !== this.navSeq) {
								return;
							}
							const raw = await this.nativeBridge.call<RawMacState>('state', {}, 3_000).catch(() => undefined);
							const curName = normTitle(raw?.track?.name);
							if (
								raw?.playerState === 'playing' &&
								curName &&
								targetNorms.some((t) => curName === t || (t.length >= 2 && (curName.includes(t) || t.includes(curName))))
							) {
								openedInCatalog = true;
								catalogOpenedId = raw.track?.id || undefined;
								catalogOpenedName = raw.track?.name || undefined;
								diagnostics.info(
									'macos-music',
									`fast same-album nextTrack OK: title="${track.title}" musicTrack="${catalogOpenedName || ''}"`,
								);
								break;
							}
						}
					} catch {
						// Fall back to catalog URL playback cleanly.
					}
				}

				if (!openedInCatalog) {
					const url = track.albumCatalogId
						? `music://music.apple.com/${this.storefront}/album/${track.albumCatalogId}?i=${track.catalogId}`
						: `music://music.apple.com/${this.storefront}/song/${track.catalogId}`;
					diagnostics.info(
						'macos-music',
						`track not in local Music.app library, opening catalog URL: title="${track.title}" catalogId=${track.catalogId} url=${url}`,
					);
					const opened = this.nativeBridge
						? await this.nativeBridge
								.call<{
									ok?: boolean;
									openedPageOnly?: boolean;
									needsAccessibility?: boolean;
									axTrusted?: boolean;
									superseded?: boolean;
									id?: string;
									name?: string;
									method?: string;
									diag?: string;
									error?: string;
								}>(
									'playCatalogTrack',
									{
										url,
										title: track.title,
										nativeTitle: track.nativeTitle || '',
										artist: track.artist,
										nativeArtist: track.nativeArtist || '',
										album: track.album || '',
										trackNumber: track.trackNumber || 0,
										promptAccessibility: !this.promptedAccessibility,
									},
									18_000,
								)
								.catch((err) => {
									diagnostics.warn(
										'macos-music',
										`native playCatalogTrack error: ${err instanceof Error ? err.message : String(err)}`,
									);
									return undefined;
								})
						: await runJxaJson<{
								ok?: boolean;
								openedPageOnly?: boolean;
								needsAccessibility?: boolean;
								axTrusted?: boolean;
								superseded?: boolean;
								id?: string;
								name?: string;
								method?: string;
								diag?: string;
								error?: string;
							}>(JXA_OPEN_CATALOG_SONG, [url], 12_000).catch(() => undefined);
					if (seq !== this.navSeq || opened?.superseded) {
						return;
					}
					if (!opened?.ok) {
						if (opened?.needsAccessibility) {
							this.promptedAccessibility = true;
							diagnostics.warn(
								'macos-music',
								`catalog playback requires macOS Accessibility permission for VS Code: title="${track.title}" catalogId=${track.catalogId}`,
							);
							throw new Error(
								`「${track.title}」未在资料库中，已在「音乐」App 打开页面。macOS 桌面端直接播放未入库 Apple Music 曲目需授权 VS Code 的「辅助功能」权限（系统设置 → 隐私与安全性 → 辅助功能），授权后即可直接播放任意曲目。`,
							);
						}
						diagnostics.error(
							'macos-music',
							`catalog URL did not start playback in Music.app (openedPageOnly=${Boolean(opened?.openedPageOnly)} axTrusted=${Boolean(opened?.axTrusted)} diag=${opened?.diag || 'none'}): title="${track.title}" catalogId=${track.catalogId}`,
						);
						throw new Error(
							`「${track.title}」已在 macOS「音乐」App 中打开页面，但未能自动触发播放；请确认「音乐」App 已登录 Apple Music 订阅并保持窗口可见后重试。`,
						);
					}
					openedInCatalog = true;
					catalogOpenedId = opened.id || undefined;
					catalogOpenedName = opened.name || undefined;
					diagnostics.info(
						'macos-music',
						`catalog playback started via ${opened.method || 'url'}: title="${track.title}" musicTrack="${catalogOpenedName || ''}"`,
					);
				}
			}
			if (openedInCatalog) {
				this.activeTrackId = catalogOpenedId || track.id;
				this.activeCatalogAlbumId = track.albumCatalogId;
				if (catalogOpenedName) {
					this.activeTrackTitle = catalogOpenedName;
				}
			} else if (res?.id) {
				this.activeTrackId = res.id;
				this.activeCatalogAlbumId = undefined;
			}
			this.lastCommandAt = Date.now();
			this.wasPlayingManagedTrack = true;
			this.lastKnownPlayingPosMs = 0;
			this.lastKnownDurationMs = track.durationMs;
			this.lastPlayingTimestamp = Date.now();
		} finally {
			if (seq === this.navSeq) {
				this.navInFlight = false;
			}
		}

		// Push an immediate confirmed state shortly after playback begins.
		setTimeout(() => {
			if (!this.disposed && seq === this.navSeq) {
				void this.snapshot().then((snap) => {
					this.emitPush(snap.state, { stateCode: snap.stateCode, authorized: true });
				});
			}
		}, 250);
	}

	async setQueue(tracks: Track[], startAt = 0): Promise<void> {
		if (!tracks.length) {
			return;
		}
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
		await this.playTrackAt(clamped);
	}

	async play(): Promise<void> {
		await ensureMacMusicAppRunning();
		this.startWatcher();
		this.connected = true;
		this.userPaused = false;
		if (this.nativeBridge) {
			await this.nativeBridge.call<boolean>('play', {}, 8_000);
		} else {
			await runJxaJson<boolean>('Application("Music").play(); return JSON.stringify(true);', [], 8_000);
		}
		this.wasPlayingManagedTrack = true;
		this.lastPlayingTimestamp = Date.now();
	}

	async pause(): Promise<void> {
		this.userPaused = true;
		if (this.nativeBridge) {
			await this.nativeBridge.call<boolean>('pause', {}, 8_000);
		} else {
			await runJxaJson<boolean>(
				'const app = Application("Music"); if (app.running()) { app.pause(); } return JSON.stringify(true);',
				[],
				8_000,
			);
		}
	}

	async seek(positionMs: number): Promise<void> {
		const sec = Math.max(0, positionMs / 1000);
		if (this.nativeBridge) {
			await this.nativeBridge.call<boolean>('seek', { seconds: sec }, 8_000);
		} else {
			await runJxaJson<boolean>(
				'const app = Application("Music"); if (app.running()) { app.playerPosition = Number(argv[0]); } return JSON.stringify(true);',
				[String(sec)],
				8_000,
			);
		}
		this.lastKnownPlayingPosMs = Math.max(0, positionMs);
		this.lastPlayingTimestamp = Date.now();
	}

	async setVolume(volume: number): Promise<void> {
		const pct = Math.round(Math.max(0, Math.min(1, volume)) * 100);
		if (this.nativeBridge) {
			await this.nativeBridge.call<boolean>('volume', { percent: pct }, 8_000);
		} else {
			await runJxaJson<boolean>(
				'const app = Application("Music"); if (app.running()) { app.soundVolume = Number(argv[0]); } return JSON.stringify(true);',
				[String(pct)],
				8_000,
			);
		}
	}

	async setRepeatMode(mode: RepeatMode): Promise<void> {
		this.repeatMode = mode;
		// Keep Music.app's own songRepeat off when playing `once: true` so our
		// PlayQueue handles repeat-one / repeat-all consistently.
		if (this.nativeBridge) {
			await this.nativeBridge.call<boolean>('repeatOff', {}, 5_000).catch(() => undefined);
		} else {
			await runJxaJson<boolean>(
				'const app = Application("Music"); if (app.running()) { try { app.songRepeat = "off"; } catch (e) {} } return JSON.stringify(true);',
				[],
				5_000,
			).catch(() => undefined);
		}
	}

	private toNowPlaying(raw: RawMacState, prefs?: MacMusicAudioPrefs): PlaybackSnapshot {
		if (!raw.running) {
			this.connected = false;
			return { state: undefined, stateCode: 0 };
		}
		this.connected = true;
		if (this.navInFlight) {
			return { state: undefined, stateCode: 1 };
		}
		if (raw.playerState === 'stopped' || !raw.track?.id) {
			if (this.wasPlayingManagedTrack && !this.userPaused) {
				const elapsed = this.lastPlayingTimestamp > 0 ? Date.now() - this.lastPlayingTimestamp : 0;
				const estPos = this.lastKnownPlayingPosMs + elapsed;
				if (this.lastKnownDurationMs <= 0 || estPos >= this.lastKnownDurationMs - 4000) {
					this.wasPlayingManagedTrack = false;
					if (this.repeatMode === 'one' && this.currentIndex >= 0) {
						void this.playTrackAt(this.currentIndex);
						return { state: undefined, stateCode: 1 };
					}
					return { state: undefined, stateCode: 10 };
				}
			}
			return { state: undefined, stateCode: 0 };
		}

		const t = raw.track;
		const playing = raw.playerState === 'playing';
		const durationMs = Math.round((t.duration || 0) * 1000);
		const positionMs = Math.max(0, Math.round((raw.position || 0) * 1000));

		// Ignore stale snapshot of the previous track right after we issued a skip/play command.
		if (
			Date.now() - this.lastCommandAt < 1800 &&
			this.activeTrackId &&
			t.id !== this.activeTrackId &&
			t.id === this.previousTrackId
		) {
			return { state: undefined, stateCode: 1 };
		}

		// Intercept stray auto-advance: Music.app ignored `once true` and jumped to another track
		// (e.g. from its own shuffled library playlist) right when our managed track finished!
		if (
			playing &&
			this.wasPlayingManagedTrack &&
			!this.userPaused &&
			this.activeTrackId &&
			t.id !== this.activeTrackId &&
			this.isNearActiveTrackEnd()
		) {
			const expectedNext =
				this.currentIndex + 1 < this.queueTracks.length
					? this.queueTracks[this.currentIndex + 1]
					: this.repeatMode === 'all' && this.queueTracks.length > 0
						? this.queueTracks[0]
						: undefined;

			// If repeat=one or Music.app wandered onto any track OTHER than our PlayQueue's true next track,
			// redirect playback immediately instead of letting Music.app drift off our queue!
			if (this.repeatMode === 'one' || !expectedNext || t.id !== expectedNext.id) {
				const now = Date.now();
				if (now >= this.completionInFlightUntil) {
					this.wasPlayingManagedTrack = false;
					this.completionInFlightUntil = now + 2200;
					if (this.repeatMode === 'one' && this.currentIndex >= 0 && this.queueTracks[this.currentIndex]) {
						void this.playTrackAt(this.currentIndex);
						return { state: undefined, stateCode: 1 };
					}
					if (expectedNext) {
						return { state: undefined, stateCode: 10 };
					}
					// End of PlayQueue with repeat=off: stop Music.app from playing random library tracks.
					void this.pause().catch(() => undefined);
					return { state: undefined, stateCode: 3 };
				}
				return { state: undefined, stateCode: 1 };
			}
		}

		if (playing) {
			this.wasPlayingManagedTrack = true;
			this.userPaused = false;
			this.activeTrackId = t.id;
			this.activeTrackTitle = t.name;
			this.lastKnownPlayingPosMs = positionMs;
			this.lastKnownDurationMs = durationMs;
			this.lastPlayingTimestamp = Date.now();
		}

		let idx = this.queueTracks.findIndex((q) => q.id === t.id);
		if (idx < 0 && t.name) {
			const norm = (s: string | undefined) =>
				(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ').normalize('NFKC');
			const tn = norm(t.name);
			const ta = norm(t.artist);
			idx = this.queueTracks.findIndex((q) => {
				const titleHit = norm(q.title) === tn || (!!q.nativeTitle && norm(q.nativeTitle) === tn);
				if (!titleHit) {
					return false;
				}
				if (!ta) {
					return true;
				}
				return (
					norm(q.artist) === ta ||
					norm(q.primaryArtist) === ta ||
					(!!q.nativeArtist && norm(q.nativeArtist) === ta) ||
					norm(q.artist).includes(ta) ||
					ta.includes(norm(q.artist))
				);
			});
		}
		if (idx >= 0) {
			this.currentIndex = idx;
		}
		const matched = idx >= 0 ? this.queueTracks[idx] : undefined;

		const state: NowPlaying = {
			trackId: matched?.id ?? t.id,
			catalogId: matched?.catalogId,
			title: t.name,
			artist: t.artist,
			album: t.album,
			artworkUrl: matched?.artworkUrl,
			positionMs,
			durationMs,
			paused: !playing,
			index: idx >= 0 ? idx : this.currentIndex,
			queueLength: this.queueTracks.length,
			volume: Math.max(0, Math.min(1, (Number.isFinite(raw.volume) ? raw.volume : 100) / 100)),
			audioQuality: parseAudioQuality(t, prefs),
		};

		return {
			state,
			stateCode: playing ? 2 : 3,
		};
	}

	async snapshot(): Promise<PlaybackSnapshot> {
		try {
			if (this.nativeBridge) {
				const raw = await this.nativeBridge.call<RawMacState>('state', {}, 8_000);
				const prefs: MacMusicAudioPrefs | undefined = raw.prefs
					? {
							losslessEnabled: !!raw.prefs.losslessEnabled,
							streamQuality: Number(raw.prefs.streamQuality) || 10,
							readAt: Date.now(),
						}
					: undefined;
				return this.toNowPlaying(raw, prefs);
			}
			const [raw, prefs] = await Promise.all([
				runJxaJson<RawMacState>(JXA_READ_STATE, [], 8_000),
				readMacMusicAudioPrefs(),
			]);
			return this.toNowPlaying(raw, prefs);
		} catch {
			return { state: undefined };
		}
	}

	async state(): Promise<NowPlaying | undefined> {
		return (await this.snapshot()).state;
	}
}
