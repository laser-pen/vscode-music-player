import type { JsonCache } from '../cache';
import { diagnostics } from '../diagnostics';
import type { Lyrics, LyricQuery } from './lrc';
import { fetchLyrics, LYRICS_MATCHER_VERSION } from './providers';

/**
 * Lyrics are immutable per track, so a track that resolved once never needs to
 * hit the network again. Entries from older matcher versions are automatically
 * refreshed so previously mismatched lyrics (e.g. katakana artist misses) heal
 * without manually clearing the cache.
 */
export class LyricsService {
	constructor(private readonly cache: JsonCache<Lyrics | null>) {}

	/** Synchronous memory/disk cache lookup for 0ms panel reopen (no "loading" flash). */
	peekCached(trackId: string): { hit: true; lyrics: Lyrics | null } | { hit: false } {
		if (!this.cache.has(trackId)) {
			return { hit: false };
		}
		const cached = this.cache.get(trackId) ?? null;
		if (cached === null || cached.version === LYRICS_MATCHER_VERSION) {
			return { hit: true, lyrics: cached };
		}
		return { hit: false };
	}

	async forTrack(trackId: string, query: LyricQuery): Promise<Lyrics | null> {
		if (this.cache.has(trackId)) {
			const cached = this.cache.get(trackId) ?? null;
			if (cached === null || cached.version === LYRICS_MATCHER_VERSION) {
				return cached;
			}
		}
		const lyrics = await fetchLyrics(query);
		this.cache.set(trackId, lyrics);
		if (!lyrics) {
			diagnostics.warn('lyrics', 'no source had lyrics', `${query.title} — ${query.artist}`);
		}
		return lyrics;
	}

	clear(): void {
		this.cache.clear();
	}
}
