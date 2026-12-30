import { diagnostics } from '../diagnostics';
import type {
	CatalogAlbum,
	CatalogArtist,
	CatalogArtistDetail,
	CatalogPlaylist,
	CatalogSearchResult,
	ForYouData,
	Library,
	RecommendationItem,
	RecommendationSection,
	Track,
} from '../core/model';
import { ApiHttpError, apiRequest, TokenManager } from './tokens';
import {
	MetadataLocalizer,
	localizeSystemLabel,
	normalizeMetadataLanguage,
	type MetadataLanguageMode,
} from './metadata-localize';

export interface CatalogClientOptions {
	tokens: TokenManager;
	tryUserToken?: () => Promise<string | undefined>;
	refreshUserToken?: () => Promise<string | undefined>;
	language?: () => string;
	localizer?: MetadataLocalizer;
}

export interface ResolveFullAlbumInput {
	albumId?: string;
	title: string;
	artist?: string;
	year?: string;
	libraryTracks?: Track[];
}

export interface ResolvedFullAlbum {
	catalogAlbumId: string;
	title?: string;
	artist?: string;
	tracks: Track[];
}

export interface ResolveCatalogArtistInput {
	name: string;
	catalogSongId?: string;
	songTitle?: string;
}

interface Artwork {
	url?: string;
}

interface ResourceAttributes {
	name?: string;
	artistName?: string;
	albumName?: string;
	durationInMillis?: number;
	artwork?: Artwork;
	trackNumber?: number;
	url?: string;
	curatorName?: string;
	releaseDate?: string;
	trackCount?: number;
	genreNames?: string[];
	description?: string | { short?: string; standard?: string };
	playParams?: { catalogId?: string };
}

interface Resource {
	id: string;
	type?: string;
	attributes?: ResourceAttributes;
	relationships?: {
		albums?: { data?: { id?: string; attributes?: ResourceAttributes }[] };
		artists?: { data?: { id?: string; attributes?: ResourceAttributes }[] };
		contents?: { data?: Resource[] };
	};
}

interface PagedResources {
	data?: Resource[];
	next?: string;
	included?: Resource[];
}

interface ChartEntry {
	name?: string;
	data?: Resource[];
}

interface ChartsResponse {
	results?: {
		songs?: ChartEntry | ChartEntry[];
		albums?: ChartEntry | ChartEntry[];
		playlists?: ChartEntry | ChartEntry[];
	};
}

interface RecGroup {
	id?: string;
	type?: string;
	attributes?: {
		title?: string | { stringForDisplay?: string; string?: string };
		isGroupRecommendation?: boolean;
	};
	relationships?: {
		contents?: { data?: Resource[] };
		recommendations?: { data?: RecGroup[] };
	};
}

interface RecommendationsResponse {
	data?: RecGroup[];
	included?: Resource[];
}

const MAX_PERSONALIZED_SECTIONS = 12;
const MAX_PERSONALIZED_ITEMS = 20;

function withLanguage(path: string, language: string | undefined): string {
	if (!language || language === 'storefront' || /[?&]l=/.test(path)) {
		return path;
	}
	const effective = language === 'zh-en' ? 'en-US' : language;
	return `${path}${path.includes('?') ? '&' : '?'}l=${encodeURIComponent(effective)}`;
}

function pathOf(next: string): string {
	if (/^https?:\/\//i.test(next)) {
		try {
			const url = new URL(next);
			return `${url.pathname}${url.search}`;
		} catch {
			return next;
		}
	}
	return next;
}

function normalizeArtwork(url: string | undefined): string | undefined {
	if (!url) {
		return undefined;
	}
	// Apple's public iTunes API returns fixed pixel sizes; normalize to the same
	// `{w}x{h}` template the catalog API uses.
	return url.replace(/\/\d+x\d+/, '/{w}x{h}');
}

function descriptionOf(
	description: string | { short?: string; standard?: string } | undefined,
): string | undefined {
	if (!description) {
		return undefined;
	}
	if (typeof description === 'string') {
		return description;
	}
	return description.short || description.standard || undefined;
}

function albumCatalogIdOf(r: Resource): string | undefined {
	const related = r.relationships?.albums?.data?.[0]?.id;
	if (related) {
		return String(related);
	}
	const url = r.attributes?.url;
	if (url) {
		const match = url.match(/\/album\/[^/]+\/(\d+)/);
		if (match) {
			return match[1];
		}
	}
	return undefined;
}

function mapCatalogSong(r: Resource): Track | undefined {
	const attrs = r.attributes;
	if (!r.id || !attrs?.name) {
		return undefined;
	}
	const isLibrarySong = r.type === 'library-songs' || String(r.id).startsWith('i.');
	const catalogId = isLibrarySong
		? attrs.playParams?.catalogId
			? String(attrs.playParams.catalogId)
			: undefined
		: String(r.id);
	return {
		id: isLibrarySong ? String(r.id) : `cat:${String(r.id)}`,
		catalogId,
		title: attrs.name,
		artist: attrs.artistName ?? '',
		album: attrs.albumName ?? '',
		durationMs: attrs.durationInMillis ?? 0,
		artworkUrl: normalizeArtwork(attrs.artwork?.url),
		trackNumber: attrs.trackNumber,
		albumCatalogId: albumCatalogIdOf(r),
	};
}

function mapCatalogAlbum(r: Resource): CatalogAlbum | undefined {
	const attrs = r.attributes;
	if (!r.id || !attrs?.name) {
		return undefined;
	}
	return {
		id: String(r.id),
		title: attrs.name,
		artist: attrs.artistName ?? '',
		artworkUrl: normalizeArtwork(attrs.artwork?.url),
		year: attrs.releaseDate?.slice(0, 4),
		trackCount: attrs.trackCount,
	};
}

function mapCatalogArtist(r: Resource): CatalogArtist | undefined {
	const attrs = r.attributes;
	if (!r.id || !attrs?.name) {
		return undefined;
	}
	return {
		id: String(r.id),
		name: attrs.name,
		artworkUrl: normalizeArtwork(attrs.artwork?.url),
		genres: attrs.genreNames,
	};
}

function mapCatalogPlaylist(r: Resource): CatalogPlaylist | undefined {
	const attrs = r.attributes;
	if (!r.id || !attrs?.name) {
		return undefined;
	}
	return {
		id: String(r.id),
		name: attrs.name,
		curatorName: attrs.curatorName,
		description: descriptionOf(attrs.description),
		artworkUrl: normalizeArtwork(attrs.artwork?.url),
	};
}

function normText(value: string | undefined): string {
	return (value ?? '').trim().toLowerCase().replace(/\s+/g, ' ').normalize('NFKC');
}

function stripAlbumEdition(value: string | undefined): string {
	return normText(value)
		.replace(/\s*[\[(][^\]()]*\b(deluxe|remaster(?:ed)?|expanded|special|bonus|anniversary|edition|version|explicit|clean|single|ep|live|acoustic|soundtrack|feat\.?|ft\.?)[^\]()]*[\])]\s*/gi, ' ')
		.replace(/\s*-\s*(single|ep)\s*$/i, '')
		.replace(/\s+/g, ' ')
		.trim();
}

function isVariousArtist(artist: string | undefined): boolean {
	const n = normText(artist);
	return !n || n === 'various artists' || n === 'various' || n === '群星' || n === 'va';
}

function scoreCatalogAlbumCandidate(
	candidate: CatalogAlbum,
	targetTitles: string[],
	targetArtists: string[],
	year?: string,
	minTrackCount?: number,
): number {
	const candTitle = normText(candidate.title);
	const candStripped = stripAlbumEdition(candidate.title);
	const candArtist = normText(candidate.artist);
	if (!candTitle) {
		return -100;
	}
	let titleScore = 0;
	for (const rawTarget of targetTitles) {
		const target = normText(rawTarget);
		if (!target) {
			continue;
		}
		if (candTitle === target) {
			titleScore = Math.max(titleScore, 12);
			continue;
		}
		const targetStripped = stripAlbumEdition(target);
		if (targetStripped && candStripped === targetStripped) {
			titleScore = Math.max(titleScore, 9);
			continue;
		}
		if (
			(targetStripped && candStripped && (candStripped.includes(targetStripped) || targetStripped.includes(candStripped))) ||
			candTitle.includes(target) ||
			target.includes(candTitle)
		) {
			titleScore = Math.max(titleScore, 5);
		}
	}
	if (titleScore === 0) {
		return -10;
	}

	let artistScore = 0;
	const concreteArtists = targetArtists.map(normText).filter((a) => !isVariousArtist(a));
	if (concreteArtists.length === 0) {
		artistScore = isVariousArtist(candArtist) ? 3 : 1;
	} else if (candArtist) {
		for (const targetArtist of concreteArtists) {
			if (candArtist === targetArtist) {
				artistScore = Math.max(artistScore, 7);
			} else if (candArtist.includes(targetArtist) || targetArtist.includes(candArtist)) {
				artistScore = Math.max(artistScore, 4);
			}
		}
		if (artistScore === 0 && !isVariousArtist(candArtist)) {
			artistScore = -4;
		}
	}

	let bonus = 0;
	if (year && candidate.year && candidate.year === year) {
		bonus += 2;
	}
	if (minTrackCount && candidate.trackCount) {
		if (candidate.trackCount >= minTrackCount) {
			bonus += 2;
		} else {
			bonus -= 2;
		}
	}
	const targetLooksLikeSingle = targetTitles.some((t) => /\s-\s*single$/i.test(t.trim()));
	if (!targetLooksLikeSingle && /\s-\s*single$/i.test(candidate.title.trim())) {
		bonus -= 4;
	}
	return titleScore + artistScore + bonus;
}

function chartOf(entry: ChartEntry | ChartEntry[] | undefined): ChartEntry | undefined {
	if (!entry) {
		return undefined;
	}
	if (Array.isArray(entry)) {
		return entry.find((c) => (c.data?.length ?? 0) > 0) ?? entry[0];
	}
	return entry;
}

export class AppleMusicCatalogClient {
	private readonly tryUserToken?: () => Promise<string | undefined>;
	private readonly refreshUserToken?: () => Promise<string | undefined>;
	private readonly language: () => string;
	private readonly localizer: MetadataLocalizer;

	constructor(opts: CatalogClientOptions) {
		this.tokens = opts.tokens;
		this.tryUserToken = opts.tryUserToken;
		this.refreshUserToken = opts.refreshUserToken;
		this.language = opts.language ?? (() => 'en-US');
		this.localizer =
			opts.localizer ??
			new MetadataLocalizer({
				tryDeveloperToken: () => this.tokens.developerToken().catch(() => undefined),
			});
	}

	private readonly tokens: TokenManager;

	private get storefront(): string {
		return this.tokens.storefrontId;
	}

	private async withDev<T>(fn: (dev: string) => Promise<T>): Promise<T> {
		const dev = await this.tokens.developerToken();
		try {
			return await fn(dev);
		} catch (err) {
			if (err instanceof ApiHttpError && (err.status === 401 || err.status === 403)) {
				this.tokens.invalidateDeveloperToken();
				const freshDev = await this.tokens.developerToken();
				return await fn(freshDev);
			}
			throw err;
		}
	}

	private async withOptionalUser<T>(fn: (dev: string, user?: string) => Promise<T>): Promise<T> {
		const dev = await this.tokens.developerToken();
		let user: string | undefined;
		try {
			user = await this.tryUserToken?.();
		} catch {
			user = undefined;
		}
		if (!user || !user.trim()) {
			user = undefined;
		}
		try {
			return await fn(dev, user);
		} catch (err) {
			if (err instanceof ApiHttpError && (err.status === 401 || err.status === 403)) {
				this.tokens.invalidateDeveloperToken();
				let freshUser = user;
				if (user && this.refreshUserToken) {
					try {
						freshUser = await this.refreshUserToken();
					} catch {
						freshUser = user;
					}
					if (!freshUser || !freshUser.trim()) {
						freshUser = undefined;
					}
				}
				const freshDev = await this.tokens.developerToken();
				return await fn(freshDev, freshUser);
			}
			throw err;
		}
	}

	private async requestApiThenAmp<T>(
		path: string,
		developer: string,
		user?: string,
	): Promise<T | undefined> {
		try {
			return await apiRequest<T>({ path, developer, user, method: 'GET', host: 'api' });
		} catch {
			return await apiRequest<T>({ path, developer, user, method: 'GET', host: 'amp' });
		}
	}

	async search(query: string, limit = 15): Promise<CatalogSearchResult> {
		const q = query.trim();
		const empty: CatalogSearchResult = {
			query: q,
			songs: [],
			albums: [],
			artists: [],
			playlists: [],
		};
		if (!q) {
			return empty;
		}
		const lang = this.language();
		const hasLang = !!lang && lang !== 'storefront';
		const basePath = `/v1/catalog/${this.storefront}/search?term=${encodeURIComponent(q)}&types=songs,albums,artists,playlists&limit=${limit}`;
		const path = withLanguage(basePath, lang);
		const fetchSearch = async (p: string) =>
			this.withDev((dev) =>
				apiRequest<{
					results?: {
						songs?: { data?: Resource[] };
						albums?: { data?: Resource[] };
						artists?: { data?: Resource[] };
						playlists?: { data?: Resource[] };
					};
				}>({ path: p, developer: dev, method: 'GET', host: 'api' }),
			);

		try {
			let body = await fetchSearch(path);
			let results = body?.results;
			const countOf = (r: typeof results) =>
				(r?.songs?.data?.length ?? 0) +
				(r?.albums?.data?.length ?? 0) +
				(r?.artists?.data?.length ?? 0) +
				(r?.playlists?.data?.length ?? 0);
			if (countOf(results) === 0 && hasLang) {
				body = await fetchSearch(basePath);
				results = body?.results;
			}
			return await this.localizeSearchResult(
				{
					query: q,
					songs: (results?.songs?.data ?? []).map(mapCatalogSong).filter((t): t is Track => !!t),
					albums: (results?.albums?.data ?? []).map(mapCatalogAlbum).filter((a): a is CatalogAlbum => !!a),
					artists: (results?.artists?.data ?? [])
						.map(mapCatalogArtist)
						.filter((a): a is CatalogArtist => !!a),
					playlists: (results?.playlists?.data ?? [])
						.map(mapCatalogPlaylist)
						.filter((p): p is CatalogPlaylist => !!p),
				},
				normalizeMetadataLanguage(lang),
			);
		} catch (err) {
			diagnostics.warn(
				'catalog',
				`Apple Music catalog search failed, falling back to iTunes Search: ${err instanceof Error ? err.message : String(err)}`,
			);
			const fallback = await this.searchItunesFallback(q, limit, empty);
			const mode = normalizeMetadataLanguage(lang);
			if (mode !== 'storefront' && fallback.songs.length) {
				fallback.songs = (await this.localizer.localizeTracks(fallback.songs, mode)).tracks;
			}
			return fallback;
		}
	}

	private async localizeSearchResult(
		result: CatalogSearchResult,
		mode: MetadataLanguageMode,
	): Promise<CatalogSearchResult> {
		if (mode === 'storefront') {
			return result;
		}
		const [{ tracks }, localizedAlbums, localizedArtists, localizedPlaylists] = await Promise.all([
			this.localizer.localizeTracks(result.songs, mode),
			this.localizer.localizeCatalogItems(
				result.albums.map((album) => ({
					kind: 'album' as const,
					id: album.id,
					title: album.title,
					subtitle: album.artist,
				})),
				mode,
			),
			this.localizer.localizeCatalogItems(
				result.artists.map((artist) => ({
					kind: 'artist' as const,
					id: artist.id,
					title: artist.name,
					subtitle: artist.name,
				})),
				mode,
			),
			this.localizer.localizeCatalogItems(
				result.playlists.map((playlist) => ({
					kind: 'playlist' as const,
					id: playlist.id,
					title: playlist.name,
					subtitle: playlist.curatorName ?? '',
				})),
				mode,
			),
		]);
		return {
			query: result.query,
			songs: tracks,
			albums: result.albums.map((album, index) => ({
				...album,
				title: localizedAlbums[index]?.title ?? album.title,
				artist: localizedAlbums[index]?.subtitle || album.artist,
			})),
			artists: result.artists.map((artist, index) => ({
				...artist,
				name: localizedArtists[index]?.title ?? artist.name,
			})),
			playlists: result.playlists.map((playlist, index) => ({
				...playlist,
				name: localizedPlaylists[index]?.title ?? playlist.name,
				curatorName:
					playlist.curatorName !== undefined
						? localizedPlaylists[index]?.subtitle || playlist.curatorName
						: playlist.curatorName,
			})),
		};
	}

	private async searchItunesFallback(
		query: string,
		limit: number,
		empty: CatalogSearchResult,
	): Promise<CatalogSearchResult> {
		const params = new URLSearchParams({
			term: query,
			country: this.storefront || 'us',
			entity: 'song',
			limit: String(limit),
		});
		try {
			const res = await fetch(`https://itunes.apple.com/search?${params.toString()}`);
			if (!res.ok) {
				return empty;
			}
			const body = (await res.json()) as {
				results?: {
					trackId?: number;
					trackName?: string;
					artistName?: string;
					collectionName?: string;
					collectionId?: number;
					trackTimeMillis?: number;
					trackNumber?: number;
					artworkUrl100?: string;
				}[];
			};
			const songs: Track[] = [];
			for (const item of body.results ?? []) {
				if (item.trackId === undefined || !item.trackName) {
					continue;
				}
				const catalogId = String(item.trackId);
				songs.push({
					id: `cat:${catalogId}`,
					catalogId,
					title: item.trackName,
					artist: item.artistName ?? '',
					album: item.collectionName ?? '',
					durationMs: item.trackTimeMillis ?? 0,
					artworkUrl: normalizeArtwork(item.artworkUrl100),
					trackNumber: item.trackNumber,
					albumCatalogId: item.collectionId !== undefined ? String(item.collectionId) : undefined,
				});
			}
			return { ...empty, songs };
		} catch {
			return empty;
		}
	}

	async catalogTracksOf(kind: 'album' | 'playlist', catalogId: string): Promise<Track[]> {
		const lang = this.language();
		const mode = normalizeMetadataLanguage(lang);
		const encodedId = encodeURIComponent(catalogId);
		const isLibraryId =
			(kind === 'album' && catalogId.startsWith('l.')) ||
			(kind === 'playlist' && catalogId.startsWith('p.'));
		const basePath = isLibraryId
			? kind === 'album'
				? `/v1/me/library/albums/${encodedId}/tracks?limit=100`
				: `/v1/me/library/playlists/${encodedId}/tracks?limit=100`
			: kind === 'album'
				? `/v1/catalog/${this.storefront}/albums/${encodedId}/tracks?limit=100`
				: `/v1/catalog/${this.storefront}/playlists/${encodedId}/tracks?limit=100`;
		// In `zh-en` mode, fetch storefront-native titles first so Kanji titles (e.g. "道")
		// are not romanized by `?l=en-US` and `MetadataLocalizer` preserves `nativeTitle`
		// for reliable macOS/Windows local library matching.
		const reqLang = mode === 'zh-en' ? 'storefront' : lang;
		let rawTracks: Track[] = [];
		try {
			const tracks = await this.withOptionalUser(async (dev, user) => {
				if (isLibraryId && !user) {
					return [];
				}
				const out: Track[] = [];
				let next: string | undefined = withLanguage(basePath, reqLang);
				for (let pageIndex = 0; pageIndex < 2 && next; pageIndex += 1) {
					const reqPath = pathOf(next);
					const page: PagedResources | undefined = user
						? await this.requestApiThenAmp<PagedResources>(reqPath, dev, user)
						: await apiRequest<PagedResources>({
								path: reqPath,
								developer: dev,
								method: 'GET',
								host: 'api',
							});
					for (const row of page?.data ?? []) {
						const track = mapCatalogSong(row);
						if (track) {
							if (kind === 'album' && !isLibraryId && !track.albumCatalogId) {
								track.albumCatalogId = catalogId;
							}
							out.push(track);
						}
						if (out.length >= 200) {
							return out;
						}
					}
					next = page?.next ? pathOf(page.next) : undefined;
				}
				return out;
			});
			rawTracks = tracks ?? [];
		} catch (err) {
			if (kind === 'album' && !isLibraryId && /^\d+$/.test(catalogId)) {
				diagnostics.warn(
					'catalog',
					`catalog album tracks API failed for ${catalogId}, falling back to iTunes lookup: ${err instanceof Error ? err.message : String(err)}`,
				);
				rawTracks = await this.fetchItunesAlbumTracks(catalogId);
			} else {
				throw err;
			}
		}
		if (mode === 'storefront' || rawTracks.length === 0) {
			return rawTracks;
		}
		return (await this.localizer.localizeTracks(rawTracks, mode)).tracks;
	}

	private async fetchItunesAlbumTracks(collectionId: string): Promise<Track[]> {
		const params = new URLSearchParams({
			id: collectionId,
			entity: 'song',
			country: this.storefront || 'us',
		});
		try {
			const res = await fetch(`https://itunes.apple.com/lookup?${params.toString()}`);
			if (!res.ok) {
				return [];
			}
			const body = (await res.json()) as {
				results?: {
					wrapperType?: string;
					kind?: string;
					trackId?: number;
					trackName?: string;
					artistName?: string;
					collectionName?: string;
					collectionId?: number;
					trackTimeMillis?: number;
					trackNumber?: number;
					discNumber?: number;
					artworkUrl100?: string;
				}[];
			};
			const songs: { track: Track; sortKey: number }[] = [];
			for (const item of body.results ?? []) {
				if (item.wrapperType !== 'track' || item.trackId === undefined || !item.trackName) {
					continue;
				}
				const catalogId = String(item.trackId);
				const disc = item.discNumber ?? 1;
				const trackNumber = item.trackNumber;
				songs.push({
					sortKey: disc * 10000 + (trackNumber ?? 9999),
					track: {
						id: `cat:${catalogId}`,
						catalogId,
						albumCatalogId: item.collectionId !== undefined ? String(item.collectionId) : collectionId,
						title: item.trackName,
						artist: item.artistName ?? '',
						album: item.collectionName ?? '',
						durationMs: item.trackTimeMillis ?? 0,
						artworkUrl: normalizeArtwork(item.artworkUrl100),
						trackNumber,
					},
				});
			}
			songs.sort((a, b) => a.sortKey - b.sortKey);
			return songs.map((s) => s.track);
		} catch {
			return [];
		}
	}

	private async searchCatalogAlbums(query: string, limit = 10): Promise<CatalogAlbum[]> {
		const q = query.trim();
		if (!q) {
			return [];
		}
		const lang = this.language();
		const hasLang = !!lang && lang !== 'storefront';
		const basePath = `/v1/catalog/${this.storefront}/search?term=${encodeURIComponent(q)}&types=albums&limit=${limit}`;
		const fetchAlbums = async (p: string) =>
			this.withDev((dev) =>
				apiRequest<{ results?: { albums?: { data?: Resource[] } } }>({
					path: p,
					developer: dev,
					method: 'GET',
					host: 'api',
				}),
			);
		try {
			let body = await fetchAlbums(withLanguage(basePath, lang));
			let rows = body?.results?.albums?.data ?? [];
			if (!rows.length && hasLang) {
				body = await fetchAlbums(basePath);
				rows = body?.results?.albums?.data ?? [];
			}
			return rows.map(mapCatalogAlbum).filter((a): a is CatalogAlbum => !!a);
		} catch (err) {
			diagnostics.warn(
				'catalog',
				`catalog album search failed, falling back to iTunes search: ${err instanceof Error ? err.message : String(err)}`,
			);
			const params = new URLSearchParams({
				term: q,
				country: this.storefront || 'us',
				entity: 'album',
				limit: String(limit),
			});
			try {
				const res = await fetch(`https://itunes.apple.com/search?${params.toString()}`);
				if (!res.ok) {
					return [];
				}
				const body = (await res.json()) as {
					results?: {
						collectionId?: number;
						collectionName?: string;
						artistName?: string;
						artworkUrl100?: string;
						releaseDate?: string;
						trackCount?: number;
					}[];
				};
				const out: CatalogAlbum[] = [];
				for (const item of body.results ?? []) {
					if (item.collectionId === undefined || !item.collectionName) {
						continue;
					}
					out.push({
						id: String(item.collectionId),
						title: item.collectionName,
						artist: item.artistName ?? '',
						artworkUrl: normalizeArtwork(item.artworkUrl100),
						year: item.releaseDate?.slice(0, 4),
						trackCount: item.trackCount,
					});
				}
				return out;
			} catch {
				return [];
			}
		}
	}

	async resolveFullAlbum(input: ResolveFullAlbumInput): Promise<ResolvedFullAlbum | undefined> {
		const libraryTracks = input.libraryTracks ?? [];
		const tryLoadAlbumId = async (
			catalogAlbumId: string | undefined,
			meta?: { title?: string; artist?: string },
		): Promise<ResolvedFullAlbum | undefined> => {
			if (!catalogAlbumId || catalogAlbumId.startsWith('l.')) {
				return undefined;
			}
			try {
				const tracks = await this.catalogTracksOf('album', catalogAlbumId);
				if (tracks.length > 0) {
					return {
						catalogAlbumId,
						title: meta?.title,
						artist: meta?.artist,
						tracks,
					};
				}
			} catch (err) {
				diagnostics.warn(
					'catalog',
					`failed loading full album ${catalogAlbumId}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			return undefined;
		};

		// 1. Direct albumCatalogId already present on one of the library tracks.
		const directAlbumCatalogId = libraryTracks.find(
			(t) => t.albumCatalogId && !t.albumCatalogId.startsWith('l.'),
		)?.albumCatalogId;
		if (directAlbumCatalogId) {
			const hit = await tryLoadAlbumId(directAlbumCatalogId);
			if (hit) {
				return hit;
			}
		}

		// 2. Library album id (l.xxx) -> exact catalog album via Apple Music library relationship.
		if (input.albumId && input.albumId.startsWith('l.')) {
			try {
				const relPath = `/v1/me/library/albums/${encodeURIComponent(input.albumId)}/catalog`;
				const rel = await this.withOptionalUser(async (dev, user) => {
					if (!user) {
						return undefined;
					}
					return await this.requestApiThenAmp<PagedResources>(relPath, dev, user);
				});
				const first = rel?.data?.[0];
				if (first?.id) {
					const hit = await tryLoadAlbumId(String(first.id), {
						title: first.attributes?.name,
						artist: first.attributes?.artistName,
					});
					if (hit) {
						return hit;
					}
				}
			} catch (err) {
				diagnostics.warn(
					'catalog',
					`library album catalog relationship failed for ${input.albumId}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}

		// 3. Library song catalogId -> parent catalog album via ?include=albums.
		const sampleSongCatalogId = libraryTracks.find((t) => t.catalogId)?.catalogId;
		if (sampleSongCatalogId) {
			try {
				const songPath = `/v1/catalog/${this.storefront}/songs/${encodeURIComponent(sampleSongCatalogId)}?include=albums`;
				const body = await this.withDev((dev) =>
					apiRequest<PagedResources>({ path: songPath, developer: dev, method: 'GET', host: 'api' }),
				);
				const songRow = body?.data?.[0];
				const resolvedAlbumId = songRow ? albumCatalogIdOf(songRow) : undefined;
				if (resolvedAlbumId) {
					const hit = await tryLoadAlbumId(resolvedAlbumId);
					if (hit) {
						return hit;
					}
				}
			} catch (err) {
				diagnostics.warn(
					'catalog',
					`catalog song album lookup failed for ${sampleSongCatalogId}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}

		// 4. Catalog album search + scoring (covers macOS local Music.app library & fallback cases).
		const nativeAlbum = libraryTracks.find((t) => t.nativeAlbum)?.nativeAlbum;
		const nativeArtist = libraryTracks.find((t) => t.nativeArtist)?.nativeArtist;
		const targetTitles = [...new Set([nativeAlbum, input.title, libraryTracks[0]?.album].filter((v): v is string => !!v?.trim()))];
		const targetArtists = [...new Set([nativeArtist, input.artist, libraryTracks[0]?.primaryArtist, libraryTracks[0]?.artist].filter((v): v is string => !!v?.trim()))];
		if (!targetTitles.length) {
			return undefined;
		}
		const queries: string[] = [];
		const pushQuery = (q: string) => {
			const trimmed = q.trim();
			if (trimmed && !queries.includes(trimmed)) {
				queries.push(trimmed);
			}
		};
		if (nativeAlbum) {
			pushQuery(isVariousArtist(nativeArtist) ? nativeAlbum : `${nativeAlbum} ${nativeArtist ?? ''}`);
		}
		if (input.title) {
			pushQuery(isVariousArtist(input.artist) ? input.title : `${input.title} ${input.artist ?? ''}`);
			pushQuery(input.title);
		}

		let bestAlbum: CatalogAlbum | undefined;
		let bestScore = -Infinity;
		for (const q of queries.slice(0, 3)) {
			const candidates = await this.searchCatalogAlbums(q, 10);
			for (const candidate of candidates) {
				const score = scoreCatalogAlbumCandidate(
					candidate,
					targetTitles,
					targetArtists,
					input.year,
					libraryTracks.length || undefined,
				);
				if (score > bestScore) {
					bestScore = score;
					bestAlbum = candidate;
				}
			}
			if (bestScore >= 16) {
				break;
			}
		}

		if (bestAlbum && bestScore >= 8) {
			const hit = await tryLoadAlbumId(bestAlbum.id, {
				title: bestAlbum.title,
				artist: bestAlbum.artist,
			});
			if (hit) {
				return hit;
			}
		}
		return undefined;
	}

	async catalogArtistDetail(catalogId: string): Promise<CatalogArtistDetail> {
		const lang = this.language();
		const mode = normalizeMetadataLanguage(lang);
		const basePath = `/v1/catalog/${this.storefront}/artists/${encodeURIComponent(catalogId)}?views=top-songs,full-albums`;
		const reqLang = mode === 'zh-en' ? 'storefront' : lang;
		const path = withLanguage(basePath, reqLang);
		const body = await this.withDev((dev) =>
			apiRequest<{
				data?: {
					id?: string;
					type?: string;
					attributes?: ResourceAttributes;
					views?: {
						'top-songs'?: { data?: Resource[] };
						'full-albums'?: { data?: Resource[] };
					};
				}[];
			}>({ path, developer: dev, method: 'GET', host: 'api' }),
		);
		const artist = body?.data?.[0];
		const attrs = artist?.attributes;
		const detail: CatalogArtistDetail = {
			id: String(artist?.id ?? catalogId),
			name: attrs?.name ?? '',
			artworkUrl: normalizeArtwork(attrs?.artwork?.url),
			genres: attrs?.genreNames,
			topSongs: (artist?.views?.['top-songs']?.data ?? [])
				.map(mapCatalogSong)
				.filter((t): t is Track => !!t),
			albums: (artist?.views?.['full-albums']?.data ?? [])
				.map(mapCatalogAlbum)
				.filter((a): a is CatalogAlbum => !!a),
		};
		if (mode === 'storefront') {
			return detail;
		}
		const [localizedTracks, localizedAlbums, localizedArtist] = await Promise.all([
			this.localizer.localizeTracks(detail.topSongs, mode),
			this.localizer.localizeCatalogItems(
				detail.albums.map((album) => ({
					kind: 'album' as const,
					id: album.id,
					title: album.title,
					subtitle: album.artist,
				})),
				mode,
			),
			this.localizer.localizeCatalogItems(
				[
					{
						kind: 'artist' as const,
						id: detail.id,
						title: detail.name,
						subtitle: detail.name,
					},
				],
				mode,
			),
		]);
		return {
			...detail,
			name: localizedArtist[0]?.title ?? detail.name,
			topSongs: localizedTracks.tracks,
			albums: detail.albums.map((album, index) => ({
				...album,
				title: localizedAlbums[index]?.title ?? album.title,
				artist: localizedAlbums[index]?.subtitle || album.artist,
			})),
		};
	}

	private async searchCatalogArtists(query: string, limit = 8): Promise<CatalogArtist[]> {
		const q = query.trim();
		if (!q) {
			return [];
		}
		const lang = this.language();
		const hasLang = !!lang && lang !== 'storefront';
		const basePath = `/v1/catalog/${this.storefront}/search?term=${encodeURIComponent(q)}&types=artists&limit=${limit}`;
		const fetchArtists = async (p: string) =>
			this.withDev((dev) =>
				apiRequest<{ results?: { artists?: { data?: Resource[] } } }>({
					path: p,
					developer: dev,
					method: 'GET',
					host: 'api',
				}),
			);
		try {
			let body = await fetchArtists(withLanguage(basePath, lang));
			let rows = body?.results?.artists?.data ?? [];
			if (!rows.length && hasLang) {
				body = await fetchArtists(basePath);
				rows = body?.results?.artists?.data ?? [];
			}
			return rows.map(mapCatalogArtist).filter((a): a is CatalogArtist => !!a);
		} catch (err) {
			diagnostics.warn(
				'catalog',
				`catalog artist search failed, falling back to iTunes search: ${err instanceof Error ? err.message : String(err)}`,
			);
			const params = new URLSearchParams({
				term: q,
				country: this.storefront || 'us',
				entity: 'musicArtist',
				limit: String(limit),
			});
			try {
				const res = await fetch(`https://itunes.apple.com/search?${params.toString()}`);
				if (!res.ok) {
					return [];
				}
				const body = (await res.json()) as {
					results?: {
						artistId?: number;
						artistName?: string;
						primaryGenreName?: string;
					}[];
				};
				const out: CatalogArtist[] = [];
				for (const item of body.results ?? []) {
					if (item.artistId === undefined || !item.artistName) {
						continue;
					}
					out.push({
						id: String(item.artistId),
						name: item.artistName,
						genres: item.primaryGenreName ? [item.primaryGenreName] : undefined,
					});
				}
				return out;
			} catch {
				return [];
			}
		}
	}

	async resolveCatalogArtist(input: ResolveCatalogArtistInput): Promise<CatalogArtistDetail | undefined> {
		const rawName = (input.name ?? '').trim();
		const cleanPrimary = rawName
			.replace(/\s*\((?:feat\.?|ft\.?|featuring|with)\s+[^)]+\)\s*$/i, '')
			.replace(/\s+(?:feat\.?|ft\.?|featuring|with)\s+.+$/i, '')
			.trim();
		const splitMatch = cleanPrimary.match(/^(.*?)(?:\s*(?:&(?!\s+The\b)|,(?!\s+The\b)|×|、|\s+[xX]\s+)\s*)/);
		const primaryName = splitMatch && splitMatch[1]?.trim() ? splitMatch[1].trim() : cleanPrimary;
		const targetNames = [...new Set([rawName, primaryName].map(normText).filter(Boolean))];

		const tryLoadArtistId = async (artistId: string | undefined): Promise<CatalogArtistDetail | undefined> => {
			if (!artistId || !/^\d+$/.test(artistId)) {
				return undefined;
			}
			try {
				return await this.catalogArtistDetail(artistId);
			} catch (err) {
				diagnostics.warn(
					'catalog',
					`failed loading catalog artist ${artistId}: ${err instanceof Error ? err.message : String(err)}`,
				);
				return undefined;
			}
		};

		// 1. Exact resolution via song catalogId -> /songs/{id}?include=artists
		const songId = (input.catalogSongId ?? '').replace(/^cat:/, '').trim();
		if (/^\d+$/.test(songId)) {
			try {
				const songPath = `/v1/catalog/${this.storefront}/songs/${encodeURIComponent(songId)}?include=artists`;
				const body = await this.withDev((dev) =>
					apiRequest<PagedResources>({ path: songPath, developer: dev, method: 'GET', host: 'api' }),
				);
				const relArtists = body?.data?.[0]?.relationships?.artists?.data ?? [];
				const includedById = new Map<string, Resource>();
				for (const inc of body?.included ?? []) {
					if (inc.id) {
						includedById.set(String(inc.id), inc);
					}
				}
				let chosenId: string | undefined;
				if (relArtists.length > 1 && targetNames.length) {
					const matched = relArtists.find((ref) => {
						const name = ref.attributes?.name ?? includedById.get(String(ref.id ?? ''))?.attributes?.name;
						const n = normText(name);
						return !!n && targetNames.some((t) => n === t || n.includes(t) || t.includes(n));
					});
					chosenId = matched?.id ? String(matched.id) : undefined;
				}
				if (!chosenId && relArtists[0]?.id) {
					chosenId = String(relArtists[0].id);
				}
				const hit = await tryLoadArtistId(chosenId);
				if (hit) {
					return hit;
				}
			} catch (err) {
				diagnostics.warn(
					'catalog',
					`catalog song artist lookup failed for ${songId}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}

		// 2. Catalog artist search by display / primary name
		const queries = [...new Set([rawName, primaryName].filter((s) => s && !isVariousArtist(s)))];
		let bestArtist: CatalogArtist | undefined;
		let bestScore = -Infinity;
		for (const q of queries) {
			const candidates = await this.searchCatalogArtists(q, 8);
			candidates.forEach((cand, idx) => {
				const cn = normText(cand.name);
				if (!cn) {
					return;
				}
				let score = 0;
				for (const target of targetNames) {
					if (cn === target) {
						score = Math.max(score, 12);
					} else if (cn.includes(target) || target.includes(cn)) {
						score = Math.max(score, 6);
					}
				}
				if (score === 0 && idx === 0 && candidates.length === 1) {
					score = 4;
				}
				if (idx === 0) {
					score += 1;
				}
				if (score > bestScore) {
					bestScore = score;
					bestArtist = cand;
				}
			});
			if (bestScore >= 12) {
				break;
			}
		}
		if (bestArtist && bestScore >= 6) {
			const hit = await tryLoadArtistId(bestArtist.id);
			if (hit) {
				return hit;
			}
		}

		// 3. Song-title assisted lookup (handles cross-language artist names when song came directly from Music.app)
		const songTitle = (input.songTitle ?? '').trim();
		if (songTitle) {
			try {
				const term = primaryName && !isVariousArtist(primaryName) ? `${songTitle} ${primaryName}` : songTitle;
				const searchRes = await this.search(term, 5);
				const firstSongId = searchRes.songs[0]?.catalogId;
				if (firstSongId && /^\d+$/.test(firstSongId)) {
					const songPath = `/v1/catalog/${this.storefront}/songs/${encodeURIComponent(firstSongId)}?include=artists`;
					const body = await this.withDev((dev) =>
						apiRequest<PagedResources>({ path: songPath, developer: dev, method: 'GET', host: 'api' }),
					);
					const artistId = body?.data?.[0]?.relationships?.artists?.data?.[0]?.id;
					const hit = await tryLoadArtistId(artistId ? String(artistId) : undefined);
					if (hit) {
						return hit;
					}
				}
			} catch {
				// fall through to best-effort artist match
			}
		}

		if (bestArtist) {
			return await tryLoadArtistId(bestArtist.id);
		}
		return undefined;
	}

	async loadForYou(libraryHint?: Library): Promise<ForYouData> {
		const lang = this.language();
		const hasUser = !!(await this.tryUserToken?.().catch(() => undefined));
		const [recResult, chartResult] = await Promise.allSettled([
			hasUser ? this.loadPersonalized(lang) : Promise.resolve({ sections: [], recent: undefined }),
			this.loadCharts(lang),
		]);

		let recSections: RecommendationSection[] = [];
		let recentSection: RecommendationSection | undefined;
		if (recResult.status === 'fulfilled') {
			recSections = recResult.value.sections;
			recentSection = recResult.value.recent;
		} else {
			diagnostics.warn('catalog', 'personalized recommendations unavailable, using editorial charts');
		}

		let chartSections: RecommendationSection[] = [];
		if (chartResult.status === 'fulfilled') {
			chartSections = chartResult.value;
		} else {
			diagnostics.warn('catalog', 'Apple Music charts unavailable');
		}

		const personalized = recSections.length > 0 || !!recentSection;
		const ordered: RecommendationSection[] = [];
		if (recSections.length > 0) {
			ordered.push(...recSections);
			if (recentSection) {
				ordered.push(recentSection);
			}
		} else {
			if (recentSection) {
				ordered.push(recentSection);
			}
			if (libraryHint?.artists?.length) {
				ordered.push(...(await this.loadTasteFallback(libraryHint, lang)));
			}
		}
		ordered.push(...chartSections);

		let sections = dedupeSections(ordered);
		const mode = normalizeMetadataLanguage(lang);
		if (mode !== 'storefront' && sections.length) {
			sections = await Promise.all(
				sections.map(async (section) => ({
					...section,
					title: localizeSystemLabel(section.title, mode),
					subtitle:
						section.subtitle !== undefined
							? localizeSystemLabel(section.subtitle, mode)
							: section.subtitle,
					items: await this.localizer.localizeCatalogItems(section.items, mode),
				})),
			);
		}

		return {
			sections,
			fetchedAt: Date.now(),
			personalized,
		};
	}

	private async loadPersonalized(lang: string): Promise<{
		sections: RecommendationSection[];
		recent?: RecommendationSection;
	}> {
		const [recs, recent] = await Promise.allSettled([
			this.fetchPersonalizedShelves(lang),
			this.fetchRecentPlayed(lang),
		]);
		if (recs.status === 'rejected') {
			diagnostics.warn(
				'catalog',
				`personalized recommendation shelves failed: ${recs.reason instanceof Error ? recs.reason.message : String(recs.reason)}`,
			);
		}
		if (recent.status === 'rejected') {
			diagnostics.warn(
				'catalog',
				`recent played tracks failed: ${recent.reason instanceof Error ? recent.reason.message : String(recent.reason)}`,
			);
		}
		return {
			sections: recs.status === 'fulfilled' ? recs.value : [],
			recent: recent.status === 'fulfilled' ? recent.value : undefined,
		};
	}

	private async fetchPersonalizedShelves(lang: string): Promise<RecommendationSection[]> {
		const path = withLanguage('/v1/me/recommendations?limit=25', lang);
		const body = await this.withOptionalUser(async (dev, user) => {
			if (!user) {
				return undefined;
			}
			return await this.requestApiThenAmp<RecommendationsResponse>(path, dev, user);
		});
		if (!body) {
			return [];
		}
		const included = new Map<string, Resource>();
		const includedGroups = new Map<string, RecGroup>();
		for (const item of body.included ?? []) {
			if (item.type && item.id) {
				included.set(`${item.type}:${item.id}`, item);
				includedGroups.set(`${item.type}:${item.id}`, item as unknown as RecGroup);
			}
		}
		const expandedGroups: RecGroup[] = [];
		for (const top of body.data ?? []) {
			const direct = top.relationships?.contents?.data ?? [];
			const nested = top.relationships?.recommendations?.data ?? [];
			if (Array.isArray(direct) && direct.length > 0) {
				expandedGroups.push(top);
			}
			if (Array.isArray(nested) && nested.length > 0) {
				for (const sub of nested) {
					const resolvedSub =
						!sub.relationships?.contents?.data?.length && sub.type && sub.id
							? includedGroups.get(`${sub.type}:${sub.id}`) ?? sub
							: sub;
					if (resolvedSub.relationships?.contents?.data?.length) {
						expandedGroups.push({
							...resolvedSub,
							attributes: {
								...resolvedSub.attributes,
								title: resolvedSub.attributes?.title ?? top.attributes?.title,
							},
						});
					}
				}
			}
		}
		const sections: RecommendationSection[] = [];
		for (let i = 0; i < expandedGroups.length && sections.length < MAX_PERSONALIZED_SECTIONS; i += 1) {
			const group = expandedGroups[i];
			const rawContents = group.relationships?.contents?.data ?? [];
			if (!Array.isArray(rawContents) || !rawContents.length) {
				continue;
			}
			const items: RecommendationItem[] = [];
			const seen = new Set<string>();
			for (const raw of rawContents) {
				const type = String(raw.type ?? '');
				const resolved =
					!raw.attributes && raw.type && raw.id
						? included.get(`${raw.type}:${raw.id}`) ?? raw
						: raw;
				const fullType = String(resolved.type ?? type);
				if (
					fullType !== 'playlists' &&
					fullType !== 'albums' &&
					fullType !== 'library-playlists' &&
					fullType !== 'library-albums'
				) {
					continue;
				}
				const attrs = resolved.attributes;
				if (!attrs?.name || !resolved.id) {
					continue;
				}
				const id = String(resolved.id);
				const key = `${fullType}:${id}`;
				if (seen.has(key)) {
					continue;
				}
				seen.add(key);
				const isPlaylist = fullType === 'playlists' || fullType === 'library-playlists';
				const isLibrary =
					fullType === 'library-playlists' ||
					fullType === 'library-albums' ||
					id.startsWith('p.') ||
					id.startsWith('l.');
				items.push({
					kind: isPlaylist ? 'playlist' : 'album',
					id,
					isLibrary,
					title: attrs.name,
					subtitle: isPlaylist
						? attrs.curatorName || attrs.artistName || (isLibrary ? '资料库歌单' : 'Apple Music 歌单')
						: attrs.artistName || '专辑',
					artworkUrl: normalizeArtwork(attrs.artwork?.url),
					description: descriptionOf(attrs.description),
				});
			}
			if (!items.length) {
				continue;
			}
			const rawTitle = group.attributes?.title;
			const title =
				(typeof rawTitle === 'string'
					? rawTitle
					: rawTitle?.stringForDisplay || rawTitle?.string || '') || '为你推荐';
			sections.push({
				id: `rec-${group.id ?? i}`,
				title,
				layout: 'shelf',
				items: items.slice(0, MAX_PERSONALIZED_ITEMS),
			});
		}
		return sections;
	}

	private async fetchRecentPlayed(lang: string): Promise<RecommendationSection | undefined> {
		const path = withLanguage('/v1/me/recent/played/tracks?limit=16', lang);
		const body = await this.withOptionalUser(async (dev, user) => {
			if (!user) {
				return undefined;
			}
			return await this.requestApiThenAmp<PagedResources>(path, dev, user);
		});
		if (!body?.data?.length) {
			return undefined;
		}
		const seen = new Set<string>();
		const items: RecommendationItem[] = [];
		for (const row of body.data) {
			const track = mapCatalogSong(row);
			if (!track?.catalogId) {
				continue;
			}
			const key = track.catalogId;
			if (seen.has(key)) {
				continue;
			}
			seen.add(key);
			items.push({
				kind: 'song',
				id: track.id,
				title: track.title,
				subtitle: track.artist,
				artworkUrl: track.artworkUrl,
				track,
			});
		}
		if (items.length < 3) {
			return undefined;
		}
		return {
			id: 'recent-played',
			title: '最近常听',
			layout: 'songs',
			items: items.slice(0, 16),
		};
	}

	private async loadCharts(lang: string): Promise<RecommendationSection[]> {
		const path = withLanguage(
			`/v1/catalog/${this.storefront}/charts?types=songs,albums,playlists&limit=16`,
			lang,
		);
		let body: ChartsResponse | undefined;
		try {
			body = await this.withDev((dev) =>
				apiRequest<ChartsResponse>({ path, developer: dev, method: 'GET', host: 'api' }),
			);
		} catch (err) {
			diagnostics.warn(
				'catalog',
				`Apple Music charts failed: ${err instanceof Error ? err.message : String(err)}`,
			);
			return [];
		}
		const results = body?.results;
		const sections: RecommendationSection[] = [];

		const songsChart = chartOf(results?.songs);
		const songs = (songsChart?.data ?? [])
			.map(mapCatalogSong)
			.filter((t): t is Track => !!t)
			.slice(0, 12);
		if (songs.length) {
			sections.push({
				id: 'charts-songs',
				title: songsChart?.name || 'Apple Music 推荐歌曲',
				subtitle: '热门单曲',
				layout: 'songs',
				items: songs.map((track) => ({
					kind: 'song',
					id: track.id,
					title: track.title,
					subtitle: track.artist,
					artworkUrl: track.artworkUrl,
					track,
				})),
			});
		}

		const playlistsChart = chartOf(results?.playlists);
		const playlists = (playlistsChart?.data ?? [])
			.map(mapCatalogPlaylist)
			.filter((p): p is CatalogPlaylist => !!p)
			.slice(0, 12);
		if (playlists.length) {
			sections.push({
				id: 'charts-playlists',
				title: playlistsChart?.name || 'Apple Music 精选歌单',
				subtitle: '编辑推荐歌单',
				layout: 'shelf',
				items: playlists.map((playlist) => ({
					kind: 'playlist',
					id: playlist.id,
					title: playlist.name,
					subtitle: playlist.curatorName || 'Apple Music',
					artworkUrl: playlist.artworkUrl,
					description: playlist.description,
				})),
			});
		}

		const albumsChart = chartOf(results?.albums);
		const albums = (albumsChart?.data ?? [])
			.map(mapCatalogAlbum)
			.filter((a): a is CatalogAlbum => !!a)
			.slice(0, 10);
		if (albums.length) {
			sections.push({
				id: 'charts-albums',
				title: albumsChart?.name || '热门专辑',
				subtitle: '精选专辑',
				layout: 'shelf',
				items: albums.map((album) => ({
					kind: 'album',
					id: album.id,
					title: album.title,
					subtitle: album.artist || '专辑',
					artworkUrl: album.artworkUrl,
				})),
			});
		}
		return sections;
	}

	private async loadTasteFallback(libraryHint: Library, lang: string): Promise<RecommendationSection[]> {
		const topArtists = [...(libraryHint.artists ?? [])]
			.filter((a) => a.name?.trim() && a.trackCount > 0)
			.sort((a, b) => b.trackCount - a.trackCount)
			.slice(0, 3);
		if (!topArtists.length) {
			return [];
		}
		const results = await Promise.allSettled(
			topArtists.map((artist) => this.search(artist.name, 8)),
		);
		const libraryKeys = new Set(
			(libraryHint.songs ?? []).map((s) => `${normText(s.title)}|${normText(s.artist)}`),
		);
		const seenSongs = new Set<string>();
		const songs: Track[] = [];
		const seenPlaylists = new Set<string>();
		const playlists: CatalogPlaylist[] = [];
		for (const result of results) {
			if (result.status !== 'fulfilled') {
				continue;
			}
			for (const song of result.value.songs) {
				const key = `${normText(song.title)}|${normText(song.artist)}`;
				if (libraryKeys.has(key) || seenSongs.has(song.id)) {
					continue;
				}
				seenSongs.add(song.id);
				songs.push(song);
			}
			for (const playlist of result.value.playlists) {
				if (seenPlaylists.has(playlist.id)) {
					continue;
				}
				seenPlaylists.add(playlist.id);
				playlists.push(playlist);
			}
		}
		const sections: RecommendationSection[] = [];
		if (songs.length) {
			sections.push({
				id: 'taste-songs',
				title: '根据你的资料库推荐',
				layout: 'songs',
				items: songs.slice(0, 20).map((track) => ({
					kind: 'song' as const,
					id: track.id,
					title: track.title,
					subtitle: track.artist,
					artworkUrl: track.artworkUrl,
					track,
				})),
			});
		}
		if (playlists.length) {
			sections.push({
				id: 'taste-playlists',
				title: '为你精选的艺人歌单',
				layout: 'shelf',
				items: playlists.slice(0, 12).map((playlist) => ({
					kind: 'playlist' as const,
					id: playlist.id,
					title: playlist.name,
					subtitle: playlist.curatorName || 'Apple Music',
					artworkUrl: playlist.artworkUrl,
					description: playlist.description,
				})),
			});
		}
		void lang;
		return sections;
	}
}

function dedupeSections(sections: RecommendationSection[]): RecommendationSection[] {
	const seenSections = new Set<string>();
	const seenItems = new Set<string>();
	const out: RecommendationSection[] = [];
	for (const section of sections) {
		if (seenSections.has(section.id)) {
			continue;
		}
		const items: RecommendationItem[] = [];
		for (const item of section.items) {
			const key = `${item.kind}:${item.id}`;
			if (seenItems.has(key)) {
				continue;
			}
			seenItems.add(key);
			items.push(item);
		}
		if (!items.length) {
			continue;
		}
		seenSections.add(section.id);
		out.push({ ...section, items });
	}
	return out;
}
