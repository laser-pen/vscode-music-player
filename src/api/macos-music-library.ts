import { execFile } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
	assignPrimaryArtists,
	deriveArtists,
	enrichAndCleanAlbums,
	mergeDuplicateAlbums,
} from './library';
import type { LibraryProvider } from './provider';
import type { JsonCache } from '../cache';
import {
	AppleMusicCatalogClient,
	type ResolveCatalogArtistInput,
	type ResolveFullAlbumInput,
	type ResolvedFullAlbum,
} from './catalog';
import type { MetadataLocalizer } from './metadata-localize';
import { ApiHttpError, apiRequest, TokenManager } from './tokens';
import {
	LIBRARY_SCHEMA,
	type Album,
	type CatalogArtistDetail,
	type CatalogSearchResult,
	type ForYouData,
	type Library,
	type Playlist,
	type Track,
} from '../core/model';
import { diagnostics } from '../diagnostics';
import { ensureMacMusicAppRunning, runJxaJson } from '../play/macos-jxa';

interface RawMacLibraryDump {
	ids: string[];
	names: string[];
	artists: string[];
	albumArtists: string[];
	albums: string[];
	durations: number[];
	trackNums: number[];
	discNums: number[];
	years: number[];
	mediaKinds: string[];
	playlists: {
		id: string;
		name: string;
		cls: string;
		special: string;
		count: number;
		trackIds: string[];
	}[];
}

interface RawPlaylistTracksDump {
	ids: string[];
	names: string[];
	artists: string[];
	albums: string[];
	durations: number[];
	trackNums: number[];
	mediaKinds: string[];
}

const SKIP_SPECIAL_PLAYLISTS = new Set([
	'Music',
	'Library',
	'Movies',
	'TV Shows',
	'Podcasts',
	'Audiobooks',
	'Purchased',
	'Genius',
	'Folder',
]);

const SKIP_MEDIA_KINDS = new Set([
	'movie',
	'TV show',
	'music video',
	'podcast',
	'audiobook',
	'iTunes U',
	'alert tone',
	'ringtone',
]);

const JXA_DUMP_LIBRARY = `
const app = Application("Music");
const lib = app.libraryPlaylists[0];
const tracks = lib.tracks;
const ids = tracks.persistentID();
const names = tracks.name();
const artists = tracks.artist();
const albumArtists = tracks.albumArtist();
const albums = tracks.album();
const durations = tracks.duration();
const trackNums = tracks.trackNumber();
let discNums = [];
try { discNums = tracks.discNumber(); } catch (e) { discNums = []; }
const years = tracks.year();
let mediaKinds = [];
try { mediaKinds = tracks.mediaKind(); } catch (e) { mediaKinds = []; }

const playlists = [];
const pls = app.playlists();
for (let i = 0; i < pls.length; i++) {
	try {
		const pl = pls[i];
		const cls = String(pl.class() || "");
		if (cls !== "userPlaylist" && cls !== "subscriptionPlaylist") { continue; }
		const special = String(pl.specialKind() || "none");
		const count = pl.tracks.length;
		if (count <= 0) { continue; }
		let trackIds = [];
		try { trackIds = pl.tracks.persistentID() || []; } catch (e) {}
		playlists.push({
			id: String(pl.persistentID()),
			name: String(pl.name() || ""),
			cls: cls,
			special: special,
			count: count,
			trackIds: trackIds
		});
	} catch (e) {}
}

return JSON.stringify({
	ids: ids,
	names: names,
	artists: artists,
	albumArtists: albumArtists,
	albums: albums,
	durations: durations,
	trackNums: trackNums,
	discNums: discNums,
	years: years,
	mediaKinds: mediaKinds,
	playlists: playlists
});
`;

const JXA_PLAYLIST_TRACKS = `
const plId = argv[0];
const app = Application("Music");
const matches = app.playlists.whose({ persistentID: plId })();
if (!matches || matches.length === 0) {
	return JSON.stringify({ ids: [], names: [], artists: [], albums: [], durations: [], trackNums: [], mediaKinds: [] });
}
const tracks = matches[0].tracks;
let mediaKinds = [];
try { mediaKinds = tracks.mediaKind(); } catch (e) { mediaKinds = []; }
return JSON.stringify({
	ids: tracks.persistentID() || [],
	names: tracks.name() || [],
	artists: tracks.artist() || [],
	albums: tracks.album() || [],
	durations: tracks.duration() || [],
	trackNums: tracks.trackNumber() || [],
	mediaKinds: mediaKinds
});
`;

const JXA_DELETE_TRACK = `
const targetId = argv[0] || "";
const title = argv[1] || "";
const artist = argv[2] || "";
const app = Application("Music");
const lib = app.libraryPlaylists[0];
let target = null;
if (targetId) {
	try {
		const matches = lib.tracks.whose({ persistentID: targetId })();
		if (matches && matches.length > 0) { target = matches[0]; }
	} catch (e) {}
}
if (!target && title) {
	try {
		const matches = artist
			? lib.tracks.whose({ name: title, artist: artist })()
			: lib.tracks.whose({ name: title })();
		if (matches && matches.length > 0) { target = matches[0]; }
	} catch (e) {}
}
if (!target) {
	return JSON.stringify({ ok: false, error: "not-found" });
}
const id = String(target.persistentID() || targetId || "");
try {
	app.delete(target);
} catch (e) {
	return JSON.stringify({ ok: false, error: String(e) });
}
return JSON.stringify({ ok: true, id: id });
`;

const JXA_ADD_SONG_TO_LIBRARY = `
const url = argv[0] || "";
const app = Application("Music");
try {
	app.openLocation(url);
} catch (e) {
	return JSON.stringify({ ok: false, error: String(e) });
}
const deadline = Date.now() + 2500;
let track = null;
while (Date.now() < deadline) {
	try {
		const t = app.currentTrack;
		if (t && String(t.persistentID() || "")) {
			track = t;
			break;
		}
	} catch (e) {}
	try { delay(0.2); } catch (e) {}
}
if (!track) {
	return JSON.stringify({ ok: false, error: "track-unavailable" });
}
try {
	app.duplicate(track, { to: app.sources.byName("Library") });
} catch (e) {
	return JSON.stringify({ ok: false, error: String(e) });
}
return JSON.stringify({ ok: true });
`;

const JXA_OPEN_LOCATION = `
const url = argv[0] || "";
const app = Application("Music");
try {
	app.openLocation(url);
} catch (e) {
	return JSON.stringify({ ok: false, error: String(e) });
}
return JSON.stringify({ ok: true });
`;

function albumKeyOf(artist: string, album: string): string {
	return `${artist.trim().toLowerCase()}\u0000${album.trim().toLowerCase()}`;
}

function makeAlbumId(artist: string, album: string): string {
	const hash = crypto.createHash('sha1').update(albumKeyOf(artist, album)).digest('hex').slice(0, 14);
	return `mac-alb.${hash}`;
}

function normalizeArtworkTemplate(url: string | undefined): string | undefined {
	if (!url) {
		return undefined;
	}
	return url.replace(/\/\d+x\d+([a-z0-9_-]*)\.(jpg|png|webp)$/i, '/{w}x{h}$1.$2');
}

/**
 * Reads macOS's native Apple Music artwork cache (`AMPArtworkAgent/artworkd.sqlite`)
 * in read-only mode, mapping 16-char uppercase hex `persistentID` directly to
 * official Apple Music CDN URLs (`mzstatic.com`) in <50ms with zero rate limits.
 */
function loadMacArtworkDbMap(): Promise<Map<string, string>> {
	const dbPath = path.join(
		os.homedir(),
		'Library',
		'Containers',
		'com.apple.AMPArtworkAgent',
		'Data',
		'Documents',
		'artworkd.sqlite',
	);
	if (!fs.existsSync(dbPath)) {
		return Promise.resolve(new Map());
	}
	const sql =
		"SELECT printf('%016X', d.ZPERSISTENTID), s.ZURL " +
		'FROM ZDATABASEITEMINFO d ' +
		'JOIN ZSOURCEINFO s ON d.ZSOURCEINFO = s.Z_PK ' +
		"WHERE s.ZURL IS NOT NULL AND s.ZURL != ''";
	return new Promise((resolve) => {
		execFile(
			'sqlite3',
			['-readonly', '-separator', '\t', dbPath, sql],
			{ timeout: 6_000, maxBuffer: 16 * 1024 * 1024 },
			(err, stdout) => {
				const map = new Map<string, string>();
				if (err || !stdout) {
					resolve(map);
					return;
				}
				for (const line of stdout.split('\n')) {
					const tab = line.indexOf('\t');
					if (tab <= 0) {
						continue;
					}
					const pid = line.slice(0, tab).trim().toUpperCase();
					const rawUrl = line.slice(tab + 1).trim();
					const templated = normalizeArtworkTemplate(rawUrl);
					if (pid && templated && templated.startsWith('http')) {
						map.set(pid, templated);
					}
				}
				resolve(map);
			},
		);
	});
}

/**
 * Fallback lookup via Apple's public iTunes Search API.
 * Returns `string` on hit, `null` on genuine empty result, or `undefined` on
 * rate limit (HTTP 403/429) / network error so transient failures are NEVER cached.
 */
async function lookupItunesAlbumArtwork(
	artist: string,
	album: string,
	country: string,
): Promise<string | null | undefined> {
	const cleanAlbum = album.trim();
	const cleanArtist = artist.trim();
	if (!cleanAlbum) {
		return null;
	}
	const term = cleanArtist && !/^various artists$/i.test(cleanArtist)
		? `${cleanArtist} ${cleanAlbum}`
		: cleanAlbum;
	const qs = new URLSearchParams({
		term,
		entity: 'album',
		country: country || 'us',
		limit: '5',
	});
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 6000);
	try {
		const res = await fetch(`https://itunes.apple.com/search?${qs.toString()}`, {
			signal: ctrl.signal,
		});
		if (res.status === 403 || res.status === 429 || res.status >= 500) {
			return undefined;
		}
		if (!res.ok) {
			return undefined;
		}
		const body = (await res.json()) as {
			results?: { collectionName?: string; artistName?: string; artworkUrl100?: string }[];
		};
		const results = Array.isArray(body.results) ? body.results : [];
		if (!results.length) {
			return null;
		}
		const norm = (s: string) => s.toLowerCase().replace(/[\s\p{P}]+/gu, '');
		const targetAlbum = norm(cleanAlbum);
		const targetArtist = norm(cleanArtist);

		const best =
			results.find(
				(r) =>
					r.artworkUrl100 &&
					norm(r.collectionName ?? '').includes(targetAlbum) &&
					(!targetArtist || norm(r.artistName ?? '').includes(targetArtist)),
			) ??
			results.find((r) => r.artworkUrl100 && norm(r.collectionName ?? '').includes(targetAlbum)) ??
			results.find((r) => r.artworkUrl100);

		return normalizeArtworkTemplate(best?.artworkUrl100) ?? null;
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

export class MacMusicLibraryProvider implements LibraryProvider {
	private readonly catalog?: AppleMusicCatalogClient;
	private currentLibrary: Library | undefined;
	private songById = new Map<string, Track>();
	private albumTracksById = new Map<string, Track[]>();
	private playlistTrackIdsById = new Map<string, string[]>();
	private localArtMap = new Map<string, string>();
	private readonly listeners = new Set<(library: Library) => void>();
	private enrichGen = 0;

	constructor(
		private readonly storefront: string,
		private readonly trackCache: JsonCache<Track[]>,
		private readonly artworkUrlCache: JsonCache<string | null>,
		private readonly tokens?: TokenManager,
		private readonly language: () => string = () => 'en-US',
		localizer?: MetadataLocalizer,
		private readonly refreshUserToken?: () => Promise<string | undefined>,
	) {
		if (tokens) {
			this.catalog = new AppleMusicCatalogClient({
				tokens,
				tryUserToken: () => tokens.peekCachedUserToken(),
				refreshUserToken,
				language: this.language,
				localizer,
			});
		}
	}

	onLibraryUpdated(listener: (library: Library) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	dispose(): void {
		this.enrichGen += 1;
		this.listeners.clear();
	}

	private emitLibraryUpdated(lib: Library): void {
		for (const fn of this.listeners) {
			try {
				fn(lib);
			} catch {
				// ignore
			}
		}
	}

	async load(): Promise<Library> {
		this.enrichGen += 1;
		const gen = this.enrichGen;

		await ensureMacMusicAppRunning();
		const t0 = Date.now();
		const [dump, localArtMap] = await Promise.all([
			runJxaJson<RawMacLibraryDump>(JXA_DUMP_LIBRARY, [], 30_000),
			loadMacArtworkDbMap(),
		]);
		diagnostics.info(
			'macos-music',
			`loaded ${dump.ids.length} tracks, ${dump.playlists.length} playlists, and ${localArtMap.size} local artwork records in ${Date.now() - t0}ms`,
		);

		const songs: Track[] = [];
		const albumBuckets = new Map<
			string,
			{
				id: string;
				title: string;
				artist: string;
				year?: string;
				tracks: { track: Track; sortKey: number }[];
			}
		>();

		const count = dump.ids.length;
		for (let i = 0; i < count; i++) {
			const mediaKind = String(dump.mediaKinds[i] ?? '').trim();
			if (mediaKind && SKIP_MEDIA_KINDS.has(mediaKind)) {
				continue;
			}
			const id = String(dump.ids[i] ?? '').trim();
			if (!id) {
				continue;
			}
			const title = String(dump.names[i] ?? '').trim() || 'Untitled';
			const artist = String(dump.artists[i] ?? '').trim();
			const albumArtist = String(dump.albumArtists[i] ?? '').trim() || artist;
			const albumTitle = String(dump.albums[i] ?? '').trim();
			const durSec = Number(dump.durations[i] ?? 0);
			const durationMs = Number.isFinite(durSec) && durSec > 0 ? Math.round(durSec * 1000) : 0;
			const trackNumber = Number(dump.trackNums[i] ?? 0) || undefined;
			const discNumber = Number(dump.discNums?.[i] ?? 0) || 1;
			const yearNum = Number(dump.years[i] ?? 0);
			const year = Number.isFinite(yearNum) && yearNum > 1900 ? String(yearNum) : undefined;

			const artKey = albumTitle ? albumKeyOf(albumArtist, albumTitle) : '';
			const directArt = localArtMap.get(id.toUpperCase());
			const cachedArt = directArt || (artKey ? this.artworkUrlCache.get(artKey) ?? undefined : undefined);
			if (directArt && artKey && !this.artworkUrlCache.get(artKey)) {
				this.artworkUrlCache.set(artKey, directArt);
			}

			const track: Track = {
				id,
				title,
				artist,
				album: albumTitle,
				durationMs,
				artworkUrl: cachedArt,
				trackNumber,
			};
			songs.push(track);

			if (albumTitle) {
				const key = albumKeyOf(albumArtist, albumTitle);
				let bucket = albumBuckets.get(key);
				if (!bucket) {
					bucket = {
						id: makeAlbumId(albumArtist, albumTitle),
						title: albumTitle,
						artist: albumArtist,
						year,
						tracks: [],
					};
					albumBuckets.set(key, bucket);
				}
				if (!bucket.year && year) {
					bucket.year = year;
				}
				bucket.tracks.push({ track, sortKey: discNumber * 10000 + (trackNumber ?? 9999) });
			}
		}

		const rawAlbums: Album[] = [];
		const albumTracksById = new Map<string, Track[]>();
		for (const [key, bucket] of albumBuckets) {
			bucket.tracks.sort((a, b) => a.sortKey - b.sortKey);
			const orderedTracks = bucket.tracks.map((e) => e.track);
			const albumArt =
				orderedTracks.find((t) => t.artworkUrl)?.artworkUrl ||
				(this.artworkUrlCache.get(key) ?? undefined);
			if (albumArt) {
				for (const t of orderedTracks) {
					if (!t.artworkUrl) {
						t.artworkUrl = albumArt;
					}
				}
			}
			rawAlbums.push({
				id: bucket.id,
				title: bucket.title,
				artist: bucket.artist,
				artworkUrl: albumArt,
				year: bucket.year,
				trackCount: orderedTracks.length,
			});
			albumTracksById.set(bucket.id, orderedTracks);
		}

		const albums = enrichAndCleanAlbums(mergeDuplicateAlbums(rawAlbums), songs);
		assignPrimaryArtists(albums, songs);

		const songById = new Map(songs.map((s) => [s.id, s]));
		const playlistTrackIdsById = new Map<string, string[]>();
		const playlists: Playlist[] = [];
		for (const p of dump.playlists) {
			if (SKIP_SPECIAL_PLAYLISTS.has(p.special) || !p.name.trim()) {
				continue;
			}
			const allIds = (p.trackIds ?? []).map(String).filter(Boolean);
			if (!allIds.length) {
				continue;
			}
			// Keep subscription playlists in full (their tracks may include Apple Music catalog items
			// not separately added to libraryPlaylists[0]); for user playlists, drop video-only lists.
			const isSub = p.cls === 'subscriptionPlaylist';
			const audioIds = isSub ? allIds : allIds.filter((id) => songById.has(id));
			if (!audioIds.length) {
				continue;
			}
			playlistTrackIdsById.set(p.id, audioIds);
			// Prefer Apple Music's official playlist cover from artworkd.sqlite, then fall back to first track cover.
			const officialPlCover = localArtMap.get(p.id.toUpperCase());
			const cover =
				officialPlCover ||
				audioIds.map((id) => songById.get(id)?.artworkUrl || localArtMap.get(id.toUpperCase())).find(Boolean);
			playlists.push({
				id: p.id,
				name: p.name.trim(),
				artworkUrl: cover,
			});
		}

		const library: Library = {
			songs,
			albums,
			playlists,
			artists: deriveArtists(albums, songs),
			fetchedAt: Date.now(),
			schema: LIBRARY_SCHEMA,
			language: 'macos-app-v2',
		};

		this.currentLibrary = library;
		this.songById = songById;
		this.albumTracksById = albumTracksById;
		this.playlistTrackIdsById = playlistTrackIdsById;
		this.localArtMap = localArtMap;

		// Backfill missing album artwork from Apple's public iTunes Search API in background.
		void this.enrichArtworkInBackground(library, gen);

		return library;
	}

	private async enrichArtworkInBackground(lib: Library, gen: number): Promise<void> {
		const missing: { album: Album; key: string }[] = [];
		for (const album of lib.albums) {
			if (album.artworkUrl) {
				continue;
			}
			const key = albumKeyOf(album.artist, album.title);
			if (this.artworkUrlCache.get(key) !== undefined) {
				// Already queried (cached as null miss)
				continue;
			}
			missing.push({ album, key });
		}
		if (!missing.length) {
			return;
		}

		const CONCURRENCY = 2;
		let cursor = 0;
		let resolvedSinceEmit = 0;
		let totalResolved = 0;
		let rateLimited = false;

		const applyCoverToLibrary = (album: Album, url: string) => {
			album.artworkUrl = url;
			const tracks = this.albumTracksById.get(album.id);
			if (tracks) {
				for (const t of tracks) {
					if (!t.artworkUrl) {
						t.artworkUrl = url;
					}
				}
			}
		};

		const flushUpdate = () => {
			if (gen !== this.enrichGen) {
				return;
			}
			for (const pl of lib.playlists) {
				if (!pl.artworkUrl) {
					const ids = this.playlistTrackIdsById.get(pl.id) ?? [];
					pl.artworkUrl = ids.map((id) => this.songById.get(id)?.artworkUrl).find(Boolean);
				}
			}
			const updated: Library = {
				...lib,
				artists: deriveArtists(lib.albums, lib.songs),
			};
			this.currentLibrary = updated;
			this.emitLibraryUpdated(updated);
		};

		const worker = async () => {
			while (cursor < missing.length && gen === this.enrichGen && !rateLimited) {
				const item = missing[cursor++];
				const url = await lookupItunesAlbumArtwork(item.album.artist, item.album.title, this.storefront);
				if (gen !== this.enrichGen) {
					return;
				}
				if (url === undefined) {
					// Transient rate limit / network failure: stop cleanly without caching null.
					rateLimited = true;
					return;
				}
				this.artworkUrlCache.set(item.key, url);
				if (url) {
					applyCoverToLibrary(item.album, url);
					resolvedSinceEmit += 1;
					totalResolved += 1;
					if (resolvedSinceEmit >= 8) {
						resolvedSinceEmit = 0;
						flushUpdate();
					}
				}
				await new Promise((r) => setTimeout(r, 400));
			}
		};

		await Promise.all(Array.from({ length: Math.min(CONCURRENCY, missing.length) }, () => worker()));
		if (gen === this.enrichGen && totalResolved > 0) {
			flushUpdate();
		}
	}

	peekCachedTracks(kind: 'album' | 'playlist', id: string): Track[] | undefined {
		if (kind === 'album') {
			const inMem = this.albumTracksById.get(id);
			if (inMem) {
				return inMem;
			}
		}
		return this.trackCache.get(`mac:${kind}:${id}`);
	}

	async tracksOf(kind: 'album' | 'playlist', id: string): Promise<Track[]> {
		if (
			this.catalog &&
			((kind === 'album' && id.startsWith('l.')) || (kind === 'playlist' && id.startsWith('p.')))
		) {
			return this.catalog.catalogTracksOf(kind, id);
		}
		if (kind === 'album') {
			const inMem = this.albumTracksById.get(id);
			if (inMem) {
				this.trackCache.set(`mac:album:${id}`, inMem);
				return inMem;
			}
			const cached = this.trackCache.get(`mac:album:${id}`);
			if (cached) {
				return cached;
			}
			await this.load();
			const reloaded = this.albumTracksById.get(id) ?? [];
			this.trackCache.set(`mac:album:${id}`, reloaded);
			return reloaded;
		}

		const cacheKey = `mac:playlist:${id}`;
		const cached = this.trackCache.get(cacheKey);
		if (cached) {
			return cached;
		}
		const inMemIds = this.playlistTrackIdsById.get(id);
		if (
			inMemIds &&
			inMemIds.length &&
			this.songById.size > 0 &&
			inMemIds.every((tid) => this.songById.has(tid))
		) {
			const tracks = inMemIds.map((tid) => this.songById.get(tid)!);
			this.trackCache.set(cacheKey, tracks);
			return tracks;
		}
		await ensureMacMusicAppRunning();
		if (this.localArtMap.size === 0) {
			this.localArtMap = await loadMacArtworkDbMap();
		}
		const dump = await runJxaJson<RawPlaylistTracksDump>(JXA_PLAYLIST_TRACKS, [id], 15_000);
		const tracks: Track[] = [];
		const n = dump?.ids?.length ?? 0;
		for (let i = 0; i < n; i++) {
			const mk = String(dump.mediaKinds[i] ?? '').trim();
			if (mk && SKIP_MEDIA_KINDS.has(mk)) {
				continue;
			}
			const tid = String(dump.ids[i] ?? '').trim();
			if (!tid) {
				continue;
			}
			const existing = this.songById.get(tid);
			if (existing) {
				tracks.push(existing);
				continue;
			}
			const title = String(dump.names[i] ?? '').trim() || 'Untitled';
			const artist = String(dump.artists[i] ?? '').trim();
			const album = String(dump.albums[i] ?? '').trim();
			const durSec = Number(dump.durations[i] ?? 0);
			const durationMs = Number.isFinite(durSec) && durSec > 0 ? Math.round(durSec * 1000) : 0;
			const trackNumber = Number(dump.trackNums[i] ?? 0) || undefined;
			const artworkUrl = this.localArtMap.get(tid.toUpperCase());
			tracks.push({
				id: tid,
				title,
				artist,
				album,
				durationMs,
				artworkUrl,
				trackNumber,
			});
		}
		this.trackCache.set(cacheKey, tracks);
		return tracks;
	}

	private requireCatalog(): AppleMusicCatalogClient {
		if (!this.catalog) {
			throw new Error('当前 macOS 模式未配置 Apple Music 目录凭据');
		}
		return this.catalog;
	}

	async searchCatalog(query: string, limit = 15): Promise<CatalogSearchResult> {
		return this.requireCatalog().search(query, limit);
	}

	async loadForYou(libraryHint?: Library): Promise<ForYouData> {
		return this.requireCatalog().loadForYou(libraryHint);
	}

	async catalogTracksOf(kind: 'album' | 'playlist', catalogId: string): Promise<Track[]> {
		return this.requireCatalog().catalogTracksOf(kind, catalogId);
	}

	async resolveFullAlbum(input: ResolveFullAlbumInput): Promise<ResolvedFullAlbum | undefined> {
		return this.requireCatalog().resolveFullAlbum(input);
	}

	async catalogArtistDetail(catalogId: string): Promise<CatalogArtistDetail> {
		return this.requireCatalog().catalogArtistDetail(catalogId);
	}

	async resolveCatalogArtist(input: ResolveCatalogArtistInput): Promise<CatalogArtistDetail | undefined> {
		return this.requireCatalog().resolveCatalogArtist(input);
	}

	async removeFromLibrary(
		songId: string,
		meta?: { title?: string; artist?: string; catalogId?: string },
	): Promise<void> {
		await ensureMacMusicAppRunning();
		const res = await runJxaJson<{ ok: boolean; id?: string; error?: string }>(
			JXA_DELETE_TRACK,
			[songId, meta?.title ?? '', meta?.artist ?? ''],
			15_000,
		);
		if (!res?.ok) {
			throw new Error('未在 macOS「音乐」资料库中找到该曲目');
		}
		const deletedId = String(res.id || songId);
		const matchesDeleted = (track: Track) =>
			track.id === songId ||
			track.id === deletedId ||
			(!!meta?.title &&
				track.title === meta.title &&
				(!meta.artist || track.artist === meta.artist));

		this.songById.delete(songId);
		this.songById.delete(deletedId);

		for (const [albumId, tracks] of this.albumTracksById) {
			if (!tracks.some(matchesDeleted)) {
				continue;
			}
			const remaining = tracks.filter((track) => !matchesDeleted(track));
			this.albumTracksById.set(albumId, remaining);
			this.trackCache.delete(`mac:album:${albumId}`);
		}
		for (const [playlistId, trackIds] of this.playlistTrackIdsById) {
			if (!trackIds.some((id) => id === songId || id === deletedId)) {
				continue;
			}
			this.playlistTrackIdsById.set(
				playlistId,
				trackIds.filter((id) => id !== songId && id !== deletedId),
			);
			this.trackCache.delete(`mac:playlist:${playlistId}`);
		}
	}

	async addToLibrary(
		kind: 'song' | 'album' | 'playlist',
		catalogId: string,
	): Promise<{ libraryId?: string }> {
		const plural = kind === 'song' ? 'songs' : kind === 'album' ? 'albums' : 'playlists';
		if (this.tokens) {
			let user = await this.tokens.peekCachedUserToken();
			if (user) {
				const path = `/v1/me/library?ids[${plural}]=${encodeURIComponent(catalogId)}`;
				const postOnce = async (host: 'api' | 'amp', activeUser: string) => {
					const dev = await this.tokens!.developerToken();
					return apiRequest<{ data?: { id?: string }[] }>({
						host,
						method: 'POST',
						path,
						developer: dev,
						user: activeUser,
					});
				};
				const post = async (host: 'api' | 'amp') => {
					try {
						return await postOnce(host, user!);
					} catch (err) {
						if (err instanceof ApiHttpError && (err.status === 401 || err.status === 403)) {
							this.tokens!.invalidateDeveloperToken();
							if (this.refreshUserToken) {
								const refreshed = await this.refreshUserToken().catch(() => undefined);
								if (refreshed) {
									user = refreshed;
								}
							}
							return await postOnce(host, user!);
						}
						throw err;
					}
				};
				let res: { data?: { id?: string }[] } | undefined;
				try {
					res = await post('api');
				} catch (err) {
					if (
						err instanceof ApiHttpError &&
						(err.status === 400 || err.status === 403 || err.status === 404 || err.status === 405)
					) {
						res = await post('amp');
					} else {
						throw err;
					}
				}
				return { libraryId: res?.data?.[0]?.id };
			}
		}

		await ensureMacMusicAppRunning();
		if (kind === 'song') {
			const url = `music://music.apple.com/${this.storefront}/song/${catalogId}`;
			const res = await runJxaJson<{ ok: boolean; error?: string }>(
				JXA_ADD_SONG_TO_LIBRARY,
				[url],
				12_000,
			);
			if (!res?.ok) {
				throw new Error(
					'已尝试通过 Apple Music 客户端添加，但需要登录云端资料库或在「音乐」App 中确认添加',
				);
			}
			return {};
		}
		const url = `music://music.apple.com/${this.storefront}/${kind}/${catalogId}`;
		await runJxaJson<{ ok: boolean; error?: string }>(JXA_OPEN_LOCATION, [url], 12_000).catch(
			() => undefined,
		);
		throw new Error(
			'macOS 原生模式暂不支持静默添加整张专辑/歌单，已在「音乐」中打开，或先登录一次以启用云端静默同步',
		);
	}
}
