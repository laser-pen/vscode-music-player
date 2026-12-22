const vscode = acquireVsCodeApi();

/** @type {{songs: any[], albums: any[], playlists: any[], artists: any[]} | null} */
let library = null;
/** @type {any} */
let state = null;
/** @type {any[]} */
let queue = [];
let queueIndex = -1;
let repeatMode = 'off';
let shuffleOn = false;
let page = 'songs';
/** Active detail subpage ({ kind: 'album'|'artist'|'playlist', id?, name?, label }). */
let detail = null;
let detailFrom = 'songs';
/** @type {{authorized: boolean, running: boolean, avatarUrl?: string} | null} */
let auth = null;
/** @type {any} */
let settings = null;
/** @type {{text: string, waiting: boolean} | null} */
let signInHint = null;
let nowVisible = false;
let nowLyricsShown = true;
let sideMode = null;
let lastSideQueueSig = '';
let lastSideQueueItemsSig = '';
let lastSideQueueIndex = -2;
let lyricsTrackId = null;
/** 'idle' | 'loading' | 'ready' | 'empty' */
let lyricsStatus = 'idle';
/** @type {{lines: {timeMs?: number, text: string}[], source: string, synced: boolean} | null} */
let lyrics = null;
let playingPhase = null;
let stateAt = 0;
let clockDriftMs = 0;
let lastTickAt = performance.now();
let lastBarRatio = -1;
let lastNowRatio = -1;
let seekLockUntil = 0;
let seekPreviewMs = null;
let volumeLockUntil = 0;
let lastEndSyncTrackId = null;
let lastEndSyncAt = 0;
let endSyncCount = 0;
let lyricsActiveLine = -1;
let rendered = 0;
const CHUNK = 200;

/** Persisted webview UI state (per-window position, scroll, sidebar, Cover Flow). */
const savedState = vscode.getState() || {};
let searchQuery = typeof savedState.searchQuery === 'string' ? savedState.searchQuery : '';
let searchFilter = typeof savedState.searchFilter === 'string' ? savedState.searchFilter : 'all';
/** @type {string[]} */
let recentSearches = Array.isArray(savedState.recentSearches) ? savedState.recentSearches.slice(0, 8) : [];
let lastCoverFlowPos = typeof savedState.cfPos === 'number' ? savedState.cfPos : 0;
let albumSort = savedState.albumSort === 'artist' || savedState.albumSort === 'year' ? savedState.albumSort : 'title';
let albumViewOverride =
	savedState.albumView === 'grid' ||
	savedState.albumView === 'coverflow' ||
	savedState.albumView === 'shelf' ||
	savedState.albumView === 'tape'
		? savedState.albumView
		: null;
let nowStyleOverride =
	savedState.nowStyle === 'cover' || savedState.nowStyle === 'cd' || savedState.nowStyle === 'tape'
		? savedState.nowStyle
		: null;
let navCollapsed = !!savedState.navCollapsed;
let pendingScrollTop = typeof savedState.scrollTop === 'number' && savedState.scrollTop > 0 ? savedState.scrollTop : null;
let viewStateSendTimer = null;

function effectiveAlbumView() {
	if (albumViewOverride) {
		return albumViewOverride;
	}
	const cfg = settings && settings.albumView;
	return cfg === 'coverflow' || cfg === 'shelf' || cfg === 'tape' ? cfg : 'grid';
}

function effectiveNowStyle() {
	if (nowStyleOverride) {
		return nowStyleOverride;
	}
	const raw = settings && settings.nowPlayingStyle;
	return raw === 'cd' || raw === 'tape' ? raw : 'cover';
}

function applyNowStyle() {
	const style = effectiveNowStyle();
	const nowEl = el('now');
	nowEl.classList.toggle('is-cd', style === 'cd');
	nowEl.classList.toggle('is-tape', style === 'tape');
	for (const btn of document.querySelectorAll('#now-style-toggle .now-style-btn')) {
		btn.classList.toggle('is-active', btn.dataset.style === style);
	}
}

function is3dAlbumView(view = effectiveAlbumView()) {
	return view === 'coverflow' || view === 'shelf' || view === 'tape';
}

function collectViewState() {
	const mainEl = scroller();
	return {
		page,
		detail: detail
			? {
					kind: detail.kind,
					id: detail.id,
					name: detail.name,
					label: detail.label,
				}
			: null,
		detailFrom,
		scrollTop: mainEl ? Math.round(mainEl.scrollTop) : 0,
		cfPos: lastCoverFlowPos,
		albumSort,
		albumView: albumViewOverride,
		nowStyle: nowStyleOverride,
		navCollapsed,
		nowVisible,
		nowLyricsShown,
		sideMode,
		searchQuery,
		searchFilter,
		recentSearches,
	};
}

function saveUiState(immediate = false) {
	const snap = collectViewState();
	vscode.setState(snap);
	if (viewStateSendTimer) {
		clearTimeout(viewStateSendTimer);
		viewStateSendTimer = null;
	}
	if (immediate) {
		send({ type: 'viewState', state: snap });
	} else {
		viewStateSendTimer = setTimeout(() => {
			viewStateSendTimer = null;
			send({ type: 'viewState', state: collectViewState() });
		}, 140);
	}
}

let lastLibrarySig = '';
let suppressHeroEnterAnim = false;
let lastNowArtworkUrl = null;
let lastBarArtworkUrl = null;

function librarySignature(lib) {
	if (!lib) {
		return 'null';
	}
	const songs = lib.songs || [];
	const albums = lib.albums || [];
	const artists = lib.artists || [];
	const playlists = lib.playlists || [];
	return [
		lib.fetchedAt || 0,
		songs.length,
		songs[0]?.id || '',
		albums.length,
		albums[0]?.id || '',
		artists.length,
		playlists.length,
		playlists[0]?.id || '',
	].join('|');
}

function restoreViewState(s, opts = {}) {
	if (!s || typeof s !== 'object') {
		return;
	}
	const validPages = new Set(['songs', 'albums', 'artists', 'playlists', 'search', 'settings']);
	if (typeof s.page === 'string' && validPages.has(s.page)) {
		page = s.page;
	}
	if (typeof s.detailFrom === 'string' && validPages.has(s.detailFrom)) {
		detailFrom = s.detailFrom;
	}
	if (s.detail && typeof s.detail === 'object' && typeof s.detail.kind === 'string') {
		detail = {
			kind: s.detail.kind,
			id: s.detail.id,
			name: s.detail.name,
			label: s.detail.label || '',
		};
		const cacheKey = detail.id ? `${detail.kind}:${detail.id}` : null;
		const cached = cacheKey ? tracksCache.get(cacheKey) : null;
		detailTracks = cached || null;
		detailTracksKey = cached ? cacheKey : null;
		if (detail.kind === 'album' && detail.id) {
			openedAlbumCaseId = detail.id;
		}
	} else if (s.detail === null) {
		detail = null;
	}
	if (typeof s.cfPos === 'number' && Number.isFinite(s.cfPos)) {
		lastCoverFlowPos = Math.max(0, s.cfPos);
	}
	if (s.albumSort === 'title' || s.albumSort === 'artist' || s.albumSort === 'year') {
		albumSort = s.albumSort;
	}
	if (s.albumView === 'grid' || s.albumView === 'coverflow' || s.albumView === 'shelf' || s.albumView === 'tape' || s.albumView === null) {
		albumViewOverride = s.albumView;
	}
	if (s.nowStyle === 'cover' || s.nowStyle === 'cd' || s.nowStyle === 'tape' || s.nowStyle === null) {
		nowStyleOverride = s.nowStyle;
		applyNowStyle();
	}
	if (typeof s.navCollapsed === 'boolean') {
		navCollapsed = s.navCollapsed;
		applyNavCollapsed();
	}
	if (typeof s.searchQuery === 'string') {
		searchQuery = s.searchQuery;
	}
	if (typeof s.searchFilter === 'string') {
		searchFilter = s.searchFilter;
	}
	if (Array.isArray(s.recentSearches)) {
		recentSearches = s.recentSearches.slice(0, 8);
	}
	if (typeof s.scrollTop === 'number' && s.scrollTop > 0) {
		pendingScrollTop = s.scrollTop;
	}
	if (typeof s.nowLyricsShown === 'boolean') {
		nowLyricsShown = s.nowLyricsShown;
		el('now-grid').classList.toggle('lyrics-hidden', !nowLyricsShown);
		el('now-lyrics-toggle').classList.toggle('is-on', nowLyricsShown);
	}
	if (s.sideMode === 'lyrics' || s.sideMode === 'queue' || s.sideMode === null) {
		sideMode = s.sideMode;
		if (!opts.skipRender) {
			renderSide();
		}
	}
	if (typeof s.nowVisible === 'boolean') {
		nowVisible = s.nowVisible;
		if (!opts.skipRender) {
			applyNowVisibility(false, false);
		}
	}
	setActiveNav(
		detail ? (detail.kind === 'playlist' ? null : detailFrom) : page,
		detail?.kind === 'playlist' ? detail.id : null,
	);
	vscode.setState(collectViewState());
	if (!opts.skipRender && (library || page === 'settings')) {
		render();
	}
}

/** Client-side cache of fetched album/playlist track lists (shared by detail & Cover Flow flip). */
const tracksCache = new Map();

const el = (id) => document.getElementById(id);
const content = el('content');
const scroller = () => el('main');

// ---------------------------------------------------------------- icon & range helpers

function svgUse(id, cls = '') {
	return `<svg${cls ? ` class="${cls}"` : ''} viewBox="0 0 24 24" aria-hidden="true"><use href="#${id}"/></svg>`;
}

function setBtnIcon(buttonOrId, iconId) {
	const btn = typeof buttonOrId === 'string' ? el(buttonOrId) : buttonOrId;
	if (!btn) {
		return;
	}
	const use = btn.querySelector('use');
	if (use) {
		const target = `#${iconId}`;
		if (use.getAttribute('href') !== target) {
			use.setAttribute('href', target);
		}
	}
}

function setScrubRatio(wrapId, inputId, ratio, forceInput = false) {
	const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
	const wrap = el(wrapId);
	if (wrap) {
		wrap.style.setProperty('--ratio', clamped.toFixed(6));
	}
	const input = el(inputId);
	if (input && (forceInput || !seeking())) {
		const target = clamped * 1000;
		if (forceInput || Math.abs(Number(input.value) - target) > 2) {
			input.value = target.toFixed(2);
		}
	}
}

function setRangePct(input) {
	if (!input) {
		return;
	}
	const min = Number(input.min || 0);
	const max = Number(input.max || 100);
	const val = Number(input.value || 0);
	const pct = max > min ? Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100)) : 0;
	input.style.setProperty('--pct', `${pct.toFixed(2)}%`);
}

function volumeIconId(vol100) {
	if (vol100 <= 0) {
		return 'ic-vol-mute';
	}
	if (vol100 < 50) {
		return 'ic-vol-low';
	}
	return 'ic-vol-high';
}

function eqHtml() {
	const paused = !state || state.paused ? ' is-paused' : '';
	return `<span class="eq${paused}" aria-hidden="true"><i></i><i></i><i></i></span>`;
}

// ---------------------------------------------------------------- messages

function send(message) {
	vscode.postMessage(message);
}

function applyHydrate(message) {
	// Atomic single-tick restore: apply all state before a single DOM render so
	// opening the player paints the final view on frame 0 with zero blank frame.
	if (message.detailTracks && message.detailTracks.kind && message.detailTracks.id) {
		const k = `${message.detailTracks.kind}:${message.detailTracks.id}`;
		tracksCache.set(k, message.detailTracks.tracks ?? []);
	}
	if (message.settings) {
		settings = message.settings;
	}
	if (message.auth !== undefined) {
		auth = message.auth;
	}
	if (message.library !== undefined) {
		library = message.library ?? null;
		lastLibrarySig = librarySignature(library);
	}
	if (message.lyrics && message.lyrics.trackId) {
		lyricsTrackId = message.lyrics.trackId;
		lyrics = message.lyrics.lyrics ?? null;
		lyricsStatus = lyrics && Array.isArray(lyrics.lines) && lyrics.lines.length ? 'ready' : 'empty';
	}
	if (Array.isArray(message.queue)) {
		queue = message.queue;
		queueIndex = message.index ?? -1;
	}
	if (typeof message.repeat === 'string') {
		repeatMode = message.repeat;
	}
	if (typeof message.shuffled === 'boolean') {
		shuffleOn = message.shuffled;
	}
	if (message.state) {
		state = message.state;
		stateAt = performance.now();
	}
	if (message.viewState) {
		restoreViewState(message.viewState, { skipRender: true });
	}
	renderSidebarPlaylists();
	applyAuth();
	applyNowStyle();
	suppressHeroEnterAnim = true;
	render();
	suppressHeroEnterAnim = false;
	if (sideMode) {
		renderSide();
	}
	if (nowVisible) {
		applyNowVisibility(false, false);
	}
	updateBar();
	syncProgressUi();
}

window.addEventListener('message', (event) => {
	const message = event.data;
	if (message.type === 'hydrate') {
		applyHydrate(message);
		return;
	}
	if (message.type === 'viewState') {
		restoreViewState(message.state);
		return;
	}
	if (message.type === 'auth') {
		auth = message.auth;
		const previousView = effectiveAlbumView();
		settings = message.settings;
		applyAuth();
		applyNowStyle();
		const viewChanged = previousView !== effectiveAlbumView();
		if (page === 'settings' || (viewChanged && page === 'albums' && !detail)) {
			render();
		}
		return;
	}
	if (message.type === 'library') {
		const nextLib = message.library ?? null;
		const nextSig = librarySignature(nextLib);
		const sameData = nextSig === lastLibrarySig && library !== null;
		library = nextLib;
		lastLibrarySig = nextSig;
		renderSidebarPlaylists();
		if (detail && detail.kind === 'playlist') {
			setActiveNav(null, detail.id);
		}
		applyAuth();
		// Avoid tearing down and flashing the current page (Cover Flow, Album Detail,
		// or Now Playing) when background refresh returns the exact same cached library
		// or when user is already viewing a valid detail page.
		if (sameData) {
			return;
		}
		if (detail && library) {
			const stillExists =
				(detail.kind === 'album' && (library.albums || []).some((a) => a.id === detail.id)) ||
				(detail.kind === 'playlist' && (library.playlists || []).some((p) => p.id === detail.id)) ||
				(detail.kind === 'artist' && (library.artists || []).some((a) => a.name === detail.name));
			if (stillExists && document.querySelector('.album-hero, .artist-hero')) {
				return;
			}
		}
		render();
		return;
	}
	if (message.type === 'playing') {
		playingPhase =
			message.phase === 'loading'
				? { phase: 'loading', title: message.title, artist: message.artist }
				: message.phase === 'failed'
					? { phase: 'failed' }
					: null;
		updateBar();
		return;
	}
	if (message.type === 'lyrics') {
		// Accept pre-pushed cached lyrics on panel reopen (when lyricsTrackId is still null)
		// or lyrics matching the active track / pending request.
		if (message.trackId && lyricsTrackId && message.trackId !== lyricsTrackId) {
			if (!state || message.trackId !== state.trackId) {
				return;
			}
		}
		if (message.trackId) {
			lyricsTrackId = message.trackId;
		}
		lyrics = message.lyrics ?? null;
		lyricsStatus = lyrics && Array.isArray(lyrics.lines) && lyrics.lines.length ? 'ready' : 'empty';
		renderLyrics();
		return;
	}
	if (message.type === 'tracks') {
		const key = `${message.kind}:${message.id}`;
		const rows = message.tracks ?? [];
		tracksCache.set(key, rows);
		if (detail && detail.kind === message.kind && detail.id === message.id) {
			detailTracks = rows;
			if (!updateDetailTracksInPlace(message.kind, message.id, rows)) {
				render();
			}
		}
		if (coverFlow && message.kind === 'album') {
			coverFlow.onTracksLoaded(message.id, rows);
		}
		return;
	}
	if (message.type === 'signInStatus') {
		signInHint = message.text ? { text: message.text, waiting: !!message.waiting } : null;
		applySignInHint();
		return;
	}
	if (message.type === 'state') {
		if (message.state && message.state.trackId) {
			playingPhase = null;
		}
		const now = performance.now();
		const incoming = message.state;
		const wasLoading = !!(state && state.loading);
		const finishedLoading = wasLoading && !!(incoming && !incoming.loading);
		const prevTrackId = state && state.trackId ? state.trackId : null;
		const trackChanged = !!(incoming && incoming.trackId && incoming.trackId !== prevTrackId);
		if (trackChanged) {
			// New track started: clear any seek lock and drift correction from previous track
			seekLockUntil = 0;
			lastEndSyncTrackId = null;
			lastEndSyncAt = 0;
			endSyncCount = 0;
			clockDriftMs = 0;
			lastBarRatio = -1;
			lastNowRatio = -1;
		} else if (incoming && state && incoming.trackId === state.trackId) {
			if (finishedLoading) {
				// Accept the real playback position directly once loading completes.
			} else if (now < seekLockUntil && typeof state.positionMs === 'number') {
				incoming.positionMs = livePosition();
				clockDriftMs = 0;
			} else if (!incoming.paused && !state.paused && !seeking() && typeof incoming.positionMs === 'number') {
				const uiPos = livePosition();
				const diff = incoming.positionMs - uiPos;
				// If optimistic playback ran ahead during initial DRM buffering (real
				// position is still <=500ms while local clock already ticked to 1-3s),
				// snap back to real 0s so the bar doesn't finish 2s before the song ends!
				if (incoming.positionMs <= 500 && uiPos > 600 && uiPos < 4500) {
					clockDriftMs = 0;
				} else if (Math.abs(diff) <= 350) {
					// Routine CDP round-trip jitter: keep monotonic clock unbroken.
					incoming.positionMs = uiPos;
					clockDriftMs = 0;
				} else if (Math.abs(diff) <= 1800) {
					// Gently ease medium drift at 0.82x–1.18x without jumping backward.
					incoming.positionMs = uiPos;
					clockDriftMs = diff;
				} else {
					clockDriftMs = 0;
				}
			} else {
				clockDriftMs = 0;
			}
		} else {
			clockDriftMs = 0;
		}
		if (finishedLoading) {
			seekLockUntil = 0;
			clockDriftMs = 0;
			lastBarRatio = -1;
			lastNowRatio = -1;
		}
		if (incoming && now < volumeLockUntil && state && typeof state.volume === 'number') {
			incoming.volume = state.volume;
		}
		state = incoming;
		stateAt = now;
		if (Array.isArray(message.queue)) {
			queue = message.queue;
			queueIndex = message.index ?? -1;
		}
		if (typeof message.repeat === 'string') {
			repeatMode = message.repeat;
		}
		if (typeof message.shuffled === 'boolean') {
			shuffleOn = message.shuffled;
		}
		updateBar();
		syncProgressUi();
		if (page === 'queue' && !detail) {
			render();
		} else {
			markPlayingRow();
		}
		if (sideMode === 'queue') {
			renderSideQueue();
		}
		return;
	}
	if (message.type === 'queue') {
		queue = message.queue ?? [];
		queueIndex = message.index ?? -1;
		repeatMode = message.repeat ?? repeatMode;
		if (typeof message.shuffled === 'boolean') {
			shuffleOn = message.shuffled;
		}
		updateBar();
		if (sideMode === 'queue') {
			renderSideQueue();
		}
		if (page === 'queue' && !detail) {
			render();
		}
	}
});

/**
 * Normalizes every artwork URL into just 2 canonical buckets (300 and 600) so
 * song rows, album cards, Cover Flow, queue, and mini bar share 100% browser
 * HTTP cache hits instead of downloading 5–6 sizes of the same cover.
 */
function artSize(url, size) {
	if (!url) {
		return url;
	}
	const canonical = size > 360 ? 600 : 300;
	// If the URL carries `{w}`/`{h}` placeholders (including signed URLs and URLs
	// whose source filename contains dimensions like `1400X1400.jpg/{w}x{h}bb.jpg`),
	// ONLY fill the placeholders so we never corrupt the source filename segment!
	if (url.includes('{w}') || url.includes('{h}')) {
		return url.replace(/\{w\}/g, String(canonical)).replace(/\{h\}/g, String(canonical));
	}
	if (url.includes('signature=')) {
		return url;
	}
	// Only replace the trailing `/WxHbb.ext` sizing segment, never earlier path segments.
	return url.replace(/\/\d+x\d+([a-z]*\.[a-z0-9]+)(?=\?|$)/i, `/${canonical}x${canonical}$1`);
}

let lazyImageObserver = null;
function getLazyImageObserver() {
	if (!lazyImageObserver && typeof IntersectionObserver === 'function') {
		lazyImageObserver = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					if (!entry.isIntersecting) {
						continue;
					}
					const img = entry.target;
					if (img.loading === 'lazy') {
						img.loading = 'eager';
					}
					if (img.classList.contains('is-broken') && img.isConnected) {
						const retries = Number(img.dataset.imgRetry || 0);
						const src = img.getAttribute('src');
						if (src && retries < 6) {
							img.classList.remove('is-broken');
							img.dataset.imgRetry = String(retries + 1);
							img.removeAttribute('src');
							requestAnimationFrame(() => {
								if (img.isConnected) {
									img.src = src;
								}
							});
						}
					}
					if (!img.classList.contains('is-broken')) {
						lazyImageObserver?.unobserve(img);
					}
				}
			},
			{ root: scroller(), rootMargin: '800px 0px' },
		);
	}
	return lazyImageObserver;
}

/**
 * Fallback primer for native lazy loading: when a card scrolls near the viewport,
 * switch it to eager and retry any transiently failed CDN request. Large album
 * grids (~500 cards) were left blank if the webview's lazy heuristics skipped them.
 */
function primeLazyImages(root) {
	const observer = getLazyImageObserver();
	if (!observer || !root) {
		return;
	}
	root.querySelectorAll('img[loading="lazy"], img.is-broken').forEach((img) => observer.observe(img));
}

// Clear broken state whenever a recycled <img> (e.g. Cover Flow pool) loads a valid cover.
document.addEventListener(
	'load',
	(event) => {
		const img = event.target;
		if (!img || img.tagName !== 'IMG') {
			return;
		}
		img.classList.remove('is-broken');
		delete img.dataset.imgRetry;
		lazyImageObserver?.unobserve(img);
	},
	true,
);

// Graceful automatic retry & clean fallback when Apple CDN transiently drops an image.
document.addEventListener(
	'error',
	(event) => {
		const img = event.target;
		if (!img || img.tagName !== 'IMG' || !img.getAttribute('src')) {
			return;
		}
		const retries = Number(img.dataset.imgRetry || 0);
		if (retries < 4) {
			img.dataset.imgRetry = String(retries + 1);
			const cur = img.getAttribute('src');
			// On first retry, step down trailing 600->300 if applicable; otherwise retry after backoff
			const next =
				retries === 0 && /\/600x600([a-z]*\.[a-z0-9]+)(?=\?|$)/i.test(cur)
					? cur.replace(/\/600x600([a-z]*\.[a-z0-9]+)(?=\?|$)/i, '/300x300$1')
					: cur;
			setTimeout(() => {
				if (img.isConnected && img.getAttribute('src') === cur) {
					img.src = next;
				}
			}, 500 + retries * 900);
			return;
		}
		img.classList.add('is-broken');
	},
	true,
);

/**
 * Derives an album's tracks locally from `library.songs` at 0ms so opening an
 * album detail page or flipping a Cover Flow sleeve never waits on a network
 * round-trip when the songs are already in the library snapshot.
 */
function deriveLocalAlbumTracks(album) {
	if (!album || !library || !Array.isArray(library.songs)) {
		return [];
	}
	const title = (album.title || '').trim();
	const artist = (album.artist || '').trim();
	if (!title) {
		return [];
	}
	const exact = library.songs.filter(
		(s) => (s.album || '').trim() === title && (!artist || (s.artist || '').trim() === artist),
	);
	const list = exact.length ? exact : library.songs.filter((s) => (s.album || '').trim() === title);
	return list.slice().sort((a, b) => (a.trackNumber || 9999) - (b.trackNumber || 9999));
}

// ---------------------------------------------------------------- progress interpolation

function livePosition() {
	if (!state || typeof state.positionMs !== 'number') {
		return 0;
	}
	if (state.paused || state.loading || seeking()) {
		return state.positionMs;
	}
	const drift = performance.now() - stateAt;
	return Math.min(state.durationMs || Infinity, state.positionMs + drift);
}

function syncProgressUi(now = performance.now()) {
	const dt = Math.min(100, Math.max(0, now - lastTickAt));
	lastTickAt = now;
	if (state && state.loading) {
		const totalText = formatMs(state.durationMs || 0);
		el('elapsed').textContent = formatMs(0);
		el('remaining').textContent = totalText;
		if (el('now-elapsed').textContent !== '0:00') {
			el('now-elapsed').textContent = '0:00';
		}
		if (nowVisible) {
			el('now-remaining').textContent = '-' + totalText;
		}
		if (!seeking()) {
			setScrubRatio('seek-wrap', 'seek', 0, true);
			setScrubRatio('now-seek-wrap', 'now-seek', 0, true);
		}
		ensureProgressLoop();
		return;
	}
	if (!state || !state.durationMs) {
		ensureProgressLoop();
		return;
	}
	if (!state.paused && !seeking() && clockDriftMs !== 0 && dt > 0) {
		// Gently absorb medium clock drift at max ±18% speed so motion stays strictly forward
		const step = Math.sign(clockDriftMs) * Math.min(Math.abs(clockDriftMs), dt * 0.18);
		state.positionMs = Math.max(0, state.positionMs + step);
		clockDriftMs -= step;
	}
	const position = livePosition();
	const duration = state.durationMs;
	const ratio = Math.max(0, Math.min(1, position / duration));
	const elapsedSec = Math.floor(Math.max(0, position) / 1000);
	const totalSec = Math.max(0, Math.floor(duration / 1000));
	const remainingSec = Math.max(0, totalSec - elapsedSec);
	const elapsedText = formatMs(elapsedSec * 1000);
	const totalText = formatMs(totalSec * 1000);
	const remainingText = '-' + formatMs(remainingSec * 1000);

	if (el('elapsed').textContent !== elapsedText) {
		el('elapsed').textContent = elapsedText;
	}
	if (el('remaining').textContent !== totalText) {
		el('remaining').textContent = totalText;
	}
	if (!seeking() && Math.abs(ratio - lastBarRatio) >= 0.0005) {
		lastBarRatio = ratio;
		setScrubRatio('seek-wrap', 'seek', ratio);
	}
	if (nowVisible) {
		if (el('now-elapsed').textContent !== elapsedText) {
			el('now-elapsed').textContent = elapsedText;
		}
		if (el('now-remaining').textContent !== remainingText) {
			el('now-remaining').textContent = remainingText;
		}
		if (!seeking() && Math.abs(ratio - lastNowRatio) >= 0.0005) {
			lastNowRatio = ratio;
			setScrubRatio('now-seek-wrap', 'now-seek', ratio);
		}
	}
	// When playback reaches the track boundary, actively request fresh state every
	// 350ms (up to 8 tries) until playback hands over the next track cleanly.
	if (!state.paused && position >= duration - 120 && state.trackId) {
		if (lastEndSyncTrackId !== state.trackId) {
			lastEndSyncTrackId = state.trackId;
			endSyncCount = 0;
			lastEndSyncAt = 0;
		}
		if (endSyncCount < 8 && now - lastEndSyncAt >= 350) {
			lastEndSyncAt = now;
			endSyncCount += 1;
			send({ type: 'syncState' });
		}
	}
	updateLyricsPosition();
	ensureProgressLoop();
}

let progressRaf = 0;

function shouldRunProgressLoop() {
	return !!(
		state &&
		!state.paused &&
		!state.loading &&
		state.durationMs > 0 &&
		document.visibilityState !== 'hidden'
	);
}

function tickProgress(now) {
	progressRaf = 0;
	if (!shouldRunProgressLoop()) {
		return;
	}
	syncProgressUi(now);
}

function ensureProgressLoop() {
	if (shouldRunProgressLoop()) {
		if (!progressRaf) {
			progressRaf = requestAnimationFrame(tickProgress);
		}
	} else if (progressRaf) {
		cancelAnimationFrame(progressRaf);
		progressRaf = 0;
	}
}

document.addEventListener('visibilitychange', () => {
	document.body.classList.toggle('is-page-hidden', document.hidden);
	if (!document.hidden) {
		syncProgressUi();
	} else if (progressRaf) {
		cancelAnimationFrame(progressRaf);
		progressRaf = 0;
	}
});

ensureProgressLoop();

// ---------------------------------------------------------------- navigation & sidebar

function applyNavCollapsed() {
	const app = document.querySelector('.app');
	if (app) {
		app.classList.toggle('nav-collapsed', navCollapsed);
	}
}

function setNavCollapsed(collapsed) {
	navCollapsed = !!collapsed;
	applyNavCollapsed();
	saveUiState();
	// Re-measure Cover Flow after sidebar grid animation finishes
	if (coverFlow) {
		setTimeout(() => {
			if (coverFlow) {
				coverFlow.paint();
			}
		}, 240);
	}
}

el('nav-collapse').addEventListener('click', () => setNavCollapsed(true));
el('nav-expand').addEventListener('click', () => setNavCollapsed(false));
applyNavCollapsed();

scroller().addEventListener(
	'scroll',
	() => {
		if (pendingScrollTop === null) {
			saveUiState(false);
		}
	},
	{ passive: true },
);

function setActiveNav(targetPage, playlistId = null) {
	for (const item of document.querySelectorAll('.nav-list li')) {
		const isPl = item.dataset.playlistId;
		if (playlistId) {
			item.classList.toggle('is-active', isPl === playlistId);
		} else {
			item.classList.toggle('is-active', !isPl && item.getAttribute('data-page') === targetPage);
		}
	}
}

function navigateTo(nextPage) {
	if (detail && detail.kind === 'album' && nextPage === 'albums') {
		pendingReturnFly = captureDetailFlyOrigin(detail);
	} else if (detail && detail.kind === 'artist' && nextPage === 'artists') {
		pendingReturnFly = captureDetailFlyOrigin(detail);
	} else {
		pendingReturnFly = null;
	}
	navStack.length = 0;
	page = nextPage;
	detail = null;
	pendingScrollTop = null;
	scroller().scrollTop = 0;
	setActiveNav(nextPage);
	saveUiState(true);
	render();
	if (nextPage === 'search') {
		requestAnimationFrame(() => {
			const input = el('search-input');
			if (input) {
				input.focus();
				input.select();
			}
		});
	}
}

for (const item of document.querySelectorAll('#nav-top li, #nav li, #nav-pl-head li')) {
	item.addEventListener('click', () => {
		const target = item.getAttribute('data-page');
		if (target) {
			navigateTo(target);
		}
	});
}

function renderSidebarPlaylists() {
	const list = el('nav-playlists');
	if (!list) {
		return;
	}
	list.replaceChildren();
	const playlists = (library && library.playlists) || [];
	for (const pl of playlists) {
		const li = document.createElement('li');
		li.dataset.playlistId = pl.id;
		const thumb = pl.artworkUrl
			? `<img class="nav-pl-thumb" src="${artSize(pl.artworkUrl, 64)}" alt="" loading="lazy">`
			: svgUse('ic-playlists', 'nav-ic');
		li.innerHTML = `${thumb}<span>${escapeHtml(pl.name)}</span>`;
		li.addEventListener('click', () => {
			setActiveNav(null, pl.id);
			openDetail({ kind: 'playlist', id: pl.id, label: pl.name }, 'playlists');
		});
		list.appendChild(li);
	}
}

el('account').addEventListener('click', () => {
	if (auth && auth.authorized) {
		if (page !== 'settings' || detail) {
			navStack.push({
				page,
				detail: detail ? { ...detail } : null,
				detailFrom,
				scrollTop: scroller().scrollTop,
			});
		}
		setActiveNav(null);
		page = 'settings';
		detail = null;
		pendingScrollTop = null;
		scroller().scrollTop = 0;
		saveUiState(true);
		render();
		return;
	}
	startSignIn();
});

el('back').addEventListener('click', closeDetail);
el('refresh').addEventListener('click', () => send({ type: 'refresh' }));
el('gate-signin').addEventListener('click', () => startSignIn());

el('play-all').addEventListener('click', () => {
	if (page === 'songs') {
		send({ type: 'playSongs', label: '全部歌曲', shuffled: shuffleOn });
	}
});
el('shuffle-all').addEventListener('click', () => {
	if (page === 'songs') {
		send({ type: 'playSongs', label: '全部歌曲', shuffled: true });
	}
});

// Album sort selector (title A-Z, artist A-Z, year newest-first)
el('album-sort').addEventListener('change', (event) => {
	albumSort = event.target.value;
	lastCoverFlowPos = 0;
	saveUiState();
	if (page === 'albums' && !detail) {
		render();
	}
});

// Segmented Grid / Cover Flow / Record Shelf / Cassette Tape switcher directly on the Albums header (per-window)
for (const btn of document.querySelectorAll('#album-view-toggle .seg-btn')) {
	btn.addEventListener('click', () => {
		const view = btn.dataset.view;
		if (view !== 'grid' && view !== 'coverflow' && view !== 'shelf' && view !== 'tape') {
			return;
		}
		albumViewOverride = view;
		saveUiState(true);
		if (page === 'albums' && !detail) {
			render();
		}
	});
}

// ---------------------------------------------------------------- player bar & controls

function optimisticToggle() {
	if (state && state.trackId) {
		state.positionMs = livePosition();
		stateAt = performance.now();
		state.paused = !state.paused;
		updateBar();
		markPlayingRow();
	}
	send({ type: 'toggle' });
}

function commitSeek(positionMs) {
	const clamped = Math.max(0, Math.round(positionMs));
	if (state && state.trackId) {
		state.positionMs = clamped;
		stateAt = performance.now();
		clockDriftMs = 0;
		seekLockUntil = performance.now() + 1800;
		if (state.durationMs) {
			const ratio = Math.max(0, Math.min(1, clamped / state.durationMs));
			lastBarRatio = ratio;
			lastNowRatio = ratio;
			setScrubRatio('seek-wrap', 'seek', ratio, true);
			setScrubRatio('now-seek-wrap', 'now-seek', ratio, true);
		}
		updateLyricsPosition();
	}
	send({ type: 'seek', positionMs: clamped });
}

function optimisticSkip(delta) {
	if (delta === -1 && state && state.trackId && livePosition() > 3500) {
		// Apple Music behavior: Previous past 3.5s restarts the current track from 0:00.
		state.positionMs = 0;
		stateAt = performance.now();
		clockDriftMs = 0;
		seekLockUntil = stateAt + 1800;
		lastBarRatio = 0;
		lastNowRatio = 0;
		setScrubRatio('seek-wrap', 'seek', 0, true);
		setScrubRatio('now-seek-wrap', 'now-seek', 0, true);
		el('elapsed').textContent = formatMs(0);
		el('now-elapsed').textContent = formatMs(0);
		if (state.durationMs) {
			el('remaining').textContent = formatMs(state.durationMs);
			el('now-remaining').textContent = '-' + formatMs(state.durationMs);
		}
		updateLyricsPosition();
		send({ type: 'previous' });
		return;
	}
	if (queue.length && queueIndex >= 0) {
		let nextIdx = queueIndex + delta;
		if (nextIdx >= queue.length) {
			nextIdx = repeatMode === 'all' ? 0 : queue.length - 1;
		} else if (nextIdx < 0) {
			nextIdx = repeatMode === 'all' ? queue.length - 1 : 0;
		}
		const track = queue[nextIdx];
		if (track) {
			queueIndex = nextIdx;
			seekLockUntil = 0;
			lastEndSyncTrackId = null;
			lastEndSyncAt = 0;
			endSyncCount = 0;
			clockDriftMs = 0;
			lastBarRatio = -1;
			lastNowRatio = -1;
			state = {
				...(state || {}),
				trackId: track.id,
				title: track.title,
				artist: track.artist,
				album: track.album,
				artworkUrl: track.artworkUrl,
				positionMs: 0,
				durationMs: track.durationMs,
				paused: false,
				index: nextIdx,
				queueLength: queue.length,
				loading: settings?.backendId === 'windows-app',
			};
			stateAt = performance.now();
			updateBar();
			syncProgressUi();
			markPlayingRow();
			if (sideMode === 'queue') {
				renderSideQueue();
			}
		}
	}
	send({ type: delta > 0 ? 'next' : 'previous' });
}

el('toggle').addEventListener('click', optimisticToggle);
el('next').addEventListener('click', () => optimisticSkip(1));
el('prev').addEventListener('click', () => optimisticSkip(-1));

function toggleShuffleMode() {
	shuffleOn = !shuffleOn;
	updateBar();
	send({ type: 'shuffle', enabled: shuffleOn });
}

el('shuffle').addEventListener('click', toggleShuffleMode);

el('repeat').addEventListener('click', () => {
	repeatMode = repeatMode === 'off' ? 'all' : repeatMode === 'all' ? 'one' : 'off';
	send({ type: 'repeat', mode: repeatMode });
	updateBar();
});

function primaryArtistFallback(raw) {
	const s = (raw || '').trim();
	if (!s) {
		return '';
	}
	const clean = s
		.replace(/\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring|with)\s+[^\)\]]*[\)\]]/gi, '')
		.replace(/\s+(?:feat\.?|ft\.?|featuring|with)\s+.+$/i, '')
		.trim();
	const match = clean.match(/^(.*?)(?:\s*(?:&(?!\s+The\b)|,(?!\s+The\b)|×|、|\s+[xX]\s+)\s*)/);
	return match && match[1] && match[1].trim() ? match[1].trim() : clean;
}

function jumpToArtist(artistName) {
	const raw = (artistName || '').trim();
	if (!raw || !library) {
		return false;
	}
	const artists = library.artists || [];
	let target = artists.find((a) => a.name === raw)?.name;
	if (!target) {
		const fromSong = (library.songs || []).find((s) => (s.artist || '').trim() === raw)?.primaryArtist;
		if (fromSong && artists.some((a) => a.name === fromSong)) {
			target = fromSong;
		}
	}
	if (!target) {
		const fromAlbum = (library.albums || []).find((a) => (a.artist || '').trim() === raw)?.primaryArtist;
		if (fromAlbum && artists.some((a) => a.name === fromAlbum)) {
			target = fromAlbum;
		}
	}
	if (!target) {
		const fallback = primaryArtistFallback(raw);
		target = artists.find((a) => a.name.toLowerCase() === fallback.toLowerCase())?.name;
	}
	if (!target) {
		return false;
	}
	if (nowVisible) {
		nowVisible = false;
		applyNowVisibility();
	}
	openDetail({ kind: 'artist', name: target, label: target }, detail ? detailFrom : page);
	return true;
}

function jumpToAlbum(albumTitle, artistName) {
	const title = (albumTitle || '').trim();
	const artist = (artistName || '').trim();
	if (!title || !library) {
		return false;
	}
	const match =
		(library.albums || []).find((a) => a.title === title && (!artist || (a.artist || '').trim() === artist)) ||
		(library.albums || []).find((a) => a.title === title);
	if (!match) {
		return false;
	}
	if (nowVisible) {
		nowVisible = false;
		applyNowVisibility();
	}
	openDetail({ kind: 'album', id: match.id, label: match.title }, detail ? detailFrom : page);
	return true;
}

function renderArtistAlbumLinks(container, artist, album) {
	container.replaceChildren();
	const artistTrim = (artist || '').trim();
	const albumTrim = (album || '').trim();
	if (artistTrim) {
		const span = document.createElement('span');
		span.className = 'meta-link';
		span.textContent = artistTrim;
		span.title = `前往艺人：${artistTrim}`;
		span.addEventListener('click', (event) => {
			event.stopPropagation();
			jumpToArtist(artistTrim);
		});
		container.appendChild(span);
	}
	if (artistTrim && albumTrim) {
		container.appendChild(document.createTextNode(' — '));
	}
	if (albumTrim) {
		const span = document.createElement('span');
		span.className = 'meta-link';
		span.textContent = albumTrim;
		span.title = `前往专辑：${albumTrim}`;
		span.addEventListener('click', (event) => {
			event.stopPropagation();
			jumpToAlbum(albumTrim, artistTrim);
		});
		container.appendChild(span);
	}
}

function gotoPlayingAlbum() {
	if (!state || !jumpToAlbum(state.album, state.artist)) {
		openNow();
	}
}

el('bar-more').addEventListener('click', (event) => {
	event.stopPropagation();
	gotoPlayingAlbum();
});

el('now-goto-album').addEventListener('click', () => gotoPlayingAlbum());

const seekDragging = { bar: false, page: false };
const seeking = () => seekDragging.bar || seekDragging.page;

function bindScrubber(inputId, wrapId, key) {
	const input = el(inputId);
	const wrap = el(wrapId);
	const setDragClass = (on) => wrap && wrap.classList.toggle('is-dragging', on);
	input.addEventListener('pointerdown', () => {
		seekDragging[key] = true;
		setDragClass(true);
	});
	const endDrag = () => {
		setDragClass(false);
		seekDragging[key] = false;
		seekPreviewMs = null;
	};
	input.addEventListener('pointerup', endDrag);
	input.addEventListener('pointercancel', endDrag);
	input.addEventListener('input', (event) => {
		seekDragging[key] = true;
		setDragClass(true);
		const ratio = Math.max(0, Math.min(1, Number(event.target.value) / 1000));
		lastBarRatio = ratio;
		lastNowRatio = ratio;
		setScrubRatio('seek-wrap', 'seek', ratio, key !== 'bar');
		setScrubRatio('now-seek-wrap', 'now-seek', ratio, key !== 'page');
		if (state && state.durationMs) {
			const pos = ratio * state.durationMs;
			seekPreviewMs = pos;
			const eText = formatMs(pos);
			const tText = formatMs(state.durationMs);
			const rText = '-' + formatMs(Math.max(0, state.durationMs - pos));
			el('elapsed').textContent = eText;
			el('remaining').textContent = tText;
			el('now-elapsed').textContent = eText;
			el('now-remaining').textContent = rText;
			updateLyricsPosition(true, pos);
		}
	});
	input.addEventListener('change', (event) => {
		const ratio = Math.max(0, Math.min(1, Number(event.target.value) / 1000));
		setScrubRatio('seek-wrap', 'seek', ratio, true);
		setScrubRatio('now-seek-wrap', 'now-seek', ratio, true);
		if (state && state.durationMs) {
			commitSeek(ratio * state.durationMs);
		}
		endDrag();
	});
}

bindScrubber('seek', 'seek-wrap', 'bar');
bindScrubber('now-seek', 'now-seek-wrap', 'page');

function openNow() {
	if (!state || !state.trackId) {
		return;
	}
	nowVisible = true;
	applyNowVisibility();
}

el('bar-art-btn').addEventListener('click', openNow);
el('bar-meta').addEventListener('click', openNow);

el('now-close').addEventListener('click', () => {
	nowVisible = false;
	applyNowVisibility();
});

el('now-lyrics-toggle').addEventListener('click', () => {
	nowLyricsShown = !nowLyricsShown;
	el('now-grid').classList.toggle('lyrics-hidden', !nowLyricsShown);
	el('now-lyrics-toggle').classList.toggle('is-on', nowLyricsShown);
	saveUiState(true);
});

for (const btn of document.querySelectorAll('#now-style-toggle .now-style-btn')) {
	btn.addEventListener('click', () => {
		const style = btn.dataset.style;
		if (style !== 'cover' && style !== 'cd' && style !== 'tape') {
			return;
		}
		nowStyleOverride = style;
		applyNowStyle();
		saveUiState(true);
		send({ type: 'setNowPlayingStyle', value: style });
	});
}

el('now-toggle').addEventListener('click', optimisticToggle);
el('now-next').addEventListener('click', () => optimisticSkip(1));
el('now-prev').addEventListener('click', () => optimisticSkip(-1));
el('now-shuffle').addEventListener('click', toggleShuffleMode);
el('now-repeat').addEventListener('click', () => {
	repeatMode = repeatMode === 'off' ? 'all' : repeatMode === 'all' ? 'one' : 'off';
	send({ type: 'repeat', mode: repeatMode });
	updateBar();
});

// ---------------------------------------------------------------- inline capsule volume control

const VOLUME_CONTROLS = ['volume-pop-slider', 'now-volume'];
let lastVolumeSentAt = 0;
let lastNonZeroVolume = 80;

function syncVolumeUi(val100, skipId = null) {
	const numeric = Number(val100);
	const clamped = Math.max(0, Math.min(100, Math.round(Number.isFinite(numeric) ? numeric : 0)));
	if (clamped > 0) {
		lastNonZeroVolume = clamped;
	}
	for (const id of VOLUME_CONTROLS) {
		const control = el(id);
		if (!control) {
			continue;
		}
		if (id !== skipId && control !== document.activeElement) {
			control.value = String(clamped);
		}
		setRangePct(control);
	}
	const iconId = volumeIconId(clamped);
	setBtnIcon('volume-button', iconId);
	setBtnIcon('volume-pop-btn', iconId);
	const nowVolIcons = document.querySelectorAll('#now .now-vol-ic');
	if (nowVolIcons[0]) {
		setBtnIcon(nowVolIcons[0], clamped <= 0 ? 'ic-vol-mute' : 'ic-vol-low');
	}
	if (nowVolIcons[1]) {
		setBtnIcon(nowVolIcons[1], 'ic-vol-high');
	}
}

function sendVolume(val100, immediate = false) {
	const now = performance.now();
	const normalized = Math.max(0, Math.min(1, Number(val100) / 100));
	volumeLockUntil = now + 1200;
	if (state) {
		state.volume = normalized;
	}
	if (!immediate && now - lastVolumeSentAt < 50) {
		return;
	}
	lastVolumeSentAt = now;
	send({ type: 'volume', volume: normalized });
}

for (const id of VOLUME_CONTROLS) {
	const control = el(id);
	control.addEventListener('input', (event) => {
		const val = Number(event.target.value);
		syncVolumeUi(val, id);
		sendVolume(val, false);
	});
	control.addEventListener('change', (event) => {
		const val = Number(event.target.value);
		syncVolumeUi(val, null);
		sendVolume(val, true);
	});
}

function toggleVolumePop(force) {
	const pop = el('volume-pop');
	const open = force === undefined ? pop.hidden : !!force;
	pop.hidden = !open;
	el('volume-button').classList.toggle('is-on', open);
	if (open) {
		setRangePct(el('volume-pop-slider'));
	}
}

el('volume-button').addEventListener('click', (event) => {
	event.stopPropagation();
	toggleVolumePop();
});

el('volume-pop-btn').addEventListener('click', (event) => {
	event.stopPropagation();
	toggleVolumePop(false);
});

el('volume-pop-btn').addEventListener('dblclick', (event) => {
	event.stopPropagation();
	const current = Number(el('volume-pop-slider').value);
	const next = current > 0 ? 0 : lastNonZeroVolume;
	syncVolumeUi(next);
	sendVolume(next, true);
});

// Wheel over volume capsule nudges volume smoothly
el('volume-pop').addEventListener(
	'wheel',
	(event) => {
		event.preventDefault();
		const cur = Number(el('volume-pop-slider').value);
		const delta = event.deltaY < 0 ? 5 : -5;
		const next = Math.max(0, Math.min(100, cur + delta));
		syncVolumeUi(next);
		sendVolume(next, true);
	},
	{ passive: false },
);

document.addEventListener('click', (event) => {
	if (!el('volume-pop').hidden && !event.target.closest('#volume-pop') && !event.target.closest('#volume-button')) {
		toggleVolumePop(false);
	}
});

// Global keyboard shortcuts (Cmd/Ctrl+K Search, Space play/pause, Escape close layers)
document.addEventListener('keydown', (event) => {
	const activeEl = document.activeElement;
	const activeTag = activeEl ? activeEl.tagName : '';
	const inInput =
		!!activeEl &&
		(activeTag === 'INPUT' ||
			activeTag === 'TEXTAREA' ||
			activeTag === 'SELECT' ||
			activeTag === 'BUTTON' ||
			activeEl.isContentEditable);

	if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
		event.preventDefault();
		if (nowVisible) {
			nowVisible = false;
			applyNowVisibility();
		}
		navigateTo('search');
		return;
	}

	if (!inInput && event.key === '/' && !nowVisible) {
		event.preventDefault();
		navigateTo('search');
		return;
	}

	if (
		!inInput &&
		(event.key === ' ' || event.code === 'Space') &&
		!event.metaKey &&
		!event.ctrlKey &&
		!event.altKey &&
		!event.shiftKey
	) {
		event.preventDefault();
		if (!event.repeat) {
			optimisticToggle();
		}
		return;
	}

	if (event.key === 'Escape') {
		if (nowVisible) {
			nowVisible = false;
			applyNowVisibility();
			event.preventDefault();
			return;
		}
		if (!el('volume-pop').hidden) {
			toggleVolumePop(false);
			event.preventDefault();
			return;
		}
		if (coverFlow && coverFlow.flippedIndex !== null) {
			coverFlow.unflip();
			event.preventDefault();
			return;
		}
		if (sideMode !== null) {
			closeSide();
			event.preventDefault();
		}
	}
});

// ---------------------------------------------------------------- iPod Classic Cover Flow

/**
 * Authentic iPod Classic Cover Flow:
 * - Centered album faces forward and pops toward the viewer on Z.
 * - Left & right neighbours turn sharply (~70deg) and pack tightly like vinyl sleeves
 *   in a record crate with directional edge shading and glossy floor reflections.
 * - Critically-damped spring + momentum physics at 60fps.
 * - Click centered album (or press Enter) to flip 180deg in 3D and reveal the
 *   iPod Classic translucent tracklist card on the back, playable in place.
 * - Metallic capsule scrubber bar with A-Z Letter HUD on rapid scrub.
 */
// ---------------------------------------------------------------- GPU Cover Pre-Decoder & Zero-Blur Ambient Canvas

/**
 * Keeps an LRU pool of off-main-thread pre-decoded Image objects so scrolling
 * Cover Flow / Shelf / Tape never stalls waiting on synchronous JPEG decode.
 */
const predecodeCache = new Map();
const PREDECODE_MAX = 72;

function predecodeCover(url) {
	if (!url) {
		return;
	}
	if (predecodeCache.has(url)) {
		const existing = predecodeCache.get(url);
		predecodeCache.delete(url);
		predecodeCache.set(url, existing);
		return;
	}
	const img = new Image();
	img.decoding = 'async';
	img.src = url;
	if (typeof img.decode === 'function') {
		img.decode().catch(() => {});
	}
	predecodeCache.set(url, img);
	if (predecodeCache.size > PREDECODE_MAX) {
		const oldestKey = predecodeCache.keys().next().value;
		predecodeCache.delete(oldestKey);
	}
}

/**
 * Renders a pre-blurred 64x64 ambient backdrop onto a tiny `<canvas>` ONCE per
 * cover change (<0.4ms) and lets the GPU stretch it via hardware bilinear scaling
 * with zero live full-screen CSS `filter: blur(...)` cost during animations.
 */
const ambientBitmapCache = new Map();
const AMBIENT_CACHE_MAX = 24;

function paintAmbientCanvas(container, canvas, url, brightness = 0.56, saturate = 1.65) {
	if (!container || !canvas) {
		return;
	}
	const key = `${url}|${brightness}|${saturate}`;
	container.dataset.ambientKey = key;
	if (!url) {
		const ctx = canvas.getContext('2d');
		if (ctx) {
			ctx.clearRect(0, 0, canvas.width, canvas.height);
		}
		container.style.opacity = '0';
		return;
	}
	const drawSource = (source) => {
		if (container.dataset.ambientKey !== key) {
			return;
		}
		const ctx = canvas.getContext('2d');
		if (!ctx) {
			return;
		}
		ctx.save();
		ctx.clearRect(0, 0, canvas.width, canvas.height);
		ctx.filter = `blur(7px) saturate(${saturate}) brightness(${brightness})`;
		ctx.drawImage(source, -10, -10, canvas.width + 20, canvas.height + 20);
		ctx.restore();
		container.classList.add('has-canvas');
		container.style.opacity = '';
	};

	const cached = ambientBitmapCache.get(url);
	if (cached) {
		ambientBitmapCache.delete(url);
		ambientBitmapCache.set(url, cached);
		drawSource(cached);
		return;
	}

	const img = new Image();
	img.crossOrigin = 'anonymous';
	img.decoding = 'async';
	img.onload = () => {
		if (ambientBitmapCache.size >= AMBIENT_CACHE_MAX) {
			ambientBitmapCache.delete(ambientBitmapCache.keys().next().value);
		}
		ambientBitmapCache.set(url, img);
		drawSource(img);
	};
	img.onerror = () => {
		if (container.dataset.ambientKey !== key) {
			return;
		}
		container.classList.remove('has-canvas');
		container.style.backgroundImage = `url("${url}")`;
		container.style.opacity = '';
	};
	img.src = url;
}

function isLightTheme() {
	return document.body.classList.contains('vscode-light');
}

// Re-tint ambient canvases if VS Code switches between dark and light theme live.
new MutationObserver(() => {
	const light = isLightTheme();
	if (coverFlow && coverFlow._lastAmbientSrc && coverFlow.ambientEl && coverFlow.ambientCanvas) {
		paintAmbientCanvas(
			coverFlow.ambientEl,
			coverFlow.ambientCanvas,
			coverFlow._lastAmbientSrc,
			light ? 1.18 : 0.52,
			light ? 1.38 : 1.58,
		);
	}
	const bgEl = el('now-bg-img');
	if (bgEl && bgEl._ambientCanvas && lastNowArtworkUrl) {
		paintAmbientCanvas(
			bgEl,
			bgEl._ambientCanvas,
			artSize(lastNowArtworkUrl, 300),
			light ? 1.18 : 0.58,
			light ? 1.45 : 1.65,
		);
	}
}).observe(document.body, { attributes: true, attributeFilter: ['class'] });

const CF_POOL = 15; // odd pool: center + 7 covers on each side (30% fewer 3D GPU layers)
const CF_HALF = (CF_POOL - 1) / 2;

function smoothstep(edge0, edge1, x) {
	const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
	return t * t * (3 - 2 * t);
}

/**
 * Computes continuous iPod Classic 3D placement for offset `k = index - pos`.
 * Geometry scales proportionally with cover `size` so narrow and wide VS Code
 * panels keep the exact same iconic proportions.
 */
function cfTransform(k, size, mode = 'coverflow', turnedOffset = 0) {
	const abs = Math.abs(k);
	const sign = k < 0 ? -1 : 1;
	const pivot = smoothstep(0, 1, abs);

	if (mode === 'tape') {
		// Upright cassette tapes: centered cassette rests flat facing forward (0deg),
		// and smoothly rotates into a consistent single-direction tilted row as |k| grows.
		// Opening the centered case (turnedOffset === 2 / -2) spreads neighbors clear of the 3D lid.
		const isOpeningCenter = abs < 0.4 && turnedOffset === 2;
		const baseOffset = size * 0.72;
		const stackStep = size * 0.44;
		const tapePivot = smoothstep(0, 0.94, abs);
		let x;
		if (abs <= 1) {
			x = sign * (tapePivot * baseOffset);
		} else {
			x = sign * (baseOffset + (abs - 1) * stackStep);
		}
		if (turnedOffset === -2 && abs >= 0.4) {
			x += k < 0 ? -size * 0.72 : size * 0.36;
		}
		const sideRy = 90 - Math.max(-4, Math.min(4, k * 1.0));
		const ry = isOpeningCenter ? 0 : tapePivot * sideRy;
		const z = (isOpeningCenter ? 84 : (1 - tapePivot) * 76) - tapePivot * 36 - Math.max(0, abs - 1) * 8;
		const scale = (1 - tapePivot) * 1.06 + tapePivot * (1 - Math.min(0.14, 0.06 + Math.max(0, abs - 1) * 0.012));
		const shade = tapePivot * 0.18 + Math.min(0.48, Math.max(0, abs - 1) * 0.08);
		// Keep opacity = 1 on 3D tape boxes so Chromium never flattens preserve-3d into 2D!
		const opacity = abs < CF_HALF ? 1 : 0;
		return { x, z, ry, scale, shade, opacity };
	}

	// Center cover pops forward; side covers pivot cleanly with comfortable breathing room
	const baseOffset = size * 0.9;
	const stackStep = size * 0.34;

	let x;
	if (abs <= 1) {
		x = sign * (pivot * baseOffset);
	} else {
		x = sign * (baseOffset + (abs - 1) * stackStep);
	}

	const ry = -sign * (pivot * 64 + Math.min(6, Math.max(0, abs - 1) * 0.8));
	const z = (1 - pivot) * 95 - pivot * 95 - Math.max(0, abs - 1) * 20;
	const scale = 1 - pivot * 0.13 - Math.min(0.14, Math.max(0, abs - 1) * 0.015);
	const shade = pivot * 0.3 + Math.min(0.44, Math.max(0, abs - 1) * 0.06);

	// Keep opacity = 1 on 3D shelf boxes so Chromium never flattens preserve-3d; flat Cover Flow fades smoothly.
	const fadeStart = CF_HALF - 1.5;
	const opacity =
		mode === 'shelf'
			? abs < CF_HALF
				? 1
				: 0
			: abs <= fadeStart
				? 1
				: Math.max(0, 1 - (abs - fadeStart) / 1.5);

	return { x, z, ry, scale, shade, opacity };
}

class CoverFlow {
	constructor(albums, initialPos = 0, mode = 'coverflow') {
		this.albums = albums;
		this.mode = mode === 'shelf' || mode === 'tape' ? mode : 'coverflow';
		const max = Math.max(0, albums.length - 1);
		this.pos = Math.max(0, Math.min(max, initialPos));
		this.target = this.pos;
		this.vel = 0;
		this.pool = [];
		this.raf = 0;
		this.dragRaf = 0;
		this.lastTs = 0;
		this.dragging = false;
		this.dragDist = 0;
		this.dragSamples = [];
		this.wheelTimer = 0;
		this.hudTimer = 0;
		this.flippedIndex = null;
		this.turnedIndex = null;
		this.openingIndex = null;
		this.coverSize = 230;
		this.resizeObs = null;
	}

	mount() {
		const wrap = document.createElement('div');
		wrap.className = this.mode === 'shelf' ? 'cf-wrap is-shelf' : this.mode === 'tape' ? 'cf-wrap is-tape' : 'cf-wrap';
		this.wrap = wrap;
		const ambient = document.createElement('div');
		ambient.className = 'cf-ambient';
		ambient.setAttribute('aria-hidden', 'true');
		const ambientCanvas = document.createElement('canvas');
		ambientCanvas.className = 'cf-ambient-canvas';
		ambientCanvas.width = 64;
		ambientCanvas.height = 64;
		ambient.appendChild(ambientCanvas);
		wrap.appendChild(ambient);
		this.ambientEl = ambient;
		this.ambientCanvas = ambientCanvas;
		this._lastAmbientSrc = '';
		this._lastCentre = -1;

		const stage = document.createElement('div');
		stage.className = 'cf-stage';
		stage.tabIndex = 0;
		this.stage = stage;

		const ledge = null;

		const track = document.createElement('div');
		track.className = 'cf-track';
		stage.appendChild(track);
		this.track = track;

		// Edge prev/next buttons
		const prevBtn = document.createElement('button');
		prevBtn.type = 'button';
		prevBtn.className = 'cf-nav-btn prev';
		prevBtn.title = '上一张专辑 (←)';
		prevBtn.innerHTML = svgUse('ic-back');
		prevBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			this.step(-1);
		});

		const nextBtn = document.createElement('button');
		nextBtn.type = 'button';
		nextBtn.className = 'cf-nav-btn next';
		nextBtn.title = '下一张专辑 (→)';
		nextBtn.innerHTML = svgUse('ic-back');
		nextBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			this.step(1);
		});

		// Floating A-Z Letter HUD
		const hud = document.createElement('div');
		hud.className = 'cf-hud';
		this.hud = hud;

		stage.appendChild(prevBtn);
		stage.appendChild(nextBtn);
		stage.appendChild(hud);
		wrap.appendChild(stage);

		const spineHtml = (side) => `
			<div class="cf-spine cf-spine-${side}" aria-hidden="true">
				<div class="cf-spine-bg"><img class="cf-spine-img" alt="" draggable="false" decoding="async"></div>
				<span class="cf-spine-year"></span>
				<span class="cf-spine-title"><span class="cf-spine-t"></span><span class="cf-spine-artist"></span></span>
				<span class="cf-spine-dot"></span>
			</div>`;

		// Build recycled pool of 3D flippable sleeve cards + physical spines + reflections
		for (let i = 0; i < CF_POOL; i += 1) {
			const node = document.createElement('div');
			node.className = 'cf-item';
			node.innerHTML = `
				<div class="cf-flipper">
					<div class="cf-case-inside" aria-hidden="true">
						<div class="cf-case-pins"><span></span><span></span></div>
						<div class="cf-inner-tape-slot"></div>
					</div>
					<div class="cf-face cf-front">
						<img class="cf-art" alt="" draggable="false" decoding="async">
						<div class="cf-shade"></div>
						<button class="cf-info-badge" type="button" title="翻转查看曲目列表">
							${svgUse('ic-info')}
						</button>
						<div class="cf-lid-part cf-lid-inner" aria-hidden="true"></div>
						<div class="cf-lid-part cf-lid-edge-right" aria-hidden="true"></div>
						<div class="cf-lid-part cf-lid-edge-top" aria-hidden="true"></div>
						<div class="cf-lid-part cf-lid-edge-bottom" aria-hidden="true"></div>
					</div>
					<div class="cf-face cf-back">
						<div class="cf-back-head">
							<div class="cf-back-titles">
								<div class="cf-back-title"></div>
								<div class="cf-back-artist"></div>
							</div>
							<div class="cf-back-actions">
								<button class="cf-back-btn" data-act="play" type="button" title="播放专辑">${svgUse('ic-play')}</button>
								<button class="cf-back-btn" data-act="shuffle" type="button" title="随机播放">${svgUse('ic-shuffle')}</button>
								<button class="cf-back-btn" data-act="flip" type="button" title="翻回封面">${svgUse('ic-close')}</button>
							</div>
						</div>
						<div class="cf-back-list"></div>
						<div class="cf-back-foot">
							<span class="cf-back-count"></span>
							<button class="cf-back-link" data-act="open" type="button">打开专辑详情 ›</button>
						</div>
					</div>
					${spineHtml('left')}
					${spineHtml('right')}
					<div class="cf-edge-top" aria-hidden="true"></div>
					<div class="cf-edge-bottom" aria-hidden="true"></div>
				</div>
				<div class="cf-tape-pull" aria-hidden="true"></div>
				<div class="cf-shelf-shadow" aria-hidden="true"></div>
				<div class="cf-reflect" aria-hidden="true">
					<img class="cf-reflect-img" alt="" draggable="false" decoding="async">
				</div>`;

			node.addEventListener('click', (event) => {
				if (this.dragDist > 8) {
					return;
				}
				this.handleItemTap(node, event);
			});

			node.querySelector('.cf-info-badge').addEventListener('click', (event) => {
				event.stopPropagation();
				const index = Number(node.dataset.index);
				if (Number.isFinite(index)) {
					this.toggleFlip(index);
				}
			});

			this.pool.push(node);
			track.appendChild(node);
		}

		// Footer metadata + metallic scrubber bar
		const footer = document.createElement('div');
		footer.className = 'cf-footer';
		footer.innerHTML = `
			<div class="cf-title" title="点击进入专辑页"></div>
			<div class="cf-artist"></div>
			<div class="cf-scrubber-wrap">
				<input class="cf-scrubber" type="range" min="0" max="${Math.max(0, this.albums.length - 1)}" step="1" value="${Math.round(this.pos)}" aria-label="专辑滑块">
			</div>`;
		wrap.appendChild(footer);
		this.titleEl = footer.querySelector('.cf-title');
		this.artistEl = footer.querySelector('.cf-artist');
		this.scrubber = footer.querySelector('.cf-scrubber');

		this.titleEl.addEventListener('click', () => {
			const idx = Math.round(this.pos);
			this.openAlbumAt(idx, this.nodeForIndex(idx));
		});
		this.artistEl.classList.add('meta-link');
		this.artistEl.title = '点击进入艺人页';
		this.artistEl.addEventListener('click', () => {
			const album = this.albums[Math.round(this.pos)];
			if (album && (album.primaryArtist || album.artist)) {
				jumpToArtist(album.primaryArtist || album.artist);
			}
		});

		this.scrubber.addEventListener('input', (event) => {
			this.unflip();
			this.openingIndex = null;
			const idx = Number(event.target.value);
			this.target = idx;
			this.startLoop();
			this.flashHudFor(idx);
		});

		this.bindInput(stage);

		// Measure actual cover size dynamically on resize
		this.measureSize();
		if (typeof ResizeObserver !== 'undefined') {
			this.resizeObs = new ResizeObserver(() => {
				this.measureSize();
				this.paint();
			});
			this.resizeObs.observe(stage);
		}

		this.paint();
		return wrap;
	}

	measureSize() {
		if (!this.stage) {
			return;
		}
		const w = this.stage.clientWidth || 900;
		const h = this.stage.clientHeight || 440;
		const size = Math.round(Math.max(165, Math.min(270, w * 0.24, h * 0.52)));
		this.coverSize = size;
		this.stage.style.setProperty('--cf-size', `${size}px`);
	}

	bindInput(stage) {
		stage.addEventListener(
			'wheel',
			(event) => {
				if (event.target.closest('.cf-back-list')) {
					return; // allow scrolling inside the flipped tracklist!
				}
				const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
				if (!delta) {
					return;
				}
				event.preventDefault();
				this.unflip();
				this.openingIndex = null;
				const max = Math.max(0, this.albums.length - 1);
				this.target = Math.max(0, Math.min(max, this.target + delta / 170));
				this.startLoop();
				clearTimeout(this.wheelTimer);
				this.wheelTimer = setTimeout(() => {
					this.target = Math.max(0, Math.min(max, Math.round(this.target)));
					this.startLoop();
				}, 75);
			},
			{ passive: false },
		);

		stage.addEventListener('pointerdown', (event) => {
			if (event.target.closest('.cf-back') || event.target.closest('.cf-nav-btn') || event.target.closest('.cf-info-badge')) {
				return;
			}
			this.dragging = true;
			this.captured = false;
			this.pointerId = event.pointerId;
			this.dragDist = 0;
			this.startX = event.clientX;
			this.startPos = this.pos;
			this.vel = 0;
			this.dragSamples = [{ t: performance.now(), x: event.clientX }];
		});

		stage.addEventListener('pointermove', (event) => {
			if (!this.dragging) {
				return;
			}
			const dx = event.clientX - this.startX;
			this.dragDist = Math.max(this.dragDist, Math.abs(dx));
			// Only capture pointer once real dragging begins; capturing on
			// pointerdown retargets click events away from .cf-item!
			if (this.dragDist > 8 && !this.captured) {
				this.captured = true;
				stage.setPointerCapture(this.pointerId);
				stage.classList.add('is-dragging');
				this.wrap?.classList.add('is-moving');
				document.body.classList.add('is-cf-moving');
				this.openingIndex = null;
				if (this.flippedIndex !== null) {
					this.unflip();
				}
			}
			if (!this.captured) {
				return;
			}
			const max = Math.max(0, this.albums.length - 1);
			const next = Math.max(0, Math.min(max, this.startPos - dx / Math.max(95, this.coverSize * 0.5)));
			this.pos = next;
			this.target = next;

			const now = performance.now();
			this.dragSamples.push({ t: now, x: event.clientX });
			while (this.dragSamples.length > 5 && now - this.dragSamples[0].t > 120) {
				this.dragSamples.shift();
			}
			// Coalesce high-frequency macOS trackpad/pointer events to 1 paint per VSync frame.
			if (!this.dragRaf) {
				this.dragRaf = requestAnimationFrame(() => {
					this.dragRaf = 0;
					this.paint();
				});
			}
		});

		const endDrag = (event) => {
			if (!this.dragging) {
				return;
			}
			if (this.dragRaf) {
				cancelAnimationFrame(this.dragRaf);
				this.dragRaf = 0;
			}
			const wasDrag = this.captured;
			this.dragging = false;
			this.captured = false;
			stage.classList.remove('is-dragging');
			if (stage.hasPointerCapture(event.pointerId)) {
				stage.releasePointerCapture(event.pointerId);
			}
			if (!wasDrag) {
				// Fallback hit-test on pointerup so 3D spine edge clicks in Chromium
				// always turn/open even when pointerdown/up cross a 3D face boundary.
				if (this.dragDist <= 8 && event.type === 'pointerup') {
					let targetNode = event.target && event.target.closest ? event.target.closest('.cf-item') : null;
					if (!targetNode && this.mode === 'tape') {
						const centerNode = this.nodeForIndex(Math.round(this.pos));
						if (centerNode) {
							const r = centerNode.getBoundingClientRect();
							if (
								event.clientX >= r.left - 18 &&
								event.clientX <= r.right + 18 &&
								event.clientY >= r.top &&
								event.clientY <= r.bottom
							) {
								targetNode = centerNode;
							}
						}
					}
					if (targetNode) {
						this.handleItemTap(targetNode, event);
					}
				}
				return;
			}
			// Compute flick momentum from recent pointer samples
			let velocityCoversPerSec = 0;
			if (this.dragSamples.length >= 2) {
				const first = this.dragSamples[0];
				const last = this.dragSamples[this.dragSamples.length - 1];
				const dt = (last.t - first.t) / 1000;
				if (dt > 0.008) {
					const pxPerSec = (last.x - first.x) / dt;
					velocityCoversPerSec = -pxPerSec / Math.max(95, this.coverSize * 0.5);
				}
			}
			const max = Math.max(0, this.albums.length - 1);
			const projected = this.pos + velocityCoversPerSec * 0.24;
			this.target = Math.max(0, Math.min(max, Math.round(projected)));
			if (Math.abs(velocityCoversPerSec) > 8) {
				this.flashHudFor(this.target);
			}
			this.startLoop();
		};
		stage.addEventListener('pointerup', endDrag);
		stage.addEventListener('pointercancel', endDrag);

		stage.addEventListener('keydown', (event) => {
			if (event.key === 'ArrowLeft') {
				this.step(-1);
				event.preventDefault();
			} else if (event.key === 'ArrowRight') {
				this.step(1);
				event.preventDefault();
			} else if (event.key === 'Enter') {
				const idx = Math.round(this.pos);
				this.openAlbumAt(idx, this.nodeForIndex(idx));
				event.preventDefault();
			} else if (event.key === ' ') {
				this.toggleFlip(Math.round(this.pos));
				event.preventDefault();
			} else if (event.key.length === 1 && /^[a-zA-Z0-9]$/.test(event.key) && !event.metaKey && !event.ctrlKey) {
				const ch = event.key.toUpperCase();
				const keyOf = (a) => (albumSort === 'artist' ? a.artist || a.title : a.title || '').trim().toUpperCase();
				const found = this.albums.findIndex((a) => keyOf(a).startsWith(ch));
				if (found >= 0) {
					this.scrollTo(found);
					this.flashHud(ch);
					event.preventDefault();
				}
			}
		});
	}

	handleItemTap(node, event) {
		const now = performance.now();
		if (this._lastTapAt && now - this._lastTapAt < 80) {
			return;
		}
		this._lastTapAt = now;
		const index = Number(node.dataset.index);
		if (!Number.isFinite(index)) {
			return;
		}
		const actBtn = event.target && event.target.closest ? event.target.closest('[data-act]') : null;
		if (actBtn) {
			event.stopPropagation();
			const album = this.albums[index];
			if (!album) {
				return;
			}
			const act = actBtn.dataset.act;
			if (act === 'play') {
				send({ type: 'playAlbum', albumId: album.id, title: album.title });
			} else if (act === 'shuffle') {
				send({ type: 'playAlbum', albumId: album.id, title: album.title, shuffled: true });
			} else if (act === 'flip') {
				this.unflip();
			} else if (act === 'open') {
				this.openAlbumAt(index, node);
			}
			return;
		}
		if (this.mode !== 'tape' && event.target && event.target.closest && event.target.closest('.cf-back')) {
			event.stopPropagation();
			return;
		}
		event.stopPropagation();
		if (Math.abs(index - this.pos) < 0.42) {
			this.openAlbumAt(index, node);
		} else {
			this.openingIndex = null;
			this.scrollTo(index);
		}
	}

	openAlbumAt(index, node) {
		const album = this.albums[index];
		if (!album || this._extracting) {
			return;
		}
		if (this.mode === 'tape' && node) {
			const cardEl = node.querySelector('.cf-flipper') || node;
			const boxRect = cardEl.getBoundingClientRect();
			const imgSrc = album.artworkUrl ? artSize(album.artworkUrl, 600) : '';
			const innerSlot = node.querySelector('.cf-inner-tape-slot');
			const innerScale = Math.min(0.95, Math.max(0.64, (boxRect.height * 0.955) / 280));
			if (innerSlot) {
				innerSlot.classList.remove('is-lifted');
				innerSlot.style.setProperty('--inner-tape-scale', innerScale.toFixed(4));
				innerSlot.innerHTML = buildTapeShellHtml(imgSrc, album.title, album.artist, 'is-in-case');
			}
			this._extracting = true;
			this.openingIndex = index;
			this.paint();
			node.classList.add('is-case-open');

			// Step 2: after front lid swings open & neighbors move aside, lift tape smoothly out of case
			setTimeout(() => {
				const insideEl = node.querySelector('.cf-case-inside') || cardEl;
				const insideRect = insideEl.getBoundingClientRect();
				const cx = insideRect.left + insideRect.width / 2;
				const cy = insideRect.top + insideRect.height / 2;
				const originLeft = cx - 140;
				const originTop = cy - 89;

				const wrap = document.createElement('div');
				wrap.innerHTML = buildTapeShellHtml(imgSrc, album.title, album.artist, 'tape-extract-fly');
				const tapeGhost = wrap.firstElementChild;
				tapeGhost.style.left = `${originLeft}px`;
				tapeGhost.style.top = `${originTop}px`;
				tapeGhost.style.transition = 'transform 360ms cubic-bezier(0.32, 0.04, 0.24, 1)';
				tapeGhost.style.transform = `translate3d(0px, 0px, 0px) rotateZ(-90deg) scale(${innerScale.toFixed(4)})`;
				document.body.appendChild(tapeGhost);

				if (innerSlot) {
					innerSlot.classList.add('is-lifted');
				}
				void tapeGhost.offsetWidth;
				const liftScale = Math.min(1.0, innerScale * 1.06);
				requestAnimationFrame(() => {
					tapeGhost.style.transform = `translate3d(0px, -124px, 0px) rotateZ(-90deg) scale(${liftScale.toFixed(4)})`;
				});

				// Step 3: rotate horizontal & glide smoothly to exact 280x178 detail hero-tape
				setTimeout(() => {
					this._extracting = false;
					openDetail(
						{ kind: 'album', id: album.id, label: album.title },
						'albums',
						{
							rect: { left: originLeft, top: originTop, width: 280, height: 178 },
							originLeft,
							originTop,
							src: imgSrc,
							tapeEl: tapeGhost,
						},
					);
				}, 340);
			}, 340);
			return;
		}
		const artEl = node ? node.querySelector('.cf-art') : null;
		const fromRect = artEl ? artEl.getBoundingClientRect() : null;
		const radius = this.mode === 'shelf' ? '2px' : '5px';
		openDetail(
			{ kind: 'album', id: album.id, label: album.title },
			'albums',
			fromRect && album.artworkUrl ? { rect: fromRect, src: artSize(album.artworkUrl, 600), radius } : null,
		);
	}

	step(delta) {
		this.scrollTo(Math.round(this.target) + delta);
	}

	scrollTo(index) {
		this.unflip();
		this.turnedIndex = null;
		this.openingIndex = null;
		const max = Math.max(0, this.albums.length - 1);
		this.target = Math.max(0, Math.min(max, index));
		this.startLoop();
	}

	toggleFlip(index) {
		if (this.flippedIndex === index) {
			this.unflip();
			return;
		}
		this.unflip();
		this.flippedIndex = index;
		this.target = index;
		this.startLoop();
		const node = this.nodeForIndex(index);
		const album = this.albums[index];
		if (!node || !album) {
			return;
		}
		node.classList.add('is-flipped');
		this.populateBack(node, album);
	}

	unflip() {
		if (this.flippedIndex === null) {
			return;
		}
		const prev = this.nodeForIndex(this.flippedIndex);
		if (prev) {
			prev.classList.remove('is-flipped');
		}
		this.flippedIndex = null;
	}

	nodeForIndex(index) {
		return this.pool.find((n) => Number(n.dataset.index) === index) || null;
	}

	populateBack(node, album) {
		node.querySelector('.cf-back-title').textContent = album.title || '';
		node.querySelector('.cf-back-artist').textContent = [album.artist, album.year].filter(Boolean).join(' · ');
		const countEl = node.querySelector('.cf-back-count');
		const listEl = node.querySelector('.cf-back-list');
		const cached = tracksCache.get(`album:${album.id}`);
		if (cached) {
			this.renderBackTracks(listEl, countEl, album, cached);
			return;
		}
		const local = deriveLocalAlbumTracks(album);
		if (local.length) {
			this.renderBackTracks(listEl, countEl, album, local);
			if (!album.trackCount || local.length >= album.trackCount) {
				return;
			}
		} else {
			countEl.textContent = album.trackCount ? `${album.trackCount} 首曲目` : '';
			listEl.innerHTML = '<div class="cf-back-empty">正在读取专辑曲目…</div>';
		}
		send({ type: 'tracks', kind: 'album', id: album.id });
	}

	onTracksLoaded(albumId, tracks) {
		if (this.flippedIndex === null) {
			return;
		}
		const album = this.albums[this.flippedIndex];
		if (!album || album.id !== albumId) {
			return;
		}
		const node = this.nodeForIndex(this.flippedIndex);
		if (!node) {
			return;
		}
		this.renderBackTracks(node.querySelector('.cf-back-list'), node.querySelector('.cf-back-count'), album, tracks);
	}

	renderBackTracks(listEl, countEl, album, tracks) {
		countEl.textContent = `${tracks.length} 首曲目`;
		if (!tracks.length) {
			listEl.innerHTML = '<div class="cf-back-empty">此专辑暂无可播放曲目</div>';
			return;
		}
		const frag = document.createDocumentFragment();
		tracks.forEach((track, idx) => {
			const row = document.createElement('div');
			row.className = 'cf-back-row';
			row.dataset.trackId = track.id;
			if (state && state.trackId === track.id) {
				row.classList.add('playing');
			}
			row.innerHTML = `
				<span class="cf-back-num">${track.trackNumber || idx + 1}</span>
				<span class="cf-back-name" title="${escapeHtml(track.title)}">${escapeHtml(track.title)}</span>
				<span class="cf-back-dur">${formatMs(track.durationMs)}</span>`;
			row.addEventListener('click', (event) => {
				event.stopPropagation();
				send({ type: 'playTrack', trackId: track.id, tracks, label: album.title });
			});
			frag.appendChild(row);
		});
		listEl.replaceChildren(frag);
	}

	flashHudFor(index) {
		const album = this.albums[Math.round(index)];
		if (!album) {
			return;
		}
		if (albumSort === 'year') {
			this.flashHud(album.year || '—');
			return;
		}
		const source = albumSort === 'artist' ? album.artist || album.title : album.title;
		if (!source) {
			return;
		}
		this.flashHud(source.trim().charAt(0).toUpperCase());
	}

	flashHud(char) {
		if (!this.hud || !char) {
			return;
		}
		this.hud.textContent = char;
		this.hud.classList.add('is-visible');
		clearTimeout(this.hudTimer);
		this.hudTimer = setTimeout(() => {
			if (this.hud) {
				this.hud.classList.remove('is-visible');
			}
		}, 480);
	}

	startLoop() {
		if (this.raf) {
			return;
		}
		this.wrap?.classList.add('is-moving');
		document.body.classList.add('is-cf-moving');
		this.lastTs = performance.now();
		const step = (ts) => {
			this.raf = 0;
			if (this.dragging) {
				this.vel = 0;
				return;
			}
			const dt = Math.min(0.033, Math.max(0.001, (ts - this.lastTs) / 1000));
			this.lastTs = ts;

			// True critically-damped spring: smooth, weighted glide without jitter.
			const stiffness = 115;
			const damping = 2 * Math.sqrt(stiffness);
			const disp = this.pos - this.target;
			const accel = -stiffness * disp - damping * this.vel;
			this.vel += accel * dt;
			this.pos += this.vel * dt;

			if (Math.abs(this.target - this.pos) < 0.0012 && Math.abs(this.vel) < 0.015) {
				this.pos = this.target;
				this.vel = 0;
				this.wrap?.classList.remove('is-moving');
				document.body.classList.remove('is-cf-moving');
				this.paint();
				this.upgradeCenterRetina();
				lastCoverFlowPos = Math.round(this.pos);
				saveUiState();
				return;
			}
			this.paint();
			this.raf = requestAnimationFrame(step);
		};
		this.raf = requestAnimationFrame(step);
	}

	prewarmAround(centre) {
		const max = this.albums.length - 1;
		for (let offset = 0; offset <= 12; offset += 1) {
			const idxA = centre + offset;
			const idxB = centre - offset;
			if (idxA <= max) {
				const u = this.albums[idxA]?.artworkUrl;
				if (u) {
					predecodeCover(artSize(u, 300));
				}
			}
			if (offset > 0 && idxB >= 0) {
				const u = this.albums[idxB]?.artworkUrl;
				if (u) {
					predecodeCover(artSize(u, 300));
				}
			}
		}
	}

	upgradeCenterRetina() {
		const centre = Math.round(this.pos);
		const node = this.nodeForIndex(centre);
		const album = this.albums[centre];
		if (!node || !album?.artworkUrl) {
			return;
		}
		const hiSrc = artSize(album.artworkUrl, 600);
		const artImg = node._refs ? node._refs.artImg : node.querySelector('.cf-art');
		if (artImg && artImg.src !== hiSrc) {
			predecodeCover(hiSrc);
			artImg.src = hiSrc;
		}
	}

	paint() {
		const centre = Math.round(this.pos);
		const first = Math.max(0, centre - CF_HALF);
		const last = Math.min(this.albums.length - 1, centre + CF_HALF);
		const live = new Set();

		for (let index = first; index <= last; index += 1) {
			const node = this.pool[((index % CF_POOL) + CF_POOL) % CF_POOL];
			let refs = node._refs;
			if (!refs) {
				refs = {
					artImg: node.querySelector('.cf-art'),
					refImg: node.querySelector('.cf-reflect-img'),
					shadeEl: node.querySelector('.cf-shade'),
					spineImgs: node.querySelectorAll('.cf-spine-img'),
					spineYears: node.querySelectorAll('.cf-spine-year'),
					spineTitles: node.querySelectorAll('.cf-spine-t'),
					spineArtists: node.querySelectorAll('.cf-spine-artist'),
				};
				node._refs = refs;
			}
			if (node.dataset.index !== String(index)) {
				const album = this.albums[index];
				node.dataset.index = String(index);
				node.classList.remove('is-flipped');
				// Use 300px bucket for ~220px cards (4x less decode & GPU texture upload than 600px).
				const src = album.artworkUrl ? artSize(album.artworkUrl, 300) : '';
				const { artImg, refImg } = refs;
				delete artImg.dataset.imgRetry;
				delete refImg.dataset.imgRetry;
				if (src) {
					artImg.classList.remove('is-broken');
					refImg.classList.remove('is-broken');
					artImg.src = src;
					refImg.src = src;
				} else {
					artImg.removeAttribute('src');
					refImg.removeAttribute('src');
					artImg.classList.add('is-broken');
					refImg.classList.add('is-broken');
				}
				if (this.mode === 'shelf' || this.mode === 'tape') {
					const spineSrc = album.artworkUrl ? artSize(album.artworkUrl, 300) : '';
					if (this.mode === 'tape') {
						node.style.setProperty('--tape-back-art', src ? `url("${src}")` : 'none');
					}
					for (const img of refs.spineImgs) {
						delete img.dataset.imgRetry;
						if (spineSrc) {
							img.classList.remove('is-broken');
							img.src = spineSrc;
						} else {
							img.removeAttribute('src');
							img.classList.add('is-broken');
						}
					}
					for (const yr of refs.spineYears) {
						yr.textContent = album.year || '';
					}
					for (const tt of refs.spineTitles) {
						tt.textContent = album.title || '';
					}
					for (const ar of refs.spineArtists) {
						ar.textContent = album.artist ? `  ${album.artist}` : '';
					}
				}
			}
			live.add(node);
			this.place(node, index - this.pos, index);
		}

		for (const node of this.pool) {
			if (!live.has(node)) {
				const st = node._st;
				if (!st || st.vis !== false) {
					delete node.dataset.index;
					delete node.dataset.shape;
					node.classList.remove('is-flipped', 'is-centre', 'is-left', 'is-right', 'is-far-reflect');
					node.style.visibility = 'hidden';
					node.style.opacity = '0';
					node.style.transform = 'translate3d(0, 0, -2000px)';
					node._st = { vis: false };
				}
			}
		}

		if (centre !== this._lastCentre) {
			this._lastCentre = centre;
			this.prewarmAround(centre);
			const current = this.albums[centre];
			if (this.ambientEl && this.ambientCanvas) {
				const nextSrc = current && current.artworkUrl ? artSize(current.artworkUrl, 300) : '';
				if (nextSrc !== this._lastAmbientSrc) {
					clearTimeout(this.ambientTimer);
					const applyAmbient = () => {
						this._lastAmbientSrc = nextSrc;
						const light = isLightTheme();
						paintAmbientCanvas(
							this.ambientEl,
							this.ambientCanvas,
							nextSrc,
							light ? 1.18 : 0.52,
							light ? 1.38 : 1.58,
						);
					};
					if (this.dragging || this.raf) {
						this.ambientTimer = setTimeout(applyAmbient, 140);
					} else {
						applyAmbient();
					}
				}
			}
			el('count').textContent = `${centre + 1} / ${this.albums.length} 张`;
			this.titleEl.textContent = current ? current.title : '';
			this.artistEl.textContent = current ? [current.artist, current.year].filter(Boolean).join(' · ') : '';
			if (this.scrubber && document.activeElement !== this.scrubber) {
				this.scrubber.value = String(centre);
			}
		}
	}

	place(node, k, index) {
		const isOpening = this.mode === 'tape' && this.openingIndex === index && Math.abs(k) < 0.4;
		const hasOpening = this.mode === 'tape' && this.openingIndex !== null && Math.abs(this.openingIndex - this.pos) < 0.4;
		const turnedOffset = isOpening ? 2 : hasOpening ? -2 : 0;
		const t = cfTransform(k, this.coverSize, this.mode, turnedOffset);
		const st = node._st || (node._st = {});

		if (this.mode === 'tape' && !isOpening && node.classList.contains('is-case-open')) {
			node.classList.remove('is-case-open');
		}

		if (st.vis !== true) {
			node.style.visibility = 'visible';
			st.vis = true;
		}

		// Pure GPU compositor fast-path: only touch DOM when values actually change.
		const opStr = t.opacity < 0.999 ? t.opacity.toFixed(3) : '';
		if (st.op !== opStr) {
			node.style.opacity = opStr;
			st.op = opStr;
		}

		const tx =
			`translate3d(${t.x.toFixed(1)}px, 0px, ${t.z.toFixed(1)}px) ` +
			`rotateY(${t.ry.toFixed(2)}deg) scale(${t.scale.toFixed(4)})`;
		if (st.tx !== tx) {
			node.style.transform = tx;
			st.tx = tx;
		}

		const shadeStr = t.shade.toFixed(3);
		if (st.shade !== shadeStr) {
			const shadeEl = node._refs ? node._refs.shadeEl : node.querySelector('.cf-shade');
			if (shadeEl) {
				shadeEl.style.opacity = shadeStr;
			}
			st.shade = shadeStr;
		}

		const isCentre = Math.abs(k) < 0.45;
		const isLeft = k < -0.15;
		const isRight = k > 0.15;
		const isFarReflect = Math.abs(k) > 4.2;
		const isFlipped = this.flippedIndex === index;
		const z = isFlipped ? 250 : 120 - Math.round(Math.abs(k) * 10);

		if (st.z !== z) {
			node.style.zIndex = String(z);
			st.z = z;
		}
		if (st.centre !== isCentre) {
			node.classList.toggle('is-centre', isCentre);
			st.centre = isCentre;
		}
		if (st.left !== isLeft) {
			node.classList.toggle('is-left', isLeft);
			st.left = isLeft;
		}
		if (st.right !== isRight) {
			node.classList.toggle('is-right', isRight);
			st.right = isRight;
		}
		if (st.farReflect !== isFarReflect) {
			node.classList.toggle('is-far-reflect', isFarReflect);
			st.farReflect = isFarReflect;
		}
	}

	destroy() {
		document.body.classList.remove('is-cf-moving');
		if (this.raf) {
			cancelAnimationFrame(this.raf);
			this.raf = 0;
		}
		if (this.dragRaf) {
			cancelAnimationFrame(this.dragRaf);
			this.dragRaf = 0;
		}
		clearTimeout(this.wheelTimer);
		clearTimeout(this.hudTimer);
		clearTimeout(this.ambientTimer);
		if (this.resizeObs) {
			this.resizeObs.disconnect();
			this.resizeObs = null;
		}
		lastCoverFlowPos = Math.round(this.pos);
		saveUiState();
	}
}

let coverFlow = null;

function destroyCoverFlow() {
	if (coverFlow) {
		coverFlow.destroy();
		coverFlow = null;
	}
	scroller().classList.remove('is-coverflow');
}

// ---------------------------------------------------------------- search page

function highlightMatch(text, query) {
	const raw = String(text ?? '');
	if (!query) {
		return escapeHtml(raw);
	}
	const lower = raw.toLowerCase();
	const q = query.toLowerCase();
	const idx = lower.indexOf(q);
	if (idx === -1) {
		return escapeHtml(raw);
	}
	return (
		escapeHtml(raw.slice(0, idx)) +
		`<mark class="search-hl">${escapeHtml(raw.slice(idx, idx + q.length))}</mark>` +
		escapeHtml(raw.slice(idx + q.length))
	);
}

function recordSearch(term) {
	const clean = term.trim();
	if (!clean) {
		return;
	}
	recentSearches = [clean, ...recentSearches.filter((x) => x.toLowerCase() !== clean.toLowerCase())].slice(0, 8);
	saveUiState();
}

function scoreMatch(text, q) {
	const t = (text || '').toLowerCase();
	if (!t) {
		return 0;
	}
	if (t === q) {
		return 100;
	}
	if (t.startsWith(q)) {
		return 75;
	}
	if (t.includes(` ${q}`)) {
		return 55;
	}
	if (t.includes(q)) {
		return 35;
	}
	return 0;
}

function runLibrarySearch(rawQuery) {
	const q = rawQuery.trim().toLowerCase();
	const terms = q.split(/\s+/).filter(Boolean);
	if (!terms.length || !library) {
		return { songs: [], albums: [], artists: [], playlists: [], top: null };
	}

	const matchAll = (haystack) => {
		const lower = haystack.toLowerCase();
		return terms.every((term) => lower.includes(term));
	};

	const songs = (library.songs || [])
		.filter((s) => matchAll(`${s.title} ${s.artist} ${s.album}`))
		.map((s) => ({
			item: s,
			score: Math.max(scoreMatch(s.title, q) * 1.1, scoreMatch(s.artist, q) * 0.8, scoreMatch(s.album, q) * 0.6),
		}))
		.sort((a, b) => b.score - a.score)
		.map((x) => x.item);

	const albums = (library.albums || [])
		.filter((a) => matchAll(`${a.title} ${a.artist} ${a.year || ''}`))
		.map((a) => ({
			item: a,
			score: Math.max(scoreMatch(a.title, q) * 1.15, scoreMatch(a.artist, q) * 0.85),
		}))
		.sort((a, b) => b.score - a.score)
		.map((x) => x.item);

	const artists = (library.artists || [])
		.filter((a) => matchAll(a.name))
		.map((a) => ({
			item: a,
			score: scoreMatch(a.name, q) * 1.2,
		}))
		.sort((a, b) => b.score - a.score)
		.map((x) => x.item);

	const playlists = (library.playlists || [])
		.filter((p) => matchAll(p.name))
		.map((p) => ({
			item: p,
			score: scoreMatch(p.name, q),
		}))
		.sort((a, b) => b.score - a.score)
		.map((x) => x.item);

	// Pick Top Result across categories
	const candidates = [];
	if (artists[0]) {
		candidates.push({ kind: 'artist', item: artists[0], score: scoreMatch(artists[0].name, q) + 12 });
	}
	if (albums[0]) {
		candidates.push({ kind: 'album', item: albums[0], score: scoreMatch(albums[0].title, q) + 8 });
	}
	if (songs[0]) {
		candidates.push({ kind: 'song', item: songs[0], score: scoreMatch(songs[0].title, q) + 4 });
	}
	if (playlists[0]) {
		candidates.push({ kind: 'playlist', item: playlists[0], score: scoreMatch(playlists[0].name, q) });
	}
	candidates.sort((a, b) => b.score - a.score);
	const top = candidates[0] || null;

	return { songs, albums, artists, playlists, top };
}

function renderSearch() {
	scroller().onscroll = null;
	el('count').textContent = '';

	const root = document.createElement('div');
	root.className = 'search-page';

	const barWrap = document.createElement('div');
	barWrap.className = 'search-bar-wrap';
	barWrap.innerHTML = `
		<div class="search-input-box">
			${svgUse('ic-search', 'search-input-ic')}
			<input id="search-input" class="search-input" type="text" placeholder="搜索资料库中的歌曲、专辑、艺人、歌单…" value="${escapeHtml(searchQuery)}" autocomplete="off">
			<button id="search-clear" class="search-clear" type="button" title="清除" ${searchQuery ? '' : 'hidden'}>
				${svgUse('ic-close')}
			</button>
		</div>
		<div class="search-chips" id="search-chips">
			${[
				['all', '全部'],
				['songs', '歌曲'],
				['albums', '专辑'],
				['artists', '艺人'],
				['playlists', '歌单'],
			]
				.map(
					([key, label]) =>
						`<button type="button" class="search-chip${searchFilter === key ? ' is-active' : ''}" data-filter="${key}">${label}</button>`,
				)
				.join('')}
		</div>`;

	const resultsBox = document.createElement('div');
	resultsBox.id = 'search-results';
	resultsBox.className = 'search-page';

	root.appendChild(barWrap);
	root.appendChild(resultsBox);
	content.replaceChildren(root);

	const input = el('search-input');
	const clearBtn = el('search-clear');

	const updateResults = () => {
		clearBtn.hidden = !searchQuery;
		paintSearchResults(resultsBox);
	};

	input.addEventListener('input', () => {
		searchQuery = input.value;
		updateResults();
	});

	input.addEventListener('keydown', (event) => {
		if (event.key === 'Enter' && searchQuery.trim()) {
			recordSearch(searchQuery);
			updateResults();
		} else if (event.key === 'Escape' && searchQuery) {
			searchQuery = '';
			input.value = '';
			updateResults();
			event.stopPropagation();
		}
	});

	clearBtn.addEventListener('click', () => {
		searchQuery = '';
		input.value = '';
		input.focus();
		updateResults();
	});

	for (const chip of barWrap.querySelectorAll('.search-chip')) {
		chip.addEventListener('click', () => {
			searchFilter = chip.dataset.filter;
			for (const other of barWrap.querySelectorAll('.search-chip')) {
				other.classList.toggle('is-active', other === chip);
			}
			updateResults();
		});
	}

	updateResults();
}

function paintSearchResults(box) {
	box.replaceChildren();
	const q = searchQuery.trim();

	// Empty query: Recent searches + Browse library highlights
	if (!q) {
		el('count').textContent = '';
		if (recentSearches.length) {
			const sec = document.createElement('section');
			sec.className = 'search-section';
			sec.innerHTML = `<div class="search-section-head"><h3>最近搜索</h3><button class="search-clear-recent" type="button">清除</button></div>`;
			sec.querySelector('.search-clear-recent').addEventListener('click', () => {
				recentSearches = [];
				saveUiState();
				paintSearchResults(box);
			});
			const chips = document.createElement('div');
			chips.className = 'recent-chips';
			for (const term of recentSearches) {
				const btn = document.createElement('button');
				btn.type = 'button';
				btn.className = 'recent-chip';
				btn.innerHTML = `${svgUse('ic-search')}<span>${escapeHtml(term)}</span>`;
				btn.addEventListener('click', () => {
					searchQuery = term;
					const input = el('search-input');
					if (input) {
						input.value = term;
					}
					el('search-clear').hidden = false;
					paintSearchResults(box);
				});
				chips.appendChild(btn);
			}
			sec.appendChild(chips);
			box.appendChild(sec);
		}

		// Browse Artists
		const artists = (library.artists || []).slice(0, 8);
		if (artists.length) {
			const sec = document.createElement('section');
			sec.className = 'search-section';
			sec.innerHTML = `<div class="search-section-head"><h3>资料库艺人</h3></div>`;
			const grid = document.createElement('div');
			grid.className = 'artist-grid';
			for (const artist of artists) {
				grid.appendChild(artistCard(artist, 'search'));
			}
			sec.appendChild(grid);
			box.appendChild(sec);
		}

		// Browse Albums
		const albums = (library.albums || []).slice(0, 12);
		if (albums.length) {
			const sec = document.createElement('section');
			sec.className = 'search-section';
			sec.innerHTML = `<div class="search-section-head"><h3>浏览专辑</h3></div>`;
			const grid = document.createElement('div');
			grid.className = 'grid';
			for (const album of albums) {
				grid.appendChild(
					card(
						album.artworkUrl,
						album.title,
						album.artist,
						(fly) => openDetail({ kind: 'album', id: album.id, label: album.title }, 'search', fly),
						() => send({ type: 'playAlbum', albumId: album.id, title: album.title }),
					),
				);
			}
			sec.appendChild(grid);
			box.appendChild(sec);
		}
		return;
	}

	const res = runLibrarySearch(q);
	const total = res.songs.length + res.albums.length + res.artists.length + res.playlists.length;
	el('count').textContent = total ? `找到 ${total} 项` : '无结果';

	if (!total) {
		box.appendChild(empty(`在资料库中找不到与 “${q}” 相关的内容`));
		return;
	}

	// Top Result + Top Songs side-by-side when viewing "all"
	if (searchFilter === 'all' && res.top) {
		const topGrid = document.createElement('div');
		topGrid.className = 'search-top-grid';

		const topSec = document.createElement('section');
		topSec.className = 'search-section';
		topSec.innerHTML = `<div class="search-section-head"><h3>最佳结果</h3></div>`;
		topSec.appendChild(renderTopResultCard(res.top, q));
		topGrid.appendChild(topSec);

		if (res.songs.length) {
			const songSec = document.createElement('section');
			songSec.className = 'search-section';
			songSec.innerHTML = `<div class="search-section-head"><h3>歌曲</h3></div>`;
			songSec.appendChild(renderCompactSongs(res.songs.slice(0, 6), `搜索: ${q}`, q));
			topGrid.appendChild(songSec);
		}
		box.appendChild(topGrid);
	}

	if (searchFilter === 'songs') {
		if (!res.songs.length) {
			box.appendChild(empty('没有匹配的歌曲'));
		} else {
			const sec = document.createElement('section');
			sec.className = 'search-section';
			sec.innerHTML = `<div class="search-section-head"><h3>歌曲 · ${res.songs.length}</h3></div>`;
			sec.appendChild(renderCompactSongs(res.songs.slice(0, 100), `搜索: ${q}`, q));
			box.appendChild(sec);
		}
		return;
	}

	if ((searchFilter === 'all' || searchFilter === 'albums') && res.albums.length) {
		const sec = document.createElement('section');
		sec.className = 'search-section';
		sec.innerHTML = `<div class="search-section-head"><h3>专辑 · ${res.albums.length}</h3></div>`;
		const grid = document.createElement('div');
		grid.className = 'grid';
		for (const album of res.albums.slice(0, searchFilter === 'all' ? 12 : 100)) {
			grid.appendChild(
				card(
					album.artworkUrl,
					album.title,
					album.artist,
					(fly) => {
						recordSearch(q);
						openDetail({ kind: 'album', id: album.id, label: album.title }, 'search', fly);
					},
					() => {
						recordSearch(q);
						send({ type: 'playAlbum', albumId: album.id, title: album.title });
					},
				),
			);
		}
		sec.appendChild(grid);
		box.appendChild(sec);
	} else if (searchFilter === 'albums') {
		box.appendChild(empty('没有匹配的专辑'));
	}

	if ((searchFilter === 'all' || searchFilter === 'artists') && res.artists.length) {
		const sec = document.createElement('section');
		sec.className = 'search-section';
		sec.innerHTML = `<div class="search-section-head"><h3>艺人 · ${res.artists.length}</h3></div>`;
		const grid = document.createElement('div');
		grid.className = 'artist-grid';
		for (const artist of res.artists.slice(0, searchFilter === 'all' ? 10 : 100)) {
			grid.appendChild(artistCard(artist, 'search', () => recordSearch(q)));
		}
		sec.appendChild(grid);
		box.appendChild(sec);
	} else if (searchFilter === 'artists') {
		box.appendChild(empty('没有匹配的艺人'));
	}

	if ((searchFilter === 'all' || searchFilter === 'playlists') && res.playlists.length) {
		const sec = document.createElement('section');
		sec.className = 'search-section';
		sec.innerHTML = `<div class="search-section-head"><h3>歌单 · ${res.playlists.length}</h3></div>`;
		const grid = document.createElement('div');
		grid.className = 'grid';
		for (const pl of res.playlists.slice(0, searchFilter === 'all' ? 8 : 100)) {
			grid.appendChild(
				card(
					pl.artworkUrl,
					pl.name,
					'歌单',
					(fly) => {
						recordSearch(q);
						openDetail({ kind: 'playlist', id: pl.id, label: pl.name }, 'search', fly);
					},
					() => {
						recordSearch(q);
						send({ type: 'playPlaylist', playlistId: pl.id, title: pl.name });
					},
				),
			);
		}
		sec.appendChild(grid);
		box.appendChild(sec);
	} else if (searchFilter === 'playlists') {
		box.appendChild(empty('没有匹配的歌单'));
	}

	// If in 'all' view and there are more than 6 songs, also list a wider song section
	if (searchFilter === 'all' && res.songs.length > 6) {
		const sec = document.createElement('section');
		sec.className = 'search-section';
		sec.innerHTML = `<div class="search-section-head"><h3>更多歌曲 · ${res.songs.length}</h3></div>`;
		sec.appendChild(renderCompactSongs(res.songs.slice(6, 30), `搜索: ${q}`, q));
		box.appendChild(sec);
	}

	markPlayingRow();
}

function renderTopResultCard(top, q) {
	const box = document.createElement('div');
	box.className = 'top-result';
	const { kind, item } = top;

	let artUrl = item.artworkUrl;
	let isRound = false;
	let kindLabel = '';
	let title = '';
	let sub = '';
	let onOpen = () => {};
	let onPlay = () => {};

	if (kind === 'artist') {
		isRound = true;
		kindLabel = '艺人';
		title = item.name;
		sub = `${item.trackCount} 首歌曲 · ${item.albumCount} 张专辑`;
		onOpen = () => {
			recordSearch(q);
			openDetail({ kind: 'artist', name: item.name, label: item.name }, 'search');
		};
		onPlay = () => {
			recordSearch(q);
			send({ type: 'playArtist', name: item.name });
		};
	} else if (kind === 'album') {
		kindLabel = '专辑';
		title = item.title;
		sub = [item.artist, item.year].filter(Boolean).join(' · ');
		onOpen = () => {
			recordSearch(q);
			openDetail({ kind: 'album', id: item.id, label: item.title }, 'search');
		};
		onPlay = () => {
			recordSearch(q);
			send({ type: 'playAlbum', albumId: item.id, title: item.title });
		};
	} else if (kind === 'playlist') {
		kindLabel = '歌单';
		title = item.name;
		sub = '播放列表';
		onOpen = () => {
			recordSearch(q);
			openDetail({ kind: 'playlist', id: item.id, label: item.name }, 'search');
		};
		onPlay = () => {
			recordSearch(q);
			send({ type: 'playPlaylist', playlistId: item.id, title: item.name });
		};
	} else {
		kindLabel = '歌曲';
		title = item.title;
		sub = [item.artist, item.album].filter(Boolean).join(' — ');
		onOpen = () => {
			recordSearch(q);
			send({ type: 'playTrack', trackId: item.id, tracks: [item], label: item.title });
		};
		onPlay = onOpen;
	}

	const art = artUrl
		? `<img class="top-result-art${isRound ? ' is-round' : ''}" src="${artSize(artUrl, 200)}" alt="">`
		: `<div class="top-result-art${isRound ? ' is-round' : ''}"></div>`;

	box.innerHTML = `
		${art}
		<div class="top-result-meta">
			<span class="top-result-kind">${kindLabel}</span>
			<div class="top-result-title">${highlightMatch(title, q)}</div>
			<div class="top-result-sub">${highlightMatch(sub, q)}</div>
		</div>
		<button class="top-result-play" type="button" title="播放">${svgUse('ic-play')}</button>`;

	box.addEventListener('click', onOpen);
	box.querySelector('.top-result-play').addEventListener('click', (e) => {
		e.stopPropagation();
		onPlay();
	});
	return box;
}

function renderCompactSongs(songs, label, query = '') {
	const grid = document.createElement('div');
	grid.className = 'compact-songs';
	for (const track of songs) {
		const row = document.createElement('div');
		row.className = 'compact-song';
		row.dataset.trackId = track.id;
		const img = track.artworkUrl
			? `<img class="compact-song-art" src="${artSize(track.artworkUrl, 96)}" alt="" loading="lazy">`
			: '';
		row.innerHTML = `
			<div class="compact-song-art-wrap">
				${img}
				<span class="row-play">${svgUse('ic-play')}</span>
			</div>
			<div class="compact-song-meta">
				<div class="compact-song-title" title="${escapeHtml(track.title)}">${highlightMatch(track.title, query)}</div>
				<div class="compact-song-sub">${highlightMatch([track.artist, track.album].filter(Boolean).join(' — '), query)}</div>
			</div>
			<span class="compact-song-time">${formatMs(track.durationMs)}</span>`;
		row.addEventListener('click', () => {
			if (query) {
				recordSearch(query);
			}
			send({ type: 'playTrack', trackId: track.id, tracks: songs, label });
		});
		grid.appendChild(row);
	}
	return grid;
}

function artistCard(artist, fromPage, onBeforeOpen = null) {
	const box = document.createElement('div');
	box.className = 'artist-card';
	box.dataset.artistName = artist.name;
	const art = artist.artworkUrl
		? `<img class="artist-card-art" src="${artSize(artist.artworkUrl, 260)}" alt="" loading="lazy">`
		: '<div class="artist-card-art"></div>';
	box.innerHTML = `
		${art}
		<div class="artist-card-name" title="${escapeHtml(artist.name)}">${escapeHtml(artist.name)}</div>
		<div class="artist-card-sub">${artist.albumCount} 张专辑 · ${artist.trackCount} 首</div>`;
	box.addEventListener('click', () => {
		if (onBeforeOpen) {
			onBeforeOpen();
		}
		const artEl = box.querySelector('.artist-card-art');
		const rect = artEl ? artEl.getBoundingClientRect() : null;
		const fly =
			rect && rect.width && artist.artworkUrl
				? { rect, src: artSize(artist.artworkUrl, 600), radius: '50%' }
				: null;
		openDetail({ kind: 'artist', name: artist.name, label: artist.name }, fromPage, fly);
	});
	return box;
}

// ---------------------------------------------------------------- detail pages (Screenshots 5 & 6)

let detailTracks = null;
let detailTracksKey = null;
let openedAlbumCaseId = null;
let pendingFlyTransition = null;
let pendingReturnFly = null;
/** Real navigation history stack across detail & settings pages. */
const navStack = [];
/** Remembers list scrollTop when entering a detail page so returning restores position seamlessly. */
const savedListScroll = {};

function captureDetailFlyOrigin(currentDetail) {
	if (!currentDetail) {
		return null;
	}
	const isArtist = currentDetail.kind === 'artist';
	const heroImg = document.querySelector(
		isArtist ? '.artist-hero-avatar' : '.hero-tape .hero-tape-art, .hero-art',
	);
	const boxEl = !isArtist ? document.querySelector('.hero-tape, .hero-art') : heroImg;
	if (!heroImg || !boxEl) {
		return null;
	}
	const src = heroImg.currentSrc || heroImg.getAttribute('src');
	if (!src) {
		return null;
	}
	const rect = boxEl.getBoundingClientRect();
	if (!rect.width || !rect.height || rect.bottom <= 0 || rect.top >= window.innerHeight) {
		return null;
	}
	const isTape = !isArtist && boxEl.classList.contains('hero-tape');
	return {
		kind: currentDetail.kind,
		rect,
		src,
		radius: isArtist ? '50%' : '10px',
		isTape,
		tapeTitle: isTape ? boxEl.dataset.albumTitle || currentDetail.label || '' : '',
		tapeSubtitle: isTape ? document.querySelector('.hero-sub')?.textContent || '' : '',
		albumId: currentDetail.kind === 'album' ? currentDetail.id || null : null,
		artistName: isArtist ? currentDetail.name || null : null,
	};
}

function runFlyCoverTransition(
	origin,
	targetEl = null,
	targetRadius = '10px',
	landingNode = null,
	fadeWrap = null,
	onFinish = null,
) {
	if (!origin || !origin.rect || (!origin.src && !origin.tapeEl)) {
		if (origin?.tapeEl) {
			origin.tapeEl.remove();
		}
		if (onFinish) {
			onFinish();
		}
		return;
	}
	const target = targetEl || document.querySelector('.hero-art');
	if (!target) {
		if (origin.tapeEl) {
			origin.tapeEl.remove();
		}
		if (onFinish) {
			onFinish();
		}
		return;
	}
	target.classList.add('is-flying-target');
	const toRect = target.getBoundingClientRect();
	if (!toRect.width || !toRect.height) {
		target.classList.remove('is-flying-target');
		if (origin.tapeEl) {
			origin.tapeEl.remove();
		}
		if (onFinish) {
			onFinish();
		}
		return;
	}
	if (toRect.bottom <= 0 || toRect.top >= window.innerHeight || toRect.right <= 0 || toRect.left >= window.innerWidth) {
		target.classList.remove('is-flying-target');
		if (origin.tapeEl) {
			origin.tapeEl.remove();
		}
		if (onFinish) {
			onFinish();
		}
		return;
	}
	if (landingNode) {
		landingNode.classList.add('is-fly-landing');
	}
	if (fadeWrap) {
		fadeWrap.classList.add('is-returning');
	}
	const ghost = origin.tapeEl || document.createElement('img');
	if (!origin.tapeEl) {
		ghost.className = 'fly-cover';
		ghost.src = origin.src;
		ghost.style.left = `${origin.rect.left}px`;
		ghost.style.top = `${origin.rect.top}px`;
		ghost.style.width = `${origin.rect.width}px`;
		ghost.style.height = `${origin.rect.height}px`;
		ghost.style.borderRadius = origin.radius || '8px';
		document.body.appendChild(ghost);
	}

	// Force layout before animating to destination rect; double-rAF lets detail DOM paint frame 1 cleanly
	void ghost.offsetWidth;
	let finished = false;
	const finish = () => {
		if (finished) {
			return;
		}
		finished = true;
		if (origin.tapeEl) {
			target.classList.add('is-fly-settled');
		}
		target.classList.remove('is-flying-target');
		if (landingNode) {
			landingNode.classList.remove('is-fly-landing');
		}
		if (fadeWrap) {
			fadeWrap.classList.remove('is-returning');
		}
		if (onFinish) {
			onFinish();
		}
		// Keep ghost painted for 1 frame after target becomes visible so there is zero 1-frame flash
		requestAnimationFrame(() => {
			ghost.remove();
		});
	};

	if (origin.tapeEl) {
		let flightStarted = false;
		const onEnd = (ev) => {
			if (flightStarted && ev.target === ghost && ev.propertyName === 'transform') {
				ghost.removeEventListener('transitionend', onEnd);
				finish();
			}
		};
		requestAnimationFrame(() => {
			requestAnimationFrame(() => {
				ghost.style.transition = 'transform 680ms cubic-bezier(0.38, 0.04, 0.2, 1)';
				void ghost.offsetWidth;
				flightStarted = true;
				ghost.addEventListener('transitionend', onEnd);
				const dx = toRect.left - origin.originLeft;
				const dy = toRect.top - origin.originTop;
				const sx = toRect.width / 280;
				const sy = toRect.height / 178;
				ghost.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0px) rotateZ(0deg) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;
			});
		});
		setTimeout(() => {
			ghost.removeEventListener('transitionend', onEnd);
			finish();
		}, 820);
	} else {
		requestAnimationFrame(() => {
			ghost.style.left = `${toRect.left}px`;
			ghost.style.top = `${toRect.top}px`;
			ghost.style.width = `${toRect.width}px`;
			ghost.style.height = `${toRect.height}px`;
			ghost.style.borderRadius = targetRadius;
		});
		setTimeout(finish, 380);
	}
}

/**
 * Symmetrical return animation for cassette tape mode: flies the 280x178 physical
 * tape from album detail back over the open cassette case while rotating vertical,
 * slides it straight down into the open tray, closes the acrylic lid, then rotates
 * the case smoothly back to its spine-first resting slot.
 */
function runTapeReturnTransition(origin, flow) {
	if (!origin || !origin.rect || !flow) {
		return;
	}
	const centerIdx = Math.round(flow.pos);
	flow.wrap?.classList.add('is-moving');
	flow.turnedIndex = centerIdx;
	flow.openingIndex = centerIdx;
	flow.paint();

	const targetNode = flow.nodeForIndex(centerIdx);
	const cardEl = targetNode ? targetNode.querySelector('.cf-flipper') || targetNode : null;
	if (!cardEl) {
		flow.openingIndex = null;
		flow.turnedIndex = null;
		flow.wrap?.classList.remove('is-moving');
		flow.paint();
		return;
	}

	const boxRect = cardEl.getBoundingClientRect();
	if (!boxRect.width || !boxRect.height) {
		flow.openingIndex = null;
		flow.turnedIndex = null;
		flow.wrap?.classList.remove('is-moving');
		flow.paint();
		return;
	}

	const innerScale = Math.min(0.95, Math.max(0.64, (boxRect.height * 0.955) / 280));
	const liftScale = Math.min(1.0, innerScale * 1.06);
	const innerSlot = targetNode.querySelector('.cf-inner-tape-slot');
	if (innerSlot) {
		innerSlot.classList.add('is-lifted');
		innerSlot.style.setProperty('--inner-tape-scale', innerScale.toFixed(4));
		innerSlot.innerHTML = buildTapeShellHtml(origin.src || '', origin.tapeTitle || '', origin.tapeSubtitle || '', 'is-in-case');
	}
	targetNode.classList.add('is-case-open');

	const insideEl = targetNode.querySelector('.cf-case-inside') || cardEl;
	const insideRect = insideEl.getBoundingClientRect();
	const originLeft = insideRect.left + insideRect.width / 2 - 140;
	const originTop = insideRect.top + insideRect.height / 2 - 89;
	const startDx = origin.rect.left - originLeft;
	const startDy = origin.rect.top - originTop;
	const startSx = origin.rect.width / 280;
	const startSy = origin.rect.height / 178;

	const wrap = document.createElement('div');
	wrap.innerHTML = buildTapeShellHtml(origin.src || '', origin.tapeTitle || '', origin.tapeSubtitle || '', 'tape-extract-fly');
	const tapeGhost = wrap.firstElementChild;
	tapeGhost.style.left = `${originLeft}px`;
	tapeGhost.style.top = `${originTop}px`;
	tapeGhost.style.transform = `translate3d(${startDx.toFixed(1)}px, ${startDy.toFixed(1)}px, 0px) rotateZ(0deg) scale(${startSx.toFixed(4)}, ${startSy.toFixed(4)})`;
	document.body.appendChild(tapeGhost);

	void tapeGhost.offsetWidth;

	// Step 1: fly from detail hero-tape to above open case while rotating vertical
	tapeGhost.style.transition = 'transform 600ms cubic-bezier(0.38, 0.04, 0.2, 1)';
	requestAnimationFrame(() => {
		flow.wrap?.classList.remove('is-moving');
		tapeGhost.style.transform = `translate3d(0px, -124px, 0px) rotateZ(-90deg) scale(${liftScale.toFixed(4)})`;
	});

	// Step 2: lower vertically into the open case tray
	setTimeout(() => {
		tapeGhost.style.transition = 'transform 340ms cubic-bezier(0.22, 1, 0.36, 1)';
		tapeGhost.style.transform = `translate3d(0px, 0px, 0px) rotateZ(-90deg) scale(${innerScale.toFixed(4)})`;
		// Step 3: hand off to inner tape, close lid, then rotate case back to spine-first
		setTimeout(() => {
			if (innerSlot) {
				innerSlot.classList.remove('is-lifted');
			}
			requestAnimationFrame(() => {
				tapeGhost.remove();
			});
			targetNode.classList.remove('is-case-open');
			setTimeout(() => {
				flow.openingIndex = null;
				flow.turnedIndex = null;
				flow.paint();
			}, 340);
		}, 320);
	}, 580);
}

function openDetail(next, from, flyOrigin = null) {
	if (detail) {
		navStack.push({
			page,
			detail: { ...detail },
			detailFrom,
			scrollTop: scroller().scrollTop,
		});
	} else if (from) {
		savedListScroll[from] = scroller().scrollTop;
	}
	openedAlbumCaseId = null;
	detail = next;
	detailFrom = from;
	pendingFlyTransition = flyOrigin;
	const key = next.id ? `${next.kind}:${next.id}` : null;
	if (key && tracksCache.has(key)) {
		detailTracks = tracksCache.get(key);
		detailTracksKey = key;
	} else if (next.kind === 'album' && next.id && library) {
		const album = (library.albums || []).find((a) => a.id === next.id);
		const local = deriveLocalAlbumTracks(album);
		if (local.length) {
			detailTracks = local;
			detailTracksKey = album && album.trackCount && local.length < album.trackCount ? null : key;
		} else {
			detailTracks = null;
			detailTracksKey = null;
		}
	} else {
		detailTracks = null;
		detailTracksKey = null;
	}
	scroller().scrollTop = 0;
	pendingScrollTop = null;
	saveUiState(true);
	render();
}

function closeDetail() {
	if (navStack.length > 0) {
		const prev = navStack.pop();
		if (detail && detail.kind === 'album' && prev.page === 'albums' && !prev.detail) {
			pendingReturnFly = captureDetailFlyOrigin(detail);
		} else if (detail && detail.kind === 'artist' && prev.page === 'artists' && !prev.detail) {
			pendingReturnFly = captureDetailFlyOrigin(detail);
		} else {
			pendingReturnFly = null;
		}
		page = prev.page;
		detail = prev.detail;
		detailFrom = prev.detailFrom;
		detailTracks = null;
		detailTracksKey = null;
		openedAlbumCaseId = null;
		pendingScrollTop = prev.scrollTop > 0 ? prev.scrollTop : null;
		setActiveNav(detail ? (detail.kind === 'playlist' ? null : detailFrom) : page, detail?.kind === 'playlist' ? detail.id : null);
		saveUiState(true);
		render();
		return;
	}
	if (detail && detail.kind === 'album' && detailFrom === 'albums') {
		pendingReturnFly = captureDetailFlyOrigin(detail);
	} else if (detail && detail.kind === 'artist' && detailFrom === 'artists') {
		pendingReturnFly = captureDetailFlyOrigin(detail);
	} else {
		pendingReturnFly = null;
	}
	detail = null;
	detailTracks = null;
	detailTracksKey = null;
	openedAlbumCaseId = null;
	page = detailFrom || 'songs';
	pendingScrollTop = null;
	setActiveNav(page);
	saveUiState(true);
	render();
}

function buildTapeShellHtml(imgSrc, title, subtitle, extraClass = '') {
	const cls = extraClass ? `hero-tape ${extraClass}` : 'hero-tape';
	return `<div class="${cls}" data-album-title="${escapeHtml(title ?? '')}">
				<span class="hero-tape-screw tl" aria-hidden="true"></span>
				<span class="hero-tape-screw tr" aria-hidden="true"></span>
				<span class="hero-tape-screw bl" aria-hidden="true"></span>
				<span class="hero-tape-screw br" aria-hidden="true"></span>
				<div class="hero-tape-title">${escapeHtml(title ?? '')} · ${escapeHtml(subtitle ?? '')}</div>
				<div class="hero-tape-label">
					${imgSrc ? `<img class="hero-tape-art" src="${imgSrc}" alt="">` : ''}
					<div class="hero-tape-window" aria-hidden="true">
						<div class="hero-tape-band"></div>
						<div class="hero-tape-reel"></div>
						<div class="hero-tape-reel"></div>
					</div>
				</div>
				<div class="hero-tape-bridge" aria-hidden="true"><span></span><span></span><span></span></div>
			</div>`;
}

function hero(artworkUrl, title, subtitle, meta, actions, onSubtitleClick = null, options = {}) {
	const box = document.createElement('div');
	const caseStyle = options.caseStyle || 'plain';
	box.className = caseStyle === 'cd' ? 'hero has-case' : caseStyle === 'tape' ? 'hero has-tape' : 'hero';
	const imgSrc = artworkUrl ? artSize(artworkUrl, 500) : '';
	let artBlock;
	if (caseStyle === 'cd') {
		artBlock = `<div class="hero-case" data-album-title="${escapeHtml(title)}">
				<div class="hero-case-tray" aria-hidden="true"></div>
				<div class="hero-case-gap" aria-hidden="true"></div>
				<div class="hero-disc-wrap" aria-hidden="true">
					<div class="hero-disc">
						<div class="hero-disc-sheen"></div>
						<img class="hero-disc-label" src="${imgSrc}" data-empty="${imgSrc ? 'false' : 'true'}" alt="">
						<div class="hero-disc-ring"></div>
						<div class="hero-disc-hole"></div>
					</div>
				</div>
				<div class="hero-sleeve">
					${imgSrc ? `<img class="hero-art" src="${imgSrc}" alt="">` : '<div class="hero-art"></div>'}
					<div class="hero-sleeve-edge" aria-hidden="true"></div>
					<div class="hero-sleeve-tabs" aria-hidden="true"></div>
					<div class="hero-sleeve-gloss" aria-hidden="true"></div>
				</div>
			</div>`;
	} else if (caseStyle === 'tape') {
		artBlock = buildTapeShellHtml(imgSrc, title, subtitle);
	} else {
		artBlock = imgSrc
			? `<img class="hero-art" src="${imgSrc}" alt="">`
			: '<div class="hero-art"></div>';
	}
	box.innerHTML = `${artBlock}
		<div class="hero-meta">
			<h2>${escapeHtml(title)}</h2>
			<div class="hero-sub${onSubtitleClick ? ' is-link' : ''}">${escapeHtml(subtitle ?? '')}</div>
			<div class="hero-line">${escapeHtml(meta ?? '')}</div>
			<div class="hero-actions"></div>
		</div>`;
	if (onSubtitleClick) {
		box.querySelector('.hero-sub').addEventListener('click', onSubtitleClick);
	}
	const row = box.querySelector('.hero-actions');
	for (const action of actions) {
		const button = document.createElement('button');
		button.type = 'button';
		button.className = action.kind === 'primary' ? 'am-play' : 'am-circle';
		button.innerHTML = action.label;
		button.title = action.title ?? '';
		button.addEventListener('click', action.onClick);
		row.appendChild(button);
	}
	return box;
}

function heroActions(onPlay, onShuffle) {
	return [
		{ label: svgUse('ic-shuffle'), title: '随机播放', onClick: onShuffle },
		{ label: `${svgUse('ic-play', 'am-glyph')}<span>播放</span>`, kind: 'primary', title: '播放', onClick: onPlay },
	];
}

function trackList(tracks, label, showArtist = false) {
	if (!tracks.length) {
		return empty('没有可显示的曲目');
	}
	const list = document.createElement('div');
	list.className = 'tracks';
	tracks.forEach((track, index) => {
		const row = document.createElement('div');
		row.className = 'track-row';
		row.dataset.trackId = track.id;
		const sub = showArtist && track.artist ? `<span class="track-artist-sub">${escapeHtml(track.artist)}</span>` : '';
		const rowNum = showArtist ? index + 1 : (track.trackNumber || index + 1);
		row.innerHTML = `
			<span class="track-index-cell">
				<span class="track-index-num">${rowNum}</span>
				<span class="track-row-eq">${eqHtml()}</span>
				<span class="track-row-play">${svgUse('ic-play')}</span>
			</span>
			<span class="track-title-wrap">
				<span class="track-title" title="${escapeHtml(track.title)}">${escapeHtml(track.title)}</span>
				${sub}
			</span>
			<span class="track-time">${formatMs(track.durationMs)}</span>
			<button class="track-more" type="button" title="播放">${svgUse('ic-more')}</button>`;
		row.addEventListener('click', () => send({ type: 'playTrack', trackId: track.id, tracks, label }));
		list.appendChild(row);
	});
	return list;
}

function sectionTitle(text, count) {
	const head = document.createElement('h3');
	head.className = 'section-title';
	head.textContent = count === undefined ? text : `${text} · ${count}`;
	return head;
}

function updateDetailTracksInPlace(kind, id, rows) {
	const slot = document.getElementById('detail-tracks-slot');
	if (!slot) {
		return false;
	}
	if (kind === 'album') {
		const album = library && (library.albums || []).find((a) => a.id === id);
		if (!album) {
			return false;
		}
		const line = document.querySelector('.detail .hero-line');
		if (line) {
			line.textContent = [album.year, `${rows.length} 首歌曲`].filter(Boolean).join(' · ');
		}
		slot.replaceChildren(trackList(rows, album.title));
		markPlayingRow();
		return true;
	}
	if (kind === 'playlist') {
		const playlist = library && (library.playlists || []).find((p) => p.id === id);
		if (!playlist) {
			return false;
		}
		const line = document.querySelector('.detail .hero-line');
		if (line) {
			line.textContent = `${rows.length} 首歌曲`;
		}
		slot.replaceChildren(trackList(rows, playlist.name, true));
		markPlayingRow();
		return true;
	}
	return false;
}

function renderDetail() {
	el('play-all').style.display = 'none';
	el('shuffle-all').style.display = 'none';
	el('album-view-toggle').hidden = true;
	el('album-sort').hidden = true;
	el('count').textContent = '';
	scroller().onscroll = null;

	const container = document.createElement('div');
	container.className = 'detail';
	const songs = library.songs || [];

	// Artist detail page (Screenshot 5 style atmospheric banner + albums + compact top songs)
	if (detail.kind === 'artist') {
		const name = detail.name;
		const albums = (library.albums || []).filter((a) => (a.primaryArtist || a.artist || '').trim() === name);
		const own = songs.filter((s) => (s.primaryArtist || s.artist || '').trim() === name);
		const artUrl = albums.find((a) => a.artworkUrl)?.artworkUrl || own.find((s) => s.artworkUrl)?.artworkUrl;
		el('title').textContent = name;

		const banner = document.createElement('section');
		banner.className = 'artist-hero';
		banner.innerHTML = `
			<div class="artist-hero-bg" ${artUrl ? `style="background-image:url('${artSize(artUrl, 600)}')"` : ''}></div>
			<div class="artist-hero-content">
				${artUrl ? `<img class="artist-hero-avatar" src="${artSize(artUrl, 240)}" alt="">` : ''}
				<h2 class="artist-hero-name">${escapeHtml(name)}</h2>
				<div class="artist-hero-meta">${own.length} 首歌曲 · ${albums.length} 张专辑</div>
				<div class="artist-hero-actions">
					<button class="artist-circle-btn" data-act="shuffle" type="button" title="随机播放">${svgUse('ic-shuffle')}</button>
					<button class="artist-play-big" data-act="play" type="button" title="播放全部">${svgUse('ic-play')}</button>
				</div>
			</div>`;
		banner.querySelector('[data-act="play"]').addEventListener('click', () => send({ type: 'playArtist', name }));
		banner
			.querySelector('[data-act="shuffle"]')
			.addEventListener('click', () => send({ type: 'playArtist', name, shuffled: true }));
		container.appendChild(banner);

		if (own.length) {
			container.appendChild(sectionTitle('热门歌曲', own.length));
			container.appendChild(renderCompactSongs(own.slice(0, 12), name));
		}

		if (albums.length) {
			container.appendChild(sectionTitle('专辑', albums.length));
			const grid = document.createElement('div');
			grid.className = 'grid';
			for (const album of albums) {
				grid.appendChild(
					card(
						album.artworkUrl,
						album.title,
						album.year || album.artist,
						(fly) => openDetail({ kind: 'album', id: album.id, label: album.title }, 'artists', fly),
						() => send({ type: 'playAlbum', albumId: album.id, title: album.title }),
					),
				);
			}
			container.appendChild(grid);
		}

		if (own.length > 12) {
			container.appendChild(sectionTitle('全部歌曲', own.length));
			container.appendChild(trackList(own, name, true));
		}

		content.replaceChildren(container);
		if (pendingFlyTransition) {
			const fly = pendingFlyTransition;
			pendingFlyTransition = null;
			const targetAvatar = container.querySelector('.artist-hero-avatar');
			runFlyCoverTransition(fly, targetAvatar, '50%');
		}
		markPlayingRow();
		return;
	}

	// Album detail page (full-bleed atmospheric banner like Artist page)
	if (detail.kind === 'album') {
		const album = (library.albums || []).find((a) => a.id === detail.id);
		if (!album) {
			content.replaceChildren(empty('找不到这张专辑'));
			return;
		}
		el('title').textContent = album.title;

		const metaParts = [album.year, detailTracks ? `${detailTracks.length} 首歌曲` : album.trackCount ? `${album.trackCount} 首歌曲` : ''].filter(Boolean);
		const artistName = (album.artist || '').trim();
		const targetArtist = (album.primaryArtist || artistName).trim();
		const hasArtist = targetArtist && (library.artists || []).some((a) => a.name === targetArtist);

		const banner = document.createElement('section');
		banner.className = 'album-hero';
		if (album.artworkUrl) {
			banner.innerHTML = `<div class="album-hero-bg" style="background-image:url('${artSize(album.artworkUrl, 600)}')"></div>`;
		}
		const viewMode = effectiveAlbumView();
		const caseStyle = viewMode === 'shelf' ? 'cd' : viewMode === 'tape' ? 'tape' : 'plain';
		banner.appendChild(
			hero(
				album.artworkUrl,
				album.title,
				album.artist,
				metaParts.join(' · '),
				heroActions(
					() => send({ type: 'playAlbum', albumId: album.id, title: album.title }),
					() => send({ type: 'playAlbum', albumId: album.id, title: album.title, shuffled: true }),
				),
				hasArtist ? () => openDetail({ kind: 'artist', name: targetArtist, label: targetArtist }, detailFrom) : null,
				{ caseStyle },
			),
		);
		container.appendChild(banner);
		const albumSlot = document.createElement('div');
		albumSlot.id = 'detail-tracks-slot';
		albumSlot.appendChild(detailTracks === null ? empty('正在读取曲目…') : trackList(detailTracks, album.title));
		container.appendChild(albumSlot);
		content.replaceChildren(container);
		const caseEl = container.querySelector('.hero-case');
		const alreadyOpened = openedAlbumCaseId === album.id;
		const triggerOpenAlbum = () => {
			if (!caseEl || !caseEl.isConnected) {
				return;
			}
			openedAlbumCaseId = album.id;
			caseEl.classList.remove('is-flying-prep');
			caseEl.classList.add('is-open-flourish', 'is-opened');
		};
		if (caseStyle === 'cd') {
			if (alreadyOpened && !pendingFlyTransition) {
				if (caseEl) {
					caseEl.classList.add('is-opened');
				}
			} else if (pendingFlyTransition) {
				const fly = pendingFlyTransition;
				pendingFlyTransition = null;
				if (caseEl) {
					caseEl.classList.add('is-flying-prep');
				}
				const targetSleeve = container.querySelector('.hero-sleeve');
				runFlyCoverTransition(fly, targetSleeve, '2px 7px 7px 2px', null, null, triggerOpenAlbum);
			} else {
				requestAnimationFrame(() => requestAnimationFrame(triggerOpenAlbum));
			}
		} else if (pendingFlyTransition) {
			const fly = pendingFlyTransition;
			pendingFlyTransition = null;
			const targetBox = container.querySelector(caseStyle === 'tape' ? '.hero-tape' : '.hero-art');
			runFlyCoverTransition(fly, targetBox, '10px');
		} else if (suppressHeroEnterAnim && caseStyle === 'tape') {
			const tapeBox = container.querySelector('.hero-tape');
			if (tapeBox) {
				tapeBox.classList.add('is-fly-settled');
			}
		}
		markPlayingRow();
		requestDetailTracks('album', album.id);
		return;
	}

	// Playlist detail page (full-bleed atmospheric banner)
	const playlist = (library.playlists || []).find((p) => p.id === detail.id);
	if (!playlist) {
		content.replaceChildren(empty('找不到这个歌单'));
		return;
	}
	el('title').textContent = playlist.name;

	const plBanner = document.createElement('section');
	plBanner.className = 'album-hero';
	if (playlist.artworkUrl) {
		plBanner.innerHTML = `<div class="album-hero-bg" style="background-image:url('${artSize(playlist.artworkUrl, 600)}')"></div>`;
	}
	plBanner.appendChild(
		hero(
			playlist.artworkUrl,
			playlist.name,
			'歌单',
			detailTracks ? `${detailTracks.length} 首歌曲` : '',
			heroActions(
				() => send({ type: 'playPlaylist', playlistId: playlist.id, title: playlist.name }),
				() => send({ type: 'playPlaylist', playlistId: playlist.id, title: playlist.name, shuffled: true }),
			),
		),
	);
	container.appendChild(plBanner);
	const plSlot = document.createElement('div');
	plSlot.id = 'detail-tracks-slot';
	plSlot.appendChild(detailTracks === null ? empty('正在读取曲目…') : trackList(detailTracks, playlist.name, true));
	container.appendChild(plSlot);
	content.replaceChildren(container);
	if (pendingFlyTransition) {
		const fly = pendingFlyTransition;
		pendingFlyTransition = null;
		runFlyCoverTransition(fly);
	}
	markPlayingRow();
	requestDetailTracks('playlist', playlist.id);
}

function requestDetailTracks(kind, id) {
	const key = `${kind}:${id}`;
	if (tracksCache.has(key)) {
		detailTracksKey = key;
		detailTracks = tracksCache.get(key);
		return;
	}
	if (detailTracksKey === key) {
		return;
	}
	detailTracksKey = key;
	// Keep locally-derived album tracks visible while background fetch fills any gaps.
	send({ type: 'tracks', kind, id });
}

// ---------------------------------------------------------------- lyrics & now playing

let nowHideTimer = null;

function applyNowVisibility(persist = true, animate = true) {
	const nowEl = el('now');
	if (nowHideTimer) {
		clearTimeout(nowHideTimer);
		nowHideTimer = null;
	}
	if (nowVisible) {
		lastNowRatio = -1;
		updateNow();
		syncProgressUi();
		requestLyrics();
		if (nowEl.hidden) {
			nowEl.hidden = false;
			if (animate) {
				// Force initial hidden transform before transitioning to is-open
				void nowEl.offsetHeight;
			}
		}
	}
	if (!animate) {
		nowEl.classList.add('no-anim');
	}
	nowEl.classList.toggle('is-open', !!nowVisible);
	document.body.classList.toggle('is-now-open', !!nowVisible);
	nowEl.setAttribute('aria-hidden', nowVisible ? 'false' : 'true');
	if (!nowVisible) {
		if (animate) {
			nowHideTimer = setTimeout(() => {
				nowHideTimer = null;
				if (!nowVisible) {
					nowEl.hidden = true;
				}
			}, 340);
		} else {
			nowEl.hidden = true;
		}
	}
	if (!animate) {
		requestAnimationFrame(() => {
			requestAnimationFrame(() => {
				nowEl.classList.remove('no-anim');
			});
		});
	}
	if (persist) {
		saveUiState(true);
	}
	if (nowVisible) {
		updateLyricsPosition(true);
		if (animate) {
			setTimeout(() => updateLyricsPosition(true), 60);
		}
	}
}

function requestLyrics() {
	if (!state || !state.trackId) {
		lyrics = null;
		lyricsTrackId = null;
		lyricsStatus = 'idle';
		renderLyrics();
		return;
	}
	if (state.trackId === lyricsTrackId && lyricsStatus !== 'idle') {
		renderLyrics();
		return;
	}
	lyricsTrackId = state.trackId;
	lyrics = null;
	lyricsStatus = 'loading';
	lyricsActiveLine = -1;
	renderLyrics();
	send({
		type: 'lyrics',
		trackId: state.trackId,
		title: state.title,
		artist: state.artist,
		album: state.album,
		durationMs: state.durationMs,
	});
}

function renderLyrics() {
	fillLyrics(el('now-lyrics'), el('now-lyrics-source'), null);
	if (sideMode === 'lyrics') {
		fillLyrics(el('side-body'), null, '歌词');
	}
	lyricsActiveLine = -1;
	updateLyricsPosition(true);
}

function fillLyrics(body, sourceEl, fixedSource) {
	if (!body) {
		return;
	}
	if (sourceEl) {
		sourceEl.textContent = fixedSource ?? (lyrics && lyrics.source ? `歌词 · ${lyrics.source}` : '');
	}
	if ((!state || !state.trackId) && !lyricsTrackId) {
		body.replaceChildren(empty('未在播放'));
		return;
	}
	if (lyricsStatus === 'loading') {
		body.replaceChildren(empty('正在获取歌词…'));
		return;
	}
	if (lyricsStatus === 'empty' || !lyrics || !lyrics.lines || !lyrics.lines.length) {
		body.replaceChildren(empty('暂无歌词'));
		return;
	}
	const list = document.createElement('div');
	list.className = 'lyric-lines';
	lyrics.lines.forEach((line, index) => {
		const element = document.createElement('p');
		element.className = lyrics.synced ? 'lyric-line' : 'lyric-line is-plain';
		if (typeof line.timeMs === 'number') {
			element.classList.add('is-seekable');
			element.addEventListener('click', () => {
				commitSeek(line.timeMs);
			});
		}
		if (line.text) {
			element.textContent = line.text;
		} else {
			// Apple Music animated pulsing dots for instrumental interludes (Screenshot 4)
			element.innerHTML = '<span class="lyric-dots" aria-hidden="true"><span></span><span></span><span></span></span>';
		}
		element.dataset.index = String(index);
		list.appendChild(element);
	});
	body.replaceChildren(list);
}

/** Uses livePosition() so synced lyrics stay locked to audio without 2s poll stutter. */
function updateLyricsPosition(instant = false, overridePosMs = null) {
	if ((!nowVisible && sideMode !== 'lyrics') || !lyrics || !state) {
		return;
	}
	const position = typeof overridePosMs === 'number' ? overridePosMs : (seekPreviewMs !== null ? seekPreviewMs : livePosition());

	// Plain (unsynced) lyrics: keep crisp and scroll proportionally with song progress
	if (!lyrics.synced) {
		const duration = state.durationMs || 0;
		if (duration > 0) {
			const ratio = Math.max(0, Math.min(1, position / duration));
			for (const container of ['now-lyrics', 'side-body']) {
				const visible = container === 'side-body' ? sideMode === 'lyrics' : nowVisible;
				const box = el(container);
				if (!visible || !box) {
					continue;
				}
				const maxScroll = Math.max(0, box.scrollHeight - box.clientHeight);
				if (maxScroll > 0) {
					const targetTop = ratio * maxScroll;
					if (instant) {
						box.scrollTop = targetTop;
					} else if (Math.abs(box.scrollTop - targetTop) > 12) {
						box.scrollTo({ top: targetTop, behavior: 'smooth' });
					}
				}
			}
		}
		return;
	}

	let active = -1;
	for (let index = 0; index < lyrics.lines.length; index += 1) {
		const timeMs = lyrics.lines[index].timeMs;
		if (typeof timeMs === 'number' && timeMs <= position) {
			active = index;
		} else if (typeof timeMs === 'number') {
			break;
		}
	}
	if (active === lyricsActiveLine && !instant) {
		return;
	}
	const jumpInstant = instant || lyricsActiveLine === -1;
	lyricsActiveLine = active;
	for (const container of ['now-lyrics', 'side-body']) {
		const box = el(container);
		if (!box) {
			continue;
		}
		const lines = box.querySelectorAll('.lyric-line');
		if (!lines.length) {
			continue;
		}
		lines.forEach((line, index) => {
			line.classList.toggle('is-active', index === active);
			line.classList.toggle('is-past', active >= 0 && index < active);
		});
		const visible = container === 'side-body' ? sideMode === 'lyrics' : nowVisible;
		if (!visible) {
			continue;
		}
		if (active < 0) {
			// Before first lyric line: scroll cleanly back to top
			if (jumpInstant) {
				box.scrollTop = 0;
			} else {
				box.scrollTo({ top: 0, behavior: 'smooth' });
			}
			continue;
		}
		const target = lines[active];
		if (target) {
			const computeTop = () => Math.max(0, target.offsetTop - box.clientHeight / 2 + target.clientHeight / 2);
			if (jumpInstant) {
				box.scrollTop = computeTop();
				if (box.clientHeight === 0) {
					requestAnimationFrame(() => {
						box.scrollTop = computeTop();
					});
				}
			} else {
				box.scrollTo({ top: computeTop(), behavior: 'smooth' });
			}
		}
	}
}

// ---------------------------------------------------------------- right sidebar

function openSide(mode) {
	if (sideMode === mode) {
		closeSide();
		return;
	}
	sideMode = mode;
	saveUiState(true);
	renderSide();
}

function closeSide() {
	sideMode = null;
	saveUiState(true);
	renderSide();
}

function resetSideQueueCache() {
	lastSideQueueSig = '';
	lastSideQueueItemsSig = '';
	lastSideQueueIndex = -2;
}

function renderSide() {
	const panel = el('side');
	panel.hidden = sideMode === null;
	el('side-queue').classList.toggle('is-on', sideMode === 'queue');
	el('side-lyrics').classList.toggle('is-on', sideMode === 'lyrics');
	document.querySelector('.app').classList.toggle('has-side', sideMode !== null);
	if (sideMode !== 'queue') {
		resetSideQueueCache();
	}
	if (sideMode === null) {
		return;
	}
	if (sideMode === 'lyrics') {
		el('side-title').textContent = '歌词';
		renderLyrics();
		requestLyrics();
		return;
	}
	el('side-title').textContent = '接下来播放';
	renderSideQueue();
}

function renderSideQueue() {
	const body = el('side-body');
	if (!queue.length) {
		resetSideQueueCache();
		body.replaceChildren(empty('队列为空，先在歌曲页点击一首歌'));
		return;
	}
	const paused = !state || state.paused;
	const currentTrack =
		queueIndex >= 0 && queueIndex < queue.length ? queue[queueIndex] : null;
	const nextTrack =
		queueIndex >= 0 && queueIndex + 1 < queue.length ? queue[queueIndex + 1] : null;
	let artworkCount = 0;
	let itemsHash = queue.length;
	for (let i = 0; i < queue.length; i += 1) {
		const track = queue[i];
		const id = track && track.id ? String(track.id) : '';
		const hasArt = track && track.artworkUrl ? 1 : 0;
		if (hasArt) {
			artworkCount += 1;
		}
		itemsHash = (itemsHash * 31 + i) | 0;
		for (let j = 0; j < id.length; j += 1) {
			itemsHash = (itemsHash * 31 + id.charCodeAt(j)) | 0;
		}
		itemsHash = (itemsHash * 31 + hasArt) | 0;
	}
	const itemsSig = `${queue.length}|${itemsHash}|${artworkCount}`;
	const sig = [
		itemsSig,
		currentTrack && currentTrack.id ? currentTrack.id : '',
		nextTrack && nextTrack.id ? nextTrack.id : '',
		queueIndex,
		paused ? '1' : '0',
	].join('|');
	const existingList = body.querySelector('.side-list');
	if (existingList && sig === lastSideQueueSig) {
		return;
	}
	if (existingList && itemsSig === lastSideQueueItemsSig) {
		for (const row of existingList.querySelectorAll('.side-row.is-current')) {
			row.classList.remove('is-current');
		}
		const activeRow = queueIndex >= 0 ? existingList.children[queueIndex] : null;
		if (activeRow) {
			activeRow.classList.add('is-current');
			const eq = activeRow.querySelector('.eq');
			if (eq) {
				eq.classList.toggle('is-paused', paused);
			}
		}
		if (queueIndex >= 0 && queueIndex !== lastSideQueueIndex && activeRow) {
			body.scrollTop = Math.max(0, activeRow.offsetTop - 8);
		}
		lastSideQueueSig = sig;
		lastSideQueueItemsSig = itemsSig;
		lastSideQueueIndex = queueIndex;
		return;
	}
	const list = document.createElement('div');
	list.className = 'side-list';
	queue.forEach((track, index) => {
		const row = document.createElement('div');
		row.className = 'side-row';
		row.dataset.index = String(index);
		if (index === queueIndex) {
			row.classList.add('is-current');
		}
		const art = track.artworkUrl
			? `<img class="side-thumb" src="${artSize(track.artworkUrl, 96)}" alt="" loading="lazy">`
			: '<div class="side-thumb"></div>';
		row.innerHTML = `
			<div class="side-thumb-wrap">
				${art}
				<span class="side-eq">${eqHtml()}</span>
			</div>
			<div class="side-meta">
				<span class="side-name">${escapeHtml(track.title)}</span>
				<span class="side-sub">${escapeHtml(track.artist)}</span>
			</div>
			<span class="side-time">${formatMs(track.durationMs)}</span>`;
		row.addEventListener('click', () => send({ type: 'jump', index }));
		list.appendChild(row);
	});
	body.replaceChildren(list);
	lastSideQueueSig = sig;
	lastSideQueueItemsSig = itemsSig;
	lastSideQueueIndex = queueIndex;
	if (queueIndex >= 0) {
		const scrollToActive = () => {
			const activeRow =
				list.children[queueIndex] || list.querySelector('.side-row.is-current');
			if (!activeRow) {
				return;
			}
			body.scrollTop = Math.max(0, activeRow.offsetTop - 8);
		};
		if (typeof requestAnimationFrame === 'function') {
			requestAnimationFrame(scrollToActive);
		} else {
			scrollToActive();
		}
	}
}

el('side-queue').addEventListener('click', () => openSide('queue'));
el('side-lyrics').addEventListener('click', () => openSide('lyrics'));
el('side-close').addEventListener('click', closeSide);

// ---------------------------------------------------------------- auth gate

function applySignInHint() {
	const status = el('gate-status');
	status.textContent = signInHint ? signInHint.text : auth && auth.running ? '未登录' : '';
	status.classList.toggle('is-waiting', !!(signInHint && signInHint.waiting));
}

function startSignIn() {
	if (signInHint && signInHint.waiting) {
		return;
	}
	signInHint = { text: '正在启动播放器，约 3 秒…', waiting: true };
	applySignInHint();
	send({ type: 'signIn' });
}

function applyAuth() {
	const gate = el('gate');
	const body = el('app-body');
	const dock = el('bar-dock');
	// Wait for the initial auth snapshot from the extension host before showing
	// either the sign-in gate or the app body so returning users never see a
	// 1-frame flash of the login screen or default home page.
	if (auth === null) {
		gate.hidden = true;
		body.hidden = true;
		if (dock) {
			dock.hidden = true;
		}
		return;
	}
	const authorized = !!auth.authorized;
	gate.hidden = authorized;
	body.hidden = !authorized;
	document.querySelector('.app').classList.toggle('is-gated', !authorized);
	if (dock) {
		dock.hidden = !authorized;
	}
	updateAccount(authorized);
	applySignInHint();
}

function updateAccount(authorized) {
	const avatar = el('account-avatar');
	const initial = el('account-initial');
	const name = el('account-name');
	const sub = el('account-sub');
	if (!authorized) {
		avatar.hidden = true;
		initial.hidden = false;
		initial.textContent = '↪';
		name.textContent = '登录';
		sub.textContent = 'Apple Music';
		el('account').title = '登录 Apple Music';
		return;
	}
	const storefront = (settings && settings.storefront ? settings.storefront : '').toUpperCase();
	name.textContent = '我的资料库';
	sub.textContent =
		auth && auth.restoring
			? '正在后台连接音频引擎…'
			: storefront
				? `Apple Music · ${storefront}`
				: 'Apple Music';
	el('account').title = '账号与设置';
	if (auth && auth.avatarUrl) {
		avatar.src = auth.avatarUrl;
		avatar.hidden = false;
		initial.hidden = true;
	} else {
		avatar.hidden = true;
		initial.hidden = false;
		initial.textContent = '♪';
	}
}

// ---------------------------------------------------------------- page rendering

function applyPendingScroll() {
	if (pendingScrollTop === null) {
		return;
	}
	const target = pendingScrollTop;
	pendingScrollTop = null;
	requestAnimationFrame(() => {
		const box = scroller();
		if (!box) {
			return;
		}
		if (!detail && page === 'songs' && library && Array.isArray(library.songs)) {
			const tbody = el('tbody');
			while (tbody && rendered < library.songs.length && box.scrollHeight < target + box.clientHeight + 200) {
				appendSongRows(tbody, library.songs);
			}
		}
		box.scrollTop = target;
	});
}

function render() {
	// Always clean up 3D Cover Flow / Record Shelf when leaving albums or entering detail
	if (detail || page !== 'albums' || !is3dAlbumView()) {
		destroyCoverFlow();
	}

	if (detail) {
		el('back').hidden = false;
		el('title').hidden = true;
		renderDetail();
		applyPendingScroll();
		lazyImageObserver?.disconnect();
		lazyImageObserver = null;
		primeLazyImages(content);
		return;
	}
	el('back').hidden = !(navStack.length > 0 || page === 'settings');
	el('title').hidden = false;

	if (page === 'settings') {
		el('title').textContent = '设置';
		el('play-all').style.display = 'none';
		el('shuffle-all').style.display = 'none';
		el('album-view-toggle').hidden = true;
		el('album-sort').hidden = true;
		el('count').textContent = '';
		scroller().onscroll = null;
		renderSettings();
		applyPendingScroll();
		return;
	}
	if (!library) {
		el('play-all').style.display = 'none';
		el('shuffle-all').style.display = 'none';
		el('album-view-toggle').hidden = true;
		el('album-sort').hidden = true;
		content.replaceChildren(empty(auth && auth.authorized ? '正在读取资料库…' : '请先登录'));
		el('count').textContent = '';
		return;
	}

	const titles = {
		search: '搜索',
		songs: '歌曲',
		albums: '专辑',
		artists: '艺人',
		playlists: '歌单',
		queue: '播放队列',
		settings: '设置',
	};
	el('title').textContent = titles[page] ?? '歌曲';
	el('play-all').style.display = page === 'songs' ? '' : 'none';
	el('shuffle-all').style.display = page === 'songs' ? '' : 'none';
	el('album-view-toggle').hidden = page !== 'albums';
	el('album-sort').hidden = page !== 'albums';
	if (page === 'albums') {
		el('album-sort').value = albumSort;
		const activeView = effectiveAlbumView();
		for (const btn of document.querySelectorAll('#album-view-toggle .seg-btn')) {
			btn.classList.toggle('is-active', btn.dataset.view === activeView);
		}
	}
	rendered = 0;

	if (page === 'search') {
		renderSearch();
	} else if (page === 'songs') {
		renderSongs();
	} else if (page === 'albums') {
		renderAlbums();
	} else if (page === 'artists') {
		renderArtists();
	} else if (page === 'playlists') {
		renderPlaylists();
	} else {
		renderQueue();
	}
	applyPendingScroll();
	lazyImageObserver?.disconnect();
	lazyImageObserver = null;
	primeLazyImages(content);
}

function renderSongs() {
	const songs = library.songs;
	el('count').textContent = `${songs.length} 首`;
	content.innerHTML = `
		<table class="table">
			<colgroup>
				<col class="col-index"><col><col class="col-artist"><col class="col-album"><col class="col-time">
			</colgroup>
			<thead><tr><th></th><th>歌曲</th><th>艺人</th><th>专辑</th><th style="text-align:right">时长</th></tr></thead>
			<tbody id="tbody"></tbody>
		</table>`;
	const tbody = el('tbody');
	// Single delegated click listener instead of 3 closures per song row (2,500+ closures saved).
	tbody.addEventListener('click', (e) => {
		const row = e.target && e.target.closest ? e.target.closest('tr[data-track-id]') : null;
		if (!row) {
			return;
		}
		const idx = Number(row.dataset.songIdx);
		const song = Number.isInteger(idx) ? songs[idx] : undefined;
		if (!song) {
			return;
		}
		const jumpEl = e.target.closest('[data-jump]');
		if (jumpEl) {
			e.stopPropagation();
			if (jumpEl.dataset.jump === 'artist') {
				jumpToArtist(song.primaryArtist || song.artist);
			} else if (jumpEl.dataset.jump === 'album') {
				const match = (library.albums || []).find(
					(a) => a.title === song.album && (!song.artist || a.artist === song.artist),
				);
				if (match) {
					openDetail({ kind: 'album', id: match.id, label: match.title }, 'songs');
				}
			}
			return;
		}
		send({ type: 'playSongs', trackId: song.id, label: '全部歌曲', shuffled: shuffleOn });
	});
	appendSongRows(tbody, songs);
	scroller().onscroll = () => {
		const box = scroller();
		if (box.scrollTop + box.clientHeight > box.scrollHeight - 400) {
			appendSongRows(tbody, songs);
		}
	};
}

function appendSongRows(tbody, songs) {
	const end = Math.min(rendered + CHUNK, songs.length);
	const fragment = document.createDocumentFragment();
	for (let i = rendered; i < end; i++) {
		const song = songs[i];
		const row = document.createElement('tr');
		row.dataset.trackId = song.id;
		row.dataset.songIdx = String(i);
		const thumb = song.artworkUrl
			? `<span class="row-art"><img src="${artSize(song.artworkUrl, 96)}" alt="" loading="lazy" decoding="async"></span>`
			: `<span class="row-number">${i + 1}</span>`;
		row.innerHTML = `
			<td class="col-index">
				<div class="col-index-inner">
					${thumb}
					<span class="row-eq-overlay">${eqHtml()}</span>
					<span class="row-play">${svgUse('ic-play')}</span>
				</div>
			</td>
			<td class="col-title" title="${escapeHtml(song.title)}">${escapeHtml(song.title)}</td>
			<td class="col-artist"><span class="col-link" data-jump="artist">${escapeHtml(song.artist)}</span></td>
			<td class="col-album"><span class="col-link" data-jump="album">${escapeHtml(song.album)}</span></td>
			<td class="col-time">${formatMs(song.durationMs)}</td>`;
		fragment.appendChild(row);
	}
	rendered = end;
	tbody.appendChild(fragment);
	primeLazyImages(tbody);
	markPlayingRow();
}

function markPlayingRow() {
	const currentId = state && state.trackId ? state.trackId : null;
	const paused = !state || state.paused;

	// Targeted DOM update: only touch previously-playing and newly-playing rows instead of scanning all 800+ rows.
	for (const prev of document.querySelectorAll('.playing[data-track-id]')) {
		if (!currentId || prev.dataset.trackId !== currentId) {
			prev.classList.remove('playing');
		}
	}
	if (currentId) {
		const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(currentId) : currentId.replace(/"/g, '\\"');
		for (const hit of document.querySelectorAll(`[data-track-id="${escaped}"]`)) {
			hit.classList.add('playing');
			for (const eq of hit.querySelectorAll('.eq')) {
				eq.classList.toggle('is-paused', paused);
			}
		}
	}
	const disc = document.querySelector('.hero-case .hero-disc');
	if (disc) {
		const caseWrap = disc.closest('.hero-case');
		const albumTitle = (caseWrap && caseWrap.dataset.albumTitle) || '';
		const matchesAlbum = !paused && !!state && !!state.album && state.album.trim() === albumTitle.trim();
		disc.classList.toggle('is-spinning', matchesAlbum);
	}
	const heroTape = document.querySelector('.hero-tape');
	if (heroTape) {
		const albumTitle = heroTape.dataset.albumTitle || '';
		const matchesAlbum = !paused && !!state && !!state.album && state.album.trim() === albumTitle.trim();
		heroTape.classList.toggle('is-spinning', matchesAlbum);
	}
}

function sortedAlbums(albums) {
	const list = (albums || []).slice();
	const cmp = (a, b) => (a || '').localeCompare(b || '', undefined, { sensitivity: 'base', numeric: true });
	if (albumSort === 'artist') {
		return list.sort((a, b) => cmp(a.artist, b.artist) || cmp(a.title, b.title));
	}
	if (albumSort === 'year') {
		return list.sort((a, b) => Number(b.year || 0) - Number(a.year || 0) || cmp(a.title, b.title));
	}
	return list.sort((a, b) => cmp(a.title, b.title) || cmp(a.artist, b.artist));
}

function renderAlbums() {
	const albums = sortedAlbums(library.albums);
	el('count').textContent = `${albums.length} 张`;
	scroller().onscroll = null;
	destroyCoverFlow();

	const returnFly = pendingReturnFly;
	pendingReturnFly = null;

	const viewMode = effectiveAlbumView();
	if (is3dAlbumView(viewMode) && albums.length) {
		if (returnFly && returnFly.albumId) {
			const matchIdx = albums.findIndex((a) => a.id === returnFly.albumId);
			if (matchIdx >= 0) {
				lastCoverFlowPos = matchIdx;
			}
		}
		scroller().classList.add('is-coverflow');
		coverFlow = new CoverFlow(albums, lastCoverFlowPos, viewMode);
		content.replaceChildren(coverFlow.mount());
		// Measure synchronously now that stage is in the DOM so 3D rect is exact on frame 0
		coverFlow.measureSize();
		coverFlow.paint();
		coverFlow.upgradeCenterRetina();
		if (returnFly) {
			if (viewMode === 'tape' && returnFly.isTape) {
				runTapeReturnTransition(returnFly, coverFlow);
			} else {
				const targetNode = coverFlow.nodeForIndex(Math.round(coverFlow.pos));
				const targetArt = targetNode ? targetNode.querySelector('.cf-art') : null;
				runFlyCoverTransition(returnFly, targetArt, viewMode === 'shelf' ? '2px' : '5px', targetNode, coverFlow.wrap);
			}
		}
		return;
	}
	const grid = document.createElement('div');
	grid.className = 'grid';
	for (const album of albums) {
		const cardEl = card(
			album.artworkUrl,
			album.title,
			album.artist,
			(fly) => openDetail({ kind: 'album', id: album.id, label: album.title }, 'albums', fly),
			() => send({ type: 'playAlbum', albumId: album.id, title: album.title }),
		);
		cardEl.dataset.albumId = album.id;
		grid.appendChild(cardEl);
	}
	content.replaceChildren(albums.length ? grid : empty('资料库里没有专辑'));
	if (pendingScrollTop === null && typeof savedListScroll.albums === 'number' && savedListScroll.albums > 0) {
		scroller().scrollTop = savedListScroll.albums;
	}
	if (returnFly && returnFly.kind === 'album' && returnFly.albumId) {
		const targetCard = Array.from(grid.children).find((n) => n.dataset.albumId === returnFly.albumId);
		if (targetCard) {
			const r = targetCard.getBoundingClientRect();
			if (r.bottom <= 0 || r.top >= window.innerHeight) {
				targetCard.scrollIntoView({ block: 'center' });
			}
			const targetArt = targetCard.querySelector('.card-art');
			if (targetArt) {
				runFlyCoverTransition(returnFly, targetArt, '8px', null, grid);
			}
		}
	}
}

function renderArtists() {
	const artists = library.artists;
	el('count').textContent = `${artists.length} 位`;
	scroller().onscroll = null;
	const returnFly = pendingReturnFly;
	pendingReturnFly = null;
	const grid = document.createElement('div');
	grid.className = 'artist-grid';
	for (const artist of artists) {
		grid.appendChild(artistCard(artist, 'artists'));
	}
	content.replaceChildren(artists.length ? grid : empty('资料库里没有艺人'));
	if (pendingScrollTop === null && typeof savedListScroll.artists === 'number' && savedListScroll.artists > 0) {
		scroller().scrollTop = savedListScroll.artists;
	}
	if (returnFly && returnFly.kind === 'artist' && returnFly.artistName) {
		const targetCard = Array.from(grid.children).find((n) => n.dataset.artistName === returnFly.artistName);
		if (targetCard) {
			const r = targetCard.getBoundingClientRect();
			if (r.bottom <= 0 || r.top >= window.innerHeight) {
				targetCard.scrollIntoView({ block: 'center' });
			}
			const targetArt = targetCard.querySelector('.artist-card-art');
			if (targetArt) {
				runFlyCoverTransition(returnFly, targetArt, '50%', null, grid);
			}
		}
	}
}

function renderPlaylists() {
	const playlists = library.playlists;
	el('count').textContent = `${playlists.length} 个`;
	scroller().onscroll = null;
	const grid = document.createElement('div');
	grid.className = 'grid';
	for (const playlist of playlists) {
		grid.appendChild(
			card(
				playlist.artworkUrl,
				playlist.name,
				'播放列表',
				(fly) => openDetail({ kind: 'playlist', id: playlist.id, label: playlist.name }, 'playlists', fly),
				() => send({ type: 'playPlaylist', playlistId: playlist.id, title: playlist.name }),
			),
		);
	}
	content.replaceChildren(playlists.length ? grid : empty('资料库里没有歌单'));
}

function card(artworkUrl, title, subtitle, onOpen, onPlay) {
	const wrapper = document.createElement('div');
	wrapper.className = 'card';
	const art = artworkUrl
		? `<img class="card-art" src="${artSize(artworkUrl, 360)}" alt="" loading="lazy">`
		: '<div class="card-art"></div>';
	wrapper.innerHTML = `
		<div class="card-art-wrap">
			${art}
			<div class="card-overlay">
				<button class="card-play" type="button" title="播放">${svgUse('ic-play')}</button>
				<button class="card-more" type="button" title="详情">${svgUse('ic-more')}</button>
			</div>
		</div>
		<div class="card-title" title="${escapeHtml(title)}">${escapeHtml(title)}</div>
		<div class="card-sub" title="${escapeHtml(subtitle ?? '')}">${escapeHtml(subtitle ?? '')}</div>`;
	wrapper.addEventListener('click', () => {
		const img = wrapper.querySelector('.card-art');
		const rect = img ? img.getBoundingClientRect() : null;
		onOpen(rect && artworkUrl ? { rect, src: artSize(artworkUrl, 600), radius: '8px' } : null);
	});
	wrapper.querySelector('.card-play').addEventListener('click', (event) => {
		event.stopPropagation();
		onPlay();
	});
	wrapper.querySelector('.card-more').addEventListener('click', (event) => {
		event.stopPropagation();
		onOpen();
	});
	return wrapper;
}

function empty(text) {
	const div = document.createElement('div');
	div.className = 'empty';
	div.textContent = text;
	return div;
}

const STALE_MS = 24 * 60 * 60 * 1000;

function describeAge(ms) {
	const minutes = Math.floor(ms / 60000);
	if (minutes < 1) {
		return '刚刚';
	}
	if (minutes < 60) {
		return `${minutes} 分钟前`;
	}
	const hours = Math.floor(minutes / 60);
	if (hours < 24) {
		return `${hours} 小时前`;
	}
	return `${Math.floor(hours / 24)} 天前`;
}

function libraryHint(counts) {
	const age = Date.now() - counts.fetchedAt;
	const lines = [
		`${counts.songs} 首 · ${counts.albums} 张专辑 · ${counts.playlists} 个歌单`,
		`更新于 ${new Date(counts.fetchedAt).toLocaleString()}（${describeAge(age)}）`,
	];
	if (age > STALE_MS) {
		lines.push('已超过一天，建议刷新');
	}
	return lines.join('\n');
}

function renderSettings() {
	const authorized = !!auth && auth.authorized;
	const counts = settings && settings.library;
	const wrapper = document.createElement('div');
	wrapper.className = 'settings';

	const row = (label, hint, valueHtml, buttons, select = null) => {
		const element = document.createElement('div');
		element.className = 'setting-row';
		element.innerHTML = `<div class="setting-label">${escapeHtml(label)}${
			hint ? `<span class="hint">${escapeHtml(hint)}</span>` : ''
		}</div><div class="setting-value">${valueHtml}</div>`;
		if (select) {
			const control = document.createElement('select');
			control.className = 'am-select setting-select';
			for (const opt of select.options) {
				const o = document.createElement('option');
				o.value = opt.value;
				o.textContent = opt.label;
				if (opt.disabled) {
					o.disabled = true;
				}
				control.appendChild(o);
			}
			control.value = select.value;
			control.addEventListener('change', () => select.onChange(control.value));
			element.appendChild(control);
		}
		for (const button of buttons ?? []) {
			const control = document.createElement('button');
			control.textContent = button.text;
			if (button.danger) {
				control.className = 'danger';
			}
			control.addEventListener('click', button.onClick);
			element.appendChild(control);
		}
		wrapper.appendChild(element);
	};

	row(
		'账号',
		authorized ? '已登录，可播放资料库' : '未登录',
		authorized ? '已登录' : '未登录',
		authorized
			? [{ text: '退出登录', danger: true, onClick: () => send({ type: 'signOut' }) }]
			: [{ text: '登录', onClick: () => send({ type: 'signIn' }) }],
	);

	row('资料库', counts ? libraryHint(counts) : '尚未加载，建议刷新一次', '', [
		{ text: '刷新', onClick: () => send({ type: 'refresh' }) },
	]);

	const backendOpts =
		Array.isArray(settings?.backendOptions) && settings.backendOptions.length
			? settings.backendOptions.map((opt) => ({ ...opt, disabled: opt.available === false }))
			: [{ value: 'auto', label: '自动' }];
	const engineHint =
		settings?.backendId === 'macos-app'
			? '当前：macOS 原生 Music.app（支持无损音质，免网页登录）'
			: settings?.backendId === 'windows-app'
				? '当前：Apple Music Windows 客户端（后台静默播放，不弹出桌面窗口）'
				: `当前：${settings?.origin ?? '网页引擎'}（跨平台无 App 模式）`;
	if (backendOpts.length > 1) {
		row('播放引擎', engineHint, '', [], {
			value: settings?.backendMode || 'auto',
			options: backendOpts,
			onChange: (value) => send({ type: 'setBackend', value }),
		});
	} else {
		row('播放引擎', engineHint, escapeHtml(settings?.origin ?? ''), []);
	}
	row('地区', '必须与账号一致，否则仅能试听', escapeHtml(settings?.storefront ?? ''), []);
	const isEnMeta = !settings || settings.metadataLanguage !== 'storefront';
	row('元数据语言', '歌名、艺人、专辑的显示语言（歌词始终保持原语言）', '', [], {
		value: isEnMeta ? 'en-US' : 'storefront',
		options: [
			{ value: 'en-US', label: '英文 (en-US)' },
			{ value: 'storefront', label: '跟随地区' },
		],
		onChange: (value) => send({ type: 'setMetadataLanguage', value }),
	});
	row('状态栏', '在右下角显示当前曲目', '', [], {
		value: settings?.showStatusBar === false ? 'hide' : 'show',
		options: [
			{ value: 'show', label: '显示' },
			{ value: 'hide', label: '隐藏' },
		],
		onChange: (value) => send({ type: 'setStatusBar', value: value === 'show' }),
	});
	row('专辑视图', '网格、Cover Flow 3D、实体唱片或磁带', '', [], {
		value: effectiveAlbumView(),
		options: [
			{ value: 'grid', label: '网格' },
			{ value: 'coverflow', label: 'Cover Flow' },
			{ value: 'shelf', label: '实体唱片' },
			{ value: 'tape', label: '磁带' },
		],
		onChange: (value) => {
			albumViewOverride = value;
			saveUiState(true);
			send({ type: 'setAlbumView', value });
		},
	});
	row('播放界面样式', '全屏正在播放页的封面展示方式', '', [], {
		value: effectiveNowStyle(),
		options: [
			{ value: 'cover', label: '经典封面' },
			{ value: 'cd', label: 'CD 旋转' },
			{ value: 'tape', label: '磁带' },
		],
		onChange: (value) => {
			nowStyleOverride = value;
			applyNowStyle();
			saveUiState(true);
			send({ type: 'setNowPlayingStyle', value });
		},
	});

	const counts2 = settings && settings.cache;
	if (counts2) {
		const kb = Math.round(counts2.bytes / 1024);
		row('本地缓存', `歌词 ${counts2.lyrics} · 曲目表 ${counts2.tracks} · 封面 ${counts2.covers}`, `${kb} KB`, [
			{ text: '清空', onClick: () => send({ type: 'clearCache' }) },
		]);
	}

	const failures = settings && settings.failures ? settings.failures : [];
	row(
		'诊断',
		failures.length
			? `最近一次失败：${failures[failures.length - 1].scope} · ${failures[failures.length - 1].message}`
			: '暂无记录的错误',
		failures.length ? `${failures.length} 条` : '0 条',
		[{ text: '打开日志', onClick: () => send({ type: 'showDiagnostics' }) }],
	);

	row('调试端口', '内部使用，修改后需重载窗口', String(settings?.debugPort ?? ''), [
		{ text: '打开设置', onClick: () => send({ type: 'openSettings' }) },
	]);

	content.replaceChildren(wrapper);
}

function renderQueue() {
	el('count').textContent = queue.length ? `${queue.length} 首` : '';
	scroller().onscroll = null;
	if (!queue.length) {
		content.replaceChildren(empty('队列为空，先在歌曲页点击一首歌'));
		return;
	}
	const list = document.createElement('div');
	list.className = 'list';
	queue.forEach((track, index) => {
		const item = document.createElement('div');
		item.className = 'list-item';
		if (index === queueIndex) {
			item.classList.add('is-current');
		}
		const art = track.artworkUrl
			? `<img class="thumb" src="${artSize(track.artworkUrl, 96)}" alt="" loading="lazy">`
			: '<div class="thumb"></div>';
		item.innerHTML = `${art}
			<div class="meta">
				<span class="meta-title">${escapeHtml(track.title)}</span>
				<span class="sub">${escapeHtml(track.artist)}${track.album ? ' — ' + escapeHtml(track.album) : ''}</span>
			</div>`;
		item.addEventListener('click', () => send({ type: 'jump', index }));
		list.appendChild(item);
	});
	content.replaceChildren(list);
}

// ---------------------------------------------------------------- player bar state sync

function updateBar() {
	const has = !!(state && state.trackId);
	const loading = !!(state && state.loading);
	const seekWrap = el('seek-wrap');
	const nowSeekWrap = el('now-seek-wrap');
	if (seekWrap) {
		seekWrap.classList.toggle('is-loading', loading);
	}
	if (nowSeekWrap) {
		nowSeekWrap.classList.toggle('is-loading', loading);
	}
	const pending = playingPhase && playingPhase.phase === 'loading' ? playingPhase : null;
	const barEl = el('bar');
	const idleEl = el('bar-idle');
	const trackEl = el('bar-track');

	const showTrack = has || !!pending;
	barEl.classList.toggle('is-idle', !showTrack);
	idleEl.hidden = showTrack;
	trackEl.hidden = !showTrack;

	if (loading && state) {
		const totalText = formatMs(state.durationMs || 0);
		el('elapsed').textContent = formatMs(0);
		el('remaining').textContent = totalText;
		el('now-elapsed').textContent = '0:00';
		el('now-remaining').textContent = '-' + totalText;
		setScrubRatio('seek-wrap', 'seek', 0, true);
		setScrubRatio('now-seek-wrap', 'now-seek', 0, true);
	}

	if (!has && pending) {
		el('bar-title').textContent = pending.title ?? '正在加载…';
		el('bar-artist').textContent = `${pending.artist ?? ''} · 正在加载…`;
		if (lastBarArtworkUrl !== '') {
			lastBarArtworkUrl = '';
			el('bar-art').removeAttribute('src');
			el('bar-art').dataset.empty = 'true';
		}
		setBtnIcon('toggle', 'ic-pause');
		return;
	}

	if (has) {
		el('bar-title').textContent = state.title || '';
		renderArtistAlbumLinks(el('bar-artist'), state.artist, state.album);
		const thumbUrl = state.artworkUrl ? artSize(state.artworkUrl, 120) : '';
		if (thumbUrl !== lastBarArtworkUrl) {
			lastBarArtworkUrl = thumbUrl;
			if (thumbUrl) {
				el('bar-art').src = thumbUrl;
				el('bar-art').dataset.empty = 'false';
			} else {
				el('bar-art').removeAttribute('src');
				el('bar-art').dataset.empty = 'true';
			}
		}
	} else {
		el('bar-title').textContent = '未在播放';
		el('bar-artist').textContent = '';
		if (lastBarArtworkUrl !== '') {
			lastBarArtworkUrl = '';
			el('bar-art').removeAttribute('src');
			el('bar-art').dataset.empty = 'true';
		}
		lastBarRatio = 0;
		lastNowRatio = 0;
		setScrubRatio('seek-wrap', 'seek', 0, true);
		setScrubRatio('now-seek-wrap', 'now-seek', 0, true);
		el('elapsed').textContent = formatMs(0);
		el('remaining').textContent = formatMs(0);
	}

	const isPlaying = has && !state.paused;
	setBtnIcon('toggle', isPlaying ? 'ic-pause' : 'ic-play');
	setBtnIcon('repeat', repeatMode === 'one' ? 'ic-repeat-one' : 'ic-repeat');
	el('repeat').classList.toggle('is-on', repeatMode !== 'off');
	el('shuffle').classList.toggle('is-on', shuffleOn);

	if (state && typeof state.volume === 'number' && performance.now() >= volumeLockUntil) {
		syncVolumeUi(Math.round(state.volume * 100));
	}

	updateNow();

	if ((nowVisible || sideMode === 'lyrics') && state && state.trackId) {
		if (state.trackId !== lyricsTrackId || lyricsStatus === 'idle') {
			requestLyrics();
		} else if (lyricsStatus === 'ready' && nowVisible && !el('now-lyrics').querySelector('.lyric-lines')) {
			renderLyrics();
		}
	}
	updateLyricsPosition();
}

function updateNowQuality(q) {
	const box = el('now-quality');
	if (!box) {
		return;
	}
	if (!q || !q.codec) {
		box.hidden = true;
		box.replaceChildren();
		return;
	}
	const srKhz = q.sampleRateHz ? `${Number((q.sampleRateHz / 1000).toFixed(1))} kHz` : '';
	const streamParts = [q.codec];
	if (q.streamTier === 'lossy' && q.bitrateKbps) {
		streamParts.push(`${q.bitrateKbps} kbps`);
	} else if (q.bitDepth) {
		streamParts.push(`${q.bitDepth}-bit`);
	}
	if (srKhz) {
		streamParts.push(srKhz);
	}
	const streamText = streamParts.join(' · ');
	const isRealHiRes = q.streamTier === 'hi-res-lossless';
	const isRealLossless = q.streamTier === 'lossless';
	const cat = q.catalogTier;

	const html = [];
	if (isRealHiRes) {
		html.push(
			`<span class="hires-badge" title="符合 Sony / JAS Hi-Res Audio 无损认证标准（≥24-bit / 96 kHz）"><span class="hires-top">Hi-Res</span><span class="hires-bot">AUDIO</span></span>`,
			`<span class="aq-pill is-gold">${escapeHtml(streamText)}</span>`,
		);
	} else if (isRealLossless) {
		html.push(
			`<span class="hires-badge is-silver" title="CD 级无损音频直出（ALAC / FLAC）"><span class="hires-top">CD</span><span class="hires-bot">LOSSLESS</span></span>`,
			`<span class="aq-pill is-lossless">${escapeHtml(streamText)}</span>`,
		);
	} else {
		const streamTip = q.webCapped
			? '当前使用网页端 MusicKit 播放引擎，受浏览器 DRM 限制实际输出为 AAC 256 kbps；接入原生桌面端后将按真实无损/Hi-Res 流显示'
			: '当前播放流格式';
		html.push(
			`<span class="hires-badge is-hq" title="${streamTip}"><span class="hires-top">${escapeHtml(q.codec)}</span><span class="hires-bot">HQ</span></span>`,
			`<span class="aq-pill" title="${streamTip}">${escapeHtml(streamText)}</span>`,
		);
		if (cat === 'hi-res-lossless') {
			html.push(
				`<span class="aq-arrow" aria-hidden="true">·</span>`,
				`<span class="hires-badge is-master-only" title="曲库母带支持 Hi-Res 无损（≥24-bit/96kHz）；当前网页引擎实际输出为 ${escapeHtml(streamText)}"><span class="hires-top">Hi-Res</span><span class="hires-bot">AUDIO</span></span>`,
				`<span class="aq-pill is-gold" title="Apple Music 目录标注此曲目具备 Hi-Res 无损母带，需原生客户端直出">母带 Hi-Res</span>`,
			);
		} else if (cat === 'lossless') {
			html.push(
				`<span class="aq-pill is-lossless" title="Apple Music 目录标注此曲目具备 ALAC 无损母带；当前网页引擎输出为 ${escapeHtml(streamText)}">母带无损</span>`,
			);
		} else if (cat === 'atmos') {
			html.push(
				`<span class="aq-pill is-atmos" title="Apple Music 目录支持杜比全景声；当前网页引擎输出为立体声 ${escapeHtml(streamText)}">Dolby Atmos</span>`,
			);
		}
	}
	box.innerHTML = html.join('');
	box.hidden = false;
}

function updateNow() {
	const artWrap = el('now-art-wrap');
	const bgImg = el('now-bg-img');
	const loading = !!(state && state.loading);
	const seekWrap = el('seek-wrap');
	const nowSeekWrap = el('now-seek-wrap');
	if (seekWrap) {
		seekWrap.classList.toggle('is-loading', loading);
	}
	if (nowSeekWrap) {
		nowSeekWrap.classList.toggle('is-loading', loading);
	}
	if (loading && state) {
		const totalText = formatMs(state.durationMs || 0);
		el('now-elapsed').textContent = '0:00';
		el('now-remaining').textContent = '-' + totalText;
		setScrubRatio('now-seek-wrap', 'now-seek', 0, true);
	}
	if (!state || !state.trackId) {
		el('now-title').textContent = '未在播放';
		el('now-sub').textContent = '';
		if (lastNowArtworkUrl !== '') {
			lastNowArtworkUrl = '';
			el('now-art').removeAttribute('src');
			el('now-cd-label').removeAttribute('src');
			el('now-cd-label').dataset.empty = 'true';
			el('now-tape-art').removeAttribute('src');
			el('now-tape-art').hidden = true;
			bgImg.style.backgroundImage = '';
		}
		el('now-tape-title').textContent = '未在播放';
		el('now-elapsed').textContent = '0:00';
		el('now-remaining').textContent = '-0:00';
		setBtnIcon('now-toggle', 'ic-play');
		artWrap.classList.add('is-paused');
		updateNowQuality(null);
		return;
	}
	el('now-title').textContent = state.title || '';
	renderArtistAlbumLinks(el('now-sub'), state.artist, state.album);
	updateNowQuality(state.audioQuality || null);
	el('now-tape-title').textContent = [state.title, state.artist].filter(Boolean).join(' · ');
	const bigUrl = state.artworkUrl ? artSize(state.artworkUrl, 640) : '';
	const bgUrl = state.artworkUrl ? artSize(state.artworkUrl, 300) : '';
	if (bigUrl !== lastNowArtworkUrl) {
		lastNowArtworkUrl = bigUrl;
		if (!bgImg._ambientCanvas) {
			const c = document.createElement('canvas');
			c.className = 'now-bg-canvas';
			c.width = 64;
			c.height = 64;
			bgImg.appendChild(c);
			bgImg._ambientCanvas = c;
		}
		if (bigUrl) {
			el('now-art').src = bigUrl;
			el('now-cd-label').src = bigUrl;
			el('now-cd-label').dataset.empty = 'false';
			el('now-tape-art').src = bigUrl;
			el('now-tape-art').hidden = false;
			const light = isLightTheme();
			paintAmbientCanvas(bgImg, bgImg._ambientCanvas, bgUrl, light ? 1.18 : 0.58, light ? 1.45 : 1.65);
		} else {
			el('now-art').removeAttribute('src');
			el('now-cd-label').removeAttribute('src');
			el('now-cd-label').dataset.empty = 'true';
			el('now-tape-art').removeAttribute('src');
			el('now-tape-art').hidden = true;
			paintAmbientCanvas(bgImg, bgImg._ambientCanvas, '');
			bgImg.style.backgroundImage = '';
		}
	}
	setBtnIcon('now-toggle', state.paused ? 'ic-play' : 'ic-pause');
	artWrap.classList.toggle('is-paused', !!state.paused);
	el('now-shuffle').classList.toggle('is-on', shuffleOn);
	el('now-repeat').classList.toggle('is-on', repeatMode !== 'off');
	setBtnIcon('now-repeat', repeatMode === 'one' ? 'ic-repeat-one' : 'ic-repeat');
}

function formatMs(ms) {
	if (!ms || ms < 0) {
		return '0:00';
	}
	const total = Math.floor(ms / 1000);
	const minutes = Math.floor(total / 60);
	return `${minutes}:${String(total % 60).padStart(2, '0')}`;
}

function escapeHtml(text) {
	return String(text ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

// Initialize range fills
syncVolumeUi(100);
setScrubRatio('seek-wrap', 'seek', 0, true);
setScrubRatio('now-seek-wrap', 'now-seek', 0, true);
const bootHydrate = window.__INITIAL_HYDRATE__;
if (bootHydrate) {
	delete window.__INITIAL_HYDRATE__;
	applyHydrate(bootHydrate);
	document.body.classList.remove('is-booting');
	send({ type: 'ready', hydrated: true });
} else {
	applyAuth();
	applyNowStyle();
	updateBar();
	document.body.classList.remove('is-booting');
	send({ type: 'ready' });
}
