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
	{ pattern: /^トップミュージックビデオ$/, zh: '热门 MV', en: 'Top Music Videos' },
	{ pattern: /^ニューリリース$/, zh: '最新发行', en: 'New Releases' },
	{ pattern: /^最新リリース$/, zh: '最新发行', en: 'New Releases' },
	{ pattern: /^もっと聴く$/, zh: '更多聆听', en: 'Listen More' },
	{ pattern: /^さらに聴く$/, zh: '更多聆听', en: 'Listen More' },
	{ pattern: /^あなたへのトップピック$/, zh: '为你推荐', en: 'Top Picks for You' },
	{ pattern: /^おすすめのステーション$/, zh: '推荐电台', en: 'Stations for You' },
	{ pattern: /^あなたへのおすすめステーション$/, zh: '推荐电台', en: 'Stations for You' },
	{ pattern: /^あなたにぴったりのプレイリスト$/, zh: '专属推荐歌单', en: 'Playlists for You' },
	{ pattern: /^トップチャート$/, zh: '热门排行榜', en: 'Top Charts' },
	{ pattern: /^ムード$/, zh: '心情歌单', en: 'Moods' },
	{ pattern: /^ジャンル別$/, zh: '按流派浏览', en: 'Browse by Genre' },
	{ pattern: /^(.+?)に似たアーティスト$/, zh: '类似 $1 的艺人', en: 'Similar to $1' },
	{ pattern: /^「?(.+?)」?を聴いたあなたへ$/, zh: '根据《$1》推荐', en: 'More Like $1' },
	{ pattern: /^「?(.+?)」?に基づくおすすめ$/, zh: '根据《$1》推荐', en: 'More Like $1' },
	{ pattern: /^Apple Music\s*クリスマス$/i, zh: 'Apple Music 圣诞', en: 'Apple Music Holiday' },
	{ pattern: /^Apple Music\s*ポップス?$/i, zh: 'Apple Music 流行', en: 'Apple Music Pop' },
	{ pattern: /^Apple Music\s*ロック$/i, zh: 'Apple Music 摇滚', en: 'Apple Music Rock' },
	{ pattern: /^Apple Music\s*ヒップホップ$/i, zh: 'Apple Music 嘻哈', en: 'Apple Music Hip-Hop' },
	{ pattern: /^Apple Music\s*ダンス$/i, zh: 'Apple Music 舞曲', en: 'Apple Music Dance' },
	{ pattern: /^Apple Music\s*クラシック$/i, zh: 'Apple Music 古典', en: 'Apple Music Classical' },
	{ pattern: /^Apple Music\s*ジャズ$/i, zh: 'Apple Music 爵士', en: 'Apple Music Jazz' },
	{ pattern: /^Apple Music\s*アニメ$/i, zh: 'Apple Music 动漫', en: 'Apple Music Anime' },
	{ pattern: /^Apple Music\s*キッズ$/i, zh: 'Apple Music 儿童', en: 'Apple Music Kids' },
	{ pattern: /^Apple Music\s*オールディーズ$/i, zh: 'Apple Music 经典老歌', en: 'Apple Music Oldies' },
	{ pattern: /^Apple Music\s*チル$/i, zh: 'Apple Music 舒缓', en: 'Apple Music Chill' },
	{ pattern: /^Apple Music\s*プレイリスト$/i, zh: 'Apple Music 歌单', en: 'Apple Music Playlists' },
	{ pattern: /^Apple Music\s*エッセンシャルズ$/i, zh: 'Apple Music 精选', en: 'Apple Music Essentials' },
	{ pattern: /^Apple Music\s*ニューミュージック$/i, zh: 'Apple Music 新歌', en: 'Apple Music New Music' },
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

export function catalogPlaylistId(id: string | undefined): string | undefined {
	const value = (id ?? '').trim();
	return /^pl\.[A-Za-z0-9._-]+$/.test(value) ? value : undefined;
}

const ARTIST_SEPARATOR_RE = /(\s*(?:&|,|、|\bfeat\.|\bfeaturing)\s*)/i;
const CJK_IDEOGRAPH_RE = /[\u3400-\u9FFF]/;

export function splitArtistSegments(raw: string): { parts: string[]; seps: string[] } {
	const tokens = raw.split(ARTIST_SEPARATOR_RE);
	const parts: string[] = [];
	const seps: string[] = [];
	for (let i = 0; i < tokens.length; i += 2) {
		parts.push(tokens[i] ?? '');
		if (i + 1 < tokens.length) {
			seps.push(tokens[i + 1] ?? '');
		}
	}
	return { parts, seps };
}

export function replaceKanaArtistsInString(raw: string, map: Map<string, string>): string {
	if (!raw) {
		return raw;
	}
	const trimmed = raw.trim();
	const direct = map.get(trimmed);
	if (direct !== undefined && direct !== trimmed) {
		return direct;
	}
	const { parts, seps } = splitArtistSegments(raw);
	if (parts.length <= 1) {
		return raw;
	}
	const replaced = parts.map((part) => {
		const match = part.match(/^(\s*)([\s\S]*?)(\s*)$/);
		const lead = match?.[1] ?? '';
		const core = match?.[2] ?? part;
		const trail = match?.[3] ?? '';
		if (!core) {
			return part;
		}
		const mapped = map.get(core);
		if (mapped === undefined || mapped === core) {
			return part;
		}
		return `${lead}${mapped}${trail}`;
	});
	let out = replaced[0] ?? '';
	for (let i = 0; i < seps.length; i++) {
		let sep = seps[i];
		if (sep.includes('、')) {
			const left = replaced[i] ?? '';
			const right = replaced[i + 1] ?? '';
			const latinLike = (segment: string) => {
				const core = segment.trim();
				return !!core && !hasJapaneseKana(core) && !CJK_IDEOGRAPH_RE.test(core);
			};
			if (latinLike(left) && latinLike(right)) {
				sep = ', ';
			}
		}
		out += sep + (replaced[i + 1] ?? '');
	}
	return out;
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
		kind: 'songs' | 'albums' | 'playlists',
		ids: string[],
		out: Map<string, LocalizedTrackMeta>,
		limiter: ConcurrencyLimiter,
	): Promise<void> {
		const locale = side === 'hk' ? 'zh-Hans-CN' : 'en-US';
		await runBatched(ids, CATALOG_BATCH_SIZE, MAX_CONCURRENCY, async (batch) => {
			await limiter.run(async () => {
				const encodedIds = kind === 'playlists' ? batch.map(encodeURIComponent).join(',') : batch.join(',');
				const path = `/v1/catalog/${side}/${kind}?ids=${encodedIds}&l=${locale}`;
				try {
					const body = await apiRequest<{
						data?: {
							id?: string;
							attributes?: {
								name?: string;
								artistName?: string;
								albumName?: string;
								curatorName?: string;
							};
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
								: kind === 'albums'
									? { title: attrs.name, artist: attrs.artistName }
									: { title: attrs.name, artist: attrs.curatorName },
						);
					}
				} catch {
					if (kind === 'playlists') {
						return;
					}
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

	/** Batch-fetches official HK/US playlist metadata for catalog `pl.xxx` IDs. */
	async fetchBatchPlaylists(ids: string[]): Promise<Map<string, MetadataLocaleCacheEntry>> {
		const result = new Map<string, MetadataLocaleCacheEntry>();
		const unique = [...new Set(ids.map(catalogPlaylistId).filter((id): id is string => !!id))];
		const pending: string[] = [];
		for (const id of unique) {
			const cached = this.readEntry(`playlist:${id}`);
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
		if (!dev) {
			return result;
		}
		const hk = new Map<string, LocalizedTrackMeta>();
		const us = new Map<string, LocalizedTrackMeta>();
		const limiter = new ConcurrencyLimiter(MAX_CONCURRENCY);
		await Promise.all([
			this.fetchCatalogSide(dev, 'hk', 'playlists', pending, hk, limiter),
			this.fetchCatalogSide(dev, 'us', 'playlists', pending, us, limiter),
		]);
		const fetchedAt = Date.now();
		for (const id of pending) {
			const hkMeta = hk.get(id);
			const usMeta = us.get(id);
			if (!hkMeta && !usMeta) {
				continue;
			}
			const entry: MetadataLocaleCacheEntry = { hk: hkMeta, us: usMeta, fetchedAt };
			this.writeEntry(`playlist:${id}`, entry);
			result.set(id, entry);
		}
		return result;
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
			if (!hasJapaneseKana(artist) || artistMap.has(artist)) {
				continue;
			}
			const { parts } = splitArtistSegments(artist);
			if (parts.length > 1) {
				for (const part of parts) {
					const segment = part.trim();
					if (
						hasJapaneseKana(segment) &&
						!artistMap.has(segment) &&
						!unresolved.includes(segment)
					) {
						unresolved.push(segment);
					}
				}
			} else {
				const whole = artist.trim();
				if (whole && !unresolved.includes(whole)) {
					unresolved.push(whole);
				}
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
			let nextArtist = mapped && mapped !== artist ? mapped : undefined;
			if (nextArtist === undefined) {
				const replaced = replaceKanaArtistsInString(artist, artistMap);
				if (replaced !== artist) {
					nextArtist = replaced;
					artistMap.set(artist, replaced);
				}
			}
			if (!nextArtist) {
				return track;
			}
			return { ...track, artist: nextArtist, nativeArtist: track.nativeArtist ?? track.artist };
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
		const playlistIds = new Set<string>();
		const playlistFieldNeedsLookup = (text: string | undefined) =>
			needsLookup(text, mode) && localizeSystemLabel(text ?? '', mode) === text;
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
			} else if (item.kind === 'playlist' && !item.isLibrary) {
				const id = catalogPlaylistId(item.id);
				if (
					id &&
					(playlistFieldNeedsLookup(item.title) || playlistFieldNeedsLookup(item.subtitle))
				) {
					playlistIds.add(id);
				}
			}
		}
		await Promise.all([
			songIds.size ? this.fetchBatchSongs([...songIds]) : Promise.resolve(),
			albumIds.size ? this.fetchBatchAlbums([...albumIds]) : Promise.resolve(),
			playlistIds.size ? this.fetchBatchPlaylists([...playlistIds]) : Promise.resolve(),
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
			} else if (item.kind === 'playlist') {
				const plId = catalogPlaylistId(item.id);
				const entry = plId ? this.readEntry(`playlist:${plId}`) : undefined;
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
		const addArtistCandidates = (raw: string | undefined) => {
			const trimmed = (raw ?? '').trim();
			if (!trimmed || !hasJapaneseKana(trimmed)) {
				return;
			}
			const { parts } = splitArtistSegments(trimmed);
			if (parts.length > 1) {
				for (const part of parts) {
					const segment = part.trim();
					if (segment && hasJapaneseKana(segment)) {
						artistCandidates.add(segment);
					}
				}
			} else {
				artistCandidates.add(trimmed);
			}
		};
		for (const item of nextItems) {
			if (item.kind === 'artist') {
				addArtistCandidates(item.title);
				if (!/Apple Music/i.test(item.subtitle)) {
					addArtistCandidates(item.subtitle);
				}
			} else if (!/Apple Music/i.test(item.subtitle)) {
				addArtistCandidates(item.subtitle);
			}
		}
		const resolvedArtists = artistCandidates.size
			? await this.resolveKanaArtists([...artistCandidates], mode)
			: new Map<string, string>();
		if (resolvedArtists.size) {
			for (const item of nextItems) {
				item.title = replaceKanaArtistsInString(item.title, resolvedArtists);
				item.subtitle = replaceKanaArtistsInString(item.subtitle, resolvedArtists);
			}
		}
		return nextItems;
	}

	localizePlaylistName(name: string, mode: MetadataLanguageMode): string {
		return localizeSystemLabel(name, mode);
	}
}
