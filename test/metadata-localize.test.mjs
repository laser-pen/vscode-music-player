import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { describe, it, afterEach } from 'node:test';

const require = createRequire(import.meta.url);
const {
	MetadataLocalizer,
	hasJapaneseKana,
	localizeSystemLabel,
	normalizeMetadataLanguage,
	pickLocalizedField,
} = require('../out/api/metadata-localize.js');
const { LibrarySource } = require('../out/api/library.js');
const { AppleMusicCatalogClient } = require('../out/api/catalog.js');
const { LIBRARY_SCHEMA } = require('../out/core/model.js');
const { WindowsMusicBackend } = require('../out/play/windows-music-backend.js');
const { WindowsMusicDaemonCore } = require('../out/play/windows-music-daemon-core.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGINAL_FETCH = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = ORIGINAL_FETCH;
});

// ---------------------------------------------------------------- test helpers

function headersToObject(headers) {
	const out = {};
	if (!headers) {
		return out;
	}
	if (typeof headers.forEach === 'function') {
		headers.forEach((value, key) => {
			out[key] = value;
		});
		return out;
	}
	for (const [key, value] of Object.entries(headers)) {
		out[key] = value;
	}
	return out;
}

function headerOf(record, name) {
	const target = name.toLowerCase();
	for (const [key, value] of Object.entries(record.headers)) {
		if (key.toLowerCase() === target) {
			return value;
		}
	}
	return undefined;
}

function useFetch(handler) {
	const calls = [];
	globalThis.fetch = async (input, init = {}) => {
		const url = typeof input === 'string' ? input : String(input);
		const record = {
			url,
			method: String(init.method || 'GET').toUpperCase(),
			headers: headersToObject(init.headers),
			body: init.body,
			init,
		};
		calls.push(record);
		const response = await handler(record, calls.length - 1);
		if (!response) {
			throw new Error(`Unhandled fetch mock for ${record.method} ${url}`);
		}
		return response;
	};
	return { calls };
}

function jsonResponse(status, body) {
	return {
		ok: status >= 200 && status < 300,
		status,
		json: async () => body,
		text: async () => JSON.stringify(body),
	};
}

function errorResponse(status) {
	return {
		ok: false,
		status,
		text: async () => '',
		json: async () => ({}),
	};
}

function songRow(id, { title, artist, album }) {
	return {
		id: String(id),
		type: 'songs',
		attributes: {
			name: title,
			artistName: artist,
			albumName: album,
		},
	};
}

function makeTrack(id, overrides = {}) {
	return {
		id: `i.${id}`,
		catalogId: String(id),
		title: 'Track',
		artist: 'Artist',
		album: 'Album',
		durationMs: 200000,
		trackNumber: 1,
		...overrides,
	};
}

function createJsonCacheStore() {
	const map = new Map();
	return {
		map,
		get(key) {
			return map.get(key);
		},
		set(key, value) {
			map.set(key, value);
		},
	};
}

function createTokens(storefrontId = 'jp') {
	return {
		storefrontId,
		devCalls: 0,
		invalidations: 0,
		async developerToken() {
			this.devCalls += 1;
			return 'dev-token';
		},
		invalidateDeveloperToken() {
			this.invalidations += 1;
		},
	};
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, timeoutMs = 1500) {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (predicate()) {
			return;
		}
		await sleep(5);
	}
	throw new Error(`Timed out waiting for ${label}`);
}

function readSource(...parts) {
	return fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
}

function stripCssNoise(css) {
	let out = '';
	let quote = null;
	for (let i = 0; i < css.length; i += 1) {
		const ch = css[i];
		if (quote) {
			if (ch === '\\') {
				i += 1;
			} else if (ch === quote) {
				quote = null;
			}
			continue;
		}
		if (ch === '/' && css[i + 1] === '*') {
			const end = css.indexOf('*/', i + 2);
			i = end === -1 ? css.length : end + 1;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			continue;
		}
		out += ch;
	}
	return out;
}

function cssRuleBodies(css, selector) {
	const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const re = new RegExp(`(?:^|[}\\s])${escaped}\\s*\\{([^{}]*)\\}`, 'g');
	const bodies = [];
	let match;
	while ((match = re.exec(css))) {
		bodies.push(match[1]);
	}
	return bodies;
}

// ---------------------------------------------------------------- 1. kana + field selection

describe('Kana detection and localized field selection', () => {
	it('hasJapaneseKana detects hiragana, katakana and half-width katakana', () => {
		assert.equal(hasJapaneseKana('アイドル'), true);
		assert.equal(hasJapaneseKana('ひらがな'), true);
		assert.equal(hasJapaneseKana('ｱｲﾄﾞﾙ'), true);
		assert.equal(hasJapaneseKana('Hello 世界 アイドル'), true);
	});

	it('hasJapaneseKana returns false for Chinese, English and empty values', () => {
		for (const text of ['陶喆', '孫燕姿', '田馥甄', '渺小', 'Taylor Swift', 'YOASOBI', '', undefined]) {
			assert.equal(hasJapaneseKana(text), false, `expected no kana in ${String(text)}`);
		}
	});

	it('normalizeMetadataLanguage defaults unknown values to zh-en', () => {
		assert.equal(normalizeMetadataLanguage(undefined), 'zh-en');
		assert.equal(normalizeMetadataLanguage('garbage'), 'zh-en');
		assert.equal(normalizeMetadataLanguage('zh-en'), 'zh-en');
		assert.equal(normalizeMetadataLanguage('en-US'), 'en-US');
		assert.equal(normalizeMetadataLanguage('storefront'), 'storefront');
	});

	it('pickLocalizedField zh-en preserves pure Chinese and pure English text', () => {
		assert.equal(pickLocalizedField('孫燕姿', '孙燕姿', 'Yanzi Sun', 'zh-en'), '孫燕姿');
		assert.equal(pickLocalizedField('Lover', 'Lover', 'Lover', 'zh-en'), 'Lover');
	});

	it('pickLocalizedField zh-en prefers Hong Kong Chinese metadata over US metadata', () => {
		assert.equal(pickLocalizedField('デビット・タオ', '陶喆', 'David Tao', 'zh-en'), '陶喆');
		assert.equal(pickLocalizedField('アデル', 'Adele', 'Adele', 'zh-en'), 'Adele');
		assert.equal(pickLocalizedField('宇多田ヒカル', '宇多田光', 'Hikaru Utada', 'zh-en'), '宇多田光');
	});

	it('pickLocalizedField zh-en falls back to US English when HK still has kana', () => {
		assert.equal(pickLocalizedField('アイドル', 'アイドル', 'Idol', 'zh-en'), 'Idol');
		assert.equal(pickLocalizedField('アイドル', undefined, 'Idol', 'zh-en'), 'Idol');
		assert.equal(pickLocalizedField('アイドル', 'アイドル', 'アイドル', 'zh-en'), 'アイドル');
	});

	it('pickLocalizedField en-US prefers US English metadata', () => {
		assert.equal(pickLocalizedField('孫燕姿', '孙燕姿', 'Yanzi Sun', 'en-US'), 'Yanzi Sun');
		assert.equal(pickLocalizedField('田馥甄', '田馥甄', 'Hebe Tien', 'en-US'), 'Hebe Tien');
		assert.equal(pickLocalizedField('アイドル', 'Idol', 'Idol', 'en-US'), 'Idol');
	});

	it('pickLocalizedField storefront leaves the original field untouched', () => {
		assert.equal(pickLocalizedField('アイドル', 'Idol', 'Idol', 'storefront'), 'アイドル');
		assert.equal(pickLocalizedField('デビット・タオ', '陶喆', 'David Tao', 'storefront'), 'デビット・タオ');
	});

	it('localizeSystemLabel translates Japanese Apple Music system labels', () => {
		const cases = [
			['お気に入りの曲', '最爱歌曲', 'Favorite Songs'],
			['リプレイ: 2025年', '年度回放：2025', 'Replay: 2025'],
			['ユア・エッセンシャルズ', '为你精选', 'Your Essentials'],
			['ヘビーローテーション・ミックス', '高频循环歌单', 'Heavy Rotation Mix'],
			['最近再生した項目', '最近播放', 'Recently Played'],
			['wyyさんのApple Music', 'wyy 的 Apple Music', "wyy's Apple Music"],
		];
		for (const [source, zh, en] of cases) {
			assert.equal(localizeSystemLabel(source, 'zh-en'), zh);
			assert.equal(localizeSystemLabel(source, 'en-US'), en);
			assert.equal(localizeSystemLabel(source, 'storefront'), source);
		}
	});

	it('localizeSystemLabel covers expanded Run 11 Japanese labels in zh-en/en-US and leaves storefront unchanged', () => {
		const cases = [
			['トップソング', '热门歌曲', 'Top Songs'],
			['トップアルバム', '热门专辑', 'Top Albums'],
			['トッププレイリスト', '热门歌单', 'Top Playlists'],
			['Apple Music クリスマス', 'Apple Music 圣诞', 'Apple Music Holiday'],
			['Apple Music ポップス', 'Apple Music 流行', 'Apple Music Pop'],
			['ニューリリース', '最新发行', 'New Releases'],
			['もっと聴く', '更多聆听', 'Listen More'],
			['おすすめのステーション', '推荐电台', 'Stations for You'],
			['Adeleに似たアーティスト', '类似 Adele 的艺人', 'Similar to Adele'],
		];
		for (const [source, zh, en] of cases) {
			assert.equal(localizeSystemLabel(source, 'zh-en'), zh, `${source} zh-en`);
			assert.equal(localizeSystemLabel(source, 'en-US'), en, `${source} en-US`);
			assert.equal(localizeSystemLabel(source, 'storefront'), source, `${source} storefront`);
		}
	});
});

// ---------------------------------------------------------------- 2. localizer batch API + fallback

describe('MetadataLocalizer catalog API, propagation and cache', () => {
	it('uses HK/US catalog APIs with only Bearer developer auth and no Music-User-Token', async () => {
		const { calls } = useFetch((record) => {
			const url = new URL(record.url);
			if (url.pathname === '/v1/catalog/hk/songs') {
				assert.equal(url.searchParams.get('ids'), '111');
				assert.equal(url.searchParams.get('l'), 'zh-Hans-CN');
				return jsonResponse(200, {
					data: [songRow('111', { title: 'アイドル', artist: 'YOASOBI', album: 'アイドル' })],
				});
			}
			if (url.pathname === '/v1/catalog/us/songs') {
				assert.equal(url.searchParams.get('ids'), '111');
				assert.equal(url.searchParams.get('l'), 'en-US');
				return jsonResponse(200, {
					data: [songRow('111', { title: 'Idol', artist: 'YOASOBI', album: 'Idol' })],
				});
			}
			throw new Error(`unexpected fetch ${record.url}`);
		});

		const localizer = new MetadataLocalizer({ tryDeveloperToken: async () => 'dev-token' });
		const raw = [makeTrack(111, { title: 'アイドル', artist: 'YOASOBI', album: 'アイドル' })];
		const { tracks } = await localizer.localizeTracks(raw, 'zh-en');

		assert.equal(calls.length, 2);
		for (const call of calls) {
			const url = new URL(call.url);
			assert.equal(url.hostname, 'api.music.apple.com');
			assert.equal(headerOf(call, 'Authorization'), 'Bearer dev-token');
			assert.equal(headerOf(call, 'Music-User-Token'), undefined);
		}

		const [result] = tracks;
		assert.equal(result.title, 'Idol');
		assert.equal(result.nativeTitle, 'アイドル');
		assert.equal(result.album, 'Idol');
		assert.equal(result.nativeAlbum, 'アイドル');
		assert.equal(result.artist, 'YOASOBI');
		assert.equal('nativeArtist' in result, false);
	});

	it('adds native fields only for changed fields and always keeps their originals', async () => {
		const { calls } = useFetch((record) => {
			const url = new URL(record.url);
			if (url.pathname === '/v1/catalog/hk/songs') {
				return jsonResponse(200, {
					data: [songRow('123', { title: 'Lover', artist: '陶喆', album: 'Lover' })],
				});
			}
			if (url.pathname === '/v1/catalog/us/songs') {
				return jsonResponse(200, {
					data: [songRow('123', { title: 'Lover', artist: 'David Tao', album: 'Lover' })],
				});
			}
			throw new Error(`unexpected fetch ${record.url}`);
		});

		const localizer = new MetadataLocalizer({ tryDeveloperToken: async () => 'dev-token' });
		const raw = [makeTrack(123, { title: 'Lover', artist: 'デビット・タオ', album: 'Lover' })];
		const { tracks } = await localizer.localizeTracks(raw, 'zh-en');

		assert.equal(calls.length, 2);
		const [result] = tracks;
		assert.equal(result.title, 'Lover');
		assert.equal('nativeTitle' in result, false);
		assert.equal(result.artist, '陶喆');
		assert.equal(result.nativeArtist, 'デビット・タオ');
		assert.equal(result.album, 'Lover');
		assert.equal('nativeAlbum' in result, false);
	});

	it('makes zero network calls for pure Chinese and English tracks in zh-en mode', async () => {
		const { calls } = useFetch(() => {
			throw new Error('pure Chinese/English tracks must not touch the network');
		});
		const localizer = new MetadataLocalizer({ tryDeveloperToken: async () => 'dev-token' });
		const raw = [
			makeTrack('c1', { title: '渺小', artist: '田馥甄', album: '渺小' }),
			makeTrack('e1', { title: 'Lover', artist: 'Taylor Swift', album: 'Lover' }),
		];
		const { tracks, artistMap, albumMap } = await localizer.localizeTracks(raw, 'zh-en');

		assert.equal(calls.length, 0);
		assert.deepEqual(tracks, raw);
		assert.equal(artistMap.size, 0);
		assert.equal(albumMap.size, 0);
		assert.equal('nativeTitle' in tracks[0], false);
		assert.equal('nativeTitle' in tracks[1], false);
	});

	it('storefront mode leaves kana metadata untouched without any network lookup', async () => {
		const { calls } = useFetch(() => {
			throw new Error('storefront mode must not localize');
		});
		const localizer = new MetadataLocalizer({ tryDeveloperToken: async () => 'dev-token' });
		const raw = [makeTrack(777, { title: 'アイドル', artist: 'ヨアソビ', album: 'アイドル' })];
		const { tracks } = await localizer.localizeTracks(raw, 'storefront');

		assert.equal(calls.length, 0);
		assert.deepEqual(tracks, raw);
	});

	it('falls back to iTunes lookup when no Developer Token is available', async () => {
		const { calls } = useFetch((record) => {
			const url = new URL(record.url);
			assert.equal(url.hostname, 'itunes.apple.com');
			assert.equal(url.pathname, '/lookup');
			assert.equal(url.searchParams.get('id'), '555');
			if (url.searchParams.get('country') === 'hk') {
				assert.equal(url.searchParams.get('lang'), 'zh_cn');
				return jsonResponse(200, {
					results: [
						{
							trackId: 555,
							trackName: 'アイドル',
							artistName: 'ヨアソビ',
							collectionName: 'アイドル',
						},
					],
				});
			}
			if (url.searchParams.get('country') === 'us') {
				return jsonResponse(200, {
					results: [
						{
							trackId: 555,
							trackName: 'Idol',
							artistName: 'YOASOBI',
							collectionName: 'Idol',
						},
					],
				});
			}
			throw new Error(`unexpected iTunes country: ${record.url}`);
		});

		const localizer = new MetadataLocalizer({
			tryDeveloperToken: async () => {
				throw new Error('no developer token');
			},
		});
		const raw = [makeTrack(555, { title: 'アイドル', artist: 'ヨアソビ', album: 'アイドル' })];
		const { tracks } = await localizer.localizeTracks(raw, 'zh-en');

		assert.equal(calls.length, 2);
		const [result] = tracks;
		assert.equal(result.title, 'Idol');
		assert.equal(result.nativeTitle, 'アイドル');
		assert.equal(result.artist, 'YOASOBI');
		assert.equal(result.nativeArtist, 'ヨアソビ');
		assert.equal(result.album, 'Idol');
		assert.equal(result.nativeAlbum, 'アイドル');
	});

	it('falls back to iTunes lookup when the Apple Music API errors', async () => {
		const { calls } = useFetch((record) => {
			if (record.url.startsWith('https://api.music.apple.com/')) {
				return errorResponse(500);
			}
			const url = new URL(record.url);
			if (url.hostname === 'itunes.apple.com' && url.pathname === '/lookup') {
				const country = url.searchParams.get('country');
				return jsonResponse(200, {
					results: [
						{
							trackId: 666,
							trackName: country === 'hk' ? 'アイドル' : 'Idol',
							artistName: 'YOASOBI',
							collectionName: country === 'hk' ? 'アイドル' : 'Idol',
						},
					],
				});
			}
			throw new Error(`unexpected fetch ${record.url}`);
		});

		const localizer = new MetadataLocalizer({ tryDeveloperToken: async () => 'dev-token' });
		const raw = [makeTrack(666, { title: 'アイドル', artist: 'YOASOBI', album: 'アイドル' })];
		const { tracks } = await localizer.localizeTracks(raw, 'zh-en');

		const apiCalls = calls.filter((call) => call.url.startsWith('https://api.music.apple.com/'));
		const itunesCalls = calls.filter((call) => call.url.startsWith('https://itunes.apple.com/'));
		assert.equal(apiCalls.length, 2);
		assert.equal(itunesCalls.length, 2);
		for (const call of apiCalls) {
			assert.equal(headerOf(call, 'Authorization'), 'Bearer dev-token');
			assert.equal(headerOf(call, 'Music-User-Token'), undefined);
		}
		for (const call of itunesCalls) {
			const url = new URL(call.url);
			assert.equal(url.searchParams.get('id'), '666');
		}
		assert.equal(tracks[0].title, 'Idol');
		assert.equal(tracks[0].nativeTitle, 'アイドル');
		assert.equal(tracks[0].album, 'Idol');
	});

	it('propagates harvested jpArtist -> localizedArtist onto JP-exclusive catalog tracks', async () => {
		const { calls } = useFetch((record) => {
			const url = new URL(record.url);
			if (url.hostname !== 'api.music.apple.com') {
				throw new Error(`unexpected non-catalog fetch ${record.url}`);
			}
			const side = url.pathname.includes('/hk/') ? 'hk' : 'us';
			const ids = (url.searchParams.get('ids') ?? '').split(',');
			const includesExclusive = ids.includes('1999');
			const data = ids
				.filter((id) => id === '1001')
				.map((id) =>
					songRow(id, {
						title: side === 'hk' ? 'アイドル' : 'Idol',
						artist: 'YOASOBI',
						album: side === 'hk' ? 'アイドル' : 'Idol',
					}),
				);
			assert.equal(includesExclusive, true);
			return jsonResponse(200, { data });
		});

		const localizer = new MetadataLocalizer({ tryDeveloperToken: async () => 'dev-token' });
		const raw = [
			makeTrack(1001, { title: 'アイドル', artist: 'ヨアソビ', album: 'アイドル' }),
			makeTrack(1999, { title: '夜に駆ける', artist: 'ヨアソビ', album: 'THE BOOK' }),
		];
		const { tracks, artistMap } = await localizer.localizeTracks(raw, 'zh-en');

		assert.equal(calls.length, 2);
		assert.equal(artistMap.get('ヨアソビ'), 'YOASOBI');
		const [a, b] = tracks;
		assert.equal(a.title, 'Idol');
		assert.equal(a.artist, 'YOASOBI');
		assert.equal(a.nativeArtist, 'ヨアソビ');
		assert.equal(b.title, '夜に駆ける');
		assert.equal('nativeTitle' in b, false);
		assert.equal(b.artist, 'YOASOBI');
		assert.equal(b.nativeArtist, 'ヨアソビ');
		assert.equal(b.album, 'THE BOOK');
		assert.equal('nativeAlbum' in b, false);
	});

	it('resolves remaining kana artists through JP artistId plus HK/US artist lookup', async () => {
		const { calls } = useFetch((record) => {
			const url = new URL(record.url);
			if (url.hostname === 'api.music.apple.com') {
				const side = url.pathname.includes('/hk/') ? 'hk' : 'us';
				return jsonResponse(200, {
					data: [
						songRow('2002', {
							title: 'Flowers',
							artist: 'オリヴィア・ディーン',
							album: 'Flowers',
						}),
					],
				});
			}
			if (url.hostname === 'itunes.apple.com' && url.pathname === '/search') {
				assert.equal(url.searchParams.get('term'), 'オリヴィア・ディーン');
				assert.equal(url.searchParams.get('entity'), 'musicArtist');
				assert.equal(url.searchParams.get('country'), 'jp');
				assert.equal(url.searchParams.get('limit'), '1');
				return jsonResponse(200, { results: [{ artistId: 777 }] });
			}
			if (url.hostname === 'itunes.apple.com' && url.pathname === '/lookup') {
				assert.equal(url.searchParams.get('id'), '777');
				const country = url.searchParams.get('country');
				return jsonResponse(200, {
					results: [
						{
							artistId: 777,
							artistName: country === 'hk' ? 'オリヴィア・ディーン' : 'Olivia Dean',
						},
					],
				});
			}
			throw new Error(`unexpected fetch ${record.url}`);
		});

		const localizer = new MetadataLocalizer({ tryDeveloperToken: async () => 'dev-token' });
		const raw = [
			makeTrack(2002, {
				title: 'Flowers',
				artist: 'オリヴィア・ディーン',
				album: 'Flowers',
			}),
		];
		const { tracks, artistMap } = await localizer.localizeTracks(raw, 'zh-en');

		assert.equal(calls.length, 5);
		const [result] = tracks;
		assert.equal(result.title, 'Flowers');
		assert.equal('nativeTitle' in result, false);
		assert.equal(result.artist, 'Olivia Dean');
		assert.equal(result.nativeArtist, 'オリヴィア・ディーン');
		assert.equal(result.album, 'Flowers');
		assert.equal('nativeAlbum' in result, false);
		assert.equal(artistMap.get('オリヴィア・ディーン'), 'Olivia Dean');
	});

	it('persists song and artist lookups so a second localizeTracks call makes zero HTTP requests', async () => {
		const { calls } = useFetch((record) => {
			const url = new URL(record.url);
			if (url.hostname === 'api.music.apple.com') {
				const side = url.pathname.includes('/hk/') ? 'hk' : 'us';
				return jsonResponse(200, {
					data: [
						songRow('3003', {
							title: side === 'hk' ? 'アイドル' : 'Idol',
							artist: 'ヨアソビ',
							album: side === 'hk' ? 'アイドル' : 'Idol',
						}),
					],
				});
			}
			if (url.hostname === 'itunes.apple.com' && url.pathname === '/search') {
				return jsonResponse(200, { results: [{ artistId: 888 }] });
			}
			if (url.hostname === 'itunes.apple.com' && url.pathname === '/lookup') {
				const country = url.searchParams.get('country');
				return jsonResponse(200, {
					results: [
						{
							artistId: 888,
							artistName: country === 'hk' ? 'ヨアソビ' : 'YOASOBI',
						},
					],
				});
			}
			throw new Error(`unexpected fetch ${record.url}`);
		});

		const cache = createJsonCacheStore();
		const artistCache = createJsonCacheStore();
		const deps = {
			tryDeveloperToken: async () => 'dev-token',
			cache,
			artistCache,
		};
		const raw = [makeTrack(3003, { title: 'アイドル', artist: 'ヨアソビ', album: 'アイドル' })];

		const first = await new MetadataLocalizer(deps).localizeTracks(raw, 'zh-en');
		assert.equal(calls.length, 5);
		assert.equal(first.tracks[0].title, 'Idol');
		assert.equal(first.tracks[0].artist, 'YOASOBI');
		assert.equal(cache.map.has('song:3003'), true);
		assert.equal(artistCache.map.has('artist:zh-en:ヨアソビ'), true);

		calls.length = 0;
		const second = await new MetadataLocalizer(deps).localizeTracks(
			[makeTrack(3003, { title: 'アイドル', artist: 'ヨアソビ', album: 'アイドル' })],
			'zh-en',
		);
		assert.equal(calls.length, 0);
		assert.equal(second.tracks[0].title, 'Idol');
		assert.equal(second.tracks[0].nativeTitle, 'アイドル');
		assert.equal(second.tracks[0].artist, 'YOASOBI');
		assert.equal(second.tracks[0].nativeArtist, 'ヨアソビ');
		assert.equal(second.tracks[0].album, 'Idol');
		assert.equal(second.tracks[0].nativeAlbum, 'アイドル');
	});
});

// ---------------------------------------------------------------- 2b. playlist + multi-artist localization

function playlistRow(id, { name, curatorName }) {
	return { id, type: 'playlists', attributes: { name, curatorName } };
}

describe('Playlist localization and multi-artist kana splitting', () => {
	it('fetchBatchPlaylists batch-fetches HK/US catalog playlists with developer-token-only auth and caches under playlist:<id>', async () => {
		const { calls } = useFetch((record) => {
			const url = new URL(record.url);
			assert.equal(url.hostname, 'api.music.apple.com');
			assert.equal(url.searchParams.get('ids'), 'pl.abc123,pl.def456');
			if (url.pathname === '/v1/catalog/hk/playlists') {
				assert.equal(url.searchParams.get('l'), 'zh-Hans-CN');
				return jsonResponse(200, {
					data: [
						playlistRow('pl.abc123', {
							name: '经典圣诞外语金曲',
							curatorName: 'Apple Music 圣诞',
						}),
						playlistRow('pl.def456', {
							name: '华语流行精选',
							curatorName: 'Apple Music 流行',
						}),
					],
				});
			}
			if (url.pathname === '/v1/catalog/us/playlists') {
				assert.equal(url.searchParams.get('l'), 'en-US');
				return jsonResponse(200, {
					data: [
						playlistRow('pl.abc123', {
							name: 'Essential Christmas Songs',
							curatorName: 'Apple Music Holiday',
						}),
						playlistRow('pl.def456', {
							name: 'Mandopop Essentials',
							curatorName: 'Apple Music Pop',
						}),
					],
				});
			}
			throw new Error(`unexpected fetch ${record.url}`);
		});

		const cache = createJsonCacheStore();
		const deps = { tryDeveloperToken: async () => 'dev-token', cache };
		const localizer = new MetadataLocalizer(deps);
		const first = await localizer.fetchBatchPlaylists(['pl.abc123', 'pl.def456', 'not-a-playlist']);

		assert.equal(calls.length, 2);
		for (const call of calls) {
			assert.equal(headerOf(call, 'Authorization'), 'Bearer dev-token');
			assert.equal(headerOf(call, 'Music-User-Token'), undefined);
		}
		const abc = first.get('pl.abc123');
		assert.ok(abc);
		assert.deepEqual(abc.hk, { title: '经典圣诞外语金曲', artist: 'Apple Music 圣诞' });
		assert.deepEqual(abc.us, { title: 'Essential Christmas Songs', artist: 'Apple Music Holiday' });
		const def = first.get('pl.def456');
		assert.ok(def);
		assert.deepEqual(def.hk, { title: '华语流行精选', artist: 'Apple Music 流行' });
		assert.deepEqual(def.us, { title: 'Mandopop Essentials', artist: 'Apple Music Pop' });
		assert.equal(first.size, 2);
		assert.equal(cache.map.has('playlist:pl.abc123'), true);
		assert.equal(cache.map.has('playlist:pl.def456'), true);

		calls.length = 0;
		const second = await new MetadataLocalizer(deps).fetchBatchPlaylists(['pl.abc123', 'pl.def456']);
		assert.equal(calls.length, 0);
		assert.deepEqual(second.get('pl.abc123'), abc);
		assert.deepEqual(second.get('pl.def456'), def);
	});

	it('localizeCatalogItems localizes playlist title and curator via catalog and serves the second call from cache', async () => {
		const { calls } = useFetch((record) => {
			const url = new URL(record.url);
			assert.equal(url.hostname, 'api.music.apple.com');
			assert.equal(url.searchParams.get('ids'), 'pl.christmas');
			if (url.pathname === '/v1/catalog/hk/playlists') {
				assert.equal(url.searchParams.get('l'), 'zh-Hans-CN');
				return jsonResponse(200, {
					data: [
						playlistRow('pl.christmas', {
							name: '经典圣诞外语金曲',
							curatorName: 'Apple Music 圣诞金曲',
						}),
					],
				});
			}
			if (url.pathname === '/v1/catalog/us/playlists') {
				assert.equal(url.searchParams.get('l'), 'en-US');
				return jsonResponse(200, {
					data: [
						playlistRow('pl.christmas', {
							name: 'Essential Christmas Songs',
							curatorName: 'Apple Music Holiday Vault',
						}),
					],
				});
			}
			throw new Error(`unexpected fetch ${record.url}`);
		});

		const cache = createJsonCacheStore();
		const deps = { tryDeveloperToken: async () => 'dev-token', cache };
		const items = [
			{
				kind: 'playlist',
				id: 'pl.christmas',
				title: '定番洋楽クリスマスソング',
				subtitle: 'Apple Music クリスマス',
			},
			{
				kind: 'playlist',
				id: 'p.pl1',
				isLibrary: true,
				title: 'お気に入りの曲',
				subtitle: 'Apple Music',
			},
		];

		const localized = await new MetadataLocalizer(deps).localizeCatalogItems(items, 'zh-en');
		assert.equal(calls.length, 2);
		for (const call of calls) {
			assert.equal(headerOf(call, 'Authorization'), 'Bearer dev-token');
			assert.equal(headerOf(call, 'Music-User-Token'), undefined);
		}
		assert.equal(localized[0].title, '经典圣诞外语金曲');
		assert.equal(localized[0].subtitle, 'Apple Music 圣诞金曲');
		assert.equal(localized[1].title, '最爱歌曲');
		assert.equal(localized[1].subtitle, 'Apple Music');

		calls.length = 0;
		const cachedZh = await new MetadataLocalizer(deps).localizeCatalogItems(items, 'zh-en');
		assert.equal(calls.length, 0);
		assert.equal(cachedZh[0].title, '经典圣诞外语金曲');
		assert.equal(cachedZh[0].subtitle, 'Apple Music 圣诞金曲');

		const cachedEn = await new MetadataLocalizer(deps).localizeCatalogItems(items, 'en-US');
		assert.equal(calls.length, 0);
		assert.equal(cachedEn[0].title, 'Essential Christmas Songs');
		assert.equal(cachedEn[0].subtitle, 'Apple Music Holiday Vault');
		assert.equal(cachedEn[1].title, 'Favorite Songs');
	});

	it('splits kana collaborations on & without splitting ・, localizing each artist and preserving nativeArtist', async () => {
		const artistIds = new Map([
			['クエイヴォ', 9101],
			['フューチャー', 9102],
			['ザ・キッド・ラロイ', 9103],
			['オリヴィア・ロドリゴ', 9104],
		]);
		const localizedNames = new Map([
			[9101, 'Quavo'],
			[9102, 'Future'],
			[9103, 'The Kid LAROI'],
			[9104, 'Olivia Rodrigo'],
		]);
		const searchTerms = [];
		useFetch((record) => {
			const url = new URL(record.url);
			if (url.hostname === 'api.music.apple.com') {
				const ids = (url.searchParams.get('ids') ?? '').split(',');
				const rows = {
					'7101': songRow('7101', {
						title: 'Too Many Nights',
						artist: 'クエイヴォ & フューチャー',
						album: 'Heroes & Villains',
					}),
					'7102': songRow('7102', {
						title: 'Stay',
						artist: 'ザ・キッド・ラロイ & オリヴィア・ロドリゴ',
						album: 'Stay',
					}),
				};
				return jsonResponse(200, { data: ids.map((id) => rows[id]).filter(Boolean) });
			}
			if (url.hostname === 'itunes.apple.com' && url.pathname === '/search') {
				const term = url.searchParams.get('term');
				searchTerms.push(term);
				const artistId = artistIds.get(term);
				return jsonResponse(200, { results: artistId ? [{ artistId }] : [] });
			}
			if (url.hostname === 'itunes.apple.com' && url.pathname === '/lookup') {
				const ids = (url.searchParams.get('id') ?? '').split(',').map(Number);
				return jsonResponse(200, {
					results: ids.map((artistId) => ({
						artistId,
						artistName: localizedNames.get(artistId),
					})),
				});
			}
			throw new Error(`unexpected fetch ${record.url}`);
		});

		const localizer = new MetadataLocalizer({ tryDeveloperToken: async () => 'dev-token' });
		const raw = [
			makeTrack(7101, {
				title: 'Too Many Nights',
				artist: 'クエイヴォ & フューチャー',
				album: 'Heroes & Villains',
			}),
			makeTrack(7102, {
				title: 'Stay',
				artist: 'ザ・キッド・ラロイ & オリヴィア・ロドリゴ',
				album: 'Stay',
			}),
		];
		const { tracks, artistMap } = await localizer.localizeTracks(raw, 'zh-en');

		assert.deepEqual(searchTerms.slice().sort(), [...artistIds.keys()].sort());
		assert.equal(searchTerms.includes('クエイヴォ & フューチャー'), false);
		for (const fragment of ['ザ', 'キッド', 'ラロイ', 'オリヴィア', 'ロドリゴ']) {
			assert.equal(searchTerms.includes(fragment), false, `must not split ・ into ${fragment}`);
		}
		assert.equal(artistMap.get('クエイヴォ'), 'Quavo');
		assert.equal(artistMap.get('フューチャー'), 'Future');
		assert.equal(artistMap.get('ザ・キッド・ラロイ'), 'The Kid LAROI');
		assert.equal(artistMap.get('オリヴィア・ロドリゴ'), 'Olivia Rodrigo');

		const [collab, second] = tracks;
		assert.equal(collab.artist, 'Quavo & Future');
		assert.equal(collab.nativeArtist, 'クエイヴォ & フューチャー');
		assert.equal(second.artist, 'The Kid LAROI & Olivia Rodrigo');
		assert.equal(second.nativeArtist, 'ザ・キッド・ラロイ & オリヴィア・ロドリゴ');
	});
});

// ---------------------------------------------------------------- 3. LibrarySource + CatalogClient integration

describe('LibrarySource and AppleMusicCatalogClient metadata localization integration', () => {
	it('LibrarySource.load localizes songs, albums and playlists while preserving native fields', async () => {
		const tokens = createTokens('jp');
		let userCalls = 0;
		const userToken = async () => {
			userCalls += 1;
			return 'user-token';
		};
		const trackCache = createJsonCacheStore();
		const { calls } = useFetch((record) => {
			const url = new URL(record.url);
			if (url.hostname === 'api.music.apple.com') {
				if (url.pathname === '/v1/me/library/songs') {
					assert.equal(url.searchParams.get('l'), 'en-US');
					assert.equal(headerOf(record, 'Authorization'), 'Bearer dev-token');
					assert.equal(headerOf(record, 'Music-User-Token'), 'user-token');
					return jsonResponse(200, {
						data: [
							{
								id: 'i.song1',
								type: 'songs',
								attributes: {
									name: 'アイドル',
									artistName: 'ヨアソビ',
									albumName: 'アイドル',
									durationInMillis: 214000,
									playParams: { catalogId: '4004' },
									artwork: { url: 'https://art.example/1/100x100bb.jpg' },
									trackNumber: 1,
								},
							},
							{
								id: 'i.song2',
								type: 'songs',
								attributes: {
									name: '渺小',
									artistName: '田馥甄',
									albumName: '渺小',
									durationInMillis: 200000,
									playParams: { catalogId: '4005' },
									artwork: { url: 'https://art.example/2/100x100bb.jpg' },
									trackNumber: 1,
								},
							},
						],
					});
				}
				if (url.pathname === '/v1/me/library/albums') {
					assert.equal(headerOf(record, 'Music-User-Token'), 'user-token');
					return jsonResponse(200, {
						data: [
							{
								id: 'l.alb1',
								type: 'albums',
								attributes: {
									name: 'アイドル',
									artistName: 'ヨアソビ',
									trackCount: 1,
									releaseDate: '2023-06-21',
									artwork: { url: 'https://art.example/a/200x200bb.jpg' },
								},
							},
							{
								id: 'l.alb2',
								type: 'albums',
								attributes: {
									name: '渺小',
									artistName: '田馥甄',
									trackCount: 1,
									releaseDate: '2013-11-29',
									artwork: { url: 'https://art.example/b/200x200bb.jpg' },
								},
							},
						],
					});
				}
				if (url.pathname === '/v1/me/library/playlists') {
					assert.equal(headerOf(record, 'Music-User-Token'), 'user-token');
					return jsonResponse(200, {
						data: [
							{
								id: 'p.pl1',
								type: 'playlists',
								attributes: {
									name: 'お気に入りの曲',
									artwork: { url: 'https://art.example/p/400x400bb.jpg' },
								},
							},
						],
					});
				}
				if (url.pathname === '/v1/catalog/hk/songs') {
					assert.equal(url.searchParams.get('ids'), '4004');
					assert.equal(url.searchParams.get('l'), 'zh-Hans-CN');
					assert.equal(headerOf(record, 'Authorization'), 'Bearer dev-token');
					assert.equal(headerOf(record, 'Music-User-Token'), undefined);
					return jsonResponse(200, {
						data: [songRow('4004', { title: 'アイドル', artist: 'YOASOBI', album: 'アイドル' })],
					});
				}
				if (url.pathname === '/v1/catalog/us/songs') {
					assert.equal(url.searchParams.get('ids'), '4004');
					assert.equal(url.searchParams.get('l'), 'en-US');
					assert.equal(headerOf(record, 'Music-User-Token'), undefined);
					return jsonResponse(200, {
						data: [songRow('4004', { title: 'Idol', artist: 'YOASOBI', album: 'Idol' })],
					});
				}
			}
			throw new Error(`unexpected fetch ${record.url}`);
		});

		const source = new LibrarySource(tokens, userToken, trackCache, () => 'zh-en');
		const library = await source.load();

		assert.equal(library.schema, LIBRARY_SCHEMA);
		assert.equal(library.language, 'zh-en');
		assert.equal(calls.length, 5);
		assert.ok(userCalls >= 1);

		const song1 = library.songs.find((song) => song.id === 'i.song1');
		assert.ok(song1);
		assert.equal(song1.title, 'Idol');
		assert.equal(song1.nativeTitle, 'アイドル');
		assert.equal(song1.artist, 'YOASOBI');
		assert.equal(song1.nativeArtist, 'ヨアソビ');
		assert.equal(song1.album, 'Idol');
		assert.equal(song1.nativeAlbum, 'アイドル');
		assert.equal(song1.catalogId, '4004');

		const song2 = library.songs.find((song) => song.id === 'i.song2');
		assert.ok(song2);
		assert.equal(song2.title, '渺小');
		assert.equal(song2.artist, '田馥甄');
		assert.equal(song2.album, '渺小');
		assert.equal('nativeTitle' in song2, false);
		assert.equal('nativeArtist' in song2, false);

		const album1 = library.albums.find((album) => album.id === 'l.alb1');
		assert.ok(album1);
		assert.equal(album1.title, 'Idol');
		assert.equal(album1.artist, 'YOASOBI');
		assert.equal(album1.year, '2023');
		const album2 = library.albums.find((album) => album.id === 'l.alb2');
		assert.ok(album2);
		assert.equal(album2.title, '渺小');
		assert.equal(album2.artist, '田馥甄');

		assert.equal(library.playlists[0].name, '最爱歌曲');
		const artistNames = library.artists.map((artist) => artist.name);
		assert.ok(artistNames.includes('YOASOBI'));
		assert.ok(artistNames.includes('田馥甄'));
		assert.equal(artistNames.some((name) => hasJapaneseKana(name)), false);
	});

	it('AppleMusicCatalogClient.search localizes catalog songs and system playlist labels', async () => {
		const tokens = createTokens('jp');
		const { calls } = useFetch((record) => {
			const url = new URL(record.url);
			if (url.hostname === 'api.music.apple.com' && url.pathname === '/v1/catalog/jp/search') {
				assert.equal(url.searchParams.get('term'), 'hello');
				assert.equal(url.searchParams.get('l'), 'en-US');
				assert.equal(headerOf(record, 'Authorization'), 'Bearer dev-token');
				assert.equal(headerOf(record, 'Music-User-Token'), undefined);
				return jsonResponse(200, {
					results: {
						songs: {
							data: [
								{
									id: '5005',
									type: 'songs',
									attributes: {
										name: 'アイドル',
										artistName: 'YOASOBI',
										albumName: 'アイドル',
										durationInMillis: 214000,
										artwork: { url: 'https://art.example/5005/100x100bb.jpg' },
										trackNumber: 1,
									},
									relationships: { albums: { data: [{ id: '6006' }] } },
								},
							],
						},
						playlists: {
							data: [
								{
									id: 'pl.mix',
									type: 'playlists',
									attributes: {
										name: 'ヘビーローテーション・ミックス',
										curatorName: 'Apple Music',
										description: { short: 'Mix description' },
										artwork: { url: 'https://art.example/pl/400x400bb.jpg' },
									},
								},
							],
						},
					},
				});
			}
			if (url.hostname === 'api.music.apple.com' && url.pathname === '/v1/catalog/hk/songs') {
				assert.equal(url.searchParams.get('ids'), '5005');
				assert.equal(url.searchParams.get('l'), 'zh-Hans-CN');
				assert.equal(headerOf(record, 'Music-User-Token'), undefined);
				return jsonResponse(200, {
					data: [songRow('5005', { title: 'アイドル', artist: 'YOASOBI', album: 'アイドル' })],
				});
			}
			if (url.hostname === 'api.music.apple.com' && url.pathname === '/v1/catalog/us/songs') {
				assert.equal(url.searchParams.get('ids'), '5005');
				assert.equal(url.searchParams.get('l'), 'en-US');
				assert.equal(headerOf(record, 'Music-User-Token'), undefined);
				return jsonResponse(200, {
					data: [songRow('5005', { title: 'Idol', artist: 'YOASOBI', album: 'Idol' })],
				});
			}
			throw new Error(`unexpected fetch ${record.url}`);
		});

		const client = new AppleMusicCatalogClient({
			tokens,
			tryUserToken: async () => 'should-not-be-used',
			language: () => 'zh-en',
		});
		const result = await client.search('hello', 15);

		assert.equal(calls.length, 3);
		for (const call of calls) {
			assert.equal(headerOf(call, 'Authorization'), 'Bearer dev-token');
			assert.equal(headerOf(call, 'Music-User-Token'), undefined);
		}
		assert.equal(result.songs.length, 1);
		const song = result.songs[0];
		assert.equal(song.id, 'cat:5005');
		assert.equal(song.catalogId, '5005');
		assert.equal(song.title, 'Idol');
		assert.equal(song.nativeTitle, 'アイドル');
		assert.equal(song.artist, 'YOASOBI');
		assert.equal('nativeArtist' in song, false);
		assert.equal(song.album, 'Idol');
		assert.equal(song.nativeAlbum, 'アイドル');
		assert.equal(song.albumCatalogId, '6006');
		assert.equal(result.playlists.length, 1);
		assert.equal(result.playlists[0].name, '高频循环歌单');
		assert.equal(result.playlists[0].curatorName, 'Apple Music');
	});

	it('AppleMusicCatalogClient.search leaves storefront metadata untouched in storefront mode', async () => {
		const tokens = createTokens('jp');
		const { calls } = useFetch(() =>
			jsonResponse(200, {
				results: {
					songs: {
						data: [
							{
								id: '7007',
								type: 'songs',
								attributes: {
									name: 'アイドル',
									artistName: 'YOASOBI',
									albumName: 'アイドル',
									durationInMillis: 214000,
								},
							},
						],
					},
				},
			}),
		);
		const client = new AppleMusicCatalogClient({
			tokens,
			tryUserToken: async () => undefined,
			language: () => 'storefront',
		});
		const result = await client.search('idol', 15);

		assert.equal(calls.length, 1);
		assert.equal(result.songs[0].title, 'アイドル');
		assert.equal('nativeTitle' in result.songs[0], false);
	});
});

// ---------------------------------------------------------------- 4. Windows native metadata bridge + SMTC

const rawState = (overrides = {}) => ({
	running: true,
	session: true,
	status: 'Playing',
	title: '',
	artist: '',
	album: '',
	positionMs: 0,
	durationMs: 240000,
	volume: 0.5,
	muted: false,
	audioBadge: '',
	...overrides,
});

class FakeBridge {
	constructor() {
		this.calls = [];
		this.handlers = new Map();
		this.eventHandlers = new Set();
		this.opCounts = new Map();
		this.started = 0;
		this.disposed = 0;
	}

	onEvent(handler) {
		this.eventHandlers.add(handler);
		return () => this.eventHandlers.delete(handler);
	}

	emit(event, value) {
		for (const handler of [...this.eventHandlers]) {
			handler(event, value);
		}
	}

	ensureStarted() {
		this.started += 1;
		return Promise.resolve();
	}

	dispose() {
		this.disposed += 1;
		this.eventHandlers.clear();
	}

	replace(op, handler) {
		this.handlers.set(op, handler);
		return this;
	}

	ops(op) {
		return this.calls.filter((call) => call.op === op);
	}

	async call(op, params = {}, timeoutMs) {
		const record = { op, params, timeoutMs };
		this.calls.push(record);
		const handler = this.handlers.get(op);
		if (!handler) {
			throw new Error(`unexpected bridge op: ${op}`);
		}
		const count = (this.opCounts.get(op) ?? 0) + 1;
		this.opCounts.set(op, count);
		return await handler(params, count, record);
	}
}

const IDOL_TRACK = {
	id: 'i.idol',
	catalogId: '9001',
	title: 'Idol',
	artist: 'Olivia Dean',
	album: 'Idol',
	nativeTitle: 'アイドル',
	nativeArtist: 'オリヴィア・ディーン',
	nativeAlbum: 'アイドル',
	durationMs: 240000,
	trackNumber: 1,
	albumCatalogId: '9000',
};

const NEXT_NATIVE_TRACK = {
	id: 'i.next',
	catalogId: '9002',
	title: 'Next Track',
	artist: 'Next Artist',
	album: 'Next Album',
	nativeTitle: '次の曲',
	nativeArtist: '次のアーティスト',
	nativeAlbum: '次のアルバム',
	durationMs: 240000,
	trackNumber: 1,
	albumCatalogId: '9002-alb',
};

function createBackendHarness(tracks) {
	const bridge = new FakeBridge();
	const byCatalog = new Map(tracks.filter((t) => t.catalogId).map((t) => [t.catalogId, t]));
	let current = rawState();
	bridge.replace('state', () => current);
	bridge.replace('playTrack', (params) => {
		const target = byCatalog.get(params.catalogId);
		current = rawState({
			status: 'Playing',
			title: params.title,
			artist: params.artist,
			album: params.album,
			positionMs: 0,
			durationMs: target?.durationMs ?? 240000,
			volume: 0.5,
		});
		return { ...current, ok: true, requestedTitle: params.title };
	});
	bridge.replace('seek', (params) => {
		current = { ...current, positionMs: Math.round((Number(params.seconds) || 0) * 1000) };
		return current;
	});
	bridge.replace('play', () => {
		current = { ...current, status: 'Playing' };
		return current;
	});
	bridge.replace('pause', () => {
		current = { ...current, status: 'Paused' };
		return current;
	});
	bridge.replace('volume', (params) => ({
		volume: params.level,
		muted: params.level <= 0.001,
		applied: true,
	}));
	bridge.replace('hide', () => true);
	bridge.replace('queue', () => ({ items: [] }));
	bridge.replace('clearQueue', () => true);
	const webBridge = { isAttached: false, attach: async () => undefined };
	const tokens = {
		hasCachedUserToken: async () => true,
		getUserToken: async () => 'user-token',
	};
	const authDelegate = {
		dispose() {},
		hideWindow: async () => undefined,
		authState: async () => ({ authorized: true, running: true }),
		attachHidden: async () => ({ authorized: true, running: true }),
	};
	const backend = new WindowsMusicBackend({
		storefront: 'jp',
		bridge,
		tokens,
		webBridge,
		authDelegate,
	});
	const pushes = [];
	backend.onStatePush((state, meta) => pushes.push({ state, meta }));
	return { backend, bridge, pushes };
}

function createDaemonHarness(tracks) {
	const bridge = new FakeBridge();
	const byCatalog = new Map(tracks.filter((t) => t.catalogId).map((t) => [t.catalogId, t]));
	let current = rawState();
	bridge.replace('state', () => current);
	bridge.replace('playTrack', (params) => {
		const target = byCatalog.get(params.catalogId);
		current = rawState({
			status: 'Playing',
			title: params.title,
			artist: params.artist,
			album: params.album,
			positionMs: 0,
			durationMs: target?.durationMs ?? 240000,
			volume: 0.5,
		});
		return { ...current, ok: true, requestedTitle: params.title };
	});
	bridge.replace('prepareTrack', (params) => ({ prepared: true, catalogId: params.catalogId }));
	bridge.replace('seek', (params) => {
		current = { ...current, positionMs: Math.round((Number(params.seconds) || 0) * 1000) };
		return current;
	});
	bridge.replace('play', () => {
		current = { ...current, status: 'Playing' };
		return current;
	});
	bridge.replace('pause', () => {
		current = { ...current, status: 'Paused' };
		return current;
	});
	bridge.replace('volume', (params) => ({
		volume: params.level,
		muted: params.level <= 0.001,
		applied: true,
	}));
	bridge.replace('hide', () => true);
	bridge.replace('queue', () => ({ items: [] }));
	bridge.replace('clearQueue', () => true);
	const core = new WindowsMusicDaemonCore({
		storefront: 'jp',
		bridge,
		isolateDelayMs: 5000,
		preNavLeadMs: 15000,
		pollIntervalMs: 0,
	});
	const states = [];
	core.onState((state, stateCode) => states.push({ state, stateCode }));
	return { core, bridge, states };
}

describe('Windows playback and SMTC matching with native storefront metadata', () => {
	it('WindowsMusicBackend sends native metadata to playTrack and emits localized NowPlaying', async () => {
		const h = createBackendHarness([IDOL_TRACK]);
		try {
			await h.backend.setQueue([IDOL_TRACK], 0);
			const playCall = h.bridge.ops('playTrack')[0];
			assert.ok(playCall);
			assert.equal(playCall.params.title, 'アイドル');
			assert.equal(playCall.params.artist, 'オリヴィア・ディーン');
			assert.equal(playCall.params.album, 'アイドル');
			assert.equal(playCall.params.catalogId, '9001');

			const push = h.pushes.filter((entry) => entry.state).at(-1);
			assert.ok(push);
			assert.equal(push.meta.stateCode, 2);
			assert.equal(push.state.trackId, IDOL_TRACK.id);
			assert.equal(push.state.title, 'Idol');
			assert.equal(push.state.artist, 'Olivia Dean');
			assert.equal(push.state.album, 'Idol');
			assert.equal(push.state.index, 0);
		} finally {
			h.backend.dispose();
		}
	});

	it('WindowsMusicBackend falls back to localized fields when native metadata is absent', async () => {
		const plain = {
			id: 'i.plain',
			catalogId: '9003',
			title: 'Plain Song',
			artist: 'Plain Artist',
			album: 'Plain Album',
			durationMs: 240000,
			trackNumber: 1,
		};
		const h = createBackendHarness([plain]);
		try {
			await h.backend.setQueue([plain], 0);
			const playCall = h.bridge.ops('playTrack')[0];
			assert.ok(playCall);
			assert.equal(playCall.params.title, 'Plain Song');
			assert.equal(playCall.params.artist, 'Plain Artist');
			assert.equal(playCall.params.album, 'Plain Album');
			assert.equal(h.pushes.filter((entry) => entry.state).at(-1).state.title, 'Plain Song');
		} finally {
			h.backend.dispose();
		}
	});

	it('WindowsMusicBackend keeps managed state on an incoming SMTC nativeTitle update', async () => {
		const h = createBackendHarness([IDOL_TRACK]);
		try {
			await h.backend.setQueue([IDOL_TRACK], 0);
			const before = h.pushes.length;
			h.bridge.emit(
				'state',
				rawState({
					status: 'Playing',
					title: 'アイドル',
					artist: 'オリヴィア・ディーン',
					album: 'アイドル',
					positionMs: 60000,
					durationMs: 240000,
					volume: 0.5,
				}),
			);
			await waitFor(
				() =>
					h.pushes.length > before &&
					h.pushes.at(-1).state !== undefined &&
					h.pushes.at(-1).meta?.stateCode === 2,
				'localized SMTC push',
			);
			const push = h.pushes.at(-1);
			assert.equal(push.state.trackId, IDOL_TRACK.id);
			assert.equal(push.state.title, 'Idol');
			assert.equal(push.state.artist, 'Olivia Dean');
			assert.equal(push.state.album, 'Idol');
			assert.equal(push.state.index, 0);
			assert.equal(h.backend.activeTrackId, IDOL_TRACK.id);
			assert.equal(h.backend.wasPlayingManagedTrack, true);
			assert.equal(h.backend.currentIndex, 0);
			assert.equal(h.bridge.ops('playTrack').length, 1);
		} finally {
			h.backend.dispose();
		}
	});

	it('WindowsMusicDaemonCore sends native metadata to playTrack and prepareTrack with localized NowPlaying', async () => {
		const h = createDaemonHarness([IDOL_TRACK, NEXT_NATIVE_TRACK]);
		try {
			await h.core.handleOp('setQueue', {
				tracks: [IDOL_TRACK, NEXT_NATIVE_TRACK],
				startAt: 0,
			});
			const playCall = h.bridge.ops('playTrack')[0];
			assert.ok(playCall);
			assert.equal(playCall.params.title, 'アイドル');
			assert.equal(playCall.params.artist, 'オリヴィア・ディーン');
			assert.equal(playCall.params.album, 'アイドル');
			assert.equal(playCall.params.catalogId, '9001');
			assert.equal(h.core.lastState?.trackId, IDOL_TRACK.id);
			assert.equal(h.core.lastState?.title, 'Idol');
			assert.equal(h.core.lastState?.artist, 'Olivia Dean');
			assert.equal(h.core.lastState?.album, 'Idol');

			await h.core.handleOp('seek', { positionMs: 230000 });
			await waitFor(() => h.bridge.ops('prepareTrack').length === 1, 'prepareTrack call');
			const prepareCall = h.bridge.ops('prepareTrack')[0];
			assert.equal(prepareCall.params.catalogId, '9002');
			assert.equal(prepareCall.params.title, '次の曲');
			assert.equal(prepareCall.params.artist, '次のアーティスト');
			assert.equal(prepareCall.params.album, '次のアルバム');
			assert.equal(h.core.lastState?.trackId, IDOL_TRACK.id);
			assert.equal(h.core.lastState?.title, 'Idol');
		} finally {
			h.core.dispose();
		}
	});

	it('WindowsMusicDaemonCore keeps managed state on an incoming SMTC nativeTitle update', async () => {
		const h = createDaemonHarness([IDOL_TRACK]);
		try {
			await h.core.handleOp('setQueue', { tracks: [IDOL_TRACK], startAt: 0 });
			const before = h.states.length;
			h.bridge.emit(
				'state',
				rawState({
					status: 'Playing',
					title: 'アイドル',
					artist: 'オリヴィア・ディーン',
					album: 'アイドル',
					positionMs: 60000,
					durationMs: 240000,
					volume: 0.5,
				}),
			);
			await waitFor(
				() =>
					h.states.length > before &&
					h.states.at(-1).state !== undefined &&
					h.states.at(-1).stateCode === 2,
				'localized daemon SMTC push',
			);
			const push = h.states.at(-1);
			assert.equal(push.state.trackId, IDOL_TRACK.id);
			assert.equal(push.state.title, 'Idol');
			assert.equal(push.state.artist, 'Olivia Dean');
			assert.equal(push.state.album, 'Idol');
			assert.equal(push.state.index, 0);
			assert.equal(h.core.activeTrackId, IDOL_TRACK.id);
			assert.equal(h.core.wasPlayingManagedTrack, true);
			assert.equal(h.core.queue.currentIndex, 0);
			assert.equal(h.bridge.ops('playTrack').length, 1);
		} finally {
			h.core.dispose();
		}
	});
});

// ---------------------------------------------------------------- 5. settings, schema and UI contract

describe('Settings, schema and metadataLanguage contract', () => {
	it('LIBRARY_SCHEMA is bumped for native metadata fields', () => {
		assert.ok(LIBRARY_SCHEMA >= 4, `expected LIBRARY_SCHEMA >= 4, got ${LIBRARY_SCHEMA}`);
	});

	it('package.json music.metadataLanguage enum and default match the three-mode contract', () => {
		const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
		const prop = pkg.contributes.configuration.properties['music.metadataLanguage'];
		assert.ok(prop, 'missing music.metadataLanguage setting');
		assert.deepEqual(prop.enum, ['zh-en', 'en-US', 'storefront']);
		assert.equal(prop.default, 'zh-en');
	});

	it('media/view/main.js parses and exposes all three metadataLanguage options', () => {
		const mainJsPath = path.join(ROOT, 'media', 'view', 'main.js');
		const check = spawnSync(process.execPath, ['--check', mainJsPath], { encoding: 'utf8' });
		assert.equal(check.status, 0, check.stderr || check.stdout);
		const source = fs.readFileSync(mainJsPath, 'utf8');
		assert.match(source, /\['zh-en',\s*'en-US',\s*'storefront'\]\.includes\(settings\.metadataLanguage\)/);
		for (const value of ['zh-en', 'en-US', 'storefront']) {
			assert.match(
				source,
				new RegExp(`\\{ value: '${value}', label:`),
				`missing metadataLanguage option ${value} in media/view/main.js`,
			);
		}
		assert.match(source, /send\(\{ type: 'setMetadataLanguage', value \}\)/);
	});

	it('src/extension.ts wires the zh-en default, three-mode message contract and persistent caches', () => {
		const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.ts'), 'utf8');
		assert.match(source, /normalizeMetadataLanguage\(/);
		assert.match(
			source,
			/getConfiguration\('music'\)\.get<string>\('metadataLanguage',\s*'zh-en'\)/,
		);
		assert.match(
			source,
			/\|\s*\{\s*type: 'setMetadataLanguage'; value: 'zh-en' \| 'en-US' \| 'storefront' \}/,
		);
		assert.match(
			source,
			/message\.value === 'en-US' \|\| message\.value === 'storefront' \|\| message\.value === 'zh-en'/,
		);
		assert.match(
			source,
			/\.update\('metadataLanguage', nextLanguage, vscode\.ConfigurationTarget\.Global\)/,
		);
		assert.match(source, /metadataLanguage:\s*currentMetadataLanguage\(\)/);
		assert.match(source, /metaLocaleCache:\s*cache!\.metaLocale/);
		assert.match(source, /artistLocaleCache:\s*cache!\.artistLocale/);
	});

	it('src/play/runtime.ts shares persistent metadata locale caches with MetadataLocalizer', () => {
		const source = fs.readFileSync(path.join(ROOT, 'src', 'play', 'runtime.ts'), 'utf8');
		assert.match(source, /new MetadataLocalizer\(\{/);
		assert.match(source, /cache:\s*cfg\.metaLocaleCache/);
		assert.match(source, /artistCache:\s*cfg\.artistLocaleCache/);
		assert.match(source, /new LibrarySource\([\s\S]*cfg\.metadataLanguage[\s\S]*localizer/);
	});
});

// ---------------------------------------------------------------- 6. scrollbar-free For You shelves

describe('Scrollbar-free For You shelves CSS and hover scroll arrows', () => {
	it('media/view/style.css has balanced braces, hides the .fy-shelf scrollbar, and defines wrap/nav selectors', () => {
		const css = stripCssNoise(readSource('media', 'view', 'style.css'));

		let depth = 0;
		for (const ch of css) {
			if (ch === '{') {
				depth += 1;
			} else if (ch === '}') {
				depth -= 1;
				assert.ok(depth >= 0, 'style.css has an unmatched closing brace');
			}
		}
		assert.equal(depth, 0, 'style.css braces must be balanced');

		const shelfBodies = cssRuleBodies(css, '.fy-shelf');
		assert.ok(shelfBodies.length > 0, 'missing .fy-shelf rule');
		assert.ok(
			shelfBodies.some((body) => /scrollbar-width\s*:\s*none\s*;/.test(body)),
			'.fy-shelf must set scrollbar-width: none',
		);
		const webkitBodies = cssRuleBodies(css, '.fy-shelf::-webkit-scrollbar');
		assert.ok(webkitBodies.length > 0, 'missing .fy-shelf::-webkit-scrollbar rule');
		assert.ok(
			webkitBodies.some((body) => /display\s*:\s*none\s*;/.test(body)),
			'.fy-shelf::-webkit-scrollbar must set display: none',
		);
		assert.ok(cssRuleBodies(css, '.fy-shelf-wrap').length > 0, 'missing .fy-shelf-wrap rule');
		assert.ok(cssRuleBodies(css, '.fy-shelf-nav').length > 0, 'missing .fy-shelf-nav rule');
		assert.match(css, /\.fy-shelf-wrap:hover\s+\.fy-shelf-nav\.is-active/);
	});

	it('media/view/main.js passes node --check and creates .fy-shelf-wrap with .fy-shelf-nav arrows', () => {
		const mainJsPath = path.join(ROOT, 'media', 'view', 'main.js');
		const check = spawnSync(process.execPath, ['--check', mainJsPath], { encoding: 'utf8' });
		assert.equal(check.status, 0, `main.js syntax check failed:\n${check.stderr || check.stdout}`);
		const source = fs.readFileSync(mainJsPath, 'utf8');
		assert.ok(
			source.includes("wrap.className = 'fy-shelf-wrap';"),
			'main.js must create .fy-shelf-wrap',
		);
		assert.ok(
			source.includes("btn.className = `fy-shelf-nav ${isPrev ? 'is-prev' : 'is-next'}`;"),
			'main.js must create .fy-shelf-nav buttons',
		);
		assert.ok(
			source.includes('sec.appendChild(wrapShelfWithNav(shelf))'),
			'main.js must mount shelves through wrapShelfWithNav',
		);
	});
});
