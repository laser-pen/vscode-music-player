import type { RecommendationItem, Track } from '../core/model';
import { apiRequest } from './tokens';

export type MetadataLanguageMode = 'zh-en' | 'en-US' | 'storefront';

export function normalizeMetadataLanguage(raw: string | undefined): MetadataLanguageMode {
	if (raw === 'storefront') {
		return 'storefront';
	}
	if (raw === 'en-US') {
		return 'en-US';
	}
	return 'zh-en';
}

const KANA_RE = /[\u3040-\u309F\u30A0-\u30FF\uFF66-\uFF9D]/;
const NON_ASCII_RE = /[^\x00-\x7F]/;

export function hasJapaneseKana(text: string | undefined): boolean {
	return !!text && KANA_RE.test(text);
}

function needsLookup(text: string | undefined, mode: MetadataLanguageMode): boolean {
	if (!text) {
		return false;
	}
	return mode === 'en-US' ? NON_ASCII_RE.test(text) : hasJapaneseKana(text);
}

interface SystemLabelRule {
	pattern: RegExp;
	zh: string;
	en: string;
}

const SYSTEM_LABEL_RULES: SystemLabelRule[] = [
	{ pattern: /^お気に入りの曲$/, zh: '最爱歌曲', en: 'Favorite Songs' },
	{ pattern: /^リプレイ[:：]?\s*(\d{4})年?$/, zh: '年度回放：$1', en: 'Replay: $1' },
	{ pattern: /^ユア・エッセンシャルズ$/, zh: '为你精选', en: 'Your Essentials' },
	{ pattern: /^ヘビーローテーション・ミックス$/, zh: '高频循环歌单', en: 'Heavy Rotation Mix' },
	{ pattern: /^フェイバリット・ミックス$/, zh: '最爱精选', en: 'Favorites Mix' },
	{ pattern: /^ニュー・ミュージック・ミックス$/, zh: '新歌推荐', en: 'New Music Mix' },
	{ pattern: /^ゲットアップ！?ミックス$/, zh: '活力歌单', en: 'Get Up! Mix' },
	{ pattern: /^チル・ミックス$/, zh: '舒缓歌单', en: 'Chill Mix' },
	{ pattern: /^ディスカバリー・ステーション$/, zh: '发现电台', en: 'Discovery Station' },
	{ pattern: /^最近再生した項目$/, zh: '最近播放', en: 'Recently Played' },
	{ pattern: /^あなたへのおすすめ$/, zh: '为你推荐', en: 'Top Picks for You' },
	{ pattern: /^トップピック$/, zh: '为你推荐', en: 'Top Picks for You' },
	{ pattern: /^トップソング$/, zh: '热门歌曲', en: 'Top Songs' },
	{ pattern: /^トップアルバム$/, zh: '热门专辑', en: 'Top Albums' },
	{ pattern: /^トッププレイリスト$/, zh: '热门歌单', en: 'Top Playlists' },
	{ pattern: /^日本のトップ100$/, zh: '日本 Top 100', en: 'Top 100: Japan' },
	{ pattern: /^グローバル・トップ100$/, zh: '全球 Top 100', en: 'Top 100: Global' },
	{ pattern: /^私のShazam曲目$/, zh: '我的 Shazam 曲目', en: 'My Shazam Tracks' },
	{ pattern: /^マイShazamトラック$/, zh: '我的 Shazam 曲目', en: 'My Shazam Tracks' },
];

export function localizeSystemLabel(label: string, mode: MetadataLanguageMode): string {
	if (mode === 'storefront' || !label || !hasJapaneseKana(label)) {
		return label;
	}
	const trimmed = label.trim();
	for (const rule of SYSTEM_LABEL_RULES) {
		if (rule.pattern.test(trimmed)) {
			return trimmed.replace(rule.pattern, mode === 'zh-en' ? rule.zh : rule.en);
		}
	}
	const sanSuffix = trimmed.match(/^(.+?)さんのApple Music$/);
	if (sanSuffix) {
		return mode === 'zh-en' ? `${sanSuffix[1]} 的 Apple Music` : `${sanSuffix[1]}'s Apple Music`;
	}
	const noSuffix = trimmed.match(/^(.+?)のApple Music$/);
	if (noSuffix) {
		return mode === 'zh-en' ? `${noSuffix[1]} 的 Apple Music` : `${noSuffix[1]}'s Apple Music`;
	}
	return label;
}

export interface LocalizedTrackMeta {
	title?: string;
	artist?: string;
	album?: string;
}

export interface MetadataLocaleCacheEntry {
	hk?: LocalizedTrackMeta;
	us?: LocalizedTrackMeta;
	fetchedAt: number;
}

export interface MetadataLocalizerDeps {
	/** Optional developer-token getter; if absent or fails, falls back cleanly to iTunes Lookup API. */
	tryDeveloperToken?: () => Promise<string | undefined>;
	/** Optional persistent cache store (compatible with JsonCache<MetadataLocaleCacheEntry>). */
	cache?: {
		get(key: string): MetadataLocaleCacheEntry | undefined;
		set(key: string, value: MetadataLocaleCacheEntry): void;
	};
	/** Optional artist cache store (`kanaArtist -> localizedName` per mode). */
	artistCache?: {
		get(key: string): string | undefined;
		set(key: string, value: string): void;
	};
}

export function pickLocalizedField(
	original: string,
	hk: string | undefined,
	us: string | undefined,
	mode: MetadataLanguageMode,
): string {
	if (mode === 'storefront') {
		return original;
	}
	if (mode === 'zh-en') {
		if (!hasJapaneseKana(original)) {
			return original;
		}
		if (hk && !hasJapaneseKana(hk)) {
			return hk;
		}
		if (us && !hasJapaneseKana(us)) {
			return us;
		}
		return original;
	}
	if (us && !hasJapaneseKana(us)) {
		return us;
	}
	if (hk && !hasJapaneseKana(hk)) {
		return hk;
	}
	return original;
}

export interface CatalogItem {
	kind: 'song' | 'album' | 'playlist' | 'artist';
	id: string;
	isLibrary?: boolean;
	title: string;
	subtitle: string;
	artworkUrl?: string;
	track?: Track;
	description?: string;
}

export type LocalizableItem = RecommendationItem | CatalogItem;

interface ItunesLookupItem {
	trackId?: number;
	trackName?: string;
	artistName?: string;
	artistId?: number;
	collectionId?: number;
	collectionName?: string;
}

const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LOOKUP_TIMEOUT_MS = 8000;
const CATALOG_BATCH_SIZE = 200;
const ITUNES_BATCH_SIZE = 100;
const MAX_CONCURRENCY = 4;
const MAX_ARTIST_LOOKUPS = 20;

class ConcurrencyLimiter {
	private active = 0;
	private readonly waiters: (() => void)[] = [];

	constructor(private readonly max: number) {}

	async run<T>(fn: () => Promise<T>): Promise<T> {
		if (this.active >= this.max) {
			await new Promise<void>((resolve) => this.waiters.push(resolve));
		} else {
			this.active += 1;
		}
		try {
			return await fn();
		} finally {
			const next = this.waiters.shift();
			if (next) {
				next();
			} else {
				this.active -= 1;
			}
		}
	}
}

async function runBatched<T>(
	items: T[],
	size: number,
	concurrency: number,
	fn: (batch: T[]) => Promise<void>,
): Promise<void> {
	let cursor = 0;
	const workerCount = Math.min(concurrency, Math.ceil(items.length / size));
	const workers = Array.from({ length: workerCount }, async () => {
		while (true) {
			const start = cursor;
			cursor += size;
			if (start >= items.length) {
				return;
			}
			await fn(items.slice(start, start + size));
		}
	});
	await Promise.all(workers);
}

async function fetchJsonWithTimeout(url: string, timeoutMs = LOOKUP_TIMEOUT_MS): Promise<unknown> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetch(url, { signal: controller.signal });
		if (!res.ok) {
			return undefined;
		}
		return await res.json();
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

function numericId(id: string | undefined): string | undefined {
	const value = (id ?? '').trim();
	return /^\d+$/.test(value) ? value : undefined;
}

export class MetadataLocalizer {
	private readonly memoryCache = new Map<string, MetadataLocaleCacheEntry>();
	private readonly memoryArtistCache = new Map<string, string>();

	constructor(private readonly deps: MetadataLocalizerDeps = {}) {}

	private readEntry(key: string): MetadataLocaleCacheEntry | undefined {
		const entry = this.deps.cache ? this.deps.cache.get(key) : this.memoryCache.get(key);
		if (!entry) {
			return undefined;
		}
		if (typeof entry.fetchedAt !== 'number' || Date.now() - entry.fetchedAt > CACHE_TTL_MS) {
			return undefined;
		}
		return entry;
	}

	private writeEntry(key: string, entry: MetadataLocaleCacheEntry): void {
		if (this.deps.cache) {
			this.deps.cache.set(key, entry);
		} else {
			this.memoryCache.set(key, entry);
		}
	}

	private readArtistCache(key: string): string | undefined {
		return this.deps.artistCache ? this.deps.artistCache.get(key) : this.memoryArtistCache.get(key);
	}

	private writeArtistCache(key: string, value: string): void {
		if (this.deps.artistCache) {
			this.deps.artistCache.set(key, value);
		} else {
			this.memoryArtistCache.set(key, value);
		}
	}

	private async developerToken(): Promise<string | undefined> {
		try {
			const token = await this.deps.tryDeveloperToken?.();
			return token && token.trim() ? token : undefined;
		} catch {
			return undefined;
		}
	}

	private async fetchCatalogSide(
		dev: string,
		side: 'hk' | 'us',
		kind: 'songs' | 'albums',
		ids: string[],
		out: Map<string, LocalizedTrackMeta>,
		limiter: ConcurrencyLimiter,
	): Promise<void> {
		const locale = side === 'hk' ? 'zh-Hans-CN' : 'en-US';
		await runBatched(ids, CATALOG_BATCH_SIZE, MAX_CONCURRENCY, async (batch) => {
			await limiter.run(async () => {
				const path = `/v1/catalog/${side}/${kind}?ids=${batch.join(',')}&l=${locale}`;
				try {
					const body = await apiRequest<{
						data?: {
							id?: string;
							attributes?: { name?: string; artistName?: string; albumName?: string };
						}[];
					}>({ path, developer: dev, method: 'GET', host: 'api' });
					for (const row of body?.data ?? []) {
						if (row?.id === undefined) {
							continue;
						}
						const attrs = row.attributes ?? {};
						out.set(
							String(row.id),
							kind === 'songs'
								? { title: attrs.name, artist: attrs.artistName, album: attrs.albumName }
								: { title: attrs.name, artist: attrs.artistName },
						);
					}
				} catch {
					for (let i = 0; i < batch.length; i += ITUNES_BATCH_SIZE) {
						await this.itunesLookupBatch(side, kind, batch.slice(i, i + ITUNES_BATCH_SIZE), out);
					}
				}
			});
		});
	}

	private async itunesLookupBatch(
		side: 'hk' | 'us',
		kind: 'songs' | 'albums',
		batch: string[],
		out: Map<string, LocalizedTrackMeta>,
	): Promise<void> {
		const langParam = side === 'hk' ? '&lang=zh_cn' : '';
		const entityParam = kind === 'albums' ? '&entity=album' : '';
		const url = `https://itunes.apple.com/lookup?id=${batch.join(',')}&country=${side}${langParam}${entityParam}`;
		const body = (await fetchJsonWithTimeout(url)) as { results?: ItunesLookupItem[] } | undefined;
		for (const item of body?.results ?? []) {
			if (kind === 'songs') {
				if (item.trackId === undefined) {
					continue;
				}
				out.set(String(item.trackId), {
					title: item.trackName,
					artist: item.artistName,
					album: item.collectionName,
				});
			} else {
				if (item.collectionId === undefined) {
					continue;
				}
				out.set(String(item.collectionId), {
					title: item.collectionName,
					artist: item.artistName,
				});
			}
		}
	}

	private async itunesLookupSide(
		side: 'hk' | 'us',
		kind: 'songs' | 'albums',
		ids: string[],
		out: Map<string, LocalizedTrackMeta>,
		limiter: ConcurrencyLimiter,
	): Promise<void> {
		await runBatched(ids, ITUNES_BATCH_SIZE, MAX_CONCURRENCY, async (batch) => {
			await limiter.run(() => this.itunesLookupBatch(side, kind, batch, out));
		});
	}

	private async fetchBatchByIds(
		kind: 'songs' | 'albums',
		ids: string[],
	): Promise<Map<string, MetadataLocaleCacheEntry>> {
		const result = new Map<string, MetadataLocaleCacheEntry>();
		const prefix = kind === 'songs' ? 'song' : 'album';
		const unique = [...new Set(ids.map(numericId).filter((id): id is string => !!id))];
		const pending: string[] = [];
		for (const id of unique) {
			const cached = this.readEntry(`${prefix}:${id}`);
			if (cached) {
				result.set(id, cached);
			} else {
				pending.push(id);
			}
		}
		if (!pending.length) {
			return result;
		}
		const dev = await this.developerToken();
		const hk = new Map<string, LocalizedTrackMeta>();
		const us = new Map<string, LocalizedTrackMeta>();
		const limiter = new ConcurrencyLimiter(MAX_CONCURRENCY);
		const fetchSide = async (side: 'hk' | 'us', out: Map<string, LocalizedTrackMeta>) => {
			if (dev) {
				await this.fetchCatalogSide(dev, side, kind, pending, out, limiter);
			} else {
				await this.itunesLookupSide(side, kind, pending, out, limiter);
			}
		};
		await Promise.all([fetchSide('hk', hk), fetchSide('us', us)]);
		const fetchedAt = Date.now();
		for (const id of pending) {
			const hkMeta = hk.get(id);
			const usMeta = us.get(id);
			if (!hkMeta && !usMeta) {
				continue;
			}
			const entry: MetadataLocaleCacheEntry = { hk: hkMeta, us: usMeta, fetchedAt };
			this.writeEntry(`${prefix}:${id}`, entry);
			result.set(id, entry);
		}
		return result;
	}

	/** Batch-fetches official HK/US song metadata for numeric catalog IDs. */
	async fetchBatchSongs(ids: string[]): Promise<Map<string, MetadataLocaleCacheEntry>> {
		return this.fetchBatchByIds('songs', ids);
	}

	/** Batch-fetches official HK/US album metadata for numeric catalog IDs. */
	async fetchBatchAlbums(ids: string[]): Promise<Map<string, MetadataLocaleCacheEntry>> {
		return this.fetchBatchByIds('albums', ids);
	}

	private async fetchArtistNames(
		ids: string[],
		side: 'hk' | 'us',
		out: Map<string, string>,
		limiter: ConcurrencyLimiter,
	): Promise<void> {
		await runBatched(ids, ITUNES_BATCH_SIZE, MAX_CONCURRENCY, async (batch) => {
			await limiter.run(async () => {
				const url = `https://itunes.apple.com/lookup?id=${batch.join(',')}&country=${side}`;
				const body = (await fetchJsonWithTimeout(url)) as { results?: ItunesLookupItem[] } | undefined;
				for (const item of body?.results ?? []) {
					if (item.artistId === undefined || !item.artistName) {
						continue;
					}
					out.set(String(item.artistId), item.artistName);
				}
			});
		});
	}

	/** Resolves remaining kana artist names through the iTunes artist search + HK/US lookup. */
	async resolveKanaArtists(
		kanaArtists: string[],
		mode: MetadataLanguageMode,
	): Promise<Map<string, string>> {
		const result = new Map<string, string>();
		if (mode === 'storefront') {
			return result;
		}
		const unique = [
			...new Set(
				kanaArtists
					.map((name) => (name ?? '').trim())
					.filter((name) => !!name && hasJapaneseKana(name)),
			),
		];
		const pending: string[] = [];
		for (const raw of unique) {
			const cached = this.readArtistCache(`artist:${mode}:${raw}`);
			if (cached !== undefined) {
				result.set(raw, cached);
			} else if (pending.length < MAX_ARTIST_LOOKUPS) {
				pending.push(raw);
			}
		}
		if (!pending.length) {
			return result;
		}
		const limiter = new ConcurrencyLimiter(MAX_CONCURRENCY);
		const idByRaw = new Map<string, string>();
		await runBatched(pending, 1, MAX_CONCURRENCY, async (batch) => {
			const raw = batch[0];
			const url = `https://itunes.apple.com/search?term=${encodeURIComponent(raw)}&entity=musicArtist&country=jp&limit=1`;
			const body = (await limiter.run(
				async () =>
					(await fetchJsonWithTimeout(url)) as { results?: ItunesLookupItem[] } | undefined,
			));
			const artistId = body?.results?.[0]?.artistId;
			if (artistId !== undefined) {
				idByRaw.set(raw, String(artistId));
			}
		});
		const ids = [...new Set([...idByRaw.values()])];
		const hkNames = new Map<string, string>();
		const usNames = new Map<string, string>();
		if (ids.length) {
			await Promise.all([
				this.fetchArtistNames(ids, 'hk', hkNames, limiter),
				this.fetchArtistNames(ids, 'us', usNames, limiter),
			]);
		}
		for (const raw of pending) {
			const artistId = idByRaw.get(raw);
			const hkName = artistId ? hkNames.get(artistId) : undefined;
			const usName = artistId ? usNames.get(artistId) : undefined;
			const next = pickLocalizedField(raw, hkName, usName, mode);
			this.writeArtistCache(`artist:${mode}:${raw}`, next);
			result.set(raw, next);
		}
		return result;
	}

	async localizeTracks(
		tracks: Track[],
		mode: MetadataLanguageMode,
	): Promise<{ tracks: Track[]; artistMap: Map<string, string>; albumMap: Map<string, string> }> {
		const artistMap = new Map<string, string>();
		const albumMap = new Map<string, string>();
		if (mode === 'storefront' || tracks.length === 0) {
			return { tracks, artistMap, albumMap };
		}
		const trackNeedsLookup = (track: Track) =>
			needsLookup(track.title, mode) ||
			needsLookup(track.artist, mode) ||
			needsLookup(track.album, mode);
		const ids = new Set<string>();
		for (const track of tracks) {
			const id = numericId(track.catalogId);
			if (id && trackNeedsLookup(track)) {
				ids.add(id);
			}
		}
		if (ids.size) {
			await this.fetchBatchSongs([...ids]);
		}

		const pass1: Track[] = tracks.map((track) => {
			const id = numericId(track.catalogId);
			const entry = id ? this.readEntry(`song:${id}`) : undefined;
			const nextTitle = pickLocalizedField(track.title ?? '', entry?.hk?.title, entry?.us?.title, mode);
			const nextArtist = pickLocalizedField(
				track.artist ?? '',
				entry?.hk?.artist,
				entry?.us?.artist,
				mode,
			);
			const nextAlbum = pickLocalizedField(track.album ?? '', entry?.hk?.album, entry?.us?.album, mode);
			let next = track;
			const patch = (values: Partial<Track>) => {
				if (next === track) {
					next = { ...track };
				}
				Object.assign(next, values);
			};
			if (nextTitle !== track.title) {
				patch({ title: nextTitle, nativeTitle: track.nativeTitle ?? track.title });
			}
			if (nextArtist !== track.artist) {
				patch({ artist: nextArtist, nativeArtist: track.nativeArtist ?? track.artist });
				artistMap.set(track.artist, nextArtist);
			}
			if (nextAlbum !== track.album) {
				patch({ album: nextAlbum, nativeAlbum: track.nativeAlbum ?? track.album });
				albumMap.set(`${track.artist}::${track.album}`, nextAlbum);
			}
			return next;
		});

		const unresolved: string[] = [];
		for (const track of pass1) {
			const artist = track.artist ?? '';
			if (
				hasJapaneseKana(artist) &&
				!artistMap.has(artist) &&
				!/[&,]/.test(artist) &&
				!unresolved.includes(artist)
			) {
				unresolved.push(artist);
			}
		}
		let resolvedByArtist = new Map<string, string>();
		if (unresolved.length) {
			resolvedByArtist = await this.resolveKanaArtists(unresolved, mode);
			for (const [raw, next] of resolvedByArtist) {
				if (next !== raw) {
					artistMap.set(raw, next);
				}
			}
		}

		const output = pass1.map((track) => {
			const artist = track.artist ?? '';
			if (!hasJapaneseKana(artist)) {
				return track;
			}
			const mapped = artistMap.get(artist) ?? resolvedByArtist.get(artist);
			if (!mapped || mapped === artist) {
				return track;
			}
			return { ...track, artist: mapped, nativeArtist: track.nativeArtist ?? track.artist };
		});
		return { tracks: output, artistMap, albumMap };
	}

	async localizeCatalogItems<T extends CatalogItem>(
		items: T[],
		mode: MetadataLanguageMode,
	): Promise<T[]> {
		if (mode === 'storefront' || items.length === 0) {
			return items;
		}
		const anyNeed = items.some(
			(item) =>
				needsLookup(item.title, mode) ||
				needsLookup(item.subtitle, mode) ||
				(item.track
					? needsLookup(item.track.title, mode) ||
						needsLookup(item.track.artist, mode) ||
						needsLookup(item.track.album, mode)
					: false),
		);
		if (!anyNeed) {
			return items;
		}

		const songIds = new Set<string>();
		const albumIds = new Set<string>();
		const collectSongId = (item: T) => {
			const id = numericId(item.track?.catalogId) ?? numericId(item.id);
			if (id) {
				songIds.add(id);
			}
		};
		for (const item of items) {
			if (item.kind === 'song') {
				if (
					needsLookup(item.title, mode) ||
					needsLookup(item.subtitle, mode) ||
					(item.track &&
						(needsLookup(item.track.title, mode) ||
							needsLookup(item.track.artist, mode) ||
							needsLookup(item.track.album, mode)))
				) {
					collectSongId(item);
				}
			} else if (item.kind === 'album') {
				if (needsLookup(item.title, mode) || needsLookup(item.subtitle, mode)) {
					const id = numericId((item as { catalogId?: string }).catalogId) ?? numericId(item.id);
					if (id) {
						albumIds.add(id);
					}
				}
			}
		}
		await Promise.all([
			songIds.size ? this.fetchBatchSongs([...songIds]) : Promise.resolve(),
			albumIds.size ? this.fetchBatchAlbums([...albumIds]) : Promise.resolve(),
		]);

		const nextItems: T[] = items.map((item) => {
			const next: T = {
				...item,
				track: item.track ? { ...item.track } : undefined,
			};
			let title = item.title;
			let subtitle = item.subtitle;
			if (item.track) {
				const id = numericId(item.track.catalogId) ?? numericId(item.id);
				const entry = id ? this.readEntry(`song:${id}`) : undefined;
				const track = next.track!;
				const origTitle = track.title ?? '';
				const origArtist = track.artist ?? '';
				const origAlbum = track.album ?? '';
				const nextTitle = pickLocalizedField(origTitle, entry?.hk?.title, entry?.us?.title, mode);
				const nextArtist = pickLocalizedField(origArtist, entry?.hk?.artist, entry?.us?.artist, mode);
				const nextAlbum = pickLocalizedField(origAlbum, entry?.hk?.album, entry?.us?.album, mode);
				if (nextTitle !== track.title) {
					track.title = nextTitle;
					track.nativeTitle = track.nativeTitle ?? origTitle;
				}
				if (nextArtist !== track.artist) {
					track.artist = nextArtist;
					track.nativeArtist = track.nativeArtist ?? origArtist;
				}
				if (nextAlbum !== track.album) {
					track.album = nextAlbum;
					track.nativeAlbum = track.nativeAlbum ?? origAlbum;
				}
				title = item.title === origTitle ? track.title : pickLocalizedField(item.title, entry?.hk?.title, entry?.us?.title, mode);
				subtitle = item.subtitle === origArtist ? track.artist : pickLocalizedField(item.subtitle, entry?.hk?.artist, entry?.us?.artist, mode);
			} else if (item.kind === 'album') {
				const id = numericId((item as { catalogId?: string }).catalogId) ?? numericId(item.id);
				const entry = id ? this.readEntry(`album:${id}`) : undefined;
				title = pickLocalizedField(item.title, entry?.hk?.title, entry?.us?.title, mode);
				subtitle = pickLocalizedField(item.subtitle, entry?.hk?.artist, entry?.us?.artist, mode);
			} else if (item.kind === 'song') {
				const id = numericId(item.id);
				const entry = id ? this.readEntry(`song:${id}`) : undefined;
				title = pickLocalizedField(item.title, entry?.hk?.title, entry?.us?.title, mode);
				subtitle = pickLocalizedField(item.subtitle, entry?.hk?.artist, entry?.us?.artist, mode);
			}
			title = localizeSystemLabel(title, mode);
			subtitle = localizeSystemLabel(subtitle, mode);
			next.title = title;
			next.subtitle = subtitle;
			return next;
		});

		const artistCandidates = new Set<string>();
		for (const item of nextItems) {
			if (item.kind === 'artist') {
				if (hasJapaneseKana(item.title)) {
					artistCandidates.add(item.title.trim());
				}
				if (hasJapaneseKana(item.subtitle) && !/Apple Music/i.test(item.subtitle)) {
					artistCandidates.add(item.subtitle.trim());
				}
			} else if (hasJapaneseKana(item.subtitle) && !/Apple Music/i.test(item.subtitle)) {
				artistCandidates.add(item.subtitle.trim());
			}
		}
		const resolvedArtists = artistCandidates.size
			? await this.resolveKanaArtists([...artistCandidates], mode)
			: new Map<string, string>();
		if (resolvedArtists.size) {
			for (const item of nextItems) {
				const mappedTitle = resolvedArtists.get(item.title.trim());
				if (mappedTitle && mappedTitle !== item.title) {
					item.title = mappedTitle;
				}
				const mappedSubtitle = resolvedArtists.get(item.subtitle.trim());
				if (mappedSubtitle && mappedSubtitle !== item.subtitle) {
					item.subtitle = mappedSubtitle;
				}
			}
		}
		return nextItems;
	}

	localizePlaylistName(name: string, mode: MetadataLanguageMode): string {
		return localizeSystemLabel(name, mode);
	}
}
