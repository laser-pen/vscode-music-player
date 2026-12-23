/** A playable library song. Only library items can play in full. */
export interface Track {
	/** Library song id, e.g. `i.Qvzk267SPlaomYm`. */
	id: string;
	/** Catalog song id, e.g. `1817609514`. Needed for deep links into the native client. */
	catalogId?: string;
	/** Catalog album id, e.g. `1817609450`. Needed for deep links and album navigation. */
	albumCatalogId?: string;
	title: string;
	artist: string;
	/** Primary artist derived by separating featured/collaborating artists (for artist grouping). */
	primaryArtist?: string;
	album: string;
	durationMs: number;
	artworkUrl?: string;
	trackNumber?: number;
	/** Original storefront title before cross-storefront localization (used for native client matching). */
	nativeTitle?: string;
	/** Original storefront artist before cross-storefront localization. */
	nativeArtist?: string;
	/** Original storefront album before cross-storefront localization. */
	nativeAlbum?: string;
}

export interface Album {
	/** Library album id, e.g. `l.abc123`. */
	id: string;
	title: string;
	artist: string;
	/** Primary artist derived by separating featured/collaborating artists (for artist grouping). */
	primaryArtist?: string;
	artworkUrl?: string;
	year?: string;
	/**
	 * Tracks the library reports for this album. Apple returns a second, empty
	 * record when an album was added and then its tracks were added separately,
	 * so this is what decides which of two same-named records to keep.
	 */
	trackCount: number;
}

export interface Playlist {
	/** Library playlist id, e.g. `p.6XUxNoOqdq`. */
	id: string;
	name: string;
	artworkUrl?: string;
}

export interface Artist {
	name: string;
	trackCount: number;
	albumCount: number;
	/** One of the artist's album covers; the library API has no artist image. */
	artworkUrl?: string;
}

/**
 * Bumped whenever the shape of `Library` changes. A cached snapshot with a
 * different number is discarded, because it would silently render missing
 * fields (that is how artist artwork never appeared for anyone with an old
 * cache).
 */
export const LIBRARY_SCHEMA = 4;

export interface Library {
	songs: Track[];
	albums: Album[];
	playlists: Playlist[];
	artists: Artist[];
	fetchedAt: number;
	schema: number;
	/** Metadata language tag used when this snapshot was fetched (e.g. 'en-US'). */
	language?: string;
}

/** Where playback started — the queue is the tracks of that context. */
export interface PlayContext {
	/** Label shown in the UI, e.g. the album or playlist name. */
	label: string;
	tracks: Track[];
	/** Index to start at. */
	startIndex: number;
}

export type AudioTier = 'hi-res-lossless' | 'lossless' | 'atmos' | 'lossy';

export interface AudioQualityInfo {
	/** Actual stream codec currently playing, e.g. 'AAC', 'ALAC', 'FLAC'. */
	codec: string;
	/** Actual stream bitrate in kbps (when lossy, e.g. 256). */
	bitrateKbps?: number;
	/** Actual output sample rate in Hz (e.g. 44100, 48000, 96000, 192000). */
	sampleRateHz?: number;
	/** Actual bit depth when lossless (e.g. 16, 24). */
	bitDepth?: number;
	/** Whether the active playback stream itself meets Sony/JAS Hi-Res or Lossless. */
	streamTier: 'hi-res-lossless' | 'lossless' | 'lossy';
	/** Catalog master traits (`hi-res-lossless`, `lossless`, `atmos`, `lossy-stereo`). */
	catalogTraits?: string[];
	/** Highest master tier available in Apple Music catalog for this track. */
	catalogTier?: AudioTier;
	/** True when playback is via MusicKit Web (browser DRM caps stream at 256 kbps AAC). */
	webCapped?: boolean;
}

export interface NowPlaying {
	trackId?: string;
	catalogId?: string;
	title: string;
	artist: string;
	/** Primary artist derived by separating featured/collaborating artists (for artist grouping). */
	primaryArtist?: string;
	album: string;
	artworkUrl?: string;
	positionMs: number;
	durationMs: number;
	paused: boolean;
	/** Queue position, -1 when idle. */
	index: number;
	queueLength: number;
	/** 0..1; another window may have changed it. */
	volume: number;
	audioQuality?: AudioQualityInfo;
	/** True while switching/buffering a track before real playback begins. */
	loading?: boolean;
}

export type RepeatMode = 'off' | 'one' | 'all';


export interface CatalogAlbum {
	id: string;
	title: string;
	artist: string;
	artworkUrl?: string;
	year?: string;
	trackCount?: number;
}

export interface CatalogArtist {
	id: string;
	name: string;
	artworkUrl?: string;
	genres?: string[];
}

export interface CatalogPlaylist {
	id: string;
	name: string;
	curatorName?: string;
	description?: string;
	artworkUrl?: string;
}

export interface CatalogSearchResult {
	query: string;
	songs: Track[];
	albums: CatalogAlbum[];
	artists: CatalogArtist[];
	playlists: CatalogPlaylist[];
}

export interface RecommendationItem {
	kind: 'song' | 'album' | 'playlist';
	id: string;
	isLibrary?: boolean;
	title: string;
	subtitle: string;
	artworkUrl?: string;
	track?: Track;
	description?: string;
}

export interface RecommendationSection {
	id: string;
	title: string;
	subtitle?: string;
	layout: 'shelf' | 'songs';
	items: RecommendationItem[];
}

export interface ForYouData {
	sections: RecommendationSection[];
	fetchedAt: number;
	personalized: boolean;
}

export interface CatalogArtistDetail {
	id: string;
	name: string;
	artworkUrl?: string;
	genres?: string[];
	topSongs: Track[];
	albums: CatalogAlbum[];
}
