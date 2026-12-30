import type { ResolveCatalogArtistInput, ResolveFullAlbumInput, ResolvedFullAlbum } from './catalog';
import type {
	CatalogArtistDetail,
	CatalogSearchResult,
	ForYouData,
	Library,
	Track,
} from '../core/model';

/**
 * Unified library data provider implemented by both the Apple Music Web REST API
 * (`LibrarySource`) and the native macOS Music.app library reader.
 */
export interface LibraryProvider {
	load(): Promise<Library>;
	tracksOf(kind: 'album' | 'playlist', id: string): Promise<Track[]>;
	peekCachedTracks(kind: 'album' | 'playlist', id: string): Track[] | undefined;
	songAudioTraits?(catalogId: string): Promise<string[]>;
	searchCatalog?(query: string, limit?: number): Promise<CatalogSearchResult>;
	loadForYou?(libraryHint?: Library): Promise<ForYouData>;
	catalogTracksOf?(kind: 'album' | 'playlist', catalogId: string): Promise<Track[]>;
	resolveFullAlbum?(input: ResolveFullAlbumInput): Promise<ResolvedFullAlbum | undefined>;
	catalogArtistDetail?(catalogId: string): Promise<CatalogArtistDetail>;
	resolveCatalogArtist?(input: ResolveCatalogArtistInput): Promise<CatalogArtistDetail | undefined>;
	addToLibrary?(kind: 'song' | 'album' | 'playlist', catalogId: string): Promise<{ libraryId?: string }>;
	removeFromLibrary?(
		songId: string,
		meta?: { title?: string; artist?: string; catalogId?: string },
	): Promise<void>;
	/** Emits updated library snapshots when background enrichment (e.g. covers) finishes. */
	onLibraryUpdated?(listener: (library: Library) => void): () => void;
	dispose?(): void;
}
