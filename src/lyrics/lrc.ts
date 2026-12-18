/** One lyric line. `timeMs` is absent for unsynced (plain) lyrics. */
export interface LyricLine {
	timeMs?: number;
	text: string;
}

export interface Lyrics {
	lines: LyricLine[];
	/** Where the lyrics came from, shown in the UI so a bad match is obvious. */
	source: string;
	synced: boolean;
	/** Matcher schema version; older cached entries are automatically refreshed. */
	version?: number;
}

export interface LyricQuery {
	title: string;
	artist: string;
	album: string;
	durationMs: number;
}

/**
 * A provider returns null when it has no match, so the chain can move on. It
 * must not throw for "not found"; throwing means "this source is broken".
 */
export interface LyricsProvider {
	name: string;
	fetch(query: LyricQuery): Promise<Lyrics | null>;
}

const TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const META_TAG = /^\[(ar|ti|al|by|offset|re|ve|length|au|id|kx):/i;

/**
 * Parse an LRC document. Lines with several timestamps ("[00:12.00][01:20.00]
 * text") expand into one entry each, which is how repeated choruses appear.
 */
export function parseLrc(text: string): LyricLine[] {
	const lines: LyricLine[] = [];
	for (const raw of text.split(/\r?\n/)) {
		const trimmed = raw.trim();
		if (!trimmed || META_TAG.test(trimmed)) {
			continue;
		}
		const stamps = [...trimmed.matchAll(TIME_TAG)];
		if (stamps.length === 0) {
			continue;
		}
		const body = trimmed.replace(TIME_TAG, '').trim();
		// Leave a gap rather than drop it: an empty timed line marks an interlude,
		// and removing it would make the highlight jump backwards in meaning.
		for (const stamp of stamps) {
			const minutes = Number(stamp[1]);
			const seconds = Number(stamp[2]);
			const fraction = stamp[3] ? Number(stamp[3].padEnd(3, '0')) : 0;
			lines.push({ timeMs: minutes * 60_000 + seconds * 1000 + fraction, text: body });
		}
	}
	lines.sort((a, b) => (a.timeMs ?? 0) - (b.timeMs ?? 0));
	return lines;
}

/** Plain text has no timestamps, so every line is untimed. */
export function parsePlain(text: string): LyricLine[] {
	return text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
		.map((text) => ({ text }));
}
