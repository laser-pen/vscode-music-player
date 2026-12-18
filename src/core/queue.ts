import type { RepeatMode, Track } from './model';

/** Fisher–Yates, keeping the starting track first. */
export function shuffleTracks(tracks: Track[], keepFirst: number): Track[] {
	const result = tracks.slice();
	if (result.length <= 1) {
		return result;
	}
	const first = keepFirst >= 0 && keepFirst < result.length ? result[keepFirst] : undefined;
	const rest = result.filter((_, i) => i !== keepFirst);
	for (let i = rest.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[rest[i], rest[j]] = [rest[j], rest[i]];
	}
	return first ? [first, ...rest] : rest;
}

/**
 * The extension owns the queue; MusicKit is only the audio engine. Keeping the
 * original unshuffled track order lets toggling shuffle on/off live reorder
 * "Up Next" immediately while preserving the currently playing track.
 */
export class PlayQueue {
	private original: Track[] = [];
	private tracks: Track[] = [];
	private index = -1;
	private repeat: RepeatMode = 'off';
	private shuffled = false;

	get length(): number {
		return this.tracks.length;
	}

	get currentIndex(): number {
		return this.index;
	}

	get current(): Track | undefined {
		return this.tracks[this.index];
	}

	get items(): readonly Track[] {
		return this.tracks;
	}

	get repeatMode(): RepeatMode {
		return this.repeat;
	}

	get isShuffled(): boolean {
		return this.shuffled;
	}

	setRepeatMode(mode: RepeatMode): void {
		this.repeat = mode;
	}

	/**
	 * Toggle shuffle live without interrupting the currently playing track.
	 * Turning shuffle ON places the current track first and shuffles all other
	 * tracks after it; turning shuffle OFF restores the original sequential order
	 * and positions `currentIndex` on the currently playing track.
	 */
	setShuffle(on: boolean): boolean {
		if (this.shuffled === on) {
			return false;
		}
		this.shuffled = on;
		if (this.tracks.length <= 1) {
			return true;
		}
		const currentTrack = this.current;
		if (on) {
			const keepIdx = currentTrack ? this.original.findIndex((t) => t.id === currentTrack.id) : 0;
			this.tracks = shuffleTracks(this.original, Math.max(0, keepIdx));
			this.index = 0;
		} else {
			this.tracks = this.original.slice();
			const restoredIdx = currentTrack ? this.tracks.findIndex((t) => t.id === currentTrack.id) : 0;
			this.index = Math.max(0, restoredIdx);
		}
		return true;
	}

	/** Replace the queue and return the track that should start playing. */
	reset(tracks: Track[], startIndex: number, shuffled: boolean, originalOrder?: Track[]): Track | undefined {
		if (tracks.length === 0) {
			this.original = [];
			this.tracks = [];
			this.index = -1;
			this.shuffled = shuffled;
			return undefined;
		}
		this.shuffled = shuffled;
		if (originalOrder && originalOrder.length === tracks.length) {
			this.original = originalOrder.slice();
			this.tracks = tracks.slice();
			this.index = Math.max(0, Math.min(startIndex, this.tracks.length - 1));
			return this.current;
		}
		this.original = tracks.slice();
		this.tracks = shuffled ? shuffleTracks(this.original, startIndex) : this.original.slice();
		this.index = shuffled ? 0 : Math.max(0, Math.min(startIndex, this.tracks.length - 1));
		return this.current;
	}

	/** Original unshuffled order, for cross-window persistence. */
	originalItems(): readonly Track[] {
		return this.original;
	}

	/** Ids in playback order, for `setQueue`. */
	ids(): string[] {
		return this.tracks.map((t) => t.id);
	}

	advance(): number {
		if (this.index + 1 < this.tracks.length) {
			this.index += 1;
			return this.index;
		}
		if (this.repeat === 'all' && this.tracks.length > 0) {
			this.index = 0;
			return this.index;
		}
		return -1;
	}

	back(): number {
		if (this.index > 0) {
			this.index -= 1;
			return this.index;
		}
		if (this.repeat === 'all' && this.tracks.length > 0) {
			this.index = this.tracks.length - 1;
			return this.index;
		}
		return -1;
	}

	jump(index: number): number {
		if (index < 0 || index >= this.tracks.length) {
			return -1;
		}
		this.index = index;
		return index;
	}

	indexOf(trackId: string): number {
		return this.tracks.findIndex((t) => t.id === trackId);
	}
}
