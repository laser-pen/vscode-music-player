import { diagnostics } from '../diagnostics';
import { parseLrc, parsePlain, type Lyrics, type LyricsProvider, type LyricQuery } from './lrc';

export const LYRICS_MATCHER_VERSION = 2;

const UA = 'music-player-vscode/0.1 (https://github.com/local/music-player)';
const TIMEOUT_MS = 6000;

async function getJson(url: string): Promise<unknown | undefined> {
	const res = await fetchWithTimeout(url);
	if (!res || !res.ok) {
		return undefined;
	}
	try {
		return await res.json();
	} catch {
		return undefined;
	}
}

async function getText(url: string): Promise<string | undefined> {
	const res = await fetchWithTimeout(url);
	if (!res || !res.ok) {
		return undefined;
	}
	const body = await res.text();
	return body.trim() ? body : undefined;
}

async function fetchWithTimeout(url: string): Promise<Response | undefined> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
	try {
		return await fetch(url, { headers: { 'User-Agent': UA }, signal: controller.signal });
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

function seconds(durationMs: number): number {
	return Math.round(durationMs / 1000);
}

/** Normalizes titles/albums for comparison (strips punctuation, spaces, case). */
function normText(value: string | undefined): string {
	return (value ?? '')
		.toLowerCase()
		.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
		.replace(/[\p{P}\p{S}\s]+/gu, '')
		.trim();
}

/** Strips trailing edition tags like "(Deluxe)", "[Remastered]", "- Single" for cleaner search. */
function cleanBaseName(value: string | undefined): string {
	return (value ?? '')
		.replace(/\s*[-–—]\s*(single|ep|deluxe|remaster(ed)?).*$/i, '')
		.replace(/\s*\((deluxe|special|bonus|remaster|expanded|anniversary|live)[^)]*\)/gi, '')
		.replace(/\s*\[[^\]]*\]/g, '')
		.trim();
}

function titlesCompatible(a: string | undefined, b: string | undefined): boolean {
	const na = normText(a);
	const nb = normText(b);
	if (!na || !nb) {
		return false;
	}
	return na === nb || na.includes(nb) || nb.includes(na);
}

interface LrclibRecord {
	trackName?: string;
	artistName?: string;
	albumName?: string;
	duration?: number;
	syncedLyrics?: string | null;
	plainLyrics?: string | null;
	instrumental?: boolean;
}

function rankLrclibCandidates(records: LrclibRecord[], query: LyricQuery, maxDurationDiffSec: number): LrclibRecord[] {
	const target = seconds(query.durationMs);
	const qTitle = normText(query.title);
	const qAlbum = normText(query.album);
	const qArtist = normText(query.artist);

	const valid = records.filter((r) => {
		if (!r.syncedLyrics && !r.plainLyrics) {
			return false;
		}
		if (r.trackName && !titlesCompatible(r.trackName, query.title)) {
			return false;
		}
		if (target > 0 && typeof r.duration === 'number') {
			if (Math.abs(r.duration - target) > maxDurationDiffSec) {
				return false;
			}
		}
		return true;
	});

	const score = (r: LrclibRecord): number => {
		let s = 0;
		const rTitle = normText(r.trackName);
		const rAlbum = normText(r.albumName);
		const rArtist = normText(r.artistName);
		if (rTitle === qTitle) {
			s += 40;
		}
		if (qArtist && rArtist && (rArtist === qArtist || rArtist.includes(qArtist) || qArtist.includes(rArtist))) {
			s += 35;
		}
		if (qAlbum && rAlbum && (rAlbum === qAlbum || rAlbum.includes(qAlbum) || qAlbum.includes(rAlbum))) {
			s += 30;
		}
		if (r.syncedLyrics) {
			s += 15;
		}
		if (target > 0 && typeof r.duration === 'number') {
			s -= Math.abs(r.duration - target) * 3;
		}
		return s;
	};

	return valid.sort((a, b) => score(b) - score(a));
}

/**
 * lrclib.net community LRC database.
 *
 * Apple Music JP/CN storefronts localize Western artist names into katakana/Chinese
 * (e.g. "Olivia Dean" -> "オリヴィア・ディーン"), which causes artist-based lookups to
 * return 0 hits. We therefore fall back to `track_name + album_name` (verified by
 * title & duration) before giving up on lrclib.
 */
export const lrclibProvider: LyricsProvider = {
	name: 'lrclib',
	async fetch(query: LyricQuery): Promise<Lyrics | null> {
		const target = seconds(query.durationMs);
		const cleanTitle = cleanBaseName(query.title) || query.title;
		const cleanAlbum = cleanBaseName(query.album) || query.album;

		// 1. Standard lookup: exact /api/get + /api/search with track & artist
		const exactParams = new URLSearchParams({
			track_name: query.title,
			artist_name: query.artist,
			album_name: query.album,
			duration: String(target),
		});
		const artistParams = new URLSearchParams({ track_name: query.title, artist_name: query.artist });
		const [exact, byArtist] = await Promise.all([
			getJson(`https://lrclib.net/api/get?${exactParams}`) as Promise<LrclibRecord | undefined>,
			getJson(`https://lrclib.net/api/search?${artistParams}`) as Promise<LrclibRecord[] | undefined>,
		]);
		const firstPass = rankLrclibCandidates(
			[exact, ...(Array.isArray(byArtist) ? byArtist : [])].filter((r): r is LrclibRecord => !!r),
			query,
			12,
		);
		const hit1 = toLyrics(firstPass);
		if (hit1) {
			return hit1;
		}

		// 2. Localized-artist fallback: search by track_name + album_name
		// (album titles usually remain in original English/Japanese even when artist is katakana!)
		if (cleanAlbum) {
			const albumParams = new URLSearchParams({ track_name: cleanTitle, album_name: cleanAlbum });
			const byAlbum = (await getJson(`https://lrclib.net/api/search?${albumParams}`)) as LrclibRecord[] | undefined;
			const secondPass = rankLrclibCandidates(Array.isArray(byAlbum) ? byAlbum : [], query, 10);
			const hit2 = toLyrics(secondPass);
			if (hit2) {
				return hit2;
			}
		}

		// 3. Strict title + tight duration fallback (for singles whose album name is also localized)
		if (target > 0) {
			const titleParams = new URLSearchParams({ track_name: cleanTitle });
			const byTitle = (await getJson(`https://lrclib.net/api/search?${titleParams}`)) as LrclibRecord[] | undefined;
			// Require exact normalized title and <= 2s duration difference so we never pick a wrong song
			const strict = (Array.isArray(byTitle) ? byTitle : []).filter(
				(r) =>
					normText(r.trackName) === normText(cleanTitle) &&
					typeof r.duration === 'number' &&
					Math.abs(r.duration - target) <= 2,
			);
			const thirdPass = rankLrclibCandidates(strict, query, 2);
			const hit3 = toLyrics(thirdPass);
			if (hit3) {
				return hit3;
			}
		}

		return null;
	},
};

function toLyrics(candidates: LrclibRecord[]): Lyrics | null {
	for (const record of candidates) {
		if (!record.syncedLyrics) {
			continue;
		}
		const lines = parseLrc(record.syncedLyrics);
		if (lines.length) {
			return { lines, source: 'lrclib · 同步', synced: true, version: LYRICS_MATCHER_VERSION };
		}
	}
	for (const record of candidates) {
		if (!record.plainLyrics) {
			continue;
		}
		const lines = parsePlain(record.plainLyrics);
		if (lines.length) {
			return { lines, source: 'lrclib · 纯文本', synced: false, version: LYRICS_MATCHER_VERSION };
		}
	}
	return null;
}

/**
 * LrcAPI fallback. Because api.lrc.cx sometimes returns an unrelated song on a
 * loose fuzzy miss (especially with katakana artist names), we verify any
 * embedded `[ti:...]` tag and check that timestamps fit the track duration.
 */
export const lrcApiProvider: LyricsProvider = {
	name: 'lrcapi',
	async fetch(query: LyricQuery): Promise<Lyrics | null> {
		// If the title is Latin/English but the artist is pure Japanese katakana
		// (Apple JP localization), api.lrc.cx routinely mismatches to random songs.
		const titleIsAscii = /^[\x20-\x7E]+$/.test(query.title.trim());
		const artistHasKatakana = /[\u30A0-\u30FF]/.test(query.artist);
		if (titleIsAscii && artistHasKatakana) {
			return null;
		}

		const params = new URLSearchParams({ title: query.title, artist: query.artist });
		if (query.album) {
			params.set('album', query.album);
		}
		const body = await getText(`https://api.lrc.cx/lyrics?${params}`);
		if (!body) {
			return null;
		}

		// Reject obvious title mismatches when the LRC includes a [ti:...] header
		const tiMatch = /^\[ti:([^\]]+)\]/im.exec(body);
		if (tiMatch && !titlesCompatible(tiMatch[1], query.title)) {
			diagnostics.warn('lyrics', `lrcapi title mismatch: got "${tiMatch[1]}" for "${query.title}"`);
			return null;
		}

		const lines = parseLrc(body);
		if (!lines.length) {
			return null;
		}

		// Reject if the last lyric timestamp is far beyond the actual song duration
		if (query.durationMs > 0) {
			const lastMs = lines[lines.length - 1].timeMs ?? 0;
			if (lastMs > query.durationMs + 20_000) {
				diagnostics.warn('lyrics', `lrcapi duration mismatch: last line ${lastMs}ms > track ${query.durationMs}ms`);
				return null;
			}
		}

		return { lines, source: 'LrcAPI · 同步', synced: true, version: LYRICS_MATCHER_VERSION };
	},
};

const CHAIN: LyricsProvider[] = [lrclibProvider, lrcApiProvider];

export async function fetchLyrics(query: LyricQuery): Promise<Lyrics | null> {
	for (const provider of CHAIN) {
		try {
			const lyrics = await provider.fetch(query);
			if (lyrics) {
				diagnostics.info('lyrics', `${provider.name} matched "${query.title}"`, lyrics.source);
				return lyrics;
			}
			diagnostics.info('lyrics', `${provider.name} has no match`, `${query.title} — ${query.artist}`);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			diagnostics.error('lyrics', `${provider.name} failed`, message);
		}
	}
	return null;
}
