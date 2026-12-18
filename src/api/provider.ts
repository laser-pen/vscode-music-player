import type { Library, Track } from '../core/model';

/**
 * Unified library data provider implemented by both the Apple Music Web REST API
 * (`LibrarySource`) and the native macOS Music.app library reader.
 */
export interface LibraryProvider {
	load(): Promise<Library>;
	tracksOf(kind: 'album' | 'playlist', id: string): Promise<Track[]>;
	peekCachedTracks(kind: 'album' | 'playlist', id: string): Track[] | undefined;
	songAudioTraits?(catalogId: string): Promise<string[]>;
	/** Emits updated library snapshots when background enrichment (e.g. covers) finishes. */
	onLibraryUpdated?(listener: (library: Library) => void): () => void;
	dispose?(): void;
}
