// Regression test for the crash reported in the wild:
//   "Cannot read properties of undefined (reading 'localeCompare')"
//
// The library API omits artistName for some items, and the artist list is derived
// from those names, so an undefined name used to reach the sort comparator.
//
// Run from WSL or Windows:  node probe/library-derive-test.js
const path = require('node:path');

const { LibrarySource } = require(path.join(__dirname, '..', 'out', 'api', 'library.js'));

const tokenManager = { developerToken: async () => 'fake-dev-token' };
const userToken = async () => 'fake-user-token';

const song = (id, name, artistName) => ({
	id,
	attributes: {
		name,
		// artistName deliberately omitted for one row, as the real API does
		...(artistName === undefined ? {} : { artistName }),
		albumName: 'Some Album',
		durationInMillis: 200000,
	},
});

const album = (id, name, artistName) => ({
	id,
	attributes: {
		name,
		...(artistName === undefined ? {} : { artistName }),
	},
});

const PAGE_SIZE = 100;

function respond(url) {
	if (url.includes('/library/songs')) {
		return {
			data: [
				song('i.1', 'Normal Song', 'Real Artist'),
				song('i.2', 'Nameless Artist Song', undefined),
				song('i.3', 'Blank Artist Song', '   '),
				song('i.4', 'Another Song', 'Real Artist'),
			],
		};
	}
	if (url.includes('/library/albums')) {
		return {
			data: [album('l.1', 'Album A', 'Real Artist'), album('l.2', 'Album B', undefined)],
		};
	}
	if (url.includes('/library/playlists')) {
		return { data: [{ id: 'p.1', attributes: { name: 'A Playlist' } }] };
	}
	return { data: [], next: undefined };
}

(async () => {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (url) => {
		const payload = respond(String(url));
		return {
			ok: true,
			status: 200,
			json: async () => payload,
			text: async () => JSON.stringify(payload),
		};
	};

	try {
		const source = new LibrarySource(tokenManager, userToken);
		const library = await source.load();

		console.log('loaded without throwing : YES');
		console.log('songs                   :', library.songs.length);
		console.log('albums                  :', library.albums.length);
		console.log('artists                 :', library.artists.map((a) => a.name));
		console.log('artist counts           :',
			library.artists.map((a) => `${a.name}=${a.trackCount}t/${a.albumCount}a`));

		const names = library.artists.map((a) => a.name);
		const problems = [];
		if (names.some((n) => typeof n !== 'string' || n.trim() === '')) {
			problems.push('an artist with an empty name reached the list');
		}
		if (!names.includes('Real Artist')) {
			problems.push('a valid artist was dropped');
		}
		const real = library.artists.find((a) => a.name === 'Real Artist');
		if (real && real.trackCount !== 2) {
			problems.push(`Real Artist trackCount should be 2, got ${real.trackCount}`);
		}
		// sorting must be stable and safe
		const sorted = [...names].sort((a, b) => a.localeCompare(b));
		if (JSON.stringify(sorted) !== JSON.stringify(names)) {
			problems.push('artists are not sorted');
		}

		if (problems.length) {
			console.error('\nFAILED:');
			for (const problem of problems) {
				console.error('  -', problem);
			}
			process.exitCode = 1;
			return;
		}
		console.log('\nDERIVE HANDLES MISSING ARTIST NAMES');
	} catch (error) {
		console.error('\nFAILED with exception:', error.message);
		process.exitCode = 1;
	} finally {
		globalThis.fetch = originalFetch;
	}
})();
