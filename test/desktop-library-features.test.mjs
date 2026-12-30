import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { describe, it, afterEach } from 'node:test';

const require = createRequire(import.meta.url);
const { ApiHttpError, apiRequest } = require('../out/api/tokens.js');
const { AppleMusicCatalogClient } = require('../out/api/catalog.js');
const { LibrarySource } = require('../out/api/library.js');
const { MusicKitBackend } = require('../out/play/musickit-backend.js');
const { WindowsMusicBackend } = require('../out/play/windows-music-backend.js');
const { WindowsMusicDaemonBackend } = require('../out/play/windows-music-daemon-backend.js');
const { MacMusicAppBackend } = require('../out/play/macos-music-backend.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGINAL_FETCH = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = ORIGINAL_FETCH;
});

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

/**
 * Installs a mocked global fetch and records every request. The handler may
 * return a response-like object (ok/status/json/text).
 */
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

function emptyResponse(status) {
	return {
		ok: status >= 200 && status < 300,
		status,
		text: async () => '',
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

function createTokens() {
	return {
		storefrontId: 'jp',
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

function createTrackCache() {
	const store = new Map();
	return {
		store,
		get(key) {
			return store.get(key);
		},
		set(key, value) {
			store.set(key, value);
		},
	};
}

function songResource(id, overrides = {}) {
	return {
		id,
		type: 'songs',
		attributes: {
			name: `Song ${id}`,
			artistName: `Artist ${id}`,
			albumName: `Album ${id}`,
			durationInMillis: 123000,
			artwork: { url: `https://art.example/${id}/100x100bb.jpg` },
			trackNumber: 1,
			playParams: { catalogId: overrides.catalogId ?? id },
			...overrides,
		},
		...(overrides.relationships ? { relationships: overrides.relationships } : {}),
	};
}

function albumResource(id, overrides = {}) {
	return {
		id,
		type: 'albums',
		attributes: {
			name: `Album ${id}`,
			artistName: `Artist ${id}`,
			artwork: { url: `https://art.example/${id}/200x200bb.jpg` },
			releaseDate: '2023-05-12',
			trackCount: 10,
			...overrides,
		},
	};
}

describe('Strict backend capability gating', () => {
	it('browser MusicKitBackend exposes no desktop library capabilities', () => {
		const bridge = {
			isAttached: false,
			onPush: () => () => {},
			dispose() {},
		};
		const backend = new MusicKitBackend(bridge, 'jp', 'https://music.apple.com');
		assert.equal(backend.capabilities.id, 'browser');
		assert.strictEqual(backend.capabilities.supportsLibraryManage, false);
		assert.strictEqual(backend.capabilities.supportsCatalogSearch, false);
		assert.strictEqual(backend.capabilities.supportsForYou, false);
	});

	it('WindowsMusicDaemonBackend exposes all desktop library capabilities', () => {
		const daemonClient = {
			isConnected: false,
			onEvent: () => () => {},
		};
		const backend = new WindowsMusicDaemonBackend({
			storefront: 'jp',
			daemonClient,
			tokens: {},
			webBridge: {},
			authDelegate: {},
		});
		assert.equal(backend.capabilities.id, 'windows-app');
		assert.strictEqual(backend.capabilities.supportsLibraryManage, true);
		assert.strictEqual(backend.capabilities.supportsCatalogSearch, true);
		assert.strictEqual(backend.capabilities.supportsForYou, true);
	});

	it('WindowsMusicBackend exposes all desktop library capabilities', () => {
		const backend = new WindowsMusicBackend({
			storefront: 'jp',
			bridge: { onEvent: () => () => {} },
			tokens: {},
			webBridge: {},
			authDelegate: {},
		});
		assert.equal(backend.capabilities.id, 'windows-app');
		assert.strictEqual(backend.capabilities.supportsLibraryManage, true);
		assert.strictEqual(backend.capabilities.supportsCatalogSearch, true);
		assert.strictEqual(backend.capabilities.supportsForYou, true);
	});

	it('MacMusicAppBackend exposes all desktop library capabilities', () => {
		const backend = new MacMusicAppBackend(path.join(ROOT, 'does-not-exist-watcher.js'));
		assert.equal(backend.capabilities.id, 'macos-app');
		assert.strictEqual(backend.capabilities.supportsLibraryManage, true);
		assert.strictEqual(backend.capabilities.supportsCatalogSearch, true);
		assert.strictEqual(backend.capabilities.supportsForYou, true);
	});
});

describe('apiRequest HTTP and header behavior', () => {
	it('GET on api host sets auth/origin and omits Music-User-Token when user is absent', async () => {
		const { calls } = useFetch(() => jsonResponse(200, { data: [] }));
		const result = await apiRequest({
			path: '/v1/catalog/jp/charts',
			developer: 'dev-token',
			method: 'GET',
			host: 'api',
		});
		assert.deepEqual(result, { data: [] });
		assert.equal(calls.length, 1);
		assert.equal(calls[0].url, 'https://api.music.apple.com/v1/catalog/jp/charts');
		assert.equal(calls[0].method, 'GET');
		assert.equal(headerOf(calls[0], 'Authorization'), 'Bearer dev-token');
		assert.equal(headerOf(calls[0], 'Origin'), 'https://music.apple.com');
		assert.equal(headerOf(calls[0], 'Music-User-Token'), undefined);
	});

	it('omits Music-User-Token for empty user strings as well', async () => {
		const { calls } = useFetch(() => jsonResponse(200, { ok: true }));
		await apiRequest({
			path: '/v1/me/library',
			developer: 'dev-token',
			user: '',
			method: 'GET',
			host: 'api',
		});
		assert.equal(calls.length, 1);
		assert.equal(headerOf(calls[0], 'Music-User-Token'), undefined);
	});

	it('POST returning HTTP 202 with an empty body resolves to undefined', async () => {
		const { calls } = useFetch(() => emptyResponse(202));
		const result = await apiRequest({
			path: '/v1/me/library?ids[songs]=1',
			developer: 'dev-token',
			user: 'user-token',
			method: 'POST',
			host: 'api',
		});
		assert.equal(result, undefined);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].method, 'POST');
		assert.equal(headerOf(calls[0], 'Music-User-Token'), 'user-token');
	});

	it('DELETE on amp host includes Music-User-Token and Referer and resolves 204 to undefined', async () => {
		const { calls } = useFetch(() => ({
			ok: true,
			status: 204,
			text: async () => {
				throw new Error('204 responses must not read a body');
			},
		}));
		const result = await apiRequest({
			path: '/v1/me/library/songs/i.abc123',
			developer: 'dev-token',
			user: 'user-token',
			method: 'DELETE',
			host: 'amp',
		});
		assert.equal(result, undefined);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].url, 'https://amp-api.music.apple.com/v1/me/library/songs/i.abc123');
		assert.equal(calls[0].method, 'DELETE');
		assert.equal(headerOf(calls[0], 'Music-User-Token'), 'user-token');
		assert.equal(headerOf(calls[0], 'Referer'), 'https://music.apple.com/');
		assert.equal(headerOf(calls[0], 'Authorization'), 'Bearer dev-token');
		assert.equal(headerOf(calls[0], 'Origin'), 'https://music.apple.com');
	});

	it('non-OK status throws ApiHttpError with exact status and path', async () => {
		const { calls } = useFetch(() => errorResponse(404));
		await assert.rejects(
			() =>
				apiRequest({
					path: '/v1/me/library/songs/i.missing',
					developer: 'dev-token',
					user: 'user-token',
					method: 'DELETE',
					host: 'amp',
				}),
			(err) => {
				assert.ok(err instanceof ApiHttpError);
				assert.equal(err.status, 404);
				assert.equal(err.path, '/v1/me/library/songs/i.missing');
				return true;
			},
		);
		assert.equal(calls.length, 1);
	});
});

describe('AppleMusicCatalogClient', () => {
	it('search() parses songs, albums, artists, and playlists with developer token only', async () => {
		const tokens = createTokens();
		const { calls } = useFetch((record) => {
			assert.ok(record.url.startsWith('https://api.music.apple.com/v1/catalog/jp/search?'));
			assert.ok(record.url.includes('types=songs,albums,artists,playlists'));
			return jsonResponse(200, {
				results: {
					songs: {
						data: [
							{
								id: '1001',
								type: 'songs',
								attributes: {
									name: 'Catalog Song',
									artistName: 'Catalog Artist',
									albumName: 'Catalog Album',
									durationInMillis: 215000,
									artwork: { url: 'https://art.example/1001/100x100bb.jpg' },
									trackNumber: 3,
								},
								relationships: { albums: { data: [{ id: '9001' }] } },
							},
						],
					},
					albums: {
						data: [
							{
								id: '9001',
								type: 'albums',
								attributes: {
									name: 'Catalog Album',
									artistName: 'Catalog Artist',
									artwork: { url: 'https://art.example/9001/200x200bb.jpg' },
									releaseDate: '2023-05-12',
									trackCount: 10,
								},
							},
						],
					},
					artists: {
						data: [
							{
								id: '8001',
								type: 'artists',
								attributes: {
									name: 'Catalog Artist',
									artwork: { url: 'https://art.example/8001/300x300bb.jpg' },
									genreNames: ['Pop', 'Rock'],
								},
							},
						],
					},
					playlists: {
						data: [
							{
								id: 'pl.7001',
								type: 'playlists',
								attributes: {
									name: 'Catalog Playlist',
									curatorName: 'Apple Music',
									description: { short: 'Short description', standard: 'Long description' },
									artwork: { url: 'https://art.example/7001/400x400bb.jpg' },
								},
							},
						],
					},
				},
			});
		});

		const client = new AppleMusicCatalogClient({
			tokens,
			tryUserToken: async () => 'should-not-be-used',
			language: () => 'en-US',
		});
		const result = await client.search('hello world', 15);

		assert.equal(result.query, 'hello world');
		assert.equal(result.songs.length, 1);
		assert.deepEqual(result.songs[0], {
			id: 'cat:1001',
			catalogId: '1001',
			title: 'Catalog Song',
			artist: 'Catalog Artist',
			album: 'Catalog Album',
			durationMs: 215000,
			artworkUrl: 'https://art.example/1001/{w}x{h}bb.jpg',
			trackNumber: 3,
			albumCatalogId: '9001',
		});
		assert.deepEqual(result.albums[0], {
			id: '9001',
			title: 'Catalog Album',
			artist: 'Catalog Artist',
			artworkUrl: 'https://art.example/9001/{w}x{h}bb.jpg',
			year: '2023',
			trackCount: 10,
		});
		assert.deepEqual(result.artists[0], {
			id: '8001',
			name: 'Catalog Artist',
			artworkUrl: 'https://art.example/8001/{w}x{h}bb.jpg',
			genres: ['Pop', 'Rock'],
		});
		assert.deepEqual(result.playlists[0], {
			id: 'pl.7001',
			name: 'Catalog Playlist',
			curatorName: 'Apple Music',
			description: 'Short description',
			artworkUrl: 'https://art.example/7001/{w}x{h}bb.jpg',
		});

		assert.equal(calls.length, 1);
		assert.equal(headerOf(calls[0], 'Authorization'), 'Bearer dev-token');
		assert.equal(headerOf(calls[0], 'Music-User-Token'), undefined);
	});

	it('search() falls back to iTunes Search API when Apple Music search returns an error', async () => {
		const tokens = createTokens();
		const { calls } = useFetch((record) => {
			if (record.url.startsWith('https://api.music.apple.com/')) {
				return errorResponse(503);
			}
			if (record.url.startsWith('https://itunes.apple.com/search?')) {
				const params = new URL(record.url).searchParams;
				assert.equal(params.get('term'), 'fallback query');
				assert.equal(params.get('country'), 'jp');
				assert.equal(params.get('entity'), 'song');
				assert.equal(params.get('limit'), '7');
				return jsonResponse(200, {
					results: [
						{
							trackId: 4242,
							trackName: 'iTunes Song',
							artistName: 'iTunes Artist',
							collectionName: 'iTunes Album',
							collectionId: 5151,
							trackTimeMillis: 199000,
							trackNumber: 2,
							artworkUrl100: 'https://art.example/itunes/100x100bb.jpg',
						},
						{
							trackName: 'Missing id should be ignored',
						},
					],
				});
			}
			return errorResponse(500);
		});

		const client = new AppleMusicCatalogClient({
			tokens,
			language: () => 'en-US',
		});
		const result = await client.search('fallback query', 7);

		assert.equal(result.query, 'fallback query');
		assert.equal(result.songs.length, 1);
		assert.deepEqual(result.songs[0], {
			id: 'cat:4242',
			catalogId: '4242',
			title: 'iTunes Song',
			artist: 'iTunes Artist',
			album: 'iTunes Album',
			durationMs: 199000,
			artworkUrl: 'https://art.example/itunes/{w}x{h}bb.jpg',
			trackNumber: 2,
			albumCatalogId: '5151',
		});
		assert.deepEqual(result.albums, []);
		assert.deepEqual(result.artists, []);
		assert.deepEqual(result.playlists, []);
		assert.equal(calls.length, 2);
		assert.equal(headerOf(calls[0], 'Music-User-Token'), undefined);
	});

	it('search() still falls back to iTunes when developer token acquisition fails', async () => {
		const tokens = {
			storefrontId: 'us',
			async developerToken() {
				throw new Error('token scrape failed');
			},
			invalidateDeveloperToken() {},
		};
		const { calls } = useFetch((record) => {
			if (record.url.startsWith('https://itunes.apple.com/search?')) {
				return jsonResponse(200, {
					results: [
						{
							trackId: 77,
							trackName: 'No Token Song',
							artistName: 'Some Artist',
							collectionName: 'Some Album',
						},
					],
				});
			}
			return errorResponse(500);
		});

		const client = new AppleMusicCatalogClient({
			tokens,
			language: () => 'en-US',
		});
		const result = await client.search('no token', 5);

		assert.equal(result.songs.length, 1);
		assert.equal(result.songs[0].id, 'cat:77');
		assert.equal(result.songs[0].catalogId, '77');
		assert.equal(result.songs[0].title, 'No Token Song');
		assert.equal(calls.length, 1);
		assert.ok(calls[0].url.startsWith('https://itunes.apple.com/search?'));
	});

	it('catalogTracksOf() parses album tracks and passes Music-User-Token when available', async () => {
		const tokens = createTokens();
		let albumRequests = 0;
		const { calls } = useFetch((record) => {
			assert.ok(record.url.startsWith('https://api.music.apple.com/v1/catalog/jp/albums/777/tracks?'));
			albumRequests += 1;
			if (albumRequests === 1) {
				return jsonResponse(200, {
					data: [songResource('t1', { relationships: { albums: { data: [{ id: '777' }] } } })],
					next: '/v1/catalog/jp/albums/777/tracks?offset=1&limit=100',
				});
			}
			return jsonResponse(200, {
				data: [songResource('t2', { relationships: { albums: { data: [{ id: '777' }] } } })],
			});
		});

		const client = new AppleMusicCatalogClient({
			tokens,
			tryUserToken: async () => 'user-token',
			language: () => 'en-US',
		});
		const tracks = await client.catalogTracksOf('album', '777');

		assert.equal(tracks.length, 2);
		assert.equal(tracks[0].id, 'cat:t1');
		assert.equal(tracks[0].catalogId, 't1');
		assert.equal(tracks[0].albumCatalogId, '777');
		assert.equal(tracks[1].id, 'cat:t2');
		assert.equal(calls.length, 2);
		for (const call of calls) {
			assert.equal(headerOf(call, 'Music-User-Token'), 'user-token');
			assert.ok(call.url.includes('limit=100'));
		}
	});

	it('catalogTracksOf() parses playlist tracks and passes Music-User-Token for personal mixes', async () => {
		const tokens = createTokens();
		const { calls } = useFetch((record) => {
			assert.ok(record.url.startsWith('https://api.music.apple.com/v1/catalog/jp/playlists/pl.mix1/tracks?'));
			return jsonResponse(200, {
				data: [
					songResource('mix-track', {
						name: 'Personal Mix Track',
						relationships: { albums: { data: [{ id: '555' }] } },
					}),
				],
			});
		});

		const client = new AppleMusicCatalogClient({
			tokens,
			tryUserToken: async () => 'personal-user-token',
			language: () => 'en-US',
		});
		const tracks = await client.catalogTracksOf('playlist', 'pl.mix1');

		assert.equal(tracks.length, 1);
		assert.equal(tracks[0].id, 'cat:mix-track');
		assert.equal(tracks[0].title, 'Personal Mix Track');
		assert.equal(tracks[0].albumCatalogId, '555');
		assert.equal(calls.length, 1);
		assert.equal(headerOf(calls[0], 'Music-User-Token'), 'personal-user-token');
	});

	it('catalogTracksOf() omits Music-User-Token when tryUserToken returns nothing', async () => {
		const tokens = createTokens();
		const { calls } = useFetch(() =>
			jsonResponse(200, { data: [songResource('no-user-track')] }),
		);
		const client = new AppleMusicCatalogClient({
			tokens,
			tryUserToken: async () => undefined,
			language: () => 'en-US',
		});
		const tracks = await client.catalogTracksOf('album', '42');

		assert.equal(tracks.length, 1);
		assert.equal(calls.length, 1);
		assert.equal(headerOf(calls[0], 'Music-User-Token'), undefined);
	});

	it('catalogArtistDetail() parses topSongs and albums', async () => {
		const tokens = createTokens();
		const { calls } = useFetch((record) => {
			assert.ok(
				record.url.startsWith(
					'https://api.music.apple.com/v1/catalog/jp/artists/8001?views=top-songs,full-albums',
				),
			);
			return jsonResponse(200, {
				data: [
					{
						id: '8001',
						type: 'artists',
						attributes: {
							name: 'Detail Artist',
							artwork: { url: 'https://art.example/8001/300x300bb.jpg' },
							genreNames: ['J-Pop'],
						},
						views: {
							'top-songs': {
								data: [
									{
										id: 'song-1',
										type: 'songs',
										attributes: {
											name: 'Top Song',
											artistName: 'Detail Artist',
											albumName: 'Top Album',
											durationInMillis: 240000,
											artwork: { url: 'https://art.example/song-1/100x100bb.jpg' },
										},
									},
								],
							},
							'full-albums': {
								data: [
									{
										id: 'album-1',
										type: 'albums',
										attributes: {
											name: 'Full Album',
											artistName: 'Detail Artist',
											artwork: { url: 'https://art.example/album-1/200x200bb.jpg' },
											releaseDate: '2021-03-04',
											trackCount: 12,
										},
									},
								],
							},
						},
					},
				],
			});
		});

		const client = new AppleMusicCatalogClient({
			tokens,
			tryUserToken: async () => 'user-token',
			language: () => 'en-US',
		});
		const detail = await client.catalogArtistDetail('8001');

		assert.equal(detail.id, '8001');
		assert.equal(detail.name, 'Detail Artist');
		assert.equal(detail.artworkUrl, 'https://art.example/8001/{w}x{h}bb.jpg');
		assert.deepEqual(detail.genres, ['J-Pop']);
		assert.equal(detail.topSongs.length, 1);
		assert.equal(detail.topSongs[0].id, 'cat:song-1');
		assert.equal(detail.topSongs[0].title, 'Top Song');
		assert.equal(detail.albums.length, 1);
		assert.equal(detail.albums[0].id, 'album-1');
		assert.equal(detail.albums[0].year, '2021');
		assert.equal(detail.albums[0].trackCount, 12);
		assert.equal(calls.length, 1);
		assert.equal(headerOf(calls[0], 'Music-User-Token'), undefined);
	});

	it('loadForYou() with user token parses personalized shelves, recent played, and charts', async () => {
		const tokens = createTokens();
		const { calls } = useFetch((record) => {
			const pathname = new URL(record.url).pathname;
			if (pathname === '/v1/me/recommendations') {
				return jsonResponse(200, {
					data: [
						{
							id: 'rec-group-1',
							type: 'personalized-recommendations',
							attributes: { title: { stringForDisplay: 'Recommended For You' } },
							relationships: {
								contents: {
									data: [
										{ id: 'pl.cat1', type: 'playlists' },
										{ id: 'l.lib1', type: 'library-albums' },
										{ id: 'ignored-song', type: 'songs' },
									],
								},
							},
						},
					],
					included: [
						{
							id: 'pl.cat1',
							type: 'playlists',
							attributes: {
								name: 'Chill Mix',
								curatorName: 'Apple Music',
								description: { short: 'Short desc', standard: 'Standard desc' },
								artwork: { url: 'https://art.example/pl/100x100bb.jpg' },
							},
						},
						{
							id: 'l.lib1',
							type: 'library-albums',
							attributes: {
								name: 'My Library Album',
								artistName: 'My Artist',
								artwork: { url: 'https://art.example/lib/200x200bb.jpg' },
							},
						},
					],
				});
			}
			if (pathname === '/v1/me/recent/played/tracks') {
				return jsonResponse(200, {
					data: [
						songResource('r1'),
						songResource('r2'),
						songResource('r3'),
						songResource('r1'),
					],
				});
			}
			if (pathname === '/v1/catalog/jp/charts') {
				return jsonResponse(200, {
					results: {
						songs: {
							name: 'Top Songs Chart',
							data: [songResource('chart-song')],
						},
						playlists: {
							name: 'Top Playlists',
							data: [
								{
									id: 'pl.chart1',
									type: 'playlists',
									attributes: {
										name: 'Chart Playlist',
										curatorName: 'Curator',
										artwork: { url: 'https://art.example/cp/100x100bb.jpg' },
									},
								},
							],
						},
						albums: {
							data: [
								{
									id: 'chart-album',
									type: 'albums',
									attributes: {
										name: 'Chart Album',
										artistName: 'Chart Artist',
										artwork: { url: 'https://art.example/ca/200x200bb.jpg' },
										releaseDate: '2024-02-02',
										trackCount: 9,
									},
								},
							],
						},
					},
				});
			}
			return errorResponse(404);
		});

		const client = new AppleMusicCatalogClient({
			tokens,
			tryUserToken: async () => 'user-token',
			language: () => 'en-US',
		});
		const data = await client.loadForYou();

		assert.equal(data.personalized, true);
		assert.ok(data.sections.length >= 5);
		const byId = new Map(data.sections.map((section) => [section.id, section]));
		const rec = byId.get('rec-rec-group-1');
		assert.ok(rec);
		assert.equal(rec.title, 'Recommended For You');
		assert.equal(rec.layout, 'shelf');
		assert.equal(rec.items.length, 2);
		assert.equal(rec.items[0].kind, 'playlist');
		assert.equal(rec.items[0].id, 'pl.cat1');
		assert.equal(rec.items[0].isLibrary, false);
		assert.equal(rec.items[0].title, 'Chill Mix');
		assert.equal(rec.items[0].subtitle, 'Apple Music');
		assert.equal(rec.items[0].description, 'Short desc');
		assert.equal(rec.items[0].artworkUrl, 'https://art.example/pl/{w}x{h}bb.jpg');
		assert.equal(rec.items[1].kind, 'album');
		assert.equal(rec.items[1].isLibrary, true);
		assert.equal(rec.items[1].subtitle, 'My Artist');

		const recent = byId.get('recent-played');
		assert.ok(recent);
		assert.equal(recent.layout, 'songs');
		assert.equal(recent.items.length, 3);
		assert.equal(recent.items[0].kind, 'song');
		assert.equal(recent.items[0].track.id, 'cat:r1');

		const chartSongs = byId.get('charts-songs');
		assert.ok(chartSongs);
		assert.equal(chartSongs.title, 'Top Songs Chart');
		assert.equal(chartSongs.items.length, 1);
		assert.equal(chartSongs.items[0].track.id, 'cat:chart-song');
		assert.ok(byId.get('charts-playlists'));
		assert.equal(byId.get('charts-playlists').items[0].id, 'pl.chart1');
		assert.ok(byId.get('charts-albums'));
		assert.equal(byId.get('charts-albums').items[0].id, 'chart-album');

		const recCall = calls.find((c) => new URL(c.url).pathname === '/v1/me/recommendations');
		const recentCall = calls.find((c) => new URL(c.url).pathname === '/v1/me/recent/played/tracks');
		assert.ok(recCall);
		assert.ok(recentCall);
		assert.equal(headerOf(recCall, 'Music-User-Token'), 'user-token');
		assert.equal(headerOf(recentCall, 'Music-User-Token'), 'user-token');
	});

	it('loadForYou(libraryHint) without user token returns charts and library-taste sections', async () => {
		const tokens = createTokens();
		const { calls } = useFetch((record) => {
			const pathname = new URL(record.url).pathname;
			if (pathname === '/v1/catalog/jp/charts') {
				return jsonResponse(200, {
					results: {
						songs: {
							name: 'Editorial Songs',
							data: [songResource('editorial-song')],
						},
					},
				});
			}
			if (pathname === '/v1/catalog/jp/search') {
				const params = new URL(record.url).searchParams;
				assert.equal(params.get('term'), 'Taste Artist');
				assert.equal(params.get('limit'), '8');
				return jsonResponse(200, {
					results: {
						songs: {
							data: [
								{
									id: 'owned-song',
									type: 'songs',
									attributes: {
										name: 'Already Owned',
										artistName: 'Taste Artist',
										albumName: 'Owned Album',
										durationInMillis: 100000,
									},
								},
								songResource('taste-new', {
									name: 'Taste New Song',
									artistName: 'Taste Artist',
								}),
							],
						},
						playlists: {
							data: [
								{
									id: 'pl.taste1',
									type: 'playlists',
									attributes: {
										name: 'Taste Playlist',
										curatorName: 'Curator',
										artwork: { url: 'https://art.example/taste/100x100bb.jpg' },
									},
								},
							],
						},
					},
				});
			}
			return errorResponse(404);
		});

		const libraryHint = {
			songs: [
				{
					id: 'i.owned',
					title: 'Already Owned',
					artist: 'Taste Artist',
					album: 'Owned Album',
					durationMs: 100000,
				},
			],
			albums: [],
			playlists: [],
			artists: [{ name: 'Taste Artist', trackCount: 4, albumCount: 1 }],
			fetchedAt: Date.now(),
			schema: 3,
		};

		const client = new AppleMusicCatalogClient({
			tokens,
			tryUserToken: async () => {
				throw new Error('not signed in');
			},
			language: () => 'en-US',
		});
		const data = await client.loadForYou(libraryHint);

		assert.equal(data.personalized, false);
		assert.ok(data.sections.length >= 3);
		const byId = new Map(data.sections.map((section) => [section.id, section]));
		const tasteSongs = byId.get('taste-songs');
		assert.ok(tasteSongs);
		assert.equal(tasteSongs.items.length, 1);
		assert.equal(tasteSongs.items[0].track.title, 'Taste New Song');
		assert.equal(tasteSongs.items[0].track.artist, 'Taste Artist');
		const tastePlaylists = byId.get('taste-playlists');
		assert.ok(tastePlaylists);
		assert.equal(tastePlaylists.items[0].id, 'pl.taste1');
		const charts = byId.get('charts-songs');
		assert.ok(charts);
		assert.equal(charts.title, 'Editorial Songs');

		for (const call of calls) {
			assert.ok(!new URL(call.url).pathname.startsWith('/v1/me/'));
			assert.equal(headerOf(call, 'Music-User-Token'), undefined);
		}
	});

	it('loadForYou() retains more than 4 personalized shelves and flattens nested recommendation groups', async () => {
		const tokens = createTokens();
		const groups = Array.from({ length: 6 }, (_, idx) => ({
			id: `group-${idx + 1}`,
			type: 'personalized-recommendations',
			attributes: { title: { stringForDisplay: `Shelf ${idx + 1}` } },
			relationships: {
				contents: {
					data: [{ id: `pl.shelf${idx + 1}`, type: 'playlists' }],
				},
			},
		}));
		groups.push({
			id: 'group-nested',
			type: 'personalized-recommendations',
			attributes: {
				title: { stringForDisplay: 'Made For You' },
				isGroupRecommendation: true,
			},
			relationships: {
				recommendations: {
					data: [{ id: 'sub-chill', type: 'personalized-recommendations' }],
				},
			},
		});
		const included = [
			...Array.from({ length: 6 }, (_, idx) => ({
				id: `pl.shelf${idx + 1}`,
				type: 'playlists',
				attributes: {
					name: idx === 5 ? 'Chill Mix' : `Playlist ${idx + 1}`,
					curatorName: 'Apple Music',
					artwork: { url: `https://art.example/p${idx + 1}/100x100bb.jpg` },
				},
			})),
			{
				id: 'sub-chill',
				type: 'personalized-recommendations',
				attributes: { title: { stringForDisplay: 'Chill Mixes' } },
				relationships: {
					contents: {
						data: [{ id: 'pl.pm-chill', type: 'playlists' }],
					},
				},
			},
			{
				id: 'pl.pm-chill',
				type: 'playlists',
				attributes: {
					name: 'Deep Chill Mix',
					curatorName: 'Apple Music',
					artwork: { url: 'https://art.example/chill/100x100bb.jpg' },
				},
			},
		];
		useFetch((record) => {
			const url = new URL(record.url);
			if (url.pathname === '/v1/me/recommendations') {
				assert.equal(url.searchParams.get('limit'), '25');
				return jsonResponse(200, { data: groups, included });
			}
			if (url.pathname === '/v1/me/recent/played/tracks') {
				return jsonResponse(200, { data: [] });
			}
			if (url.pathname === '/v1/catalog/jp/charts') {
				return jsonResponse(200, { results: {} });
			}
			return errorResponse(404);
		});

		const client = new AppleMusicCatalogClient({
			tokens,
			tryUserToken: async () => 'user-token',
			language: () => 'en-US',
		});
		const data = await client.loadForYou();

		assert.equal(data.personalized, true);
		const byId = new Map(data.sections.map((section) => [section.id, section]));
		assert.equal(data.sections.length, 7);
		assert.equal(byId.get('rec-group-6')?.items[0]?.title, 'Chill Mix');
		assert.equal(byId.get('rec-sub-chill')?.title, 'Chill Mixes');
		assert.equal(byId.get('rec-sub-chill')?.items[0]?.title, 'Deep Chill Mix');
	});

	it('catalogTracksOf() loads cloud library playlists (p.*) and falls back to amp host for personal mixes', async () => {
		const tokens = createTokens();
		const { calls } = useFetch((record) => {
			const url = new URL(record.url);
			if (url.pathname === '/v1/me/library/playlists/p.cloud1/tracks') {
				return jsonResponse(200, {
					data: [
						{
							id: 'i.libtrack1',
							type: 'library-songs',
							attributes: {
								name: 'Cloud Song',
								artistName: 'Cloud Artist',
								albumName: 'Cloud Album',
								durationInMillis: 195000,
								playParams: { catalogId: '987654' },
							},
						},
					],
				});
			}
			if (url.pathname === '/v1/catalog/jp/playlists/pl.pm-chill/tracks') {
				if (url.hostname === 'api.music.apple.com') {
					return errorResponse(404);
				}
				return jsonResponse(200, {
					data: [songResource('chill-song', { name: 'Chill Song' })],
				});
			}
			return errorResponse(404);
		});

		const client = new AppleMusicCatalogClient({
			tokens,
			tryUserToken: async () => 'user-token',
			language: () => 'en-US',
		});

		const libTracks = await client.catalogTracksOf('playlist', 'p.cloud1');
		assert.equal(libTracks.length, 1);
		assert.equal(libTracks[0].id, 'i.libtrack1');
		assert.equal(libTracks[0].catalogId, '987654');

		const mixTracks = await client.catalogTracksOf('playlist', 'pl.pm-chill');
		assert.equal(mixTracks.length, 1);
		assert.equal(mixTracks[0].id, 'cat:chill-song');
		assert.ok(calls.some((c) => c.url.startsWith('https://amp-api.music.apple.com/v1/catalog/jp/playlists/pl.pm-chill/tracks')));
	});

	it('loadForYou(libraryHint) falls back to library taste when personalized shelves fail but recent played succeeds', async () => {
		const tokens = createTokens();
		useFetch((record) => {
			const pathname = new URL(record.url).pathname;
			if (pathname === '/v1/me/recommendations') {
				return errorResponse(500);
			}
			if (pathname === '/v1/me/recent/played/tracks') {
				return jsonResponse(200, {
					data: [songResource('r1'), songResource('r2'), songResource('r3')],
				});
			}
			if (pathname === '/v1/catalog/jp/search') {
				return jsonResponse(200, {
					results: {
						songs: { data: [songResource('taste-1', { name: 'Taste Track', artistName: 'Fav Artist' })] },
						playlists: { data: [] },
					},
				});
			}
			if (pathname === '/v1/catalog/jp/charts') {
				return jsonResponse(200, { results: {} });
			}
			return errorResponse(404);
		});

		const client = new AppleMusicCatalogClient({
			tokens,
			tryUserToken: async () => 'user-token',
			language: () => 'en-US',
		});
		const data = await client.loadForYou({
			songs: [],
			albums: [],
			playlists: [],
			artists: [{ name: 'Fav Artist', trackCount: 5, albumCount: 1 }],
			fetchedAt: Date.now(),
			schema: 4,
		});

		assert.equal(data.personalized, true);
		const ids = data.sections.map((s) => s.id);
		assert.ok(ids.includes('recent-played'));
		assert.ok(ids.includes('taste-songs'));
	});
});

describe('LibrarySource library mutations', () => {
	function createSource(options = {}) {
		const tokens = createTokens();
		const userCalls = [];
		const userToken = async (force = false) => {
			userCalls.push(!!force);
			if (options.userToken) {
				return await options.userToken(force);
			}
			return force ? 'fresh-user-token' : 'user-token';
		};
		const trackCache = createTrackCache();
		const source = new LibrarySource(
			tokens,
			userToken,
			trackCache,
			() => 'en-US',
		);
		return { source, tokens, userCalls, trackCache };
	}

	it('addToLibrary() POSTs to api host and returns the libraryId when present', async () => {
		const { source, userCalls } = createSource();
		const { calls } = useFetch((record) => {
			assert.equal(record.url, 'https://api.music.apple.com/v1/me/library?ids[songs]=12345');
			assert.equal(record.method, 'POST');
			assert.equal(headerOf(record, 'Authorization'), 'Bearer dev-token');
			assert.equal(headerOf(record, 'Origin'), 'https://music.apple.com');
			assert.equal(headerOf(record, 'Music-User-Token'), 'user-token');
			return jsonResponse(200, { data: [{ id: 'i.abc123' }] });
		});

		const result = await source.addToLibrary('song', '12345');

		assert.deepEqual(result, { libraryId: 'i.abc123' });
		assert.equal(calls.length, 1);
		assert.deepEqual(userCalls, [false]);
	});

	it('addToLibrary() maps album and playlist kinds to the right query key', async () => {
		const { source } = createSource();
		const { calls } = useFetch(() => emptyResponse(202));

		const albumResult = await source.addToLibrary('album', '9001');
		const playlistResult = await source.addToLibrary('playlist', 'pl.1');

		assert.deepEqual(albumResult, { libraryId: undefined });
		assert.deepEqual(playlistResult, { libraryId: undefined });
		assert.equal(calls[0].url, 'https://api.music.apple.com/v1/me/library?ids[albums]=9001');
		assert.equal(calls[1].url, 'https://api.music.apple.com/v1/me/library?ids[playlists]=pl.1');
	});

	it('addToLibrary() falls back to amp host on HTTP 405', async () => {
		const { source } = createSource();
		const { calls } = useFetch((record) => {
			if (record.url.startsWith('https://api.music.apple.com/')) {
				return errorResponse(405);
			}
			if (record.url.startsWith('https://amp-api.music.apple.com/')) {
				return jsonResponse(200, { data: [{ id: 'i.amp' }] });
			}
			return errorResponse(500);
		});

		const result = await source.addToLibrary('song', '12345');

		assert.deepEqual(result, { libraryId: 'i.amp' });
		assert.equal(calls.length, 2);
		assert.equal(calls[0].url, 'https://api.music.apple.com/v1/me/library?ids[songs]=12345');
		assert.equal(calls[1].url, 'https://amp-api.music.apple.com/v1/me/library?ids[songs]=12345');
		assert.equal(calls[1].method, 'POST');
		assert.equal(headerOf(calls[1], 'Music-User-Token'), 'user-token');
	});

	it('addToLibrary() falls back to amp host on HTTP 403 after auth retry', async () => {
		const { source, tokens, userCalls } = createSource();
		const { calls } = useFetch((record) => {
			if (record.url.startsWith('https://api.music.apple.com/')) {
				return errorResponse(403);
			}
			if (record.url.startsWith('https://amp-api.music.apple.com/')) {
				return jsonResponse(200, { data: [{ id: 'i.amp403' }] });
			}
			return errorResponse(500);
		});

		const result = await source.addToLibrary('song', '12345');

		assert.deepEqual(result, { libraryId: 'i.amp403' });
		assert.equal(calls.length, 3);
		assert.ok(calls[0].url.startsWith('https://api.music.apple.com/'));
		assert.ok(calls[1].url.startsWith('https://api.music.apple.com/'));
		assert.ok(calls[2].url.startsWith('https://amp-api.music.apple.com/'));
		assert.equal(tokens.invalidations, 1);
		assert.deepEqual(userCalls, [false, true, false]);
	});

	it('addToLibrary() propagates unexpected non-fallback errors without calling amp', async () => {
		const { source } = createSource();
		const { calls } = useFetch(() => errorResponse(500));

		await assert.rejects(
			() => source.addToLibrary('song', '12345'),
			(err) => err instanceof ApiHttpError && err.status === 500,
		);
		assert.equal(calls.length, 1);
		assert.ok(calls[0].url.startsWith('https://api.music.apple.com/'));
	});

	it('removeFromLibrary() DELETEs on amp host and resolves 204', async () => {
		const { source } = createSource();
		const { calls } = useFetch((record) => {
			assert.equal(
				record.url,
				'https://amp-api.music.apple.com/v1/me/library/songs/i.abc123',
			);
			assert.equal(record.method, 'DELETE');
			assert.equal(headerOf(record, 'Music-User-Token'), 'user-token');
			assert.equal(headerOf(record, 'Referer'), 'https://music.apple.com/');
			return emptyResponse(204);
		});

		const result = await source.removeFromLibrary('i.abc123');

		assert.equal(result, undefined);
		assert.equal(calls.length, 1);
	});

	it('removeFromLibrary() treats HTTP 404 as idempotent success', async () => {
		const { source } = createSource();
		const { calls } = useFetch(() => errorResponse(404));

		const result = await source.removeFromLibrary('i.already-gone');

		assert.equal(result, undefined);
		assert.equal(calls.length, 1);
		assert.ok(calls[0].url.startsWith('https://amp-api.music.apple.com/'));
	});

	it('removeFromLibrary() refreshes token and retries once on HTTP 401', async () => {
		const { source, tokens, userCalls } = createSource({
			userToken: async (force) => (force ? 'fresh-user-token' : 'old-user-token'),
		});
		let ampCalls = 0;
		const { calls } = useFetch((record) => {
			assert.ok(record.url.startsWith('https://amp-api.music.apple.com/'));
			ampCalls += 1;
			if (ampCalls === 1) {
				return errorResponse(401);
			}
			return emptyResponse(204);
		});

		const result = await source.removeFromLibrary('i.abc123');

		assert.equal(result, undefined);
		assert.equal(calls.length, 2);
		assert.equal(headerOf(calls[0], 'Music-User-Token'), 'old-user-token');
		assert.equal(headerOf(calls[1], 'Music-User-Token'), 'fresh-user-token');
		assert.deepEqual(userCalls, [false, true]);
		assert.equal(tokens.invalidations, 1);
		assert.equal(tokens.devCalls, 2);
	});

	it('removeFromLibrary() throws when the retry after 401 still fails', async () => {
		const { source } = createSource();
		const { calls } = useFetch(() => errorResponse(401));

		await assert.rejects(
			() => source.removeFromLibrary('i.abc123'),
			(err) => err instanceof ApiHttpError && err.status === 401,
		);
		assert.equal(calls.length, 2);
	});

	it('removeFromLibrary() falls back to api host on HTTP 405', async () => {
		const { source } = createSource();
		const { calls } = useFetch((record) => {
			if (record.url.startsWith('https://amp-api.music.apple.com/')) {
				return errorResponse(405);
			}
			if (record.url.startsWith('https://api.music.apple.com/')) {
				return emptyResponse(204);
			}
			return errorResponse(500);
		});

		const result = await source.removeFromLibrary('i.abc123');

		assert.equal(result, undefined);
		assert.equal(calls.length, 2);
		assert.ok(calls[0].url.startsWith('https://amp-api.music.apple.com/'));
		assert.ok(calls[1].url.startsWith('https://api.music.apple.com/'));
	});
});

describe('Webview and browser-mode strict isolation', () => {
	function tagById(html, id) {
		const pattern = new RegExp(`<[^>]*\\bid="${id}"[^>]*>`);
		const match = html.match(pattern);
		assert.ok(match, `Expected element #${id} in media/view/index.html`);
		return match[0];
	}

	function hasHiddenAttribute(tag) {
		return /(?:^|\s)hidden(?=[\s>=])/.test(tag);
	}

	function extractCaseBlock(source, name) {
		const marker = `case '${name}':`;
		const start = source.indexOf(marker);
		assert.notEqual(start, -1, `Expected handler case '${name}' in src/extension.ts`);
		const rest = source.slice(start + marker.length);
		const next = rest.search(/\n[\t ]*case\s+['"]/);
		return next === -1 ? rest : rest.slice(0, next);
	}

	it('index.html defines desktop-only elements hidden by default', () => {
		const html = fs.readFileSync(path.join(ROOT, 'media/view/index.html'), 'utf8');
		const ids = [
			'nav-for-you',
			'for-you-refresh',
			'bar-lib-btn',
			'now-lib-btn',
			'am-toast',
		];
		for (const id of ids) {
			const tag = tagById(html, id);
			assert.ok(
				hasHiddenAttribute(tag),
				`Expected #${id} to have the hidden attribute by default, got: ${tag}`,
			);
		}
	});

	it('extension.ts explicitly gates all desktop-only handlers by backend capabilities', () => {
		const source = fs.readFileSync(path.join(ROOT, 'src/extension.ts'), 'utf8');
		const expectations = [
			['catalogSearch', 'backend.capabilities.supportsCatalogSearch'],
			['loadForYou', 'backend.capabilities.supportsForYou'],
			['addToLibrary', 'backend.capabilities.supportsLibraryManage'],
			['removeFromLibrary', 'backend.capabilities.supportsLibraryManage'],
			['fullAlbumTracks', 'backend.capabilities.supportsCatalogSearch'],
		];
		for (const [name, capabilityCheck] of expectations) {
			const block = extractCaseBlock(source, name);
			assert.ok(
				block.includes(capabilityCheck),
				`Handler '${name}' must check ${capabilityCheck}`,
			);
			assert.ok(
				/return;/.test(block),
				`Handler '${name}' must bail out on unsupported backends`,
			);
		}
		const playAlbumBlock = extractCaseBlock(source, 'playAlbum');
		assert.ok(
			playAlbumBlock.includes("message.scope === 'full' && backend.capabilities.supportsCatalogSearch"),
			'playAlbum full-album playback must be strictly gated behind supportsCatalogSearch',
		);
	});

	it('media/view/main.js passes node --check syntax validation', () => {
		const mainJsPath = path.join(ROOT, 'media/view/main.js');
		const result = spawnSync(process.execPath, ['--check', mainJsPath], {
			encoding: 'utf8',
		});
		assert.equal(
			result.status,
			0,
			`main.js syntax check failed:\n${result.stderr || result.stdout}`,
		);
	});

	it('main.js capability helpers read settings.capabilities and gate all new UI entries', () => {
		const source = fs.readFileSync(path.join(ROOT, 'media/view/main.js'), 'utf8');

		const helperExpectations = [
			['canManageLibrary', 'libraryManage'],
			['canSearchCatalog', 'catalogSearch'],
			['canShowForYou', 'forYou'],
		];
		for (const [fn, property] of helperExpectations) {
			const pattern = new RegExp(
				`function ${fn}\\(\\) \\{\\s*return[^\\n]*settings\\.capabilities\\.${property}\\)?;\\s*\\}`,
			);
			assert.match(
				source,
				pattern,
				`Expected ${fn}() to check settings.capabilities.${property}`,
			);
		}

		// For You navigation and refresh button
		assert.match(source, /navForYou\.hidden\s*=\s*!canShowForYou\(\)/);
		assert.match(source, /refreshBtn\.hidden\s*=\s*!\(canShowForYou\(\)/);
		assert.match(
			source,
			/btn\.hidden\s*=\s*!\(canShowForYou\(\)\s*&&\s*page === 'forYou'\s*&&\s*!detail\)/,
		);
		assert.match(source, /if \(!canShowForYou\(\)\s*&&\s*page === 'forYou'\)/);
		assert.match(source, /if \(nextPage === 'forYou' && !canShowForYou\(\)\)/);

		// Now-playing / bar add-to-library buttons and handler
		assert.match(source, /const show = !!\(canManageLibrary\(\)/);
		assert.match(
			source,
			/function addCurrentPlayingToLibrary\(\) \{\s*if \(!canManageLibrary\(\)\) \{\s*return;/,
		);
		assert.match(source, /if \(!canManageLibrary\(\) \|\| !collection \|\| !collection\.id\)/);
		assert.match(source, /if \(!canManageLibrary\(\) \|\| !btn \|\| !btn\._collection\)/);
		assert.match(source, /if \(!item\.isLibrary && canManageLibrary\(\)\)/);

		// Catalog search scope and guard
		assert.match(source, /if \(!canSearchCatalog\(\)\) \{\s*searchScope = 'library';/);
		assert.match(source, /const catalogMode = canSearchCatalog\(\);/);
		assert.match(source, /if \(canSearchCatalog\(\) && searchScope === 'catalog'\)/);

		// Collection detail add/remove controls
		const manageButtonGuards = source.match(/const manage = canManageLibrary\(\);/g) ?? [];
		assert.ok(
			manageButtonGuards.length >= 3,
			`Expected detail action controls to be gated via canManageLibrary(), found ${manageButtonGuards.length}`,
		);

		// Desktop-only album play scope selector (资料库 / 完整专辑) strictly gated via canSearchCatalog()
		assert.match(source, /function requestFullAlbumTracks\(album, force = false\) \{\s*if \(!canSearchCatalog\(\)/);
		assert.match(source, /function promptPlayAlbum\(album, options = \{\}\) \{[\s\S]*?if \(!canSearchCatalog\(\)\)/);
		assert.match(source, /const desktopScopeEnabled = canSearchCatalog\(\);/);
		assert.match(source, /if \(desktopScopeEnabled\) \{[\s\S]*?album-scope-seg/);
	});

	it('resolveFullAlbum() resolves catalog album via albumCatalogId, library relationship, song lookup, and search fallback', async () => {
		const tokens = createTokens();

		// 1. Direct albumCatalogId on library track
		{
			const { calls } = useFetch((record) => {
				if (record.url.includes('/v1/catalog/jp/albums/901/tracks')) {
					return jsonResponse(200, {
						data: [
							songResource('9011', { name: 'Track One', trackNumber: 1 }),
							songResource('9012', { name: 'Track Two', trackNumber: 2 }),
						],
					});
				}
				return jsonResponse(404, {});
			});
			const client = new AppleMusicCatalogClient({
				tokens,
				tryUserToken: async () => 'user-token',
				language: () => 'storefront',
			});
			const res = await client.resolveFullAlbum({
				albumId: 'l.direct',
				title: 'Direct Album',
				artist: 'Artist A',
				libraryTracks: [{ id: 'i.1', title: 'Track One', artist: 'Artist A', album: 'Direct Album', durationMs: 180000, albumCatalogId: '901' }],
			});
			assert.ok(res);
			assert.equal(res.catalogAlbumId, '901');
			assert.equal(res.tracks.length, 2);
			assert.equal(res.tracks[0].albumCatalogId, '901');
			assert.equal(calls.length, 1);
		}

		// 2. Library album relationship /v1/me/library/albums/l.xxx/catalog
		{
			useFetch((record) => {
				if (record.url.includes('/v1/me/library/albums/l.win1/catalog')) {
					return jsonResponse(200, {
						data: [{ id: '902', type: 'albums', attributes: { name: 'Win Album', artistName: 'Win Artist' } }],
					});
				}
				if (record.url.includes('/v1/catalog/jp/albums/902/tracks')) {
					return jsonResponse(200, {
						data: [
							songResource('9021', { name: 'Song 1', trackNumber: 1 }),
							songResource('9022', { name: 'Song 2', trackNumber: 2 }),
							songResource('9023', { name: 'Song 3', trackNumber: 3 }),
						],
					});
				}
				return jsonResponse(404, {});
			});
			const client = new AppleMusicCatalogClient({
				tokens,
				tryUserToken: async () => 'user-token',
				language: () => 'storefront',
			});
			const res = await client.resolveFullAlbum({
				albumId: 'l.win1',
				title: 'Win Album',
				artist: 'Win Artist',
				libraryTracks: [{ id: 'i.w1', title: 'Song 1', artist: 'Win Artist', album: 'Win Album', durationMs: 200000 }],
			});
			assert.ok(res);
			assert.equal(res.catalogAlbumId, '902');
			assert.equal(res.tracks.length, 3);
		}

		// 3. macOS local library album (synthetic album id, no catalogId) -> catalog album search scoring
		{
			useFetch((record) => {
				if (record.url.includes('/v1/catalog/jp/search?') && record.url.includes('types=albums')) {
					return jsonResponse(200, {
						results: {
							albums: {
								data: [
									{
										id: '9990',
										type: 'albums',
										attributes: {
											name: 'Midnight Skies - Single',
											artistName: 'Nova',
											releaseDate: '2024-05-01',
											trackCount: 1,
										},
									},
									{
										id: '9991',
										type: 'albums',
										attributes: {
											name: 'Midnight Skies',
											artistName: 'Nova',
											releaseDate: '2024-06-01',
											trackCount: 12,
										},
									},
								],
							},
						},
					});
				}
				if (record.url.includes('/v1/catalog/jp/albums/9991/tracks')) {
					return jsonResponse(200, {
						data: [
							songResource('s1', { name: 'Intro', trackNumber: 1 }),
							songResource('s2', { name: 'Midnight Skies', trackNumber: 2 }),
						],
					});
				}
				return jsonResponse(404, {});
			});
			const client = new AppleMusicCatalogClient({
				tokens,
				tryUserToken: async () => undefined,
				language: () => 'storefront',
			});
			const res = await client.resolveFullAlbum({
				albumId: 'mac:album:nova::midnight-skies',
				title: 'Midnight Skies',
				artist: 'Nova',
				year: '2024',
				libraryTracks: [{ id: 'HEX123', title: 'Midnight Skies', artist: 'Nova', album: 'Midnight Skies', durationMs: 210000 }],
			});
			assert.ok(res);
			assert.equal(res.catalogAlbumId, '9991');
			assert.equal(res.tracks.length, 2);
		}
	});

	it('catalogTracksOf() keeps storefront titles in zh-en mode (no ?l=en-US romaji corruption) and wires macOS native playCatalogTrack', async () => {
		const tokens = createTokens();
		const { calls } = useFetch((record) => {
			assert.ok(
				record.url.includes('/v1/catalog/jp/albums/1148486369/tracks?limit=100'),
				`unexpected url: ${record.url}`,
			);
			assert.ok(
				!record.url.includes('l=en-US'),
				`zh-en mode must not pass ?l=en-US to catalogTracksOf (got ${record.url})`,
			);
			return jsonResponse(200, {
				data: [songResource('1148486531', { name: '道', artistName: '宇多田光', albumName: 'Fantôme', trackNumber: 1 })],
			});
		});
		const client = new AppleMusicCatalogClient({
			tokens,
			tryUserToken: async () => undefined,
			language: () => 'zh-en',
		});
		const tracks = await client.catalogTracksOf('album', '1148486369');
		assert.equal(calls.length, 1);
		assert.equal(tracks.length, 1);
		assert.equal(tracks[0].title, '道');

		const macBackendSrc = fs.readFileSync(path.join(ROOT, 'src/play/macos-music-backend.ts'), 'utf8');
		assert.match(macBackendSrc, /'playCatalogTrack'/);
		assert.match(macBackendSrc, /album\/\$\{track\.albumCatalogId\}\?i=\$\{track\.catalogId\}/);
		assert.doesNotMatch(macBackendSrc, /切换网页引擎 \(Browser CDP\) 播放未入库曲目/);

		const swiftSrc = fs.readFileSync(path.join(ROOT, 'bridge/macos-music-helper.swift'), 'utf8');
		assert.match(swiftSrc, /case "playCatalogTrack":/);
		assert.match(swiftSrc, /AXIsProcessTrusted/);
		assert.match(swiftSrc, /AXManualAccessibility/);
	});

	it('resolveCatalogArtist() resolves un-added artists via song catalogId or artist search and respects Web mode gating', async () => {
		const tokens = createTokens();

		// 1. Exact resolution via catalogSongId (?include=artists)
		{
			useFetch((record) => {
				if (record.url.includes('/v1/catalog/jp/songs/1810796702?include=artists')) {
					return jsonResponse(200, {
						data: [
							{
								id: '1810796702',
								type: 'songs',
								relationships: {
									artists: { data: [{ id: '183313439', type: 'artists' }] },
								},
							},
						],
					});
				}
				if (record.url.includes('/v1/catalog/jp/artists/183313439?views=top-songs,full-albums')) {
					return jsonResponse(200, {
						data: [
							{
								id: '183313439',
								type: 'artists',
								attributes: { name: 'Ed Sheeran', genreNames: ['Pop'] },
								views: {
									'top-songs': { data: [songResource('1810796702', { name: 'Drive', artistName: 'Ed Sheeran' })] },
									'full-albums': { data: [] },
								},
							},
						],
					});
				}
				return jsonResponse(404, {});
			});
			const client = new AppleMusicCatalogClient({
				tokens,
				tryUserToken: async () => undefined,
				language: () => 'storefront',
			});
			const artist = await client.resolveCatalogArtist({
				name: 'Ed Sheeran',
				catalogSongId: '1810796702',
			});
			assert.ok(artist);
			assert.equal(artist.id, '183313439');
			assert.equal(artist.name, 'Ed Sheeran');
			assert.equal(artist.topSongs.length, 1);
		}

		// 2. Name-only search resolution (e.g. song played directly in Music.app without catalogId)
		{
			useFetch((record) => {
				if (record.url.includes('/v1/catalog/jp/search?') && record.url.includes('types=artists')) {
					return jsonResponse(200, {
						results: {
							artists: {
								data: [{ id: '55501', type: 'artists', attributes: { name: 'Don Toliver' } }],
							},
						},
					});
				}
				if (record.url.includes('/v1/catalog/jp/artists/55501?views=top-songs,full-albums')) {
					return jsonResponse(200, {
						data: [
							{
								id: '55501',
								type: 'artists',
								attributes: { name: 'Don Toliver', genreNames: ['Hip-Hop/Rap'] },
								views: { 'top-songs': { data: [] }, 'full-albums': { data: [] } },
							},
						],
					});
				}
				return jsonResponse(404, {});
			});
			const client = new AppleMusicCatalogClient({
				tokens,
				tryUserToken: async () => undefined,
				language: () => 'storefront',
			});
			const artist = await client.resolveCatalogArtist({
				name: 'Don Toliver & Doja Cat',
				songTitle: 'Lose My Mind (feat. Doja Cat)',
			});
			assert.ok(artist);
			assert.equal(artist.id, '55501');
			assert.equal(artist.name, 'Don Toliver');
		}

		// 3. Webview strictly gates catalog artist/album fallback behind canSearchCatalog()
		const mainSrc = fs.readFileSync(path.join(ROOT, 'media/view/main.js'), 'utf8');
		assert.match(mainSrc, /function canNavigateToArtist\(artistName\)[\s\S]*?return canSearchCatalog\(\)/);
		assert.match(mainSrc, /function jumpToArtist\(artistName, hint = null\)[\s\S]*?if \(!canSearchCatalog\(\)/);
		assert.match(mainSrc, /function jumpToAlbum\(albumTitle, artistName, hint = null\)[\s\S]*?if \(!canSearchCatalog\(\)/);
	});
});
