import { ApiHttpError, apiGet, apiRequest, ORIGIN, TokenManager } from '../api/tokens';
import {
	AppleMusicCatalogClient,
	type ResolveCatalogArtistInput,
	type ResolveFullAlbumInput,
	type ResolvedFullAlbum,
} from './catalog';
import {
	MetadataLocalizer,
	normalizeMetadataLanguage,
} from './metadata-localize';
import type { LibraryProvider } from '../api/provider';
import type { JsonCache } from '../cache';
import {
	LIBRARY_SCHEMA,
	type Album,
	type Artist,
	type CatalogArtistDetail,
	type CatalogSearchResult,
	type ForYouData,
	type Library,
	type Playlist,
	type Track,
} from '../core/model';

interface ApiResource<T> {
	id: string;
	attributes: T;
}

interface Paged<T> {
	data: ApiResource<T>[];
	next?: string;
}

interface SongAttrs {
	name: string;
	artistName: string;
	albumName: string;
	durationInMillis: number;
	artwork?: { url: string };
	trackNumber?: number;
	playParams?: { catalogId?: string };
}

interface AlbumAttrs {
	name: string;
	artistName: string;
	artwork?: { url: string };
	releaseDate?: string;
	/** Present on the library album endpoint; 0 for an empty shell record. */
	trackCount?: number;
}

interface PlaylistAttrs {
	name: string;
	artwork?: { url: string };
}

/**
 * Keep the `{w}x{h}` template intact so every surface (song table, album grid,
 * Cover Flow, mini bar, full-screen player) normalizes to just 2 canonical
 * sizes (300 and 600), maximizing browser HTTP image cache hits.
 */
function artworkTemplate(url: string | undefined): string | undefined {
	return url;
}

function withLanguage(path: string, language: string | undefined): string {
	if (!language || language === 'storefront') {
		return path;
	}
	const effective = language === 'zh-en' ? 'en-US' : language;
	if (/[?&]l=/.test(path)) {
		return path;
	}
	return `${path}${path.includes('?') ? '&' : '?'}l=${encodeURIComponent(effective)}`;
}

/** Follow `next` until the collection is exhausted. */
async function paginate<T>(
	path: string,
	developer: string,
	user: string,
	language?: string,
	limit = 100,
): Promise<ApiResource<T>[]> {
	const out: ApiResource<T>[] = [];
	let next: string | undefined = withLanguage(`${path}?limit=${limit}`, language);
	while (next) {
		const page: Paged<T> = await apiGet<Paged<T>>(withLanguage(next, language), developer, user);
		out.push(...page.data);
		next = page.next;
	}
	return out;
}

export class LibrarySource implements LibraryProvider {
	private readonly catalog: AppleMusicCatalogClient;
	private readonly localizer: MetadataLocalizer;

	constructor(
		private readonly tokens: TokenManager,
		private readonly userToken: (forceRefresh?: boolean) => Promise<string>,
		private readonly trackCache: JsonCache<Track[]>,
		private readonly language: () => string = () => 'en-US',
		localizer?: MetadataLocalizer,
	) {
		this.localizer =
			localizer ??
			new MetadataLocalizer({
				tryDeveloperToken: () => this.tokens.developerToken().catch(() => undefined),
			});
		this.catalog = new AppleMusicCatalogClient({
			tokens: this.tokens,
			tryUserToken: () => this.userToken(false),
			refreshUserToken: () => this.userToken(true),
			language: this.language,
			localizer: this.localizer,
		});
	}

	/** Runs an API call and transparently retries once via CDP on HTTP 401/403. */
	private async withAuth<T>(fn: (dev: string, user: string) => Promise<T>): Promise<T> {
		const dev = await this.tokens.developerToken();
		const user = await this.userToken(false);
		try {
			return await fn(dev, user);
		} catch (err) {
			if (err instanceof ApiHttpError && (err.status === 401 || err.status === 403)) {
				this.tokens.invalidateDeveloperToken();
				const freshDev = await this.tokens.developerToken();
				const freshUser = await this.userToken(true);
				return await fn(freshDev, freshUser);
			}
			throw err;
		}
	}

	async load(): Promise<Library> {
		const lang = this.language();
		const mode = normalizeMetadataLanguage(lang);
		const [songPages, albumPages, playlistPages] = await this.withAuth((dev, user) =>
			Promise.all([
				paginate<SongAttrs>('/v1/me/library/songs', dev, user, lang),
				paginate<AlbumAttrs>('/v1/me/library/albums', dev, user, lang),
				paginate<PlaylistAttrs>('/v1/me/library/playlists', dev, user, lang),
			]),
		);

		const rawSongs: Track[] = songPages.map((r) => ({
			id: r.id,
			catalogId: r.attributes.playParams?.catalogId ? String(r.attributes.playParams.catalogId) : undefined,
			title: r.attributes.name,
			artist: r.attributes.artistName,
			album: r.attributes.albumName,
			durationMs: r.attributes.durationInMillis,
			artworkUrl: artworkTemplate(r.attributes.artwork?.url),
			trackNumber: r.attributes.trackNumber,
		}));

		const { tracks: songs, artistMap, albumMap } = await this.localizer.localizeTracks(rawSongs, mode);

		const norm = (value: string | undefined) => (value ?? '').trim().toLowerCase();
		const originalArtistOf = (song: Track) => song.nativeArtist ?? song.artist;
		const originalAlbumOf = (song: Track) => song.nativeAlbum ?? song.album;
		const songByAlbumKey = new Map<string, Track>();
		const songByAlbumTitle = new Map<string, Track>();
		const artistByOriginal = new Map<string, string>();
		for (const song of songs) {
			const origArtist = originalArtistOf(song);
			const origAlbum = originalAlbumOf(song);
			const exactKey = `${norm(origArtist)}::${norm(origAlbum)}`;
			if (!songByAlbumKey.has(exactKey)) {
				songByAlbumKey.set(exactKey, song);
			}
			const titleKey = norm(origAlbum);
			if (titleKey && !songByAlbumTitle.has(titleKey)) {
				songByAlbumTitle.set(titleKey, song);
			}
			const artistKey = norm(origArtist);
			if (artistKey && !artistByOriginal.has(artistKey)) {
				artistByOriginal.set(artistKey, song.artist);
			}
		}

		const rawAlbums: Album[] = albumPages.map((r) => {
			const origTitle = r.attributes.name;
			const origArtist = r.attributes.artistName;
			const exactSong = songByAlbumKey.get(`${norm(origArtist)}::${norm(origTitle)}`);
			const titleSong = exactSong ?? songByAlbumTitle.get(norm(origTitle));
			const title = titleSong ? titleSong.album : albumMap.get(`${origArtist}::${origTitle}`) ?? origTitle;
			const artist =
				artistMap.get(origArtist) ?? artistByOriginal.get(norm(origArtist)) ?? origArtist;
			return {
				id: r.id,
				title,
				artist,
				artworkUrl: artworkTemplate(r.attributes.artwork?.url),
				year: r.attributes.releaseDate?.slice(0, 4),
				trackCount: r.attributes.trackCount ?? 0,
			};
		});

		const albums = enrichAndCleanAlbums(mergeDuplicateAlbums(rawAlbums), songs);

		const playlists: Playlist[] = playlistPages.map((r) => ({
			id: r.id,
			name: this.localizer.localizePlaylistName(r.attributes.name, mode),
			artworkUrl: artworkTemplate(r.attributes.artwork?.url),
		}));

		assignPrimaryArtists(albums, songs);

		return {
			songs,
			albums,
			playlists,
			artists: deriveArtists(albums, songs),
			fetchedAt: Date.now(),
			schema: LIBRARY_SCHEMA,
			language: lang,
		};
	}

	/** Synchronously peek disk-cached tracks for instant zero-flicker detail restore. */
	peekCachedTracks(kind: 'album' | 'playlist', id: string): Track[] | undefined {
		return this.trackCache.get(`${kind}:${id}:${this.language()}`);
	}

	/** Tracks of an album or playlist, used to build the play queue. */
	async tracksOf(kind: 'album' | 'playlist', id: string): Promise<Track[]> {
		const lang = this.language();
		const key = `${kind}:${id}:${lang}`;
		const cached = this.trackCache.get(key);
		if (cached) {
			return cached;
		}
		const path =
			kind === 'album' ? `/v1/me/library/albums/${id}/tracks` : `/v1/me/library/playlists/${id}/tracks`;
		const rows = await this.withAuth((dev, user) => paginate<SongAttrs>(path, dev, user, lang));
		const rawTracks: Track[] = rows.map((r) => ({
			id: r.id,
			catalogId: r.attributes.playParams?.catalogId ? String(r.attributes.playParams.catalogId) : undefined,
			title: r.attributes.name,
			artist: r.attributes.artistName,
			album: r.attributes.albumName,
			durationMs: r.attributes.durationInMillis,
			artworkUrl: artworkTemplate(r.attributes.artwork?.url),
			trackNumber: r.attributes.trackNumber,
		}));
		const { tracks } = await this.localizer.localizeTracks(
			rawTracks,
			normalizeMetadataLanguage(lang),
		);
		this.trackCache.set(key, tracks);
		return tracks;
	}

	/**
	 * Looks up artwork and basic metadata by title/artist in the catalog. Used for
	 * tracks the Windows client plays from its own album queue, which may not be in
	 * the user's library snapshot.
	 */
	async artworkForTrack(
		title: string,
		artist: string,
	): Promise<{ artworkUrl?: string; album?: string; artist?: string } | undefined> {
		const term = `${title} ${artist}`.trim();
		if (!term) {
			return undefined;
		}
		const searchRows = async (query: string, lang?: string): Promise<ApiResource<SongAttrs>[]> => {
			if (!query) {
				return [];
			}
			const base = `/v1/catalog/${this.tokens.storefrontId}/search?term=${encodeURIComponent(query)}&types=songs&limit=8`;
			const path = lang ? withLanguage(base, lang) : base;
			const body = await this.withAuth((dev, user) =>
				apiGet<{ results?: { songs?: { data?: ApiResource<SongAttrs>[] } } }>(path, dev, user),
			);
			return body.results?.songs?.data ?? [];
		};
		let rows = await searchRows(term, this.language());
		if (!rows.length) {
			rows = await searchRows(term);
		}
		if (!rows.length && title.trim() && title.trim() !== term) {
			rows = await searchRows(title.trim());
		}
		if (!rows.length) {
			return undefined;
		}
		const norm = (value: string | undefined) => (value ?? '').trim().toLowerCase().normalize('NFKC');
		const targetTitle = norm(title);
		const targetArtist = norm(artist);
		const score = (row: ApiResource<SongAttrs>): number => {
			const name = norm(row.attributes.name);
			const by = norm(row.attributes.artistName);
			let value = 0;
			if (name === targetTitle) {
				value += 4;
			} else if (name && (name.includes(targetTitle) || targetTitle.includes(name))) {
				value += 2;
			}
			if (by && targetArtist && (by.includes(targetArtist) || targetArtist.includes(by))) {
				value += 2;
			}
			return value;
		};
		let best = rows[0];
		let bestScore = score(best);
		for (const row of rows.slice(1)) {
			const candidate = score(row);
			if (candidate > bestScore) {
				best = row;
				bestScore = candidate;
			}
		}
		const attrs = best.attributes;
		const mode = normalizeMetadataLanguage(this.language());
		if (mode !== 'storefront') {
			const track: Track = {
				id: `cat:${best.id}`,
				catalogId: best.id ? String(best.id) : undefined,
				title: attrs.name ?? '',
				artist: attrs.artistName ?? '',
				album: attrs.albumName ?? '',
				durationMs: attrs.durationInMillis ?? 0,
			};
			const localized = (await this.localizer.localizeTracks([track], mode)).tracks[0];
			return {
				artworkUrl: artworkTemplate(attrs.artwork?.url),
				album: localized.album || undefined,
				artist: localized.artist || undefined,
			};
		}
		return {
			artworkUrl: artworkTemplate(attrs.artwork?.url),
			album: attrs.albumName || undefined,
			artist: attrs.artistName || undefined,
		};
	}

	/**
	 * Resolves library song ids to their catalog song ids. Used for tracks restored
	 * from older caches that predate `Track.catalogId`.
	 */
	async catalogIdsOf(ids: string[]): Promise<Record<string, string>> {
		const unique = [...new Set(ids.filter(Boolean))];
		const out: Record<string, string> = {};
		for (let i = 0; i < unique.length; i += 50) {
			const chunk = unique.slice(i, i + 50);
			const path = `/v1/me/library/songs?ids=${chunk.map(encodeURIComponent).join(',')}`;
			const body = await this.withAuth((dev, user) => apiGet<Paged<SongAttrs>>(path, dev, user));
			for (const row of body.data ?? []) {
				const catalogId = row.attributes?.playParams?.catalogId;
				if (catalogId) {
					out[row.id] = String(catalogId);
				}
			}
		}
		return out;
	}

	/** Queries catalog `audioTraits` (`hi-res-lossless`, `lossless`, `atmos`, `lossy-stereo`). */
	async songAudioTraits(catalogId: string): Promise<string[]> {
		const path = `/v1/catalog/${this.tokens.storefrontId}/songs/${encodeURIComponent(catalogId)}?extend=audioTraits`;
		const body = await this.withAuth((dev, user) =>
			apiGet<{ data?: { attributes?: { audioTraits?: string[] } }[] }>(path, dev, user),
		);
		const traits = body.data?.[0]?.attributes?.audioTraits;
		return Array.isArray(traits) ? traits : [];
	}

	async searchCatalog(query: string, limit = 15): Promise<CatalogSearchResult> {
		return this.catalog.search(query, limit);
	}

	async loadForYou(libraryHint?: Library): Promise<ForYouData> {
		return this.catalog.loadForYou(libraryHint);
	}

	async catalogTracksOf(kind: 'album' | 'playlist', catalogId: string): Promise<Track[]> {
		return this.catalog.catalogTracksOf(kind, catalogId);
	}

	async resolveFullAlbum(input: ResolveFullAlbumInput): Promise<ResolvedFullAlbum | undefined> {
		return this.catalog.resolveFullAlbum(input);
	}

	async catalogArtistDetail(catalogId: string): Promise<CatalogArtistDetail> {
		return this.catalog.catalogArtistDetail(catalogId);
	}

	async resolveCatalogArtist(input: ResolveCatalogArtistInput): Promise<CatalogArtistDetail | undefined> {
		return this.catalog.resolveCatalogArtist(input);
	}

	async addToLibrary(
		kind: 'song' | 'album' | 'playlist',
		catalogId: string,
	): Promise<{ libraryId?: string }> {
		const plural = kind === 'song' ? 'songs' : kind === 'album' ? 'albums' : 'playlists';
		const path = `/v1/me/library?ids[${plural}]=${encodeURIComponent(catalogId)}`;
		const add = (host: 'api' | 'amp') =>
			this.withAuth((dev, user) =>
				apiRequest<{ data?: { id?: string }[] }>({
					host,
					method: 'POST',
					path,
					developer: dev,
					user,
				}),
			);
		let res: { data?: { id?: string }[] } | undefined;
		try {
			res = await add('api');
		} catch (err) {
			if (
				err instanceof ApiHttpError &&
				(err.status === 400 || err.status === 403 || err.status === 404 || err.status === 405)
			) {
				res = await add('amp');
			} else {
				throw err;
			}
		}
		return { libraryId: res?.data?.[0]?.id };
	}

	async removeFromLibrary(
		songId: string,
		meta?: { title?: string; artist?: string; catalogId?: string },
	): Promise<void> {
		let realId = songId;
		if (realId.startsWith('cat:')) {
			const catalogId = meta?.catalogId ?? realId.slice(4);
			const rows = await this.withAuth((dev, user) =>
				paginate<SongAttrs>('/v1/me/library/songs', dev, user, this.language()),
			);
			const match = rows.find((row) => {
				const rowCatalogId = row.attributes?.playParams?.catalogId;
				return rowCatalogId !== undefined && String(rowCatalogId) === String(catalogId);
			});
			if (!match) {
				throw new Error('歌曲尚未同步到云端资料库，请稍后刷新后重试');
			}
			realId = match.id;
		}
		const path = `/v1/me/library/songs/${encodeURIComponent(realId)}`;
		const remove = (host: 'api' | 'amp') =>
			this.withAuth((dev, user) =>
				apiRequest({ host, method: 'DELETE', path, developer: dev, user }),
			);
		try {
			await remove('amp');
		} catch (err) {
			if (err instanceof ApiHttpError && err.status === 404) {
				return;
			}
			if (err instanceof ApiHttpError && (err.status === 405 || err.status === 400)) {
				try {
					await remove('api');
				} catch (fallbackErr) {
					if (fallbackErr instanceof ApiHttpError && fallbackErr.status === 404) {
						return;
					}
					throw fallbackErr;
				}
				return;
			}
			throw err;
		}
	}
}

export function mergeDuplicateAlbums(albums: Album[]): Album[] {
	const byKey = new Map<string, Album>();
	for (const album of albums) {
		const key = `${(album.artist ?? '').trim()}\u0000${album.title}`;
		const kept = byKey.get(key);
		if (!kept || album.trackCount > kept.trackCount) {
			byKey.set(key, album);
		}
	}
	return [...byKey.values()];
}

/**
 * Backfills missing album artwork/artist from matching library songs and drops
 * Apple Music's empty `trackCount: 0` ghost shells that have no songs and no cover.
 */
export function enrichAndCleanAlbums(albums: Album[], songs: Track[]): Album[] {
	const songByNormAlbum = new Map<string, Track>();
	const norm = (s: string | undefined) => (s ?? '').trim().toLowerCase().replace(/\s+/g, '');
	for (const song of songs) {
		const key = norm(song.album);
		if (key && !songByNormAlbum.has(key)) {
			songByNormAlbum.set(key, song);
		}
	}
	const out: Album[] = [];
	for (const album of albums) {
		const fallback = !album.artworkUrl || !album.artist ? songByNormAlbum.get(norm(album.title)) : undefined;
		const artworkUrl = album.artworkUrl || fallback?.artworkUrl;
		const artist = album.artist || fallback?.artist || '';
		// Drop completely empty Apple Music shell records (0 tracks, 0 matching songs, no artwork)
		if (album.trackCount === 0 && !fallback && !artworkUrl) {
			continue;
		}
		out.push({ ...album, artist, artworkUrl });
	}
	return out;
}

const PROTECTED_BANDS = new Set([
	'tyler, the creator',
	'earth, wind & fire',
	'simon & garfunkel',
	'hall & oates',
	'daryl hall & john oates',
	'above & beyond',
	'mumford & sons',
	'brooks & dunn',
	'chase & status',
	'tegan and sara',
	'florence + the machine',
	'of monsters and men',
]);

/**
 * Extracts the primary artist from a collaboration credit string (e.g.
 * `"Charlie Puth & Hikaru Utada"` -> `"Charlie Puth"`, `"DAOKO×米津玄師"` -> `"DAOKO"`),
 * while preserving genuine band names containing `,` or `&` (e.g. `"Tyler, The Creator"`,
 * `"Earth, Wind & Fire"`, `"Tom Petty & The Heartbreakers"`).
 */
export function primaryArtistOf(raw: string | undefined): string {
	const s = (raw ?? '').trim();
	if (!s) {
		return '';
	}
	if (PROTECTED_BANDS.has(s.toLowerCase())) {
		return s;
	}
	const clean = s
		.replace(/\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring|with)\s+[^\)\]]*[\)\]]/gi, '')
		.replace(/\s+(?:feat\.?|ft\.?|featuring|with)\s+.+$/i, '')
		.trim();
	if (PROTECTED_BANDS.has(clean.toLowerCase())) {
		return clean;
	}
	const match = clean.match(/^(.*?)(?:\s*(?:&(?!\s+The\b)|,(?!\s+The\b)|×|、|\s+[xX]\s+)\s*)/);
	if (match && match[1] && match[1].trim().length >= 1) {
		return match[1].trim();
	}
	return clean;
}

/**
 * Populates `primaryArtist` on every album and song so collaborations (e.g.
 * `"Charlie Puth & Coco Jones"`, `"Charlie Puth & Hikaru Utada"`) group cleanly
 * under the primary artist while preserving the full collaboration credit for display.
 * When a track belongs to an album with a non-compilation album artist that appears
 * in the track's credit, that album's primary artist takes priority (handling cases
 * like `"Shota Shimizu & Miliyah"` on `"Miliyah"`'s album or `"m-flo loves YOSHIKA"`).
 */
export function assignPrimaryArtists(albums: Album[], songs: Track[]): void {
	const albumPrimaryByTitle = new Map<string, string>();
	for (const album of albums) {
		const raw = (album.artist ?? '').trim();
		const primary = primaryArtistOf(raw);
		album.primaryArtist = primary || raw;
		const titleKey = (album.title ?? '').trim().toLowerCase();
		if (titleKey && primary && !/^various artists$/i.test(raw) && !albumPrimaryByTitle.has(titleKey)) {
			albumPrimaryByTitle.set(titleKey, primary);
		}
	}
	for (const song of songs) {
		const raw = (song.artist ?? '').trim();
		if (!raw) {
			song.primaryArtist = '';
			continue;
		}
		const albumPrimary = albumPrimaryByTitle.get((song.album ?? '').trim().toLowerCase());
		if (albumPrimary && raw.toLowerCase().includes(albumPrimary.toLowerCase())) {
			song.primaryArtist = albumPrimary;
		} else {
			song.primaryArtist = primaryArtistOf(raw) || raw;
		}
	}
}

export function deriveArtists(albums: Album[], songs: Track[]): Artist[] {
	const map = new Map<string, Artist>();
	const add = (name: string | undefined, field: 'trackCount' | 'albumCount', artworkUrl?: string) => {
		const key = (name ?? '').trim();
		if (!key) {
			return;
		}
		const entry = map.get(key) ?? { name: key, trackCount: 0, albumCount: 0 };
		entry[field] += 1;
		if (!entry.artworkUrl && artworkUrl) {
			entry.artworkUrl = artworkUrl;
		}
		map.set(key, entry);
	};
	for (const album of albums) {
		add(album.primaryArtist || primaryArtistOf(album.artist), 'albumCount', album.artworkUrl);
	}
	for (const song of songs) {
		add(song.primaryArtist || primaryArtistOf(song.artist), 'trackCount', song.artworkUrl);
	}
	return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export { ORIGIN };
