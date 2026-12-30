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
/** Live AI Radio broadcast state pushed by the extension host. */
let radioState = { enabled: false, phase: 'idle' };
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
	savedState.albumView === 'tape' ||
	savedState.albumView === 'crystal'
		? savedState.albumView
		: null;
let nowStyleOverride =
	savedState.nowStyle === 'cover' || savedState.nowStyle === 'cd' || savedState.nowStyle === 'tape'
		? savedState.nowStyle
		: null;
let navCollapsed = !!savedState.navCollapsed;
let pendingScrollTop = typeof savedState.scrollTop === 'number' && savedState.scrollTop > 0 ? savedState.scrollTop : null;
let viewStateSendTimer = null;

const SETTINGS_TAB_VALUES = ['general', 'appearance', 'radio', 'llm', 'tts', 'advanced'];
let settingsTab = SETTINGS_TAB_VALUES.includes(savedState.settingsTab) ? savedState.settingsTab : 'general';
let radioDirty = false;
let radioLlmDetailsOpen = false;
let selectedLlmProviderId = '';
let selectedTtsProviderId = '';
let radioVoicePreview = { state: 'idle', engineLabel: '', fallbackUsed: false };
let radioProbeState = {
	tts: { busy: false, provider: '', baseUrl: '', result: null },
	llm: { busy: false, baseUrl: '', result: null },
};
let radioLlmTestState = { busy: false, providerId: '', model: '', result: null };
let radioLiveUi = null;
let activeRadioCombo = null;

document.addEventListener('click', (event) => {
	if (activeRadioCombo && !activeRadioCombo.wrap.contains(event.target)) {
		activeRadioCombo.close();
	}
});
document.addEventListener('keydown', (event) => {
	if (event.key === 'Escape' && activeRadioCombo) {
		activeRadioCombo.close();
	}
});

/** Desktop-app capabilities (all false in browser/web mode). */
function canManageLibrary() {
	return !!(settings && settings.capabilities && settings.capabilities.libraryManage);
}
function canSearchCatalog() {
	return !!(settings && settings.capabilities && settings.capabilities.catalogSearch);
}
function canShowForYou() {
	return !!(settings && settings.capabilities && settings.capabilities.forYou);
}

/** "为我推荐" state. */
let forYouData = null;
let forYouLoading = false;
let forYouError = null;

/** Full catalog search state (desktop-app only). */
let searchScope = 'catalog';
let catalogSearchResult = null;
let catalogSearchLoading = false;
let catalogSearchError = null;
let catalogSearchSeq = 0;
let catalogSearchTimer = null;

/** Catalog detail caches. */
const catalogTracksCache = new Map();
const catalogTracksErrors = new Map();
const catalogTracksLoading = new Set();
const catalogArtistCache = new Map();
const catalogArtistErrors = new Map();
const catalogArtistLoading = new Set();

/** Full Apple Music catalog album tracks for library albums (desktop-app only). */
const fullAlbumTracksCache = new Map();
const fullAlbumTracksErrors = new Map();
const fullAlbumTracksLoading = new Set();
let detailAlbumScope = 'library';
let activeAlbumPlayMenu = null;

function closeAlbumPlayMenu() {
	if (!activeAlbumPlayMenu) {
		return;
	}
	const { el: menuEl, onDocClick, onKeyDown, onScroll } = activeAlbumPlayMenu;
	activeAlbumPlayMenu = null;
	document.removeEventListener('mousedown', onDocClick, true);
	document.removeEventListener('keydown', onKeyDown, true);
	window.removeEventListener('resize', onScroll);
	const sc = document.getElementById('main');
	if (sc) {
		sc.removeEventListener('scroll', onScroll, true);
	}
	if (menuEl && menuEl.parentNode) {
		menuEl.parentNode.removeChild(menuEl);
	}
}

function requestFullAlbumTracks(album, force = false) {
	if (!canSearchCatalog() || !album || !album.id) {
		return;
	}
	const id = String(album.id);
	if (!force && fullAlbumTracksCache.has(id)) {
		return;
	}
	if (fullAlbumTracksLoading.has(id)) {
		return;
	}
	fullAlbumTracksLoading.add(id);
	fullAlbumTracksErrors.delete(id);
	send({
		type: 'fullAlbumTracks',
		albumId: id,
		title: album.title,
		artist: album.artist,
		year: album.year,
	});
}

function promptPlayAlbum(album, options = {}) {
	if (!album || !album.id) {
		return;
	}
	const shuffled = !!options.shuffled;
	const beforePlay = typeof options.beforePlay === 'function' ? options.beforePlay : null;
	if (!canSearchCatalog()) {
		if (beforePlay) {
			beforePlay();
		}
		send({ type: 'playAlbum', albumId: album.id, title: album.title, shuffled });
		return;
	}
	const anchor = options.anchor || null;
	if (activeAlbumPlayMenu && activeAlbumPlayMenu.anchor === anchor && activeAlbumPlayMenu.albumId === album.id) {
		closeAlbumPlayMenu();
		return;
	}
	closeAlbumPlayMenu();

	const cachedLib = tracksCache.get(`album:${album.id}`);
	const libCount = Array.isArray(cachedLib) && cachedLib.length
		? cachedLib.length
		: Number(album.trackCount || 0);
	const cachedFull = fullAlbumTracksCache.get(String(album.id));
	const fullCount = cachedFull && Array.isArray(cachedFull.tracks) ? cachedFull.tracks.length : 0;

	const menu = document.createElement('div');
	menu.className = 'album-play-menu';
	menu.setAttribute('role', 'menu');
	const libTitle = shuffled ? '随机播放资料库曲目' : '播放资料库中的曲目';
	const fullTitle = shuffled ? '随机播放完整专辑' : '播放完整专辑';
	const libSub = libCount > 0 ? `仅播放资料库中的 ${libCount} 首歌曲` : '仅播放已加入资料库的歌曲';
	const fullSub = fullCount > 0 ? `Apple Music 完整曲目 · ${fullCount} 首` : '从 Apple Music 播放整张专辑';
	menu.innerHTML = `
		<div class="album-play-menu-head">${escapeHtml(album.title || '播放专辑')}</div>
		<button class="album-play-menu-item" type="button" role="menuitem" data-scope="library">
			<span class="album-play-menu-ic">${svgUse(shuffled ? 'ic-shuffle' : 'ic-play')}</span>
			<span class="album-play-menu-copy">
				<span class="album-play-menu-title">${libTitle}</span>
				<span class="album-play-menu-sub">${libSub}</span>
			</span>
		</button>
		<button class="album-play-menu-item is-accent" type="button" role="menuitem" data-scope="full">
			<span class="album-play-menu-ic">${svgUse('ic-albums')}</span>
			<span class="album-play-menu-copy">
				<span class="album-play-menu-title">${fullTitle}</span>
				<span class="album-play-menu-sub">${fullSub}</span>
			</span>
		</button>`;

	menu.addEventListener('click', (event) => {
		event.stopPropagation();
		const btn = event.target && event.target.closest ? event.target.closest('[data-scope]') : null;
		if (!btn) {
			return;
		}
		const scope = btn.dataset.scope === 'full' ? 'full' : 'library';
		closeAlbumPlayMenu();
		if (beforePlay) {
			beforePlay();
		}
		send({
			type: 'playAlbum',
			albumId: album.id,
			title: album.title,
			shuffled,
			scope,
		});
	});

	document.body.appendChild(menu);
	const vw = window.innerWidth;
	const vh = window.innerHeight;
	const rect = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
	const menuRect = menu.getBoundingClientRect();
	let left = rect ? rect.left + rect.width / 2 - menuRect.width / 2 : vw / 2 - menuRect.width / 2;
	let top = rect ? rect.bottom + 8 : vh / 2 - menuRect.height / 2;
	if (left + menuRect.width > vw - 12) {
		left = vw - menuRect.width - 12;
	}
	if (left < 12) {
		left = 12;
	}
	if (top + menuRect.height > vh - 84) {
		top = rect ? Math.max(12, rect.top - menuRect.height - 8) : Math.max(12, vh - menuRect.height - 84);
	}
	menu.style.left = `${Math.round(left)}px`;
	menu.style.top = `${Math.round(top)}px`;

	const onDocClick = (ev) => {
		if (menu.contains(ev.target) || (anchor && anchor.contains && anchor.contains(ev.target))) {
			return;
		}
		closeAlbumPlayMenu();
	};
	const onKeyDown = (ev) => {
		if (ev.key === 'Escape') {
			closeAlbumPlayMenu();
		}
	};
	const onScroll = () => closeAlbumPlayMenu();
	document.addEventListener('mousedown', onDocClick, true);
	document.addEventListener('keydown', onKeyDown, true);
	window.addEventListener('resize', onScroll);
	const sc = document.getElementById('main');
	if (sc) {
		sc.addEventListener('scroll', onScroll, true);
	}
	activeAlbumPlayMenu = { el: menu, anchor, albumId: album.id, onDocClick, onKeyDown, onScroll };
}

/** Fast library membership indexes + in-flight mutation keys. */
const libByCatalogId = new Map();
const libByNormKey = new Map();
const libById = new Map();
const pendingLibOps = new Set();
const addedCollections = new Set();

function normTextSimple(value) {
	return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ').normalize('NFKC');
}

function normKey(title, artist) {
	return `${normTextSimple(title)}|${normTextSimple(artist)}`;
}

function rebuildLibraryIndex() {
	libByCatalogId.clear();
	libByNormKey.clear();
	libById.clear();
	for (const song of (library && library.songs) || []) {
		if (song.catalogId) {
			libByCatalogId.set(String(song.catalogId), song);
		}
		if (song.title) {
			libByNormKey.set(normKey(song.title, song.artist), song);
		}
		if (song.id) {
			libById.set(String(song.id), song);
		}
	}
}

function findLibrarySong(track) {
	if (!track) {
		return null;
	}
	if (track.catalogId && libByCatalogId.has(String(track.catalogId))) {
		return libByCatalogId.get(String(track.catalogId)) || null;
	}
	const id = track.id || track.trackId;
	if (id && !String(id).startsWith('cat:') && !String(id).startsWith('win:')) {
		const direct = libById.get(String(id));
		if (direct) {
			return direct;
		}
	}
	if (track.title) {
		return libByNormKey.get(normKey(track.title, track.artist)) || null;
	}
	return null;
}

function syncDesktopCapabilitiesUi() {
	const navForYou = el('nav-for-you');
	if (navForYou) {
		navForYou.hidden = !canShowForYou();
	}
	const refreshBtn = el('for-you-refresh');
	if (refreshBtn) {
		refreshBtn.hidden = !(canShowForYou() && page === 'forYou' && !detail);
	}
	if (!canShowForYou() && page === 'forYou') {
		page = 'songs';
		setActiveNav(page);
	}
	if (
		!canSearchCatalog() &&
		!canShowForYou() &&
		detail &&
		String(detail.kind || '').startsWith('catalog-')
	) {
		detail = null;
		detailTracks = null;
		detailTracksKey = null;
		navStack.length = 0;
		page = 'songs';
		setActiveNav(page);
	}
	if (!canSearchCatalog()) {
		searchScope = 'library';
	}
}

function effectiveAlbumView() {
	if (albumViewOverride) {
		return albumViewOverride;
	}
	const cfg = settings && settings.albumView;
	return cfg === 'coverflow' || cfg === 'shelf' || cfg === 'tape' || cfg === 'crystal' ? cfg : 'grid';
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
}

function is3dAlbumView(view = effectiveAlbumView()) {
	return view === 'coverflow' || view === 'shelf' || view === 'tape' || view === 'crystal';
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
					artworkUrl: detail.artworkUrl,
					subtitle: detail.subtitle,
					description: detail.description,
					year: detail.year,
					isLibrary: detail.isLibrary,
					genres: detail.genres,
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
		settingsTab: SETTINGS_TAB_VALUES.includes(settingsTab) ? settingsTab : 'general',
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
	if (canShowForYou()) {
		validPages.add('forYou');
	}
	if (typeof s.page === 'string' && validPages.has(s.page)) {
		page = s.page;
	} else if (s.page === 'forYou' && !canShowForYou()) {
		page = 'songs';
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
			artworkUrl: s.detail.artworkUrl,
			subtitle: s.detail.subtitle,
			description: s.detail.description,
			year: s.detail.year,
			isLibrary: s.detail.isLibrary,
			genres: Array.isArray(s.detail.genres) ? s.detail.genres : undefined,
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
	if (
		s.albumView === 'grid' ||
		s.albumView === 'coverflow' ||
		s.albumView === 'shelf' ||
		s.albumView === 'tape' ||
		s.albumView === 'crystal' ||
		s.albumView === null
	) {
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
	if (SETTINGS_TAB_VALUES.includes(s.settingsTab)) {
		settingsTab = s.settingsTab;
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
	syncDesktopCapabilitiesUi();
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
		applyRadioSettingsConfig();
	}
	if (message.radioState) {
		radioState = { enabled: false, phase: 'idle', ...message.radioState };
	}
	if (message.auth !== undefined) {
		auth = message.auth;
	}
	if (message.library !== undefined) {
		library = message.library ?? null;
		lastLibrarySig = librarySignature(library);
		rebuildLibraryIndex();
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
	syncDesktopCapabilitiesUi();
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
	syncRadioUi();
}

window.addEventListener('message', (event) => {
	const message = event.data;
	if (message.type === 'hydrate') {
		applyHydrate(message);
		return;
	}
	if (message.type === 'radioState') {
		radioState = { enabled: false, phase: 'idle', ...(message.status || {}) };
		syncRadioUi();
		return;
	}
	if (message.type === 'radioVoicePreview') {
		const prevState = radioVoicePreview.state;
		radioVoicePreview = {
			state: message.state || 'idle',
			engineLabel: message.engineLabel || '',
			fallbackUsed: !!message.fallbackUsed,
			fallbackReason: message.fallbackReason || '',
		};
		syncVoicePreviewUi();
		if (
			prevState !== 'speaking' &&
			radioVoicePreview.state === 'speaking' &&
			radioVoicePreview.fallbackUsed
		) {
			if (radioVoicePreview.fallbackReason) {
				showToast(
					`当前引擎不可用（${radioVoicePreview.fallbackReason}），已降级为 ${radioVoicePreview.engineLabel || '系统语音'} 试听`,
				);
			} else {
				showToast(`当前引擎不可用，已降级为 ${radioVoicePreview.engineLabel || '系统语音'} 试听`);
			}
		}
		return;
	}
	if (message.type === 'radioLlmTestResult') {
		const result = message.result || {};
		radioLlmTestState = {
			busy: false,
			providerId: result.providerId || radioLlmTestState.providerId,
			model: result.model || radioLlmTestState.model,
			result,
		};
		syncRadioProbeUi();
		if (result.summary) {
			showToast(result.summary, !result.ok);
		} else if (result.error) {
			showToast(result.error, true);
		}
		return;
	}
	if (message.type === 'radioProbeResult') {
		const result = message.result || {};
		const target = result.target === 'llm' ? 'llm' : 'tts';
		if (target === 'tts') {
			radioProbeState.tts = {
				busy: false,
				provider: result.provider || radioProbeState.tts.provider,
				baseUrl: radioProbeState.tts.baseUrl,
				result,
			};
		} else {
			radioProbeState.llm = {
				busy: false,
				baseUrl: radioProbeState.llm.baseUrl,
				result,
			};
		}
		if (radioLiveUi && typeof radioLiveUi.applyProbeResult === 'function') {
			radioLiveUi.applyProbeResult(target, result, true);
		}
		syncRadioProbeUi();
		if (result.summary) {
			showToast(result.summary);
		} else if (result.error) {
			showToast(result.error);
		}
		return;
	}
	if (message.type === 'viewState') {
		restoreViewState(message.state);
		return;
	}
	if (message.type === 'auth') {
		auth = message.auth;
		const previousView = effectiveAlbumView();
		const previousPage = page;
		const previousDetail = detail;
		const prevCanSearch = canSearchCatalog();
		const prevCanForYou = canShowForYou();
		const prevBackendId = settings && settings.backendId;
		const prevCloudConnected = !!(settings && settings.cloudAccount && settings.cloudAccount.connected);
		const prevCloudConnecting = !!(settings && settings.cloudAccount && settings.cloudAccount.connecting);
		settings = message.settings;
		const nextCloudConnected = !!(settings && settings.cloudAccount && settings.cloudAccount.connected);
		const nextCloudConnecting = !!(settings && settings.cloudAccount && settings.cloudAccount.connecting);
		const cloudChanged = prevCloudConnected !== nextCloudConnected || prevCloudConnecting !== nextCloudConnecting;
		const cloudConnectionFlipped = prevCloudConnected !== nextCloudConnected;
		applyRadioSettingsConfig();
		syncRadioUi();
		if (!prevCanSearch && canSearchCatalog()) {
			searchScope = 'catalog';
		}
		if (!canSearchCatalog()) {
			detailAlbumScope = 'library';
			closeAlbumPlayMenu();
		}
		const backendChanged = !!(
			prevBackendId &&
			settings &&
			settings.backendId &&
			prevBackendId !== settings.backendId
		);
		if (backendChanged || cloudConnectionFlipped) {
			forYouData = null;
			forYouError = null;
			forYouLoading = false;
		}
		if (backendChanged) {
			catalogSearchResult = null;
			catalogSearchError = null;
			catalogSearchLoading = false;
			if (catalogSearchTimer) {
				clearTimeout(catalogSearchTimer);
				catalogSearchTimer = null;
			}
			catalogSearchSeq += 1;
			addedCollections.clear();
			fullAlbumTracksCache.clear();
			fullAlbumTracksErrors.clear();
			fullAlbumTracksLoading.clear();
			detailAlbumScope = 'library';
			closeAlbumPlayMenu();
		}
		syncDesktopCapabilitiesUi();
		applyAuth();
		applyNowStyle();
		const viewChanged = previousView !== effectiveAlbumView();
		const capsChanged = prevCanSearch !== canSearchCatalog() || prevCanForYou !== canShowForYou();
		const radioSettingsProtected =
			page === 'settings' &&
			!detail &&
			(settingsTab === 'radio' || settingsTab === 'llm' || settingsTab === 'tts') &&
			(radioDirty || isEditingRadioSettings());
		if (
			page !== previousPage ||
			detail !== previousDetail ||
			(page === 'settings' && !radioSettingsProtected) ||
			(capsChanged && (page === 'search' || page === 'forYou' || (detail && detail.kind === 'album'))) ||
			(backendChanged && (page === 'search' || page === 'forYou' || (detail && detail.kind === 'album'))) ||
			(cloudChanged && page === 'forYou' && !detail) ||
			(viewChanged && page === 'albums' && !detail)
		) {
			render();
		}
		updateBar();
		return;
	}
	if (message.type === 'library') {
		const nextLib = message.library ?? null;
		const prevSongs = library && Array.isArray(library.songs) ? library.songs.length : 0;
		const nextSongs = nextLib && Array.isArray(nextLib.songs) ? nextLib.songs.length : 0;
		const songCountChanged = prevSongs !== nextSongs;
		const nextSig = librarySignature(nextLib);
		const sameData = nextSig === lastLibrarySig && library !== null;
		library = nextLib;
		lastLibrarySig = nextSig;
		rebuildLibraryIndex();
		renderSidebarPlaylists();
		if (detail && detail.kind === 'playlist') {
			setActiveNav(null, detail.id);
		}
		applyAuth();
		if (sameData) {
			refreshLibraryActionButtons();
			updateBar();
			return;
		}
		// Keep search input / For You scroll / catalog detail stable: refresh actions in-place.
		if (detail && String(detail.kind || '').startsWith('catalog-')) {
			refreshLibraryActionButtons();
			updateBar();
			return;
		}
		if (!detail && (page === 'search' || page === 'forYou')) {
			refreshLibraryActionButtons();
			updateBar();
			return;
		}
		if (detail && library) {
			const stillExists =
				(detail.kind === 'album' && (library.albums || []).some((a) => a.id === detail.id)) ||
				(detail.kind === 'playlist' && (library.playlists || []).some((p) => p.id === detail.id)) ||
				(detail.kind === 'artist' && (library.artists || []).some((a) => a.name === detail.name));
			if (stillExists) {
				if (songCountChanged && (detail.kind === 'album' || detail.kind === 'playlist')) {
					tracksCache.delete(`${detail.kind}:${detail.id}`);
					detailTracks = null;
					detailTracksKey = null;
					render();
					updateBar();
					return;
				}
				if (songCountChanged && detail.kind === 'artist') {
					render();
					updateBar();
					return;
				}
				if (document.querySelector('.album-hero, .artist-hero')) {
					refreshLibraryActionButtons();
					updateBar();
					return;
				}
			}
		}
		render();
		updateBar();
		return;
	}
	if (message.type === 'catalogSearchResult') {
		if (message.requestId !== catalogSearchSeq) {
			return;
		}
		catalogSearchLoading = false;
		if (message.error) {
			catalogSearchError = String(message.error);
			catalogSearchResult = null;
		} else {
			catalogSearchError = null;
			const result =
				message.result && typeof message.result === 'object'
					? { ...message.result }
					: { query: message.query || searchQuery, songs: [], albums: [], artists: [], playlists: [] };
			if (!result.query) {
				result.query = message.query || searchQuery;
			}
			catalogSearchResult = result;
		}
		updateSearchLoadingPill();
		if (page === 'search' && !detail) {
			const box = el('search-results');
			if (box) {
				paintSearchResults(box);
			}
		}
		return;
	}
	if (message.type === 'cloudAccountResult') {
		if (message.message) {
			showToast(String(message.message), !!message.error);
		}
		return;
	}
	if (message.type === 'toast') {
		if (message.message) {
			showToast(String(message.message), !!message.error);
		}
		return;
	}
	if (message.type === 'fullAlbumTracksResult') {
		const albumId = String(message.albumId ?? '');
		fullAlbumTracksLoading.delete(albumId);
		if (message.error) {
			fullAlbumTracksErrors.set(albumId, String(message.error));
		} else {
			fullAlbumTracksErrors.delete(albumId);
			fullAlbumTracksCache.set(albumId, {
				catalogAlbumId: message.catalogAlbumId ? String(message.catalogAlbumId) : '',
				tracks: Array.isArray(message.tracks) ? message.tracks : [],
			});
		}
		if (detail && detail.kind === 'album' && String(detail.id) === albumId) {
			const album = library && (library.albums || []).find((a) => a.id === albumId);
			if (album) {
				syncAlbumDetailScopeUi(album);
			}
		}
		return;
	}
	if (message.type === 'forYouData') {
		forYouLoading = false;
		if (message.error) {
			forYouError = String(message.error);
		} else {
			forYouError = null;
			const data = message.data && typeof message.data === 'object' ? message.data : null;
			forYouData = data
				? {
						sections: Array.isArray(data.sections) ? data.sections : [],
						fetchedAt: data.fetchedAt || Date.now(),
						personalized: !!data.personalized,
					}
				: { sections: [], fetchedAt: Date.now(), personalized: false };
		}
		if (page === 'forYou' && !detail) {
			render();
		} else {
			updateForYouRefreshButton();
		}
		return;
	}
	if (message.type === 'catalogTracksResult') {
		const kind = message.kind === 'playlist' ? 'playlist' : 'album';
		const id = String(message.id ?? '');
		const key = `${kind}:${id}`;
		catalogTracksLoading.delete(key);
		if (message.error) {
			catalogTracksErrors.set(key, String(message.error));
		} else {
			catalogTracksErrors.delete(key);
			const rows = Array.isArray(message.tracks) ? message.tracks : [];
			catalogTracksCache.set(key, rows);
			if (message.resolvedId && detail && detail.kind === `catalog-${kind}` && String(detail.id) === id) {
				detail.resolvedCatalogId = String(message.resolvedId);
				const actionsRow = document.querySelector('.detail .hero-actions');
				if (actionsRow && !actionsRow.querySelector('.lib-collection-add')) {
					const btn = makeCollectionAddButton(
						{
							kind,
							id: detail.resolvedCatalogId,
							title: detail.label || detail.name || '',
							subtitle: detail.subtitle || '',
						},
						'am-pill',
						'pill',
					);
					if (btn) {
						actionsRow.appendChild(btn);
					}
				}
			}
		}
		if (detail && detail.kind === `catalog-${kind}` && String(detail.id) === id) {
			const slot = document.getElementById('detail-tracks-slot');
			if (slot) {
				if (message.error) {
					slot.replaceChildren(renderCatalogTracksError(kind, id, message.error));
				} else {
					const rows = Array.isArray(message.tracks) ? message.tracks : [];
					slot.replaceChildren(trackList(rows, detail.label || detail.name || '', kind === 'playlist'));
					const line = document.querySelector('.detail .hero-line');
					if (line) {
						line.textContent = [detail.year, `${rows.length} 首歌曲`].filter(Boolean).join(' · ');
					}
					primeLazyImages(slot);
					markPlayingRow();
				}
			}
		}
		return;
	}
	if (message.type === 'catalogArtistResult') {
		const id = String(message.id ?? '');
		catalogArtistLoading.delete(id);
		if (message.error) {
			catalogArtistErrors.set(id, String(message.error));
		} else {
			catalogArtistErrors.delete(id);
			if (message.detail) {
				catalogArtistCache.set(id, message.detail);
				if (message.detail.id && String(message.detail.id) !== id) {
					catalogArtistCache.set(String(message.detail.id), message.detail);
				}
			}
		}
		if (detail && detail.kind === 'catalog-artist' && String(detail.id) === id) {
			const banner = document.getElementById('catalog-artist-hero');
			const slot = document.getElementById('detail-artist-slot');
			if (message.error) {
				if (slot) {
					slot.replaceChildren(renderCatalogArtistError(id, message.error));
				}
			} else {
				const data = message.detail || catalogArtistCache.get(id) || null;
				if (banner) {
					fillCatalogArtistHero(banner, detail, data);
				}
				if (slot) {
					fillCatalogArtistContent(slot, detail, data);
				}
			}
		}
		return;
	}
	if (message.type === 'libraryMutated') {
		for (const key of libOpKeysForMutation(message)) {
			pendingLibOps.delete(key);
		}
		const label = message.label || '';
		if (message.ok) {
			if (message.action === 'remove') {
				showToast(`已从资料库删除${label ? ` · ${label}` : ''}`);
			} else {
				if ((message.kind === 'album' || message.kind === 'playlist') && message.catalogId) {
					addedCollections.add(`${message.kind}:${String(message.catalogId)}`);
				}
				showToast(`已加入资料库${label ? ` · ${label}` : ''}`);
			}
		} else {
			showToast(message.error ? String(message.error) : message.action === 'remove' ? '删除失败' : '加入资料库失败', true);
		}
		refreshLibraryActionButtons();
		updateBar();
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
	if (nextPage === 'forYou' && !canShowForYou()) {
		nextPage = 'songs';
	}
	if (
		detail &&
		detail.kind === 'album' &&
		nextPage === 'albums' &&
		effectiveAlbumView() === 'shelf' &&
		runShelfCloseBeforeNavigate(() => completeNavigateTo(nextPage))
	) {
		return;
	}
	completeNavigateTo(nextPage);
}

function completeNavigateTo(nextPage) {
	cancelActiveAlbumTransitions();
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
	if (nextPage === 'forYou' && canShowForYou() && !forYouData && !forYouLoading) {
		forYouLoading = true;
		forYouError = null;
		send({ type: 'loadForYou', force: false });
	}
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

function findLibraryArtistName(artistName) {
	const raw = (artistName || '').trim();
	if (!raw || !library) {
		return null;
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
	return target || null;
}

function isGenericArtistLabel(name) {
	const n = normTextSimple(name);
	return !n || n === 'various artists' || n === 'various' || n === '群星' || n === 'va' || n === 'apple music 专辑' || n === 'apple music 歌单';
}

function canNavigateToArtist(artistName) {
	const raw = (artistName || '').trim();
	if (!raw) {
		return false;
	}
	if (findLibraryArtistName(raw)) {
		return true;
	}
	return canSearchCatalog() && !isGenericArtistLabel(raw);
}

function findLibraryAlbum(albumTitle, artistName) {
	const title = (albumTitle || '').trim();
	const artist = (artistName || '').trim();
	if (!title || !library) {
		return null;
	}
	return (
		(library.albums || []).find((a) => a.title === title && (!artist || (a.artist || '').trim() === artist)) ||
		(library.albums || []).find((a) => a.title === title) ||
		null
	);
}

function canNavigateToAlbum(albumTitle, artistName) {
	const title = (albumTitle || '').trim();
	if (!title) {
		return false;
	}
	if (findLibraryAlbum(title, artistName)) {
		return true;
	}
	return canSearchCatalog();
}

function jumpToArtist(artistName, hint = null) {
	const raw = (artistName || '').trim();
	if (!raw) {
		return false;
	}
	const target = findLibraryArtistName(raw);
	if (target) {
		if (nowVisible) {
			nowVisible = false;
			applyNowVisibility();
		}
		openDetail({ kind: 'artist', name: target, label: target }, detail ? detailFrom : page);
		return true;
	}
	if (!canSearchCatalog() || isGenericArtistLabel(raw)) {
		return false;
	}
	if (nowVisible) {
		nowVisible = false;
		applyNowVisibility();
	}
	const lookupId = `name:${raw}`;
	const cached = catalogArtistCache.get(lookupId);
	const resolvedId = cached && cached.id ? String(cached.id) : lookupId;
	openDetail(
		{
			kind: 'catalog-artist',
			id: resolvedId,
			name: raw,
			label: (cached && cached.name) || raw,
			artworkUrl: cached && cached.artworkUrl,
			genres: cached && cached.genres,
			catalogSongId: hint && hint.catalogId ? String(hint.catalogId).replace(/^cat:/, '') : '',
			songTitle: hint && hint.songTitle ? String(hint.songTitle) : '',
		},
		detail ? detailFrom : page,
	);
	return true;
}

function jumpToAlbum(albumTitle, artistName, hint = null) {
	const title = (albumTitle || '').trim();
	const artist = (artistName || '').trim();
	if (!title) {
		return false;
	}
	const match = findLibraryAlbum(title, artist);
	if (match) {
		if (nowVisible) {
			nowVisible = false;
			applyNowVisibility();
		}
		openDetail({ kind: 'album', id: match.id, label: match.title }, detail ? detailFrom : page);
		return true;
	}
	if (!canSearchCatalog()) {
		return false;
	}
	if (nowVisible) {
		nowVisible = false;
		applyNowVisibility();
	}
	const albumCatalogId = hint && hint.albumCatalogId ? String(hint.albumCatalogId) : '';
	const id = albumCatalogId || `lookup:${title}${artist ? `::${artist}` : ''}`;
	openDetail(
		{
			kind: 'catalog-album',
			id,
			label: title,
			name: title,
			subtitle: artist || 'Apple Music 专辑',
			artist,
			artworkUrl: hint && hint.artworkUrl ? hint.artworkUrl : undefined,
			catalogSongId: hint && hint.catalogId ? String(hint.catalogId).replace(/^cat:/, '') : '',
		},
		detail ? detailFrom : page,
	);
	return true;
}

function renderArtistAlbumLinks(container, artist, album, hint = null) {
	container.replaceChildren();
	const artistTrim = (artist || '').trim();
	const albumTrim = (album || '').trim();
	if (artistTrim) {
		const span = document.createElement('span');
		span.textContent = artistTrim;
		if (canNavigateToArtist(artistTrim)) {
			span.className = 'meta-link';
			span.title = `前往艺人：${artistTrim}`;
			span.addEventListener('click', (event) => {
				event.stopPropagation();
				jumpToArtist(artistTrim, hint);
			});
		}
		container.appendChild(span);
	}
	if (artistTrim && albumTrim) {
		container.appendChild(document.createTextNode(' — '));
	}
	if (albumTrim) {
		const span = document.createElement('span');
		span.textContent = albumTrim;
		if (canNavigateToAlbum(albumTrim, artistTrim)) {
			span.className = 'meta-link';
			span.title = `前往专辑：${albumTrim}`;
			span.addEventListener('click', (event) => {
				event.stopPropagation();
				jumpToAlbum(albumTrim, artistTrim, hint);
			});
		}
		container.appendChild(span);
	}
}

function gotoPlayingAlbum() {
	if (
		!state ||
		!jumpToAlbum(state.album, state.artist, {
			catalogId: state.catalogId,
			artworkUrl: state.artworkUrl,
		})
	) {
		openNow();
	}
}

el('bar-more').addEventListener('click', (event) => {
	event.stopPropagation();
	gotoPlayingAlbum();
});
el('now-goto-album').addEventListener('click', () => gotoPlayingAlbum());
el('bar-lib-btn').addEventListener('click', (event) => {
	event.stopPropagation();
	addCurrentPlayingToLibrary();
});
el('now-lib-btn').addEventListener('click', (event) => {
	event.stopPropagation();
	addCurrentPlayingToLibrary();
});
el('for-you-refresh').addEventListener('click', () => {
	if (!canShowForYou()) {
		return;
	}
	forYouLoading = true;
	forYouError = null;
	updateForYouRefreshButton();
	if (page === 'forYou' && !detail) {
		render();
	}
	send({ type: 'loadForYou', force: true });
});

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
		if (disarmAllDeleteButtons()) {
			event.preventDefault();
			return;
		}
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
		if (container._ambientSlots) {
			for (const s of container._ambientSlots) {
				s.dataset.src = '';
				s.style.backgroundImage = '';
				s.style.opacity = '0';
			}
			container._ambientActiveIdx = -1;
		}
		container.style.opacity = '0';
		return;
	}
	const applyLowResFallback = () => {
		if (container.dataset.ambientKey !== key) {
			return;
		}
		// Dual-layer A/B crossfade on tiny 96x96 GPU-scaled elements (500x less GPU fill work
		// than full-screen blur, with zero mid-transition luminance dip!).
		let slots = container._ambientSlots;
		if (!slots || slots.length !== 2) {
			const a = document.createElement('div');
			a.className = 'cf-ambient-fallback';
			const b = document.createElement('div');
			b.className = 'cf-ambient-fallback';
			container.append(a, b);
			slots = [a, b];
			container._ambientSlots = slots;
			container._ambientActiveIdx = -1;
		}
		container.classList.add('has-lowres-fallback');
		container.classList.remove('has-canvas');
		container.style.backgroundImage = '';
		container.style.opacity = '';

		const activeIdx = container._ambientActiveIdx;
		if (activeIdx >= 0 && slots[activeIdx].dataset.src === url) {
			return;
		}
		if (activeIdx < 0) {
			// First paint: show immediately with no fade-in flash
			const first = slots[0];
			first.dataset.src = url;
			first.style.transition = 'none';
			first.style.zIndex = '2';
			first.style.backgroundImage = `url("${url}")`;
			first.style.opacity = '1';
			slots[1].style.transition = 'none';
			slots[1].style.zIndex = '1';
			slots[1].style.opacity = '0';
			container._ambientActiveIdx = 0;
			return;
		}

		const nextIdx = activeIdx === 0 ? 1 : 0;
		const outgoing = slots[activeIdx];
		const incoming = slots[nextIdx];

		// Keep outgoing solid at opacity 1 underneath while incoming dissolves 0 -> 1 on top:
		// guarantees constant 1.0 alpha with zero dark dip during color transitions!
		outgoing.style.transition = 'none';
		outgoing.style.zIndex = '1';
		outgoing.style.opacity = '1';

		incoming.dataset.src = url;
		incoming.style.transition = 'none';
		incoming.style.zIndex = '2';
		incoming.style.backgroundImage = `url("${url}")`;
		incoming.style.opacity = '0';
		void incoming.offsetWidth;

		requestAnimationFrame(() => {
			if (container.dataset.ambientKey !== key) {
				return;
			}
			incoming.style.transition = 'opacity 760ms cubic-bezier(0.22, 1, 0.36, 1)';
			incoming.style.opacity = '1';
		});
		container._ambientActiveIdx = nextIdx;
	};

	// Apple Music mzstatic.com CDN does not emit CORS headers, so crossOrigin='anonymous'
	// always fails; jump straight to the 96x96 GPU-scaled backdrop with zero failed fetches.
	if (/^https?:\/\/[^/]*mzstatic\.com\//i.test(url)) {
		applyLowResFallback();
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
		container.classList.remove('has-lowres-fallback');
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
	img.onerror = applyLowResFallback;
	img.src = url;
}

/**
 * Pre-renders static Crystal CD Jewel Case optical textures ONCE per theme onto tiny
 * cached offscreen canvases (matching Mufaced's pre-rendered UIImage overlays).
 * Replaces per-card mix-blend-mode + conic/repeating-radial gradients with a single
 * flat GPU texture quad per face for locked 60/120fps scrolling on macOS Retina.
 */
const crystalTextureCache = new Map();

function getCrystalTextures(light) {
	const key = light ? 'light' : 'dark';
	if (crystalTextureCache.has(key)) {
		return crystalTextureCache.get(key);
	}
	const makeCanvas = (w, h, draw) => {
		const c = document.createElement('canvas');
		c.width = w;
		c.height = h;
		const g = c.getContext('2d');
		if (g) {
			draw(g, w, h);
		}
		return c.toDataURL('image/png');
	};

	// 1. Printed CD Disc Optical Overlay (conic prism + concentric micro-grooves + 8-tooth rosette hub)
	const discOverlay = makeCanvas(256, 256, (g, w, h) => {
		const cx = w / 2;
		const cy = h / 2;
		const r = w / 2 - 1;
		g.save();
		g.beginPath();
		g.arc(cx, cy, r, 0, Math.PI * 2);
		g.clip();

		// Iridescent conic prism diffraction bands (alpha-blended, zero mix-blend-mode cost!)
		if (typeof g.createConicGradient === 'function') {
			const cg = g.createConicGradient(0.28, cx, cy);
			cg.addColorStop(0.0, 'rgba(255,255,255,0.22)');
			cg.addColorStop(0.07, 'rgba(130,232,255,0.22)');
			cg.addColorStop(0.15, 'rgba(182,148,255,0.18)');
			cg.addColorStop(0.24, 'rgba(255,255,255,0.02)');
			cg.addColorStop(0.36, 'rgba(255,206,142,0.18)');
			cg.addColorStop(0.44, 'rgba(255,134,198,0.22)');
			cg.addColorStop(0.51, 'rgba(255,255,255,0.24)');
			cg.addColorStop(0.6, 'rgba(134,244,212,0.20)');
			cg.addColorStop(0.7, 'rgba(148,186,255,0.18)');
			cg.addColorStop(0.8, 'rgba(255,255,255,0.02)');
			cg.addColorStop(0.92, 'rgba(255,230,152,0.18)');
			cg.addColorStop(1.0, 'rgba(255,255,255,0.22)');
			g.fillStyle = cg;
			g.fillRect(0, 0, w, h);
		}

		// Diagonal studio catchlight sheen
		const sheen = g.createLinearGradient(0, 0, w, h);
		sheen.addColorStop(0, 'rgba(255,255,255,0.22)');
		sheen.addColorStop(0.32, 'rgba(255,255,255,0)');
		sheen.addColorStop(0.68, 'rgba(255,255,255,0)');
		sheen.addColorStop(1, 'rgba(255,255,255,0.12)');
		g.fillStyle = sheen;
		g.fillRect(0, 0, w, h);

		// Subtle concentric lacquer micro-grooves
		g.strokeStyle = 'rgba(255,255,255,0.05)';
		g.lineWidth = 0.8;
		for (let rr = r * 0.36; rr < r - 4; rr += 4.5) {
			g.beginPath();
			g.arc(cx, cy, rr, 0, Math.PI * 2);
			g.stroke();
		}

		// Outer white specular bevel + dark edge depth
		g.strokeStyle = 'rgba(255,255,255,0.58)';
		g.lineWidth = 2.2;
		g.beginPath();
		g.arc(cx, cy, r - 1, 0, Math.PI * 2);
		g.stroke();
		g.strokeStyle = 'rgba(0,0,0,0.34)';
		g.lineWidth = 1.4;
		g.beginPath();
		g.arc(cx, cy, r - 3, 0, Math.PI * 2);
		g.stroke();

		// Clear polycarbonate outer clamping ring (33% diameter)
		const hubR = r * 0.33;
		const hubGrad = g.createRadialGradient(cx, cy, hubR * 0.55, cx, cy, hubR);
		hubGrad.addColorStop(0, 'rgba(255,255,255,0.18)');
		hubGrad.addColorStop(0.7, 'rgba(220,232,248,0.26)');
		hubGrad.addColorStop(0.92, 'rgba(255,255,255,0.44)');
		hubGrad.addColorStop(1, 'rgba(0,0,0,0.32)');
		g.fillStyle = hubGrad;
		g.beginPath();
		g.arc(cx, cy, hubR, 0, Math.PI * 2);
		g.fill();
		g.strokeStyle = 'rgba(255,255,255,0.56)';
		g.lineWidth = 1.2;
		g.stroke();

		// Dark matte molded 8-tooth spindle rosette (22.5% diameter)
		const rosR = r * 0.225;
		const rosGrad = g.createRadialGradient(cx, cy, rosR * 0.2, cx, cy, rosR);
		rosGrad.addColorStop(0, '#2a2d35');
		rosGrad.addColorStop(1, '#121419');
		g.fillStyle = rosGrad;
		g.beginPath();
		g.arc(cx, cy, rosR, 0, Math.PI * 2);
		g.fill();

		// 8 radial gripping teeth
		for (let i = 0; i < 8; i += 1) {
			const a = (i * Math.PI) / 4;
			g.save();
			g.translate(cx, cy);
			g.rotate(a);
			g.fillStyle = 'rgba(255,255,255,0.24)';
			g.fillRect(rosR * 0.52, -1.3, rosR * 0.44, 2.6);
			g.fillStyle = 'rgba(0,0,0,0.65)';
			g.fillRect(rosR * 0.52, 1.3, rosR * 0.44, 1.4);
			g.restore();
		}

		// Recessed center spindle hole (13% diameter)
		const holeR = r * 0.132;
		const holeGrad = g.createRadialGradient(cx - 2, cy - 2, 1, cx, cy, holeR);
		holeGrad.addColorStop(0, '#242730');
		holeGrad.addColorStop(0.68, '#080a0e');
		holeGrad.addColorStop(1, '#020305');
		g.fillStyle = holeGrad;
		g.beginPath();
		g.arc(cx, cy, holeR, 0, Math.PI * 2);
		g.fill();
		g.strokeStyle = 'rgba(255,255,255,0.36)';
		g.lineWidth = 1.2;
		g.stroke();
		g.restore();
	});

	// 2. Frosted Clear Polystyrene Rear Tray (well + 4 corner finger-scoops + micro-ribs)
	const tray = makeCanvas(256, 224, (g, w, h) => {
		const bg = g.createLinearGradient(0, 0, w, h);
		if (light) {
			bg.addColorStop(0, 'rgba(255,255,255,0.74)');
			bg.addColorStop(0.46, 'rgba(218,228,244,0.58)');
			bg.addColorStop(1, 'rgba(182,196,218,0.54)');
		} else {
			bg.addColorStop(0, 'rgba(218,232,252,0.24)');
			bg.addColorStop(0.38, 'rgba(148,166,194,0.14)');
			bg.addColorStop(1, 'rgba(24,30,44,0.44)');
		}
		g.fillStyle = bg;
		g.fillRect(0, 0, w, h);

		// Subtle vertical tray ribbing
		g.fillStyle = light ? 'rgba(255,255,255,0.22)' : 'rgba(255,255,255,0.035)';
		for (let x = 2; x < w; x += 6) {
			g.fillRect(x, 0, 1, h);
		}

		// Right square chamber circular well + 4 corner finger scoops
		const hingeX = Math.round(w * 0.096);
		const chamberW = w - hingeX;
		const cx = hingeX + chamberW * 0.5;
		const cy = h * 0.5;
		const wellR = Math.min(h * 0.465, chamberW * 0.475);

		const wellGrad = g.createRadialGradient(cx, cy, wellR * 0.1, cx, cy, wellR);
		wellGrad.addColorStop(0, light ? 'rgba(255,255,255,0.32)' : 'rgba(255,255,255,0.08)');
		wellGrad.addColorStop(0.75, light ? 'rgba(176,190,214,0.28)' : 'rgba(16,20,30,0.28)');
		wellGrad.addColorStop(1, light ? 'rgba(146,162,188,0.34)' : 'rgba(0,0,0,0.38)');
		g.fillStyle = wellGrad;
		g.beginPath();
		g.arc(cx, cy, wellR, 0, Math.PI * 2);
		g.fill();
		g.strokeStyle = light ? 'rgba(110,126,152,0.38)' : 'rgba(255,255,255,0.28)';
		g.lineWidth = 1.6;
		g.stroke();

		// 4 corner finger scoops
		const scoops = [
			[hingeX + 4, 4],
			[w - 4, 4],
			[hingeX + 4, h - 4],
			[w - 4, h - 4],
		];
		for (const [sx, sy] of scoops) {
			g.strokeStyle = light ? 'rgba(120,136,164,0.32)' : 'rgba(255,255,255,0.18)';
			g.lineWidth = 1.2;
			g.beginPath();
			g.arc(sx, sy, 14, 0, Math.PI * 2);
			g.stroke();
		}

		// Crisp outer bevel border
		g.strokeStyle = light ? 'rgba(120,138,168,0.44)' : 'rgba(255,255,255,0.32)';
		g.lineWidth = 2;
		g.strokeRect(1, 1, w - 2, h - 2);
	});

	// 3. Fluted Milky-Crystal Polycarbonate Hinge Rail (5 vertical ribs + top/bottom lugs + seam)
	const rail = makeCanvas(32, 256, (g, w, h) => {
		const bg = g.createLinearGradient(0, 0, 0, h);
		if (light) {
			bg.addColorStop(0, 'rgba(245,249,255,0.78)');
			bg.addColorStop(0.5, 'rgba(204,216,236,0.66)');
			bg.addColorStop(1, 'rgba(232,240,252,0.74)');
		} else {
			bg.addColorStop(0, 'rgba(242,248,255,0.34)');
			bg.addColorStop(0.5, 'rgba(196,212,236,0.22)');
			bg.addColorStop(1, 'rgba(226,238,255,0.30)');
		}
		g.fillStyle = bg;
		g.fillRect(0, 0, w, h);

		const ribW = (w - 8) / 5;
		for (let i = 0; i < 5; i += 1) {
			const rx = 3 + i * ribW;
			g.fillStyle = light ? 'rgba(255,255,255,0.56)' : 'rgba(255,255,255,0.28)';
			g.fillRect(rx, 20, ribW * 0.42, h - 40);
			g.fillStyle = light ? 'rgba(78,92,118,0.28)' : 'rgba(0,0,0,0.24)';
			g.fillRect(rx + ribW * 0.52, 20, ribW * 0.36, h - 40);
		}

		// Top & bottom molded hinge lugs
		for (const hy of [8, h - 18]) {
			g.fillStyle = light ? 'rgba(255,255,255,0.78)' : 'rgba(255,255,255,0.44)';
			g.fillRect(4, hy, w - 7, 10);
			g.strokeStyle = light ? 'rgba(92,108,136,0.38)' : 'rgba(0,0,0,0.28)';
			g.lineWidth = 1;
			g.strokeRect(4, hy, w - 7, 10);
		}

		// Right hinge channel line
		g.fillStyle = light ? 'rgba(64,78,104,0.42)' : 'rgba(0,0,0,0.48)';
		g.fillRect(w - 2.5, 0, 2.5, h);
		g.strokeStyle = light ? 'rgba(108,126,154,0.44)' : 'rgba(255,255,255,0.42)';
		g.lineWidth = 1;
		g.strokeRect(0.5, 0.5, w - 1, h - 1);
	});

	// 4. Clear Acrylic Front Lid Glass Overlay (icy sheen + 4 booklet nibs + double rim)
	const lidGlass = makeCanvas(256, 256, (g, w, h) => {
		const sheen = g.createLinearGradient(0, 0, w, h);
		sheen.addColorStop(0, 'rgba(255,255,255,0.18)');
		sheen.addColorStop(0.24, 'rgba(255,255,255,0.045)');
		sheen.addColorStop(0.56, 'rgba(255,255,255,0)');
		sheen.addColorStop(1, 'rgba(255,255,255,0.08)');
		g.fillStyle = sheen;
		g.fillRect(0, 0, w, h);

		// 4 molded crystal booklet retention nibs
		g.fillStyle = light ? 'rgba(120,138,168,0.52)' : 'rgba(255,255,255,0.48)';
		for (const y of [4, h - 7]) {
			for (const x of [w * 0.27, w * 0.66]) {
				g.fillRect(x, y, 18, 3);
			}
		}

		// Right opening bevel lip highlight
		g.fillStyle = light ? 'rgba(255,255,255,0.54)' : 'rgba(255,255,255,0.22)';
		g.fillRect(w - 4.5, 2, 2.2, h - 4);

		// Double-stroke icy glass rim
		g.strokeStyle = light ? 'rgba(124,142,172,0.54)' : 'rgba(255,255,255,0.52)';
		g.lineWidth = 2.4;
		g.strokeRect(1.2, 1.2, w - 2.4, h - 2.4);
		g.strokeStyle = light ? 'rgba(255,255,255,0.72)' : 'rgba(0,0,0,0.26)';
		g.lineWidth = 1;
		g.strokeRect(3, 3, w - 6, h - 6);
	});

	const bundle = { discOverlay, tray, rail, lidGlass };
	crystalTextureCache.set(key, bundle);
	return bundle;
}

function isLightTheme() {
	return document.body.classList.contains('vscode-light');
}

// Re-tint ambient canvases & cached crystal textures if VS Code switches between dark and light theme live.
new MutationObserver(() => {
	const light = isLightTheme();
	if (coverFlow && coverFlow.mode === 'crystal') {
		coverFlow.applyCrystalTextures(light);
	}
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

	if (mode === 'crystal') {
		// Mufaced MFCrystalCDFlowViewController diagonal crystal jewel-case showcase:
		// bottom-left (k < 0) is closer/front, top-right (k > 0) is deeper/back.
		const H = size;
		const isOpeningCenter = abs < 0.4 && turnedOffset === 2;
		const isOpeningNeighbor = turnedOffset === -2 && abs >= 0.4;
		const stepX = H * 0.43;
		const stepY = -H * 0.37;
		let x = k * stepX;
		let y = k * stepY;

		const focusWeight = Math.max(0, 1 - Math.min(1, abs));
		const smoothFocus = focusWeight * focusWeight * (3 - 2 * focusWeight);
		const pullOutScale = isOpeningCenter ? 0.5 : 1.0;
		x += smoothFocus * (H * 0.33 * pullOutScale);
		y += smoothFocus * (H * 0.21 * pullOutScale);

		if (isOpeningNeighbor) {
			const dir = k < 0 ? -1 : 1;
			x += dir * (H * 0.6);
			y += dir * (-H * 0.46);
		}

		const rx = isOpeningCenter ? -4 : -28;
		const ry = isOpeningCenter ? -6 : -41;
		const z = isOpeningCenter ? 72 : -k * 28;
		const scale = isOpeningCenter ? 1.06 : 1.0;
		const shade = Math.min(0.45, Math.max(0, abs - 0.5) * 0.08);
		// Keep opacity = 1 on normal rack & opening hero so Chromium never flattens preserve-3d.
		const opacity = abs <= 5.2 ? (isOpeningNeighbor ? 0.26 : 1) : 0;
		return { x, y, z, rx, ry, scale, shade, opacity, perspective: isOpeningCenter ? 1600 : 12000 };
	}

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
		this.mode = mode === 'shelf' || mode === 'tape' || mode === 'crystal' ? mode : 'coverflow';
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
		this.crystalInfoEl = null;
		this.crystalInfoTitle = null;
		this.crystalInfoSub = null;
		this.crystalInfoIdx = null;
		this.crystalHalf = 4;
		this.prewarmTimer = 0;
	}

	applyCrystalTextures(light = isLightTheme()) {
		if (!this.stage || this.mode !== 'crystal') {
			return;
		}
		const tex = getCrystalTextures(light);
		this.stage.style.setProperty('--crystal-disc-tex', `url("${tex.discOverlay}")`);
		this.stage.style.setProperty('--crystal-tray-tex', `url("${tex.tray}")`);
		this.stage.style.setProperty('--crystal-rail-tex', `url("${tex.rail}")`);
		this.stage.style.setProperty('--crystal-lid-tex', `url("${tex.lidGlass}")`);
	}

	mount() {
		const wrap = document.createElement('div');
		wrap.className =
			this.mode === 'shelf'
				? 'cf-wrap is-shelf'
				: this.mode === 'tape'
					? 'cf-wrap is-tape'
					: this.mode === 'crystal'
						? 'cf-wrap is-crystal'
						: 'cf-wrap';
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

		if (this.mode === 'crystal') {
			const info = document.createElement('div');
			info.className = 'cf-crystal-info';
			info.innerHTML = `
				<div class="cf-crystal-info-title" title="点击进入专辑页"></div>
				<div class="cf-crystal-info-sub meta-link" title="点击进入艺人页"></div>
				<div class="cf-crystal-info-idx"></div>`;
			this.crystalInfoEl = info;
			this.crystalInfoTitle = info.querySelector('.cf-crystal-info-title');
			this.crystalInfoSub = info.querySelector('.cf-crystal-info-sub');
			this.crystalInfoIdx = info.querySelector('.cf-crystal-info-idx');
			this.crystalInfoTitle.addEventListener('click', (e) => {
				e.stopPropagation();
				const idx = Math.round(this.pos);
				this.openAlbumAt(idx, this.nodeForIndex(idx));
			});
			this.crystalInfoSub.addEventListener('click', (e) => {
				e.stopPropagation();
				const album = this.albums[Math.round(this.pos)];
				if (album && (album.primaryArtist || album.artist)) {
					jumpToArtist(album.primaryArtist || album.artist);
				}
			});
			stage.appendChild(info);
		}

		wrap.appendChild(stage);

		const spineHtml = (side) => `
			<div class="cf-spine cf-spine-${side}" aria-hidden="true">
				<div class="cf-spine-bg"><img class="cf-spine-img" alt="" draggable="false" decoding="async"></div>
				<span class="cf-spine-year"></span>
				<span class="cf-spine-title"><span class="cf-spine-t"></span><span class="cf-spine-artist"></span></span>
				<span class="cf-spine-dot"></span>
			</div>`;

		const crystalCaseHtml = () => `
			<div class="cf-crystal-box">
				<div class="cf-crystal-tray" aria-hidden="true"></div>
				<div class="cf-crystal-disc" aria-hidden="true">
					<img class="cf-crystal-disc-img" alt="" draggable="false" decoding="async">
					<div class="cf-crystal-disc-overlay"></div>
				</div>
				<div class="cf-crystal-wall cf-crystal-wall-top" aria-hidden="true"></div>
				<div class="cf-crystal-wall cf-crystal-wall-right" aria-hidden="true"></div>
				<div class="cf-crystal-wall cf-crystal-wall-left" aria-hidden="true"></div>
				<div class="cf-crystal-wall cf-crystal-wall-bottom" aria-hidden="true"></div>
				<div class="cf-crystal-spine" aria-hidden="true">
					<img class="cf-crystal-spine-thumb" alt="" draggable="false" decoding="async">
					<span class="cf-crystal-spine-text">
						<span class="cf-crystal-spine-title"></span>
						<span class="cf-crystal-spine-artist"></span>
					</span>
				</div>
				<div class="cf-crystal-rail" aria-hidden="true"></div>
				<div class="cf-crystal-lid" aria-hidden="true">
					<div class="cf-crystal-lid-glass"></div>
					<div class="cf-crystal-lid-lip cf-crystal-lid-lip-right"></div>
					<div class="cf-crystal-lid-lip cf-crystal-lid-lip-top"></div>
					<div class="cf-crystal-lid-lip cf-crystal-lid-lip-bottom"></div>
				</div>
			</div>`;

		// Build recycled pool of 3D cards (Crystal Jewel Case in crystal mode; flippable sleeve/tape otherwise)
		for (let i = 0; i < CF_POOL; i += 1) {
			const node = document.createElement('div');
			node.className = 'cf-item';
			if (this.mode === 'crystal') {
				node.innerHTML = crystalCaseHtml();
			} else {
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
			}

			node.addEventListener('click', (event) => {
				if (this.dragDist > 8) {
					return;
				}
				this.handleItemTap(node, event);
			});

			const infoBadge = node.querySelector('.cf-info-badge');
			if (infoBadge) {
				infoBadge.addEventListener('click', (event) => {
					event.stopPropagation();
					const index = Number(node.dataset.index);
					if (Number.isFinite(index)) {
						this.toggleFlip(index);
					}
				});
			}

			this.pool.push(node);
			track.appendChild(node);
		}

		// Footer metadata (no bottom scrubber bar in any 3D Flow mode)
		const footer = document.createElement('div');
		footer.className = 'cf-footer';
		footer.innerHTML = `
			<div class="cf-title" title="点击进入专辑页"></div>
			<div class="cf-artist"></div>`;
		wrap.appendChild(footer);
		this.titleEl = footer.querySelector('.cf-title');
		this.artistEl = footer.querySelector('.cf-artist');
		this.scrubber = null;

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

		this.bindInput(stage);

		// Measure actual cover size dynamically on resize & pre-bake crystal textures once
		if (this.mode === 'crystal') {
			this.applyCrystalTextures();
		}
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
		if (this.mode === 'crystal') {
			const H = Math.round(Math.max(168, Math.min(252, w * 0.27, h * 0.5)));
			const W = Math.round(H * 1.14);
			const D = Math.max(13, Math.round(H * 0.068));
			const spineW = Math.max(13, Math.round(W * 0.054));
			const railW = Math.max(11, Math.round(W * 0.042));
			const chamberW = W - spineW - railW;
			const discSide = Math.floor(Math.min(H * 0.9, chamberW * 0.92));
			this.coverSize = H;
			this.crystalHalf = Math.max(4, Math.min(6, Math.ceil(Math.max(w / (H * 0.72), h / (H * 0.62)))));
			this.stage.style.setProperty('--cf-size', `${H}px`);
			this.stage.style.setProperty('--cf-crystal-h', `${H}px`);
			this.stage.style.setProperty('--cf-crystal-w', `${W}px`);
			this.stage.style.setProperty('--cf-crystal-d', `${D}px`);
			this.stage.style.setProperty('--cf-spine-w', `${spineW}px`);
			this.stage.style.setProperty('--cf-rail-w', `${railW}px`);
			this.stage.style.setProperty('--cf-disc-size', `${discSide}px`);
			const isNarrow = w < 620;
			this.wrap?.classList.toggle('is-narrow-crystal', isNarrow);
			if (this.crystalInfoEl && !isNarrow) {
				// Anchor editorial 3D info right beside the pulled-out focused case's bottom-right corner
				// with comfortable Apple Music breathing room clear of the right acrylic wall and player bar.
				const stageCx = w * 0.44;
				const stageCy = h * 0.48;
				const focusCx = stageCx + H * 0.33;
				const focusCy = stageCy + H * 0.21;
				const desiredLeft = focusCx + W * 0.48;
				const maxInfoW = Math.max(180, Math.min(280, w - desiredLeft - 24));
				const infoLeft = Math.min(w - maxInfoW - 20, Math.max(desiredLeft, w * 0.58));
				const infoBottom = Math.max(108, h - (focusCy + H * 0.5));
				this.crystalInfoEl.style.left = `${Math.round(infoLeft)}px`;
				this.crystalInfoEl.style.bottom = `${Math.round(infoBottom)}px`;
				this.crystalInfoEl.style.width = `${Math.round(maxInfoW)}px`;
			}
			return;
		}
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
			if (
				event.target.closest('.cf-back') ||
				event.target.closest('.cf-nav-btn') ||
				event.target.closest('.cf-info-badge') ||
				event.target.closest('.cf-crystal-info')
			) {
				return;
			}
			this.dragging = true;
			this.captured = false;
			this.pointerId = event.pointerId;
			this.dragDist = 0;
			this.startX = event.clientX;
			this.startY = event.clientY;
			this.startPos = this.pos;
			this.vel = 0;
			this.dragSamples = [{ t: performance.now(), x: event.clientX, y: event.clientY }];
		});

		stage.addEventListener('pointermove', (event) => {
			if (!this.dragging) {
				return;
			}
			const dx = event.clientX - this.startX;
			const dy = event.clientY - (this.startY ?? event.clientY);
			const moveDelta = this.mode === 'crystal' ? dx * 0.76 - dy * 0.65 : dx;
			this.dragDist = Math.max(this.dragDist, Math.hypot(dx, dy));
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
			const next = Math.max(0, Math.min(max, this.startPos - moveDelta / Math.max(95, this.coverSize * 0.52)));
			this.pos = next;
			this.target = next;

			const now = performance.now();
			this.dragSamples.push({ t: now, x: event.clientX, y: event.clientY });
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
					const sdx = last.x - first.x;
					const sdy = (last.y ?? 0) - (first.y ?? 0);
					const axisDelta = this.mode === 'crystal' ? sdx * 0.76 - sdy * 0.65 : sdx;
					const pxPerSec = axisDelta / dt;
					velocityCoversPerSec = -pxPerSec / Math.max(95, this.coverSize * 0.52);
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
			if (event.key === 'ArrowLeft' || (this.mode === 'crystal' && event.key === 'ArrowDown')) {
				this.step(-1);
				event.preventDefault();
			} else if (event.key === 'ArrowRight' || (this.mode === 'crystal' && event.key === 'ArrowUp')) {
				this.step(1);
				event.preventDefault();
			} else if (event.key === 'Enter') {
				const idx = Math.round(this.pos);
				this.openAlbumAt(idx, this.nodeForIndex(idx));
				event.preventDefault();
			} else if (event.key === ' ') {
				if (this.mode === 'crystal') {
					const idx = Math.round(this.pos);
					this.openAlbumAt(idx, this.nodeForIndex(idx));
				} else {
					this.toggleFlip(Math.round(this.pos));
				}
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
				promptPlayAlbum(album, { shuffled: false, anchor: actBtn });
			} else if (act === 'shuffle') {
				promptPlayAlbum(album, { shuffled: true, anchor: actBtn });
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
		if (!album || this._extracting || this._returning) {
			return;
		}
		if (this.mode === 'crystal' && node) {
			const imgSrc = album.artworkUrl ? artSize(album.artworkUrl, 600) : '';
			this._extracting = true;
			this.openingIndex = index;
			document.body.classList.add('is-cf-moving');
			this.wrap?.classList.add('is-extracting');
			this.paint();
			node.classList.add('is-case-open');

			// Stage 2: extract spinning printed CD cleanly out of open tray (symmetrical with return Stage 2)
			trackTransitionTimer(() => {
				const discEl = node.querySelector('.cf-crystal-disc');
				const discRect = discEl ? discEl.getBoundingClientRect() : node.getBoundingClientRect();
				const discSize = Math.max(120, Math.round(Math.min(discRect.width, discRect.height) || this.coverSize * 0.86));
				const originLeft = discRect.left + (discRect.width - discSize) / 2;
				const originTop = discRect.top + (discRect.height - discSize) / 2;

				const wrap = document.createElement('div');
				wrap.innerHTML = buildCrystalDiscHtml(imgSrc, album.title, 'crystal-cd-fly is-spinning');
				const cdGhost = wrap.firstElementChild;
				activeAlbumGhost = cdGhost;
				cdGhost.style.left = `${originLeft}px`;
				cdGhost.style.top = `${originTop}px`;
				cdGhost.style.width = `${discSize}px`;
				cdGhost.style.height = `${discSize}px`;
				cdGhost.style.transition = `transform ${ALBUM_MOTION.extractLiftMs}ms ${ALBUM_MOTION.ease}`;
				cdGhost.style.transform = 'translate3d(0px, 0px, 0px) scale(1)';
				document.body.appendChild(cdGhost);

				node.classList.add('is-disc-lifted');
				void cdGhost.offsetWidth;
				requestAnimationFrame(() => {
					cdGhost.style.transform = 'translate3d(-18px, -68px, 0px) scale(1.1)';
				});

				// Stage 3: glide spinning CD into Album Detail hero disc slot (symmetrical with return Stage 1)
				trackTransitionTimer(() => {
					this._extracting = false;
					openDetail(
						{ kind: 'album', id: album.id, label: album.title },
						'albums',
						{
							isCrystalCd: true,
							rect: { left: originLeft, top: originTop, width: discSize, height: discSize },
							originLeft,
							originTop,
							originSize: discSize,
							src: imgSrc,
							cdEl: cdGhost,
						},
					);
				}, ALBUM_MOTION.extractLiftMs);
			}, ALBUM_MOTION.caseLidMs);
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

			// Stage 2: after front lid swings open & neighbors move aside, lift tape smoothly out of case
			trackTransitionTimer(() => {
				const insideEl = node.querySelector('.cf-case-inside') || cardEl;
				const insideRect = insideEl.getBoundingClientRect();
				const cx = insideRect.left + insideRect.width / 2;
				const cy = insideRect.top + insideRect.height / 2;
				const originLeft = cx - 140;
				const originTop = cy - 89;

				const wrap = document.createElement('div');
				wrap.innerHTML = buildTapeShellHtml(imgSrc, album.title, album.artist, 'tape-extract-fly');
				const tapeGhost = wrap.firstElementChild;
				activeAlbumGhost = tapeGhost;
				tapeGhost.style.left = `${originLeft}px`;
				tapeGhost.style.top = `${originTop}px`;
				tapeGhost.style.transition = `transform ${ALBUM_MOTION.extractLiftMs}ms ${ALBUM_MOTION.ease}`;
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

				// Stage 3: rotate horizontal & glide smoothly to exact 280x178 detail hero-tape
				trackTransitionTimer(() => {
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
				}, ALBUM_MOTION.extractLiftMs);
			}, ALBUM_MOTION.caseLidMs);
			return;
		}
		const artEl = node ? node.querySelector('.cf-art') : null;
		const fromRect = artEl ? artEl.getBoundingClientRect() : null;
		const radius = this.mode === 'shelf' ? '2px' : '5px';
		const durationMs = this.mode === 'shelf' ? ALBUM_MOTION.shelfFlyMs : ALBUM_MOTION.flyMs;
		openDetail(
			{ kind: 'album', id: album.id, label: album.title },
			'albums',
			fromRect && album.artworkUrl
				? { rect: fromRect, src: artSize(album.artworkUrl, 600), radius, durationMs }
				: null,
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

			// True critically-damped spring: snappy, weighted glide without trailing extra idle frames.
			const stiffness = 135;
			const damping = 2 * Math.sqrt(stiffness);
			const disp = this.pos - this.target;
			const accel = -stiffness * disp - damping * this.vel;
			this.vel += accel * dt;
			this.pos += this.vel * dt;

			if (Math.abs(this.target - this.pos) < 0.002 && Math.abs(this.vel) < 0.025) {
				this.pos = this.target;
				this.vel = 0;
				this.wrap?.classList.remove('is-moving');
				document.body.classList.remove('is-cf-moving');
				this.paint();
				this.scheduleSettledUpdates();
				const nextPos = Math.round(this.pos);
				if (lastCoverFlowPos !== nextPos) {
					lastCoverFlowPos = nextPos;
					saveUiState();
				}
				return;
			}
			this.paint();
			this.raf = requestAnimationFrame(step);
		};
		this.raf = requestAnimationFrame(step);
	}

	scheduleSettledUpdates() {
		clearTimeout(this.ambientTimer);
		clearTimeout(this.prewarmTimer);
		const centre = Math.round(this.pos);
		this.prewarmTimer = setTimeout(() => {
			if (!this.dragging && !this.raf) {
				this.upgradeCenterRetina();
				this.prewarmAround(centre);
			}
		}, 90);
		this.ambientTimer = setTimeout(() => {
			if (!this.dragging && !this.raf) {
				this.applyAmbientFor(centre);
			}
		}, 30);
	}

	applyAmbientFor(centre) {
		const current = this.albums[centre];
		if (!this.ambientEl || !this.ambientCanvas) {
			return;
		}
		const nextSrc = current && current.artworkUrl ? artSize(current.artworkUrl, 300) : '';
		if (nextSrc === this._lastAmbientSrc) {
			return;
		}
		this._lastAmbientSrc = nextSrc;
		const light = isLightTheme();
		paintAmbientCanvas(
			this.ambientEl,
			this.ambientCanvas,
			nextSrc,
			light ? 1.18 : 0.52,
			light ? 1.38 : 1.58,
		);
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
		if (this.mode === 'crystal') {
			const discImg = node._refs ? node._refs.discImg : node.querySelector('.cf-crystal-disc-img');
			if (discImg && discImg.src !== hiSrc) {
				predecodeCover(hiSrc);
				discImg.src = hiSrc;
			}
			return;
		}
		const artImg = node._refs ? node._refs.artImg : node.querySelector('.cf-art');
		if (artImg && artImg.src !== hiSrc) {
			predecodeCover(hiSrc);
			artImg.src = hiSrc;
		}
	}

	paint() {
		const centre = Math.round(this.pos);
		const half = this.mode === 'crystal' ? this.crystalHalf : CF_HALF;
		const first = Math.max(0, centre - half);
		const last = Math.min(this.albums.length - 1, centre + half);
		const live = new Set();

		for (let index = first; index <= last; index += 1) {
			const node = this.pool[((index % CF_POOL) + CF_POOL) % CF_POOL];
			let refs = node._refs;
			if (!refs) {
				refs =
					this.mode === 'crystal'
						? {
								discImg: node.querySelector('.cf-crystal-disc-img'),
								spineThumb: node.querySelector('.cf-crystal-spine-thumb'),
								spineTitle: node.querySelector('.cf-crystal-spine-title'),
								spineArtist: node.querySelector('.cf-crystal-spine-artist'),
							}
						: {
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
				node.classList.remove('is-flipped', 'is-case-open', 'is-disc-lifted');
				// Use 300px bucket for ~220px cards (4x less decode & GPU texture upload than 600px).
				const src = album.artworkUrl ? artSize(album.artworkUrl, 300) : '';
				if (this.mode === 'crystal') {
					const { discImg, spineThumb, spineTitle, spineArtist } = refs;
					delete discImg.dataset.imgRetry;
					delete spineThumb.dataset.imgRetry;
					if (src) {
						discImg.classList.remove('is-broken');
						spineThumb.classList.remove('is-broken');
						discImg.src = src;
						spineThumb.src = src;
					} else {
						discImg.removeAttribute('src');
						spineThumb.removeAttribute('src');
						discImg.classList.add('is-broken');
						spineThumb.classList.add('is-broken');
					}
					spineTitle.textContent = album.title || '';
					spineArtist.textContent = album.artist ? ` — ${album.artist}` : '';
				} else {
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
					node.classList.remove(
						'is-flipped',
						'is-centre',
						'is-left',
						'is-right',
						'is-far-reflect',
						'is-case-open',
						'is-disc-lifted',
					);
					node.classList.add('is-pool-hidden');
					node.style.visibility = 'hidden';
					node.style.opacity = '0';
					node.style.transform = 'translate3d(0, 0, -2000px)';
					node._st = { vis: false };
				}
			}
		}

		if (this.mode === 'crystal' && this.crystalInfoEl) {
			const hideInfo = this.openingIndex !== null && Math.abs(this.openingIndex - this.pos) < 0.4;
			this.crystalInfoEl.classList.toggle('is-hidden', hideInfo);
		}

		if (centre !== this._lastCentre) {
			this._lastCentre = centre;
			const current = this.albums[centre];
			const moving = this.dragging || !!this.raf;
			if (!moving) {
				this.prewarmAround(centre);
				this.applyAmbientFor(centre);
			} else {
				clearTimeout(this.prewarmTimer);
				clearTimeout(this.ambientTimer);
				// Soft 180ms trailing crossfade so gentle browsing melts colors smoothly in motion
				// without churning during rapid flicks.
				this.ambientTimer = setTimeout(() => {
					this.applyAmbientFor(Math.round(this.pos));
				}, 180);
			}
			el('count').textContent = `${centre + 1} / ${this.albums.length} 张`;
			const subText = current ? [current.artist, current.year].filter(Boolean).join(' · ') : '';
			this.titleEl.textContent = current ? current.title : '';
			this.artistEl.textContent = subText;
			if (this.mode === 'crystal' && this.crystalInfoTitle) {
				this.crystalInfoTitle.textContent = current ? current.title : '';
				this.crystalInfoSub.textContent = subText;
				this.crystalInfoIdx.textContent = `${centre + 1} / ${this.albums.length}`;
			}
			if (this.scrubber && document.activeElement !== this.scrubber) {
				this.scrubber.value = String(centre);
			}
		}
	}

	place(node, k, index) {
		const isOpening =
			(this.mode === 'tape' || this.mode === 'crystal') && this.openingIndex === index && Math.abs(k) < 0.4;
		const hasOpening =
			(this.mode === 'tape' || this.mode === 'crystal') &&
			this.openingIndex !== null &&
			Math.abs(this.openingIndex - this.pos) < 0.4;
		const turnedOffset = isOpening ? 2 : hasOpening ? -2 : 0;
		const t = cfTransform(k, this.coverSize, this.mode, turnedOffset);
		const st = node._st || (node._st = {});

		if ((this.mode === 'tape' || this.mode === 'crystal') && !isOpening && node.classList.contains('is-case-open')) {
			node.classList.remove('is-case-open', 'is-disc-lifted');
		}

		if (st.vis !== true) {
			node.classList.remove('is-pool-hidden');
			node.style.visibility = 'visible';
			st.vis = true;
		}

		// Pure GPU compositor fast-path: only touch DOM when values actually change.
		const opStr = t.opacity < 0.999 ? t.opacity.toFixed(3) : '';
		if (st.op !== opStr) {
			node.style.opacity = opStr;
			st.op = opStr;
		}

		// Keep constant perspective(12000px) on .cf-item so Chromium never falls back to CPU matrix
		// decomposition when transitioning to open state; lid itself carries crisp 1600px perspective.
		const tx =
			this.mode === 'crystal'
				? `perspective(12000px) translate3d(${t.x.toFixed(1)}px, ${t.y.toFixed(1)}px, ${t.z.toFixed(1)}px) ` +
					`rotateX(${t.rx.toFixed(2)}deg) rotateY(${t.ry.toFixed(2)}deg) scale(${t.scale.toFixed(4)})`
				: `translate3d(${t.x.toFixed(1)}px, 0px, ${t.z.toFixed(1)}px) ` +
					`rotateY(${t.ry.toFixed(2)}deg) scale(${t.scale.toFixed(4)})`;
		if (st.tx !== tx) {
			node.style.transform = tx;
			st.tx = tx;
		}

		if (this.mode !== 'crystal') {
			const shadeStr = t.shade.toFixed(3);
			if (st.shade !== shadeStr) {
				const shadeEl = node._refs ? node._refs.shadeEl : node.querySelector('.cf-shade');
				if (shadeEl) {
					shadeEl.style.opacity = shadeStr;
				}
				st.shade = shadeStr;
			}
		}

		const isCentre = Math.abs(k) < 0.45;
		const isLeft = k < -0.15;
		const isRight = k > 0.15;
		const isFarReflect = Math.abs(k) > 4.2;
		const isFlipped = this.flippedIndex === index;
		const z =
			this.mode === 'crystal'
				? isOpening
					? 20000
					: 10000 - index
				: isFlipped
					? 250
					: 120 - Math.round(Math.abs(k) * 10);

		if (st.z !== z) {
			node.style.zIndex = String(z);
			st.z = z;
		}
		if (st.centre !== isCentre) {
			node.classList.toggle('is-centre', isCentre);
			st.centre = isCentre;
		}
		if (this.mode !== 'crystal') {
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
		clearTimeout(this.prewarmTimer);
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

// ---------------------------------------------------------------- library actions & toast

let toastAutoTimer = null;
let toastHideTimer = null;

function showToast(text, isError = false) {
	const toast = el('am-toast');
	if (!toast) {
		return;
	}
	if (toastAutoTimer) {
		clearTimeout(toastAutoTimer);
		toastAutoTimer = null;
	}
	if (toastHideTimer) {
		clearTimeout(toastHideTimer);
		toastHideTimer = null;
	}
	toast.textContent = text;
	toast.classList.toggle('is-error', !!isError);
	toast.hidden = false;
	void toast.offsetWidth;
	toast.classList.add('is-visible');
	toastAutoTimer = setTimeout(() => {
		toastAutoTimer = null;
		toast.classList.remove('is-visible');
		toastHideTimer = setTimeout(() => {
			toast.hidden = true;
			toastHideTimer = null;
		}, 220);
	}, 2400);
}

function deleteButtonHtml(songId, catalogId, title, artist) {
	const key = `del:${songId || catalogId}`;
	const busy = pendingLibOps.has(key);
	return `<button class="lib-action-btn lib-del-btn${busy ? ' is-busy' : ''}" type="button" title="从资料库删除" data-song-id="${escapeHtml(songId || '')}" data-catalog-id="${escapeHtml(catalogId || '')}" data-title="${escapeHtml(title || '')}" data-artist="${escapeHtml(artist || '')}"${busy ? ' disabled' : ''}>${svgUse('ic-trash')}</button>`;
}

function makeTrackActionSlot(track) {
	const slot = document.createElement('span');
	slot.className = 'lib-action-slot';
	slot._track = track;
	renderTrackActionSlot(slot);
	return slot;
}

function renderTrackActionSlot(slot) {
	if (!slot) {
		return;
	}
	slot.replaceChildren();
	if (!canManageLibrary() || !slot._track) {
		return;
	}
	const track = slot._track;
	const matched = findLibrarySong(track);
	const isCatalogTrack = String(track.id || '').startsWith('cat:') || (matched && String(track.id || '') !== matched.id);
	if (matched) {
		const songId = matched.id || '';
		const catalogId = matched.catalogId || track.catalogId || '';
		const title = track.title || matched.title || '';
		const artist = track.artist || matched.artist || '';
		if (isCatalogTrack) {
			const wrap = document.createElement('span');
			wrap.className = 'lib-in-wrap';
			wrap.innerHTML = `<span class="lib-in-btn" title="已在资料库">${svgUse('ic-check')}</span>`;
			wrap.insertAdjacentHTML('beforeend', deleteButtonHtml(songId, catalogId, title, artist));
			slot.appendChild(wrap);
		} else {
			slot.innerHTML = deleteButtonHtml(songId, catalogId, title, artist);
		}
		return;
	}
	if (!track.catalogId) {
		return;
	}
	const key = `song:${track.catalogId}`;
	const busy = pendingLibOps.has(key);
	slot.innerHTML = `<button class="lib-action-btn lib-add-btn${busy ? ' is-busy' : ''}" type="button" title="加入资料库" data-kind="song" data-catalog-id="${escapeHtml(track.catalogId)}"${busy ? ' disabled' : ''}>${svgUse('ic-plus')}</button>`;
	const btn = slot.querySelector('.lib-add-btn');
	if (btn) {
		btn._track = track;
	}
}

function armDeleteButton(btn) {
	if (!btn) {
		return;
	}
	disarmAllDeleteButtons(btn);
	if (btn._disarmTimer) {
		clearTimeout(btn._disarmTimer);
	}
	btn.dataset.armed = '1';
	btn.classList.add('is-armed');
	btn.title = '再次点击确认删除';
	btn.innerHTML = '<span>确认删除</span>';
	const wrap = btn.closest('.lib-in-wrap');
	if (wrap) {
		wrap.classList.add('is-armed');
	}
	btn._disarmTimer = setTimeout(() => {
		btn._disarmTimer = null;
		disarmDeleteButton(btn);
	}, 3000);
}

function disarmDeleteButton(btn) {
	if (!btn) {
		return;
	}
	if (btn._disarmTimer) {
		clearTimeout(btn._disarmTimer);
		btn._disarmTimer = null;
	}
	const wasArmed = btn.dataset.armed === '1' || btn.classList.contains('is-armed');
	btn.dataset.armed = '';
	btn.classList.remove('is-armed');
	btn.title = '从资料库删除';
	const wrap = btn.closest('.lib-in-wrap');
	if (wrap) {
		wrap.classList.remove('is-armed');
	}
	if (wasArmed && !btn.classList.contains('is-busy')) {
		btn.innerHTML = svgUse('ic-trash');
	}
}

function disarmAllDeleteButtons(except = null) {
	let any = false;
	for (const btn of document.querySelectorAll('.lib-del-btn')) {
		if (btn === except) {
			continue;
		}
		if (btn.dataset.armed === '1' || btn.classList.contains('is-armed')) {
			disarmDeleteButton(btn);
			any = true;
		}
	}
	return any;
}

function handleTrackAddClick(btn) {
	if (!canManageLibrary() || !btn) {
		return;
	}
	const slot = btn.closest('.lib-action-slot');
	const track = btn._track || (slot && slot._track) || null;
	const catalogId = btn.dataset.catalogId || (track && track.catalogId) || '';
	if (!catalogId) {
		return;
	}
	const kind = btn.dataset.kind || 'song';
	const label = btn.dataset.label || (track && track.title) || '';
	const key = kind === 'song' ? `song:${catalogId}` : `${kind}:${catalogId}`;
	if (pendingLibOps.has(key)) {
		return;
	}
	pendingLibOps.add(key);
	refreshLibraryActionButtons();
	const message = { type: 'addToLibrary', kind, catalogId, label };
	if (track) {
		message.track = track;
	}
	send(message);
}

function handleDeleteClick(btn) {
	if (!canManageLibrary() || !btn) {
		return;
	}
	const songId = btn.dataset.songId || '';
	const catalogId = btn.dataset.catalogId || '';
	const title = btn.dataset.title || '';
	const artist = btn.dataset.artist || '';
	if (btn.dataset.armed === '1') {
		disarmDeleteButton(btn);
		const key = `del:${songId || catalogId}`;
		if ((!songId && !catalogId) || pendingLibOps.has(key)) {
			return;
		}
		pendingLibOps.add(key);
		btn.classList.add('is-busy');
		btn.disabled = true;
		refreshLibraryActionButtons();
		send({ type: 'removeFromLibrary', songId, catalogId, title, artist });
	} else {
		armDeleteButton(btn);
	}
}

function isCollectionInLibrary(collection) {
	if (!collection || !library) {
		return false;
	}
	if (addedCollections.has(`${collection.kind}:${collection.id}`)) {
		return true;
	}
	if (collection.kind === 'album') {
		const title = normTextSimple(collection.title);
		const artist = normTextSimple(collection.subtitle);
		return (library.albums || []).some(
			(album) =>
				normTextSimple(album.title) === title &&
				(!artist || artist === '专辑' || !album.artist || normTextSimple(album.artist) === artist),
		);
	}
	if (collection.kind === 'playlist') {
		const title = normTextSimple(collection.title);
		return (library.playlists || []).some((playlist) => normTextSimple(playlist.name) === title);
	}
	return false;
}

function refreshCollectionAddButton(btn) {
	if (!btn || !btn._collection) {
		return;
	}
	const collection = btn._collection;
	const key = `${collection.kind}:${collection.id}`;
	const busy = pendingLibOps.has(key);
	const inLib = isCollectionInLibrary(collection);
	btn.classList.toggle('is-busy', busy);
	btn.classList.toggle('is-in', inLib);
	btn.disabled = busy || inLib;
	const variant = btn.dataset.variant || 'icon';
	if (variant === 'pill') {
		btn.innerHTML = `${svgUse(inLib ? 'ic-check' : 'ic-plus')}<span>${inLib ? '已在资料库' : '加入资料库'}</span>`;
	} else {
		btn.innerHTML = svgUse(inLib ? 'ic-check' : 'ic-plus');
	}
	btn.title = inLib ? '已在资料库' : '加入资料库';
}

function makeCollectionAddButton(collection, className = '', variant = 'icon') {
	if (!canManageLibrary() || !collection || !collection.id) {
		return null;
	}
	const btn = document.createElement('button');
	btn.type = 'button';
	btn.className = `lib-collection-add${className ? ` ${className}` : ''}`;
	btn.dataset.variant = variant;
	btn._collection = collection;
	refreshCollectionAddButton(btn);
	return btn;
}

function handleCollectionAddClick(btn) {
	if (!canManageLibrary() || !btn || !btn._collection) {
		return;
	}
	const collection = btn._collection;
	const key = `${collection.kind}:${collection.id}`;
	if (pendingLibOps.has(key)) {
		return;
	}
	pendingLibOps.add(key);
	refreshLibraryActionButtons();
	send({
		type: 'addToLibrary',
		kind: collection.kind,
		catalogId: String(collection.id),
		label: collection.title || '',
	});
}

function refreshLibraryActionButtons() {
	for (const slot of document.querySelectorAll('.lib-action-slot')) {
		if (slot._track) {
			renderTrackActionSlot(slot);
		}
	}
	for (const btn of document.querySelectorAll('.lib-collection-add')) {
		if (btn._collection) {
			refreshCollectionAddButton(btn);
		}
	}
	for (const btn of document.querySelectorAll('.col-actions .lib-del-btn')) {
		const key = 'del:' + (btn.dataset.songId || btn.dataset.catalogId);
		const busy = pendingLibOps.has(key);
		btn.classList.toggle('is-busy', busy);
		btn.disabled = busy;
	}
	syncPlayingLibButtons();
}

function libOpKeysForMutation(message) {
	const keys = [];
	const catalogId = message.catalogId ? String(message.catalogId) : '';
	const songId = message.songId ? String(message.songId) : '';
	const kind = message.kind || 'song';
	if (message.action === 'remove') {
		if (songId) {
			keys.push(`del:${songId}`);
		}
		if (catalogId) {
			keys.push(`del:${catalogId}`);
		}
	} else if (catalogId) {
		keys.push(kind === 'song' ? `song:${catalogId}` : `${kind}:${catalogId}`);
	}
	if (catalogId) {
		keys.push(`song:${catalogId}`, `album:${catalogId}`, `playlist:${catalogId}`, `del:${catalogId}`);
		const matched = libByCatalogId.get(catalogId);
		if (matched && matched.id) {
			keys.push(`del:${matched.id}`);
		}
	}
	return keys;
}

function stateAsTrack() {
	if (!state || !state.trackId) {
		return null;
	}
	const rawId = String(state.trackId);
	const catalogId = state.catalogId || (rawId.startsWith('cat:') ? rawId.slice(4) : '');
	return {
		id: state.trackId,
		catalogId: catalogId || undefined,
		title: state.title || '',
		artist: state.artist || '',
		album: state.album || '',
		durationMs: state.durationMs || 0,
		artworkUrl: state.artworkUrl,
	};
}

function syncPlayingLibButtons() {
	const barBtn = el('bar-lib-btn');
	const nowBtn = el('now-lib-btn');
	if (!barBtn && !nowBtn) {
		return;
	}
	const track = stateAsTrack();
	const catalogId = track && track.catalogId;
	const key = catalogId ? `song:${catalogId}` : '';
	const show = !!(canManageLibrary() && track && catalogId && !findLibrarySong(track));
	const busy = show && !!key && pendingLibOps.has(key);
	for (const btn of [barBtn, nowBtn]) {
		if (!btn) {
			continue;
		}
		btn.hidden = !show;
		btn.classList.toggle('is-busy', busy);
		btn.disabled = busy;
		btn._track = show ? track : null;
		if (show) {
			btn.title = '将当前歌曲加入资料库';
			const use = btn.querySelector('use');
			if (use) {
				use.setAttribute('href', '#ic-plus');
			}
		}
	}
}

function addCurrentPlayingToLibrary() {
	if (!canManageLibrary()) {
		return;
	}
	const track = stateAsTrack();
	if (!track || !track.catalogId) {
		return;
	}
	const key = `song:${track.catalogId}`;
	if (pendingLibOps.has(key)) {
		return;
	}
	pendingLibOps.add(key);
	refreshLibraryActionButtons();
	send({
		type: 'addToLibrary',
		kind: 'song',
		catalogId: track.catalogId,
		label: track.title || '',
		track,
	});
}

document.addEventListener('click', (event) => {
	const target = event.target;
	if (!target || typeof target.closest !== 'function') {
		return;
	}
	const addBtn = target.closest('.lib-add-btn');
	if (addBtn) {
		event.stopPropagation();
		disarmAllDeleteButtons();
		handleTrackAddClick(addBtn);
		return;
	}
	const delBtn = target.closest('.lib-del-btn');
	if (delBtn) {
		event.stopPropagation();
		handleDeleteClick(delBtn);
		return;
	}
	const collectionBtn = target.closest('.lib-collection-add');
	if (collectionBtn) {
		event.stopPropagation();
		disarmAllDeleteButtons();
		handleCollectionAddClick(collectionBtn);
		return;
	}
	disarmAllDeleteButtons();
});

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

	const catalogMode = canSearchCatalog();
	const useCatalogScope = catalogMode && searchScope === 'catalog';
	const placeholder = useCatalogScope
		? '搜索 Apple Music 全部歌曲、专辑、艺人、歌单…'
		: '搜索资料库中的歌曲、专辑、艺人、歌单…';

	const inputBoxHtml = `
		<div class="search-input-box">
			${svgUse('ic-search', 'search-input-ic')}
			<input id="search-input" class="search-input" type="text" placeholder="${placeholder}" value="${escapeHtml(searchQuery)}" autocomplete="off">
			<button id="search-clear" class="search-clear" type="button" title="清除" ${searchQuery ? '' : 'hidden'}>
				${svgUse('ic-close')}
			</button>
		</div>`;
	const scopeHtml = catalogMode
		? `
		<div class="search-scope-toggle" role="group" aria-label="搜索范围">
			<button type="button" class="search-scope-btn${searchScope === 'catalog' ? ' is-active' : ''}" data-scope="catalog">Apple Music</button>
			<button type="button" class="search-scope-btn${searchScope === 'library' ? ' is-active' : ''}" data-scope="library">资料库</button>
		</div>`
		: '';
	const inputHtml = catalogMode
		? `<div class="search-bar-row">${inputBoxHtml}${scopeHtml}</div>`
		: inputBoxHtml;
	const loadingPillHtml = catalogMode
		? `<span id="search-loading-pill" class="search-loading-pill" hidden><span class="search-spinner"></span>正在搜索 Apple Music…</span>`
		: '';

	const root = document.createElement('div');
	root.className = 'search-page';

	const barWrap = document.createElement('div');
	barWrap.className = 'search-bar-wrap';
	barWrap.innerHTML = `
		${inputHtml}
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
			${loadingPillHtml}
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
		updateSearchLoadingPill();
		paintSearchResults(resultsBox);
	};

	const clearCatalogSearchState = () => {
		if (catalogSearchTimer) {
			clearTimeout(catalogSearchTimer);
			catalogSearchTimer = null;
		}
		catalogSearchSeq += 1;
		catalogSearchLoading = false;
		catalogSearchResult = null;
		catalogSearchError = null;
	};

	input.addEventListener('input', () => {
		searchQuery = input.value;
		if (canSearchCatalog() && searchScope === 'catalog') {
			scheduleCatalogSearch(false);
		}
		updateResults();
	});

	input.addEventListener('keydown', (event) => {
		if (event.key === 'Enter' && searchQuery.trim()) {
			recordSearch(searchQuery);
			if (canSearchCatalog() && searchScope === 'catalog') {
				scheduleCatalogSearch(true);
			}
			updateResults();
		} else if (event.key === 'Escape' && searchQuery) {
			searchQuery = '';
			input.value = '';
			clearCatalogSearchState();
			updateResults();
			event.stopPropagation();
		}
	});

	clearBtn.addEventListener('click', () => {
		searchQuery = '';
		input.value = '';
		clearCatalogSearchState();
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

	if (catalogMode) {
		for (const scopeBtn of barWrap.querySelectorAll('.search-scope-btn')) {
			scopeBtn.addEventListener('click', () => {
				const nextScope = scopeBtn.dataset.scope === 'library' ? 'library' : 'catalog';
				if (nextScope === searchScope) {
					return;
				}
				searchScope = nextScope;
				if (catalogSearchTimer) {
					clearTimeout(catalogSearchTimer);
					catalogSearchTimer = null;
				}
				catalogSearchSeq += 1;
				catalogSearchLoading = false;
				catalogSearchError = null;
				for (const other of barWrap.querySelectorAll('.search-scope-btn')) {
					other.classList.toggle('is-active', other === scopeBtn);
				}
				input.placeholder =
					searchScope === 'catalog'
						? '搜索 Apple Music 全部歌曲、专辑、艺人、歌单…'
						: '搜索资料库中的歌曲、专辑、艺人、歌单…';
				if (searchScope === 'catalog' && searchQuery.trim()) {
					const q = searchQuery.trim();
					if (!catalogSearchResult || catalogSearchResult.query !== q) {
						scheduleCatalogSearch(false);
					}
				}
				updateResults();
			});
		}
	}

	if (
		catalogMode &&
		searchScope === 'catalog' &&
		searchQuery.trim() &&
		(!catalogSearchResult || catalogSearchResult.query !== searchQuery.trim()) &&
		!catalogSearchLoading &&
		!catalogSearchError
	) {
		scheduleCatalogSearch(false);
	}

	updateResults();
}

function isCatalogSearchActive() {
	return canSearchCatalog() && searchScope === 'catalog';
}

function updateSearchLoadingPill() {
	const pill = el('search-loading-pill');
	if (!pill) {
		return;
	}
	pill.hidden = !(isCatalogSearchActive() && catalogSearchLoading);
}

function scheduleCatalogSearch(immediate) {
	if (catalogSearchTimer) {
		clearTimeout(catalogSearchTimer);
		catalogSearchTimer = null;
	}
	if (!isCatalogSearchActive()) {
		return;
	}
	const q = searchQuery.trim();
	catalogSearchSeq += 1;
	if (!q) {
		catalogSearchLoading = false;
		catalogSearchResult = null;
		catalogSearchError = null;
		updateSearchLoadingPill();
		return;
	}
	catalogSearchLoading = true;
	catalogSearchError = null;
	updateSearchLoadingPill();
	if (page === 'search' && !detail) {
		const box = el('search-results');
		if (box) {
			paintSearchResults(box);
		}
	}
	const requestId = catalogSearchSeq;
	const fire = () => {
		catalogSearchTimer = null;
		if (requestId !== catalogSearchSeq) {
			return;
		}
		if (!isCatalogSearchActive() || searchQuery.trim() !== q) {
			return;
		}
		send({ type: 'catalogSearch', query: q, requestId });
	};
	if (immediate) {
		fire();
	} else {
		catalogSearchTimer = setTimeout(fire, 300);
	}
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
					if (isCatalogSearchActive()) {
						scheduleCatalogSearch(false);
					}
					updateSearchLoadingPill();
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
						(ev) => promptPlayAlbum(album, { anchor: ev && ev.currentTarget }),
					),
				);
			}
			sec.appendChild(grid);
			box.appendChild(sec);
		}
		return;
	}

	if (isCatalogSearchActive()) {
		paintCatalogSearchResults(box, q);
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
					(ev) => {
						promptPlayAlbum(album, {
							anchor: ev && ev.currentTarget,
							beforePlay: () => recordSearch(q),
						});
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

function catalogSearchScore(text, q) {
	const t = String(text ?? '').toLowerCase();
	const lq = String(q ?? '').toLowerCase();
	if (!t) {
		return 0;
	}
	if (t === lq) {
		return 100;
	}
	if (t.startsWith(lq)) {
		return 75;
	}
	if (t.includes(lq)) {
		return 45;
	}
	return 10;
}

function pickCatalogTop(res, q) {
	const candidates = [];
	if (res.artists && res.artists[0]) {
		candidates.push({ kind: 'artist', item: res.artists[0], score: catalogSearchScore(res.artists[0].name, q) + 15 });
	}
	if (res.albums && res.albums[0]) {
		candidates.push({ kind: 'album', item: res.albums[0], score: catalogSearchScore(res.albums[0].title, q) + 10 });
	}
	if (res.songs && res.songs[0]) {
		candidates.push({ kind: 'song', item: res.songs[0], score: catalogSearchScore(res.songs[0].title, q) + 6 });
	}
	if (res.playlists && res.playlists[0]) {
		candidates.push({ kind: 'playlist', item: res.playlists[0], score: catalogSearchScore(res.playlists[0].name, q) + 8 });
	}
	candidates.sort((a, b) => b.score - a.score);
	return candidates[0] || null;
}

function openCatalogAlbumDetail(album, from, onBeforeOpen = null) {
	if (onBeforeOpen) {
		onBeforeOpen();
	}
	openDetail(
		{
			kind: 'catalog-album',
			id: String(album.id),
			label: album.title || '',
			artworkUrl: album.artworkUrl,
			subtitle: album.artist || album.subtitle || '',
			year: album.year,
			description: album.description,
			isLibrary: false,
		},
		from,
	);
}

function openCatalogPlaylistDetail(playlist, from, onBeforeOpen = null) {
	if (onBeforeOpen) {
		onBeforeOpen();
	}
	openDetail(
		{
			kind: 'catalog-playlist',
			id: String(playlist.id),
			label: playlist.name || playlist.title || '',
			artworkUrl: playlist.artworkUrl,
			subtitle: playlist.curatorName || playlist.subtitle || 'Apple Music 歌单',
			description: playlist.description,
			isLibrary: false,
		},
		from,
	);
}

function openCatalogArtistDetail(artist, from, onBeforeOpen = null) {
	if (onBeforeOpen) {
		onBeforeOpen();
	}
	openDetail(
		{
			kind: 'catalog-artist',
			id: String(artist.id),
			label: artist.name || '',
			artworkUrl: artist.artworkUrl,
			genres: Array.isArray(artist.genres) ? artist.genres.slice() : undefined,
			isLibrary: false,
		},
		from,
	);
}

function catalogMediaCard(collection, from, onBeforeOpen = null) {
	const wrapper = document.createElement('div');
	wrapper.className = 'card';
	const artworkUrl = collection.artworkUrl;
	const art = artworkUrl
		? `<img class="card-art" src="${artSize(artworkUrl, 360)}" alt="" loading="lazy">`
		: '<div class="card-art"></div>';
	wrapper.innerHTML = `
		<div class="card-art-wrap">
			${art}
			<div class="card-overlay">
				<button class="card-play" type="button" title="播放">${svgUse('ic-play')}</button>
			</div>
		</div>
		<div class="card-title" title="${escapeHtml(collection.title)}">${escapeHtml(collection.title)}</div>
		<div class="card-sub" title="${escapeHtml(collection.subtitle || '')}">${escapeHtml(collection.subtitle || '')}</div>`;
	const overlay = wrapper.querySelector('.card-overlay');
	const addBtn = makeCollectionAddButton(
		{
			kind: collection.kind,
			id: String(collection.id),
			title: collection.title,
			subtitle: collection.subtitle || '',
		},
		'card-lib-add',
	);
	if (addBtn) {
		overlay.appendChild(addBtn);
	}
	wrapper.addEventListener('click', (event) => {
		if (event.target.closest('button')) {
			return;
		}
		if (onBeforeOpen) {
			onBeforeOpen();
		}
		if (collection.kind === 'album') {
			openCatalogAlbumDetail(collection, from);
		} else {
			openCatalogPlaylistDetail(collection, from);
		}
	});
	wrapper.querySelector('.card-play').addEventListener('click', (event) => {
		event.stopPropagation();
		if (onBeforeOpen) {
			onBeforeOpen();
		}
		send({
			type: 'playCatalogCollection',
			kind: collection.kind,
			id: String(collection.id),
			title: collection.title,
			isLibrary: false,
			shuffled: false,
		});
	});
	return wrapper;
}

function catalogArtistCard(artist, from, q = '') {
	const box = document.createElement('div');
	box.className = 'artist-card';
	box.dataset.artistName = artist.name;
	const art = artist.artworkUrl
		? `<img class="artist-card-art" src="${artSize(artist.artworkUrl, 260)}" alt="" loading="lazy">`
		: '<div class="artist-card-art"></div>';
	const genres = (artist.genres || []).filter(Boolean).slice(0, 2).join(' · ');
	box.innerHTML = `
		${art}
		<div class="artist-card-name" title="${escapeHtml(artist.name)}">${highlightMatch(artist.name, q)}</div>
		<div class="artist-card-sub">${escapeHtml(genres || 'Apple Music 艺人')}</div>`;
	box.addEventListener('click', () => {
		openCatalogArtistDetail(artist, from, q ? () => recordSearch(q) : null);
	});
	return box;
}

function paintCatalogSearchResults(box, q) {
	const res = catalogSearchResult && catalogSearchResult.query === q ? catalogSearchResult : null;
	if (catalogSearchError) {
		el('count').textContent = '搜索失败';
		const stateBox = document.createElement('div');
		stateBox.className = 'fy-state search-error-state';
		stateBox.innerHTML = `<div class="fy-state-title">Apple Music 搜索失败</div><div>${escapeHtml(catalogSearchError)}</div>`;
		const retry = document.createElement('button');
		retry.type = 'button';
		retry.className = 'am-play';
		retry.textContent = '重试';
		retry.addEventListener('click', () => {
			scheduleCatalogSearch(true);
		});
		stateBox.appendChild(retry);
		box.appendChild(stateBox);
		return;
	}
	if (!res) {
		if (catalogSearchLoading) {
			el('count').textContent = '搜索中…';
			const stateBox = document.createElement('div');
			stateBox.className = 'fy-state';
			stateBox.innerHTML = `<span class="search-spinner"></span><span>正在搜索 Apple Music 中的 “${escapeHtml(q)}”…</span>`;
			box.appendChild(stateBox);
		} else {
			el('count').textContent = '';
		}
		return;
	}

	const songs = Array.isArray(res.songs) ? res.songs : [];
	const albums = Array.isArray(res.albums) ? res.albums : [];
	const artists = Array.isArray(res.artists) ? res.artists : [];
	const playlists = Array.isArray(res.playlists) ? res.playlists : [];
	const total = songs.length + albums.length + artists.length + playlists.length;
	el('count').textContent = total ? `找到 ${total} 项` : '无结果';
	if (!total) {
		box.appendChild(empty(`在 Apple Music 中找不到与 “${q}” 相关的内容`));
		return;
	}

	const label = `Apple Music 搜索: ${q}`;
	const filter = searchFilter;
	const top = filter === 'all' ? pickCatalogTop(res, q) : null;

	if (filter === 'all' && top) {
		const topGrid = document.createElement('div');
		topGrid.className = 'search-top-grid';
		const topSec = document.createElement('section');
		topSec.className = 'search-section';
		topSec.innerHTML = `<div class="search-section-head"><h3>最佳结果</h3></div>`;
		topSec.appendChild(renderCatalogTopResultCard(top, q));
		topGrid.appendChild(topSec);
		if (songs.length) {
			const songSec = document.createElement('section');
			songSec.className = 'search-section';
			songSec.innerHTML = `<div class="search-section-head"><h3>歌曲</h3></div>`;
			songSec.appendChild(renderCompactSongs(songs.slice(0, 6), label, q));
			topGrid.appendChild(songSec);
		}
		box.appendChild(topGrid);
	}

	if (filter === 'songs') {
		if (!songs.length) {
			box.appendChild(empty('没有匹配的歌曲'));
		} else {
			const sec = document.createElement('section');
			sec.className = 'search-section';
			sec.innerHTML = `<div class="search-section-head"><h3>歌曲 · ${songs.length}</h3></div>`;
			sec.appendChild(renderCompactSongs(songs.slice(0, 100), label, q));
			box.appendChild(sec);
		}
		markPlayingRow();
		return;
	}

	if ((filter === 'all' || filter === 'albums') && albums.length) {
		const sec = document.createElement('section');
		sec.className = 'search-section';
		sec.innerHTML = `<div class="search-section-head"><h3>专辑 · ${albums.length}</h3></div>`;
		const grid = document.createElement('div');
		grid.className = 'grid';
		for (const album of albums.slice(0, filter === 'all' ? 12 : 100)) {
			grid.appendChild(
				catalogMediaCard(
					{
						kind: 'album',
						id: album.id,
						title: album.title,
						subtitle: album.artist || '',
						artworkUrl: album.artworkUrl,
						year: album.year,
						artist: album.artist,
					},
					'search',
					() => recordSearch(q),
				),
			);
		}
		sec.appendChild(grid);
		box.appendChild(sec);
	} else if (filter === 'albums') {
		box.appendChild(empty('没有匹配的专辑'));
	}

	if ((filter === 'all' || filter === 'artists') && artists.length) {
		const sec = document.createElement('section');
		sec.className = 'search-section';
		sec.innerHTML = `<div class="search-section-head"><h3>艺人 · ${artists.length}</h3></div>`;
		const grid = document.createElement('div');
		grid.className = 'artist-grid';
		for (const artist of artists.slice(0, filter === 'all' ? 10 : 100)) {
			grid.appendChild(catalogArtistCard(artist, 'search', q));
		}
		sec.appendChild(grid);
		box.appendChild(sec);
	} else if (filter === 'artists') {
		box.appendChild(empty('没有匹配的艺人'));
	}

	if ((filter === 'all' || filter === 'playlists') && playlists.length) {
		const sec = document.createElement('section');
		sec.className = 'search-section';
		sec.innerHTML = `<div class="search-section-head"><h3>歌单 · ${playlists.length}</h3></div>`;
		const grid = document.createElement('div');
		grid.className = 'grid';
		for (const pl of playlists.slice(0, filter === 'all' ? 8 : 100)) {
			grid.appendChild(
				catalogMediaCard(
					{
						kind: 'playlist',
						id: pl.id,
						title: pl.name,
						subtitle: pl.curatorName || 'Apple Music 歌单',
						artworkUrl: pl.artworkUrl,
						description: pl.description,
						curatorName: pl.curatorName,
					},
					'search',
					() => recordSearch(q),
				),
			);
		}
		sec.appendChild(grid);
		box.appendChild(sec);
	} else if (filter === 'playlists') {
		box.appendChild(empty('没有匹配的歌单'));
	}

	if (filter === 'all' && songs.length > 6) {
		const sec = document.createElement('section');
		sec.className = 'search-section';
		sec.innerHTML = `<div class="search-section-head"><h3>更多歌曲 · ${songs.length}</h3></div>`;
		sec.appendChild(renderCompactSongs(songs.slice(6, 30), label, q));
		box.appendChild(sec);
	}

	markPlayingRow();
}

function renderCatalogTopResultCard(top, q) {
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
		sub = (item.genres || []).filter(Boolean).slice(0, 3).join(' · ') || 'Apple Music 艺人';
		onOpen = () => openCatalogArtistDetail(item, 'search', () => recordSearch(q));
		onPlay = onOpen;
	} else if (kind === 'album') {
		kindLabel = '专辑';
		title = item.title;
		sub = [item.artist, item.year].filter(Boolean).join(' · ');
		onOpen = () =>
			openCatalogAlbumDetail(
				{
					id: item.id,
					title: item.title,
					artist: item.artist,
					artworkUrl: item.artworkUrl,
					year: item.year,
				},
				'search',
				() => recordSearch(q),
			);
		onPlay = () => {
			recordSearch(q);
			send({
				type: 'playCatalogCollection',
				kind: 'album',
				id: String(item.id),
				title: item.title,
				isLibrary: false,
				shuffled: false,
			});
		};
	} else if (kind === 'playlist') {
		kindLabel = '歌单';
		title = item.name;
		sub = item.curatorName || 'Apple Music 歌单';
		onOpen = () =>
			openCatalogPlaylistDetail(
				{
					id: item.id,
					name: item.name,
					curatorName: item.curatorName,
					description: item.description,
					artworkUrl: item.artworkUrl,
				},
				'search',
				() => recordSearch(q),
			);
		onPlay = () => {
			recordSearch(q);
			send({
				type: 'playCatalogCollection',
				kind: 'playlist',
				id: String(item.id),
				title: item.name,
				isLibrary: false,
				shuffled: false,
			});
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
		onPlay(e);
	});
	return box;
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
		onPlay = (ev) => {
			promptPlayAlbum(item, {
				anchor: ev && ev.currentTarget,
				beforePlay: () => recordSearch(q),
			});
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
		onPlay(e);
	});
	return box;
}

function renderCompactSongs(songs, label, query = '') {
	const grid = document.createElement('div');
	grid.className = 'compact-songs';
	const manage = canManageLibrary();
	for (const track of songs) {
		const row = document.createElement('div');
		row.className = manage ? 'compact-song has-lib-actions' : 'compact-song';
		row.dataset.trackId = track.id;
		const img = track.artworkUrl
			? `<img class="compact-song-art" src="${artSize(track.artworkUrl, 96)}" alt="" loading="lazy">`
			: '';
		const artistTarget = (track.primaryArtist || track.artist || '').trim();
		const artistClickable = artistTarget && canNavigateToArtist(artistTarget);
		const artistHtml = track.artist
			? artistClickable
				? `<span class="compact-song-artist is-link" data-jump-artist="1" title="前往艺人：${escapeHtml(artistTarget)}">${highlightMatch(track.artist, query)}</span>`
				: `<span>${highlightMatch(track.artist, query)}</span>`
			: '';
		const albumHtml = track.album ? `<span>${highlightMatch(track.album, query)}</span>` : '';
		const subHtml = artistHtml && albumHtml ? `${artistHtml} — ${albumHtml}` : artistHtml || albumHtml;
		row.innerHTML = `
			<div class="compact-song-art-wrap">
				${img}
				<span class="row-play">${svgUse('ic-play')}</span>
			</div>
			<div class="compact-song-meta">
				<div class="compact-song-title" title="${escapeHtml(track.title)}">${highlightMatch(track.title, query)}</div>
				<div class="compact-song-sub">${subHtml}</div>
			</div>
			<span class="compact-song-time">${formatMs(track.durationMs)}</span>`;
		if (manage) {
			row.appendChild(makeTrackActionSlot(track));
		}
		row.addEventListener('click', (event) => {
			if (event.target.closest('.lib-action-btn, .lib-add-btn, .lib-del-btn, .lib-collection-add, .lib-action-slot')) {
				return;
			}
			const artistJump = event.target.closest('[data-jump-artist]');
			if (artistJump && artistTarget) {
				event.stopPropagation();
				if (query) {
					recordSearch(query);
				}
				jumpToArtist(artistTarget, { catalogId: track.catalogId, songTitle: track.title });
				return;
			}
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

/** Unified symmetrical motion durations across all album view styles. */
const ALBUM_MOTION = Object.freeze({
	ease: 'cubic-bezier(0.22, 1, 0.36, 1)',
	// Single-stage direct cover flight (grid, coverflow, artist): 420ms open <-> 420ms close
	flyMs: 420,
	// 2-stage physical CD jewel case (shelf): 380 + 420 = 800ms open <-> 420 + 380 = 800ms close
	shelfFlyMs: 380,
	shelfCaseMs: 420,
	// 3-stage physical extraction (tape & crystal): 300 + 260 + 400 = 960ms open <-> 400 + 260 + 300 = 960ms close
	caseLidMs: 300,
	extractLiftMs: 260,
	extractFlyMs: 400,
});

let activeShelfCloseTimer = null;
let activeAlbumGhost = null;
const activeTransitionTimers = new Set();

function trackTransitionTimer(fn, ms) {
	const id = setTimeout(() => {
		activeTransitionTimers.delete(id);
		fn();
	}, ms);
	activeTransitionTimers.add(id);
	return id;
}

function cancelActiveAlbumTransitions(keepGhost = null) {
	if (activeShelfCloseTimer) {
		clearTimeout(activeShelfCloseTimer);
		activeShelfCloseTimer = null;
	}
	for (const id of activeTransitionTimers) {
		clearTimeout(id);
	}
	activeTransitionTimers.clear();
	if (activeAlbumGhost && activeAlbumGhost !== keepGhost) {
		activeAlbumGhost.remove();
		activeAlbumGhost = null;
	}
	document.querySelectorAll('.fly-cover, .tape-extract-fly, .crystal-cd-fly').forEach((n) => {
		if (n !== keepGhost) {
			n.remove();
		}
	});
	document.querySelectorAll('.is-flying-target').forEach((n) => n.classList.remove('is-flying-target'));
	document.querySelectorAll('.is-fly-landing').forEach((n) => n.classList.remove('is-fly-landing'));
	document.querySelectorAll('.is-returning').forEach((n) => n.classList.remove('is-returning'));
	if (!keepGhost) {
		document.body.classList.remove('is-cf-moving');
	}
	if (coverFlow) {
		coverFlow._extracting = false;
		coverFlow._returning = false;
	}
}

/**
 * Symmetrical close stage for physical CD shelf mode: retracts the disc back into
 * the jewel case with a matching lid flourish (420ms) before flying the closed case
 * back to the shelf (380ms). Idempotent on rapid repeat clicks.
 */
function runShelfCloseBeforeNavigate(onComplete) {
	if (activeShelfCloseTimer) {
		return true;
	}
	const caseEl = document.querySelector('.hero-case.is-opened');
	if (!caseEl) {
		return false;
	}
	const rect = caseEl.getBoundingClientRect();
	if (!rect.width || !rect.height || rect.bottom <= 0 || rect.top >= window.innerHeight) {
		return false;
	}
	caseEl.classList.remove('is-opened', 'is-open-flourish');
	void caseEl.offsetWidth;
	caseEl.classList.add('is-closing', 'is-close-flourish');
	activeShelfCloseTimer = setTimeout(() => {
		activeShelfCloseTimer = null;
		onComplete();
	}, ALBUM_MOTION.shelfCaseMs);
	return true;
}

function captureDetailFlyOrigin(currentDetail) {
	if (!currentDetail) {
		return null;
	}
	const isArtist = currentDetail.kind === 'artist';
	const heroImg = document.querySelector(
		isArtist ? '.artist-hero-avatar' : '.hero-crystal-disc .hero-crystal-disc-img, .hero-tape .hero-tape-art, .hero-art',
	);
	const boxEl = !isArtist
		? document.querySelector('.hero-crystal-disc, .hero-tape, .hero-case .hero-sleeve, .hero-art')
		: heroImg;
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
	const isCrystalCd = !isArtist && boxEl.classList.contains('hero-crystal-disc');
	const isShelf = !isArtist && boxEl.classList.contains('hero-sleeve');
	return {
		kind: currentDetail.kind,
		rect,
		src,
		radius: isArtist || isCrystalCd ? '50%' : isShelf ? '2px 7px 7px 2px' : '10px',
		durationMs: isShelf ? ALBUM_MOTION.shelfFlyMs : ALBUM_MOTION.flyMs,
		isTape,
		isCrystalCd,
		isShelf,
		tapeTitle: isTape || isCrystalCd ? boxEl.dataset.albumTitle || currentDetail.label || '' : '',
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
	durationOverrideMs = null,
) {
	const customEl = origin?.tapeEl || origin?.cdEl || null;
	if (!origin || !origin.rect || (!origin.src && !customEl)) {
		if (customEl) {
			customEl.remove();
		}
		if (onFinish) {
			onFinish();
		}
		return;
	}
	const target = targetEl || document.querySelector('.hero-art');
	if (!target) {
		if (customEl) {
			customEl.remove();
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
		if (customEl) {
			customEl.remove();
		}
		if (onFinish) {
			onFinish();
		}
		return;
	}
	if (toRect.bottom <= 0 || toRect.top >= window.innerHeight || toRect.right <= 0 || toRect.left >= window.innerWidth) {
		target.classList.remove('is-flying-target');
		if (customEl) {
			customEl.remove();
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
	const flyMs = Number(durationOverrideMs || origin.durationMs || ALBUM_MOTION.flyMs);
	const ghost = customEl || document.createElement('img');
	if (!customEl) {
		ghost.className = 'fly-cover';
		ghost.src = origin.src;
		ghost.style.left = `${toRect.left}px`;
		ghost.style.top = `${toRect.top}px`;
		ghost.style.width = `${toRect.width}px`;
		ghost.style.height = `${toRect.height}px`;
		ghost.style.borderRadius = origin.radius || '8px';
		const dx = origin.rect.left - toRect.left;
		const dy = origin.rect.top - toRect.top;
		const sx = origin.rect.width / toRect.width;
		const sy = origin.rect.height / toRect.height;
		ghost.style.transition = 'none';
		ghost.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0px) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;
		document.body.appendChild(ghost);
	}
	activeAlbumGhost = ghost;

	// Force layout before animating to destination rect
	void ghost.offsetWidth;
	let finished = false;
	const finish = () => {
		if (finished) {
			return;
		}
		finished = true;
		if (customEl) {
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
			if (activeAlbumGhost === ghost) {
				activeAlbumGhost = null;
			}
			ghost.remove();
		});
	};

	if (origin.cdEl) {
		let flightStarted = false;
		const onEnd = (ev) => {
			if (flightStarted && ev.target === ghost && ev.propertyName === 'transform') {
				ghost.removeEventListener('transitionend', onEnd);
				document.body.classList.remove('is-cf-moving');
				finish();
			}
		};
		requestAnimationFrame(() => {
			ghost.style.transition = `transform ${ALBUM_MOTION.extractFlyMs}ms ${ALBUM_MOTION.ease}`;
			void ghost.offsetWidth;
			flightStarted = true;
			ghost.addEventListener('transitionend', onEnd);
			const baseSize = origin.originSize || origin.rect.width || 180;
			const toCx = toRect.left + toRect.width / 2;
			const toCy = toRect.top + toRect.height / 2;
			const fromCx = origin.originLeft + baseSize / 2;
			const fromCy = origin.originTop + baseSize / 2;
			const dx = toCx - fromCx;
			const dy = toCy - fromCy;
			const s = toRect.width / baseSize;
			ghost.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0px) scale(${s.toFixed(4)})`;
		});
		trackTransitionTimer(() => {
			ghost.removeEventListener('transitionend', onEnd);
			document.body.classList.remove('is-cf-moving');
			finish();
		}, ALBUM_MOTION.extractFlyMs + 90);
	} else if (origin.tapeEl) {
		let flightStarted = false;
		const onEnd = (ev) => {
			if (flightStarted && ev.target === ghost && ev.propertyName === 'transform') {
				ghost.removeEventListener('transitionend', onEnd);
				finish();
			}
		};
		requestAnimationFrame(() => {
			ghost.style.transition = `transform ${ALBUM_MOTION.extractFlyMs}ms ${ALBUM_MOTION.ease}`;
			void ghost.offsetWidth;
			flightStarted = true;
			ghost.addEventListener('transitionend', onEnd);
			const dx = toRect.left - origin.originLeft;
			const dy = toRect.top - origin.originTop;
			const sx = toRect.width / 280;
			const sy = toRect.height / 178;
			ghost.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0px) rotateZ(0deg) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;
		});
		trackTransitionTimer(() => {
			ghost.removeEventListener('transitionend', onEnd);
			finish();
		}, ALBUM_MOTION.extractFlyMs + 90);
	} else {
		let flightStarted = false;
		const onEnd = (ev) => {
			if (flightStarted && ev.target === ghost && ev.propertyName === 'transform') {
				ghost.removeEventListener('transitionend', onEnd);
				finish();
			}
		};
		requestAnimationFrame(() => {
			ghost.style.transition = `transform ${flyMs}ms ${ALBUM_MOTION.ease}, border-radius ${flyMs}ms ${ALBUM_MOTION.ease}`;
			void ghost.offsetWidth;
			flightStarted = true;
			ghost.addEventListener('transitionend', onEnd);
			ghost.style.transform = 'translate3d(0px, 0px, 0px) scale(1, 1)';
			ghost.style.borderRadius = targetRadius;
		});
		trackTransitionTimer(() => {
			ghost.removeEventListener('transitionend', onEnd);
			finish();
		}, flyMs + 90);
	}
}

/**
 * Symmetrical 3-stage return animation for cassette tape mode (400 + 260 + 300 = 960ms):
 * exact reverse mirror of openAlbumAt() (300 + 260 + 400 = 960ms).
 */
function runTapeReturnTransition(origin, flow) {
	if (!origin || !origin.rect || !flow) {
		return;
	}
	const centerIdx = Math.round(flow.pos);
	flow._returning = true;
	flow.wrap?.classList.add('is-moving');
	flow.turnedIndex = centerIdx;
	flow.openingIndex = centerIdx;
	flow.paint();

	const targetNode = flow.nodeForIndex(centerIdx);
	const cardEl = targetNode ? targetNode.querySelector('.cf-flipper') || targetNode : null;
	if (!cardEl) {
		flow._returning = false;
		flow.openingIndex = null;
		flow.turnedIndex = null;
		flow.wrap?.classList.remove('is-moving');
		flow.paint();
		return;
	}

	const boxRect = cardEl.getBoundingClientRect();
	if (!boxRect.width || !boxRect.height) {
		flow._returning = false;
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
	activeAlbumGhost = tapeGhost;
	tapeGhost.style.left = `${originLeft}px`;
	tapeGhost.style.top = `${originTop}px`;
	tapeGhost.style.transform = `translate3d(${startDx.toFixed(1)}px, ${startDy.toFixed(1)}px, 0px) rotateZ(0deg) scale(${startSx.toFixed(4)}, ${startSy.toFixed(4)})`;
	document.body.appendChild(tapeGhost);

	void tapeGhost.offsetWidth;

	// Stage 1 (400ms): fly from detail hero-tape to above open case while rotating vertical
	tapeGhost.style.transition = `transform ${ALBUM_MOTION.extractFlyMs}ms ${ALBUM_MOTION.ease}`;
	requestAnimationFrame(() => {
		flow.wrap?.classList.remove('is-moving');
		tapeGhost.style.transform = `translate3d(0px, -124px, 0px) rotateZ(-90deg) scale(${liftScale.toFixed(4)})`;
	});

	// Stage 2 (260ms): lower vertically into the open case tray
	trackTransitionTimer(() => {
		tapeGhost.style.transition = `transform ${ALBUM_MOTION.extractLiftMs}ms ${ALBUM_MOTION.ease}`;
		tapeGhost.style.transform = `translate3d(0px, 0px, 0px) rotateZ(-90deg) scale(${innerScale.toFixed(4)})`;

		// Stage 3 (300ms): seat tape, swing lid shut & restore neighbors simultaneously (exact mirror of Stage 1 open)
		trackTransitionTimer(() => {
			if (innerSlot) {
				innerSlot.classList.remove('is-lifted');
			}
			requestAnimationFrame(() => {
				if (activeAlbumGhost === tapeGhost) {
					activeAlbumGhost = null;
				}
				tapeGhost.remove();
			});
			targetNode.classList.remove('is-case-open');
			flow.openingIndex = null;
			flow.turnedIndex = null;
			flow.paint();
			trackTransitionTimer(() => {
				flow._returning = false;
			}, ALBUM_MOTION.caseLidMs);
		}, ALBUM_MOTION.extractLiftMs);
	}, ALBUM_MOTION.extractFlyMs);
}

/**
 * Symmetrical 3-stage return choreography for Transparent Crystal CD Flow (400 + 260 + 300 = 960ms):
 * exact reverse mirror of openAlbumAt() (300 + 260 + 400 = 960ms).
 */
function runCrystalCdReturnTransition(origin, flow) {
	if (!origin || !origin.rect || !flow) {
		return;
	}
	const centerIdx = Math.round(flow.pos);
	flow._returning = true;
	document.body.classList.add('is-cf-moving');
	flow.wrap?.classList.add('is-moving', 'is-extracting');
	flow.openingIndex = centerIdx;
	flow.paint();

	const targetNode = flow.nodeForIndex(centerIdx);
	const discEl = targetNode ? targetNode.querySelector('.cf-crystal-disc') : null;
	if (!targetNode || !discEl) {
		flow._returning = false;
		flow.openingIndex = null;
		flow.wrap?.classList.remove('is-moving', 'is-extracting');
		document.body.classList.remove('is-cf-moving');
		flow.paint();
		return;
	}

	targetNode.classList.add('is-case-open', 'is-disc-lifted');
	const discRect = discEl.getBoundingClientRect();
	if (!discRect.width || !discRect.height) {
		targetNode.classList.remove('is-case-open', 'is-disc-lifted');
		flow._returning = false;
		flow.openingIndex = null;
		flow.wrap?.classList.remove('is-moving', 'is-extracting');
		document.body.classList.remove('is-cf-moving');
		flow.paint();
		return;
	}

	const discSize = Math.max(120, Math.round(Math.min(discRect.width, discRect.height)));
	const originLeft = discRect.left + (discRect.width - discSize) / 2;
	const originTop = discRect.top + (discRect.height - discSize) / 2;
	const fromCx = origin.rect.left + origin.rect.width / 2;
	const fromCy = origin.rect.top + origin.rect.height / 2;
	const toCx = originLeft + discSize / 2;
	const toCy = originTop + discSize / 2;
	const startDx = fromCx - toCx;
	const startDy = fromCy - toCy;
	const startScale = origin.rect.width / discSize;

	const wrap = document.createElement('div');
	wrap.innerHTML = buildCrystalDiscHtml(origin.src || '', origin.tapeTitle || '', 'crystal-cd-fly is-spinning');
	const cdGhost = wrap.firstElementChild;
	activeAlbumGhost = cdGhost;
	cdGhost.style.left = `${originLeft}px`;
	cdGhost.style.top = `${originTop}px`;
	cdGhost.style.width = `${discSize}px`;
	cdGhost.style.height = `${discSize}px`;
	cdGhost.style.transform = `translate3d(${startDx.toFixed(1)}px, ${startDy.toFixed(1)}px, 0px) scale(${startScale.toFixed(4)})`;
	document.body.appendChild(cdGhost);

	void cdGhost.offsetWidth;

	// Stage 1 (400ms): fly spinning CD from detail hero back above the open crystal tray
	cdGhost.style.transition = `transform ${ALBUM_MOTION.extractFlyMs}ms ${ALBUM_MOTION.ease}`;
	requestAnimationFrame(() => {
		flow.wrap?.classList.remove('is-moving');
		cdGhost.style.transform = 'translate3d(-18px, -68px, 0px) scale(1.1)';
	});

	// Stage 2 (260ms): seat spinning CD smoothly onto the molded spindle rosette
	trackTransitionTimer(() => {
		cdGhost.style.transition = `transform ${ALBUM_MOTION.extractLiftMs}ms ${ALBUM_MOTION.ease}`;
		cdGhost.style.transform = 'translate3d(0px, 0px, 0px) scale(1)';

		// Stage 3 (300ms): seat disc, swing crystal lid shut & restore diagonal stack simultaneously (exact mirror of Stage 1 open)
		trackTransitionTimer(() => {
			targetNode.classList.remove('is-disc-lifted');
			requestAnimationFrame(() => {
				if (activeAlbumGhost === cdGhost) {
					activeAlbumGhost = null;
				}
				cdGhost.remove();
			});
			targetNode.classList.remove('is-case-open');
			flow.openingIndex = null;
			flow.wrap?.classList.remove('is-extracting');
			flow.paint();
			trackTransitionTimer(() => {
				flow._returning = false;
				document.body.classList.remove('is-cf-moving');
			}, ALBUM_MOTION.caseLidMs);
		}, ALBUM_MOTION.extractLiftMs);
	}, ALBUM_MOTION.extractFlyMs);
}

function openDetail(next, from, flyOrigin = null) {
	closeAlbumPlayMenu();
	cancelActiveAlbumTransitions(flyOrigin?.cdEl || flyOrigin?.tapeEl || null);
	if (!detail || detail.kind !== next.kind || detail.id !== next.id) {
		detailAlbumScope = 'library';
	}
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
	closeAlbumPlayMenu();
	const returningToAlbums =
		detail &&
		detail.kind === 'album' &&
		(navStack.length > 0
			? navStack[navStack.length - 1].page === 'albums' && !navStack[navStack.length - 1].detail
			: detailFrom === 'albums');
	if (
		returningToAlbums &&
		effectiveAlbumView() === 'shelf' &&
		runShelfCloseBeforeNavigate(() => completeCloseDetail())
	) {
		return;
	}
	completeCloseDetail();
}

function completeCloseDetail() {
	cancelActiveAlbumTransitions();
	detailAlbumScope = 'library';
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

function buildCrystalDiscHtml(imgSrc, title, extraClass = '') {
	const cls = extraClass ? `hero-crystal-disc ${extraClass}` : 'hero-crystal-disc';
	const tex = getCrystalTextures(isLightTheme());
	return `<div class="${cls}" data-album-title="${escapeHtml(title ?? '')}">
				<div class="hero-crystal-disc-spin">
					${imgSrc ? `<img class="hero-crystal-disc-img" src="${imgSrc}" alt="">` : '<div class="hero-crystal-disc-img is-broken"></div>'}
					<div class="cf-crystal-disc-overlay" style="background-image:url(&quot;${tex.discOverlay}&quot;)" aria-hidden="true"></div>
				</div>
			</div>`;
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
	box.className =
		caseStyle === 'cd'
			? 'hero has-case'
			: caseStyle === 'tape'
				? 'hero has-tape'
				: caseStyle === 'crystal-cd'
					? 'hero has-crystal-cd'
					: 'hero';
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
	} else if (caseStyle === 'crystal-cd') {
		artBlock = buildCrystalDiscHtml(imgSrc, title);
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
	const manage = canManageLibrary();
	const effectiveShowArtist =
		showArtist ||
		new Set(tracks.map((t) => normTextSimple(t.primaryArtist || t.artist)).filter(Boolean)).size > 1;
	tracks.forEach((track, index) => {
		const row = document.createElement('div');
		row.className = manage ? 'track-row has-lib-actions' : 'track-row';
		row.dataset.trackId = track.id;
		const artistTarget = (track.primaryArtist || track.artist || '').trim();
		const artistClickable = effectiveShowArtist && artistTarget && canNavigateToArtist(artistTarget);
		const sub = effectiveShowArtist && track.artist
			? `<span class="track-artist-sub${artistClickable ? ' is-link' : ''}"${artistClickable ? ` data-jump-artist="1" title="前往艺人：${escapeHtml(artistTarget)}"` : ''}>${escapeHtml(track.artist)}</span>`
			: '';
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
		if (manage) {
			row.appendChild(makeTrackActionSlot(track));
		}
		row.addEventListener('click', (event) => {
			if (event.target.closest('.lib-action-btn, .lib-add-btn, .lib-del-btn, .lib-collection-add, .lib-action-slot')) {
				return;
			}
			const artistJump = event.target.closest('[data-jump-artist]');
			if (artistJump && artistTarget) {
				event.stopPropagation();
				jumpToArtist(artistTarget, { catalogId: track.catalogId, songTitle: track.title });
				return;
			}
			send({ type: 'playTrack', trackId: track.id, tracks, label });
		});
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

function renderFullAlbumError(album, message) {
	const box = document.createElement('div');
	box.className = 'album-full-error';
	box.innerHTML = `
		<div class="album-full-error-msg">${escapeHtml(message || '无法加载完整专辑曲目')}</div>
		<div class="album-full-error-actions">
			<button class="am-pill" type="button" data-act="retry">重试</button>
			<button class="am-pill" type="button" data-act="back-lib">查看资料库曲目</button>
		</div>`;
	box.querySelector('[data-act="retry"]').addEventListener('click', () => {
		fullAlbumTracksErrors.delete(String(album.id));
		requestFullAlbumTracks(album, true);
		syncAlbumDetailScopeUi(album);
	});
	box.querySelector('[data-act="back-lib"]').addEventListener('click', () => {
		detailAlbumScope = 'library';
		syncAlbumDetailScopeUi(album);
	});
	return box;
}

function syncAlbumDetailScopeUi(album) {
	if (!album || !detail || detail.kind !== 'album' || detail.id !== album.id) {
		return;
	}
	const desktopMode = canSearchCatalog();
	if (!desktopMode) {
		detailAlbumScope = 'library';
	}
	const scope = desktopMode && detailAlbumScope === 'full' ? 'full' : 'library';
	const id = String(album.id);
	const cachedFull = fullAlbumTracksCache.get(id);
	const fullTracks = cachedFull && Array.isArray(cachedFull.tracks) ? cachedFull.tracks : null;
	const fullErr = fullAlbumTracksErrors.get(id) || null;
	const fullLoading = fullAlbumTracksLoading.has(id);
	const libCount = Array.isArray(detailTracks)
		? detailTracks.length
		: Number(album.trackCount || 0);

	const seg = document.querySelector('.detail .album-scope-seg');
	if (seg) {
		const libBtn = seg.querySelector('[data-scope="library"]');
		const fullBtn = seg.querySelector('[data-scope="full"]');
		if (libBtn) {
			libBtn.classList.toggle('is-active', scope === 'library');
			libBtn.setAttribute('aria-pressed', String(scope === 'library'));
			libBtn.textContent = libCount > 0 ? `资料库 · ${libCount}` : '资料库';
		}
		if (fullBtn) {
			fullBtn.classList.toggle('is-active', scope === 'full');
			fullBtn.setAttribute('aria-pressed', String(scope === 'full'));
			fullBtn.textContent = fullTracks ? `完整专辑 · ${fullTracks.length}` : '完整专辑';
		}
	}

	const playBtn = document.querySelector('.detail .hero-actions .am-btn-primary');
	if (playBtn && desktopMode) {
		const playLabel = scope === 'full' ? '播放完整专辑' : '播放资料库';
		playBtn.title = playLabel;
		const span = playBtn.querySelector('span');
		if (span) {
			span.textContent = playLabel;
		}
	}
	const shuffleBtn = document.querySelector('.detail .hero-actions .am-btn:not(.am-btn-primary)');
	if (shuffleBtn && desktopMode) {
		shuffleBtn.title = scope === 'full' ? '随机播放完整专辑' : '随机播放资料库';
	}

	const line = document.querySelector('.detail .hero-line');
	if (line) {
		if (scope === 'full') {
			const parts = [album.year, '完整专辑'];
			if (fullTracks) {
				parts.push(`${fullTracks.length} 首歌曲`);
			}
			line.textContent = parts.filter(Boolean).join(' · ');
		} else {
			line.textContent = [
				album.year,
				libCount > 0 ? `${libCount} 首歌曲` : '',
			]
				.filter(Boolean)
				.join(' · ');
		}
	}

	const slot = document.getElementById('detail-tracks-slot');
	if (!slot) {
		return;
	}
	if (scope === 'full') {
		if (fullErr) {
			slot.replaceChildren(renderFullAlbumError(album, fullErr));
		} else if (fullTracks) {
			slot.replaceChildren(trackList(fullTracks, album.title));
			primeLazyImages(slot);
			markPlayingRow();
		} else {
			slot.replaceChildren(empty(fullLoading ? '正在从 Apple Music 加载完整专辑…' : '正在加载完整专辑…'));
			requestFullAlbumTracks(album);
		}
		return;
	}
	slot.replaceChildren(detailTracks === null ? empty('正在读取曲目…') : trackList(detailTracks, album.title));
	markPlayingRow();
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
		if (canSearchCatalog() && detailAlbumScope === 'full') {
			syncAlbumDetailScopeUi(album);
			return true;
		}
		const line = document.querySelector('.detail .hero-line');
		if (line) {
			line.textContent = [album.year, `${rows.length} 首歌曲`].filter(Boolean).join(' · ');
		}
		const libScopeBtn = document.querySelector('.detail .album-scope-seg [data-scope="library"]');
		if (libScopeBtn) {
			libScopeBtn.textContent = rows.length > 0 ? `资料库 · ${rows.length}` : '资料库';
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

function requestCatalogTracks(kind, id, force = false, meta = null) {
	const key = `${kind}:${id}`;
	if (!force && catalogTracksCache.has(key)) {
		return;
	}
	if (catalogTracksLoading.has(key)) {
		return;
	}
	catalogTracksLoading.add(key);
	catalogTracksErrors.delete(key);
	send({
		type: 'catalogTracks',
		kind,
		id: String(id),
		isLibrary: false,
		...(meta && meta.title ? { title: meta.title } : {}),
		...(meta && meta.artist ? { artist: meta.artist } : {}),
		...(meta && meta.catalogSongId ? { catalogSongId: meta.catalogSongId } : {}),
	});
}

function requestCatalogArtist(id, force = false, meta = null) {
	const key = String(id);
	if (!force && catalogArtistCache.has(key)) {
		return;
	}
	if (catalogArtistLoading.has(key)) {
		return;
	}
	catalogArtistLoading.add(key);
	catalogArtistErrors.delete(key);
	send({
		type: 'catalogArtist',
		id: key,
		...(meta && meta.name ? { name: meta.name } : {}),
		...(meta && meta.catalogSongId ? { catalogSongId: meta.catalogSongId } : {}),
		...(meta && meta.songTitle ? { songTitle: meta.songTitle } : {}),
	});
}

function renderCatalogTracksError(kind, id, error) {
	const box = document.createElement('div');
	box.className = 'fy-state';
	box.innerHTML = `<div class="fy-state-title">读取曲目失败</div><div>${escapeHtml(error || '未知错误')}</div>`;
	const retry = document.createElement('button');
	retry.type = 'button';
	retry.className = 'am-play';
	retry.textContent = '重试';
	retry.addEventListener('click', () => {
		catalogTracksErrors.delete(`${kind}:${id}`);
		requestCatalogTracks(kind, id, true, {
			title: (detail && (detail.label || detail.name)) || '',
			artist: (detail && (detail.artist || detail.subtitle)) || '',
			catalogSongId: (detail && detail.catalogSongId) || '',
		});
	});
	box.appendChild(retry);
	return box;
}

function renderCatalogArtistError(id, error) {
	const box = document.createElement('div');
	box.className = 'fy-state';
	box.innerHTML = `<div class="fy-state-title">读取艺人信息失败</div><div>${escapeHtml(error || '未知错误')}</div>`;
	const retry = document.createElement('button');
	retry.type = 'button';
	retry.className = 'am-play';
	retry.textContent = '重试';
	retry.addEventListener('click', () => {
		catalogArtistErrors.delete(String(id));
		requestCatalogArtist(id, true, {
			name: (detail && (detail.name || detail.label)) || '',
			catalogSongId: (detail && detail.catalogSongId) || '',
			songTitle: (detail && detail.songTitle) || '',
		});
	});
	box.appendChild(retry);
	return box;
}

function shuffleTrackList(list) {
	const copy = (list || []).slice();
	for (let i = copy.length - 1; i > 0; i -= 1) {
		const j = Math.floor(Math.random() * (i + 1));
		const tmp = copy[i];
		copy[i] = copy[j];
		copy[j] = tmp;
	}
	return copy;
}

function fillCatalogArtistHero(banner, detail, data) {
	const name = (data && data.name) || detail.label || detail.name || '艺人';
	const artUrl = (data && data.artworkUrl) || detail.artworkUrl;
	const genres = ((data && data.genres) || detail.genres || []).filter(Boolean).slice(0, 4);
	const topSongs = (data && data.topSongs) || [];
	const albums = (data && data.albums) || [];
	const metaParts = [];
	if (genres.length) {
		metaParts.push(genres.join(' · '));
	}
	if (data) {
		metaParts.push(`${topSongs.length} 首热门歌曲 · ${albums.length} 张专辑`);
	}
	banner.innerHTML = `
		<div class="artist-hero-bg" ${artUrl ? `style="background-image:url('${artSize(artUrl, 600)}')"` : ''}></div>
		<div class="artist-hero-content">
			${artUrl ? `<img class="artist-hero-avatar" src="${artSize(artUrl, 240)}" alt="">` : ''}
			<h2 class="artist-hero-name">${escapeHtml(name)}</h2>
			<div class="artist-hero-meta">${escapeHtml(metaParts.join(' · ') || 'Apple Music 艺人')}</div>
			<div class="artist-hero-actions">
				${topSongs.length ? `<button class="artist-circle-btn" data-act="shuffle" type="button" title="随机播放热门歌曲">${svgUse('ic-shuffle')}</button>
				<button class="artist-play-big" data-act="play" type="button" title="播放热门歌曲">${svgUse('ic-play')}</button>` : ''}
			</div>
		</div>`;
	if (!topSongs.length) {
		return;
	}
	const playBtn = banner.querySelector('[data-act="play"]');
	if (playBtn) {
		playBtn.addEventListener('click', () => {
			send({ type: 'playTrack', trackId: topSongs[0].id, tracks: topSongs, label: name });
		});
	}
	const shuffleBtn = banner.querySelector('[data-act="shuffle"]');
	if (shuffleBtn) {
		shuffleBtn.addEventListener('click', () => {
			const shuffled = shuffleTrackList(topSongs);
			send({ type: 'playTrack', trackId: shuffled[0].id, tracks: shuffled, label: name });
		});
	}
}

function fillCatalogArtistContent(slot, detail, data) {
	slot.replaceChildren();
	const name = (data && data.name) || detail.label || detail.name || '艺人';
	const topSongs = (data && data.topSongs) || [];
	const albums = (data && data.albums) || [];
	if (topSongs.length) {
		slot.appendChild(sectionTitle('热门歌曲', topSongs.length));
		slot.appendChild(renderCompactSongs(topSongs, name));
	}
	if (albums.length) {
		slot.appendChild(sectionTitle('专辑', albums.length));
		const grid = document.createElement('div');
		grid.className = 'grid';
		const from = detailFrom || 'search';
		for (const album of albums) {
			grid.appendChild(
				catalogMediaCard(
					{
						kind: 'album',
						id: album.id,
						title: album.title,
						subtitle: album.artist || name,
						artworkUrl: album.artworkUrl,
						year: album.year,
						artist: album.artist || name,
					},
					from,
				),
			);
		}
		slot.appendChild(grid);
	}
	if (!topSongs.length && !albums.length) {
		slot.appendChild(empty('暂时没有这位艺人的目录内容'));
	}
	primeLazyImages(slot);
	markPlayingRow();
}

function renderCatalogArtistDetailPage() {
	const id = String(detail.id ?? '');
	el('title').textContent = detail.label || detail.name || '艺人';
	scroller().onscroll = null;
	const cached = catalogArtistCache.get(id) || null;
	const error = catalogArtistErrors.get(id) || null;
	const container = document.createElement('div');
	container.className = 'detail catalog-artist-detail';

	const banner = document.createElement('section');
	banner.className = 'artist-hero';
	banner.id = 'catalog-artist-hero';
	container.appendChild(banner);

	const slot = document.createElement('div');
	slot.id = 'detail-artist-slot';
	slot.className = 'catalog-artist-slot';
	container.appendChild(slot);

	fillCatalogArtistHero(banner, detail, cached);
	if (error) {
		slot.appendChild(renderCatalogArtistError(id, error));
	} else if (cached) {
		fillCatalogArtistContent(slot, detail, cached);
	} else {
		slot.appendChild(empty('正在读取艺人热门歌曲…'));
		requestCatalogArtist(id, false, {
			name: detail.name || detail.label || '',
			catalogSongId: detail.catalogSongId || '',
			songTitle: detail.songTitle || '',
		});
	}

	content.replaceChildren(container);
	primeLazyImages(content);
	markPlayingRow();
}

function renderCatalogDetail() {
	el('play-all').style.display = 'none';
	el('shuffle-all').style.display = 'none';
	el('album-sort').hidden = true;
	el('count').textContent = '';
	scroller().onscroll = null;

	if (detail.kind === 'catalog-artist') {
		renderCatalogArtistDetailPage();
		return;
	}

	const kind = detail.kind === 'catalog-playlist' ? 'playlist' : 'album';
	const id = String(detail.id ?? '');
	const title = detail.label || detail.name || (kind === 'album' ? '专辑' : '歌单');
	el('title').textContent = title;

	const container = document.createElement('div');
	container.className = 'detail';
	const banner = document.createElement('section');
	banner.className = 'album-hero';
	if (detail.artworkUrl) {
		banner.innerHTML = `<div class="album-hero-bg" style="background-image:url('${artSize(detail.artworkUrl, 600)}')"></div>`;
	}
	const key = `${kind}:${id}`;
	const cached = catalogTracksCache.get(key);
	const rows = Array.isArray(cached) ? cached : null;
	const error = catalogTracksErrors.get(key) || null;
	const subtitle = detail.subtitle || (kind === 'album' ? 'Apple Music 专辑' : 'Apple Music 歌单');
	const metaParts = [];
	if (kind === 'album' && detail.year) {
		metaParts.push(detail.year);
	}
	if (rows) {
		metaParts.push(`${rows.length} 首歌曲`);
	}
	const catalogArtistName = kind === 'album' ? (detail.artist || detail.subtitle || '').trim() : '';
	const canClickCatalogArtist = kind === 'album' && catalogArtistName && canNavigateToArtist(catalogArtistName);
	const heroEl = hero(
		detail.artworkUrl,
		title,
		subtitle,
		metaParts.join(' · '),
		heroActions(
			() =>
				send({
					type: 'playCatalogCollection',
					kind,
					id,
					title,
					artist: catalogArtistName || undefined,
					isLibrary: false,
					shuffled: false,
				}),
			() =>
				send({
					type: 'playCatalogCollection',
					kind,
					id,
					title,
					artist: catalogArtistName || undefined,
					isLibrary: false,
					shuffled: true,
				}),
		),
		canClickCatalogArtist
			? () =>
					jumpToArtist(catalogArtistName, {
						catalogId: rows && rows[0] ? rows[0].catalogId : detail.catalogSongId,
						songTitle: rows && rows[0] ? rows[0].title : '',
					})
			: null,
	);
	const actionsRow = heroEl.querySelector('.hero-actions');
	const addCollectionId = detail.resolvedCatalogId || (id.startsWith('lookup:') ? '' : id);
	const collectionBtn = addCollectionId
		? makeCollectionAddButton({ kind, id: addCollectionId, title, subtitle }, 'am-pill', 'pill')
		: null;
	if (actionsRow && collectionBtn) {
		actionsRow.appendChild(collectionBtn);
	}
	banner.appendChild(heroEl);
	container.appendChild(banner);

	if (detail.description) {
		const desc = document.createElement('div');
		desc.className = 'catalog-desc';
		desc.textContent = detail.description;
		container.appendChild(desc);
	}

	const slot = document.createElement('div');
	slot.id = 'detail-tracks-slot';
	if (error) {
		slot.appendChild(renderCatalogTracksError(kind, id, error));
	} else if (rows) {
		slot.appendChild(trackList(rows, title, kind === 'playlist'));
	} else {
		slot.appendChild(empty('正在读取曲目…'));
		requestCatalogTracks(kind, id, false, {
			title,
			artist: catalogArtistName,
			catalogSongId: detail.catalogSongId || '',
		});
	}
	container.appendChild(slot);
	content.replaceChildren(container);
	primeLazyImages(content);
	markPlayingRow();
}

function renderDetail() {
	el('play-all').style.display = 'none';
	el('shuffle-all').style.display = 'none';
	el('album-sort').hidden = true;
	el('count').textContent = '';
	scroller().onscroll = null;

	if (detail && String(detail.kind || '').startsWith('catalog-')) {
		renderCatalogDetail();
		return;
	}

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
						(ev) => promptPlayAlbum(album, { anchor: ev && ev.currentTarget }),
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

		const desktopScopeEnabled = canSearchCatalog();
		if (!desktopScopeEnabled) {
			detailAlbumScope = 'library';
		}
		const activeScope = desktopScopeEnabled && detailAlbumScope === 'full' ? 'full' : 'library';
		const cachedFull = desktopScopeEnabled ? fullAlbumTracksCache.get(String(album.id)) : null;
		const fullTracks = cachedFull && Array.isArray(cachedFull.tracks) ? cachedFull.tracks : null;
		const libCount = detailTracks ? detailTracks.length : Number(album.trackCount || 0);
		const metaParts =
			activeScope === 'full'
				? [album.year, '完整专辑', fullTracks ? `${fullTracks.length} 首歌曲` : ''].filter(Boolean)
				: [album.year, libCount ? `${libCount} 首歌曲` : ''].filter(Boolean);
		const artistName = (album.artist || '').trim();
		const targetArtist = (album.primaryArtist || artistName).trim();
		const canClickArtist = targetArtist && canNavigateToArtist(targetArtist);

		const banner = document.createElement('section');
		banner.className = 'album-hero';
		if (album.artworkUrl) {
			banner.innerHTML = `<div class="album-hero-bg" style="background-image:url('${artSize(album.artworkUrl, 600)}')"></div>`;
		}
		const viewMode = effectiveAlbumView();
		const caseStyle =
			viewMode === 'shelf' ? 'cd' : viewMode === 'tape' ? 'tape' : viewMode === 'crystal' ? 'crystal-cd' : 'plain';
		const playScopeOf = () => (canSearchCatalog() && detailAlbumScope === 'full' ? 'full' : 'library');
		const albumHeroEl = hero(
			album.artworkUrl,
			album.title,
			album.artist,
			metaParts.join(' · '),
			heroActions(
				() =>
					send({
						type: 'playAlbum',
						albumId: album.id,
						title: album.title,
						...(canSearchCatalog() ? { scope: playScopeOf() } : {}),
					}),
				() =>
					send({
						type: 'playAlbum',
						albumId: album.id,
						title: album.title,
						shuffled: true,
						...(canSearchCatalog() ? { scope: playScopeOf() } : {}),
					}),
			),
			canClickArtist
				? () =>
						jumpToArtist(targetArtist, {
							catalogId: (detailTracks && detailTracks[0] && detailTracks[0].catalogId) || '',
							songTitle: (detailTracks && detailTracks[0] && detailTracks[0].title) || '',
						})
				: null,
			{ caseStyle },
		);
		if (desktopScopeEnabled) {
			const actionsRow = albumHeroEl.querySelector('.hero-actions');
			if (actionsRow) {
				const primaryBtn = actionsRow.querySelector('.am-btn-primary');
				if (primaryBtn) {
					const labelText = activeScope === 'full' ? '播放完整专辑' : '播放资料库';
					primaryBtn.title = labelText;
					const span = primaryBtn.querySelector('span');
					if (span) {
						span.textContent = labelText;
					}
				}
				const shuffleBtn = actionsRow.querySelector('.am-btn:not(.am-btn-primary)');
				if (shuffleBtn) {
					shuffleBtn.title = activeScope === 'full' ? '随机播放完整专辑' : '随机播放资料库';
				}
				const seg = document.createElement('div');
				seg.className = 'album-scope-seg';
				seg.setAttribute('role', 'group');
				seg.setAttribute('aria-label', '专辑播放范围');
				seg.innerHTML = `
					<button class="album-scope-btn${activeScope === 'library' ? ' is-active' : ''}" type="button" data-scope="library" aria-pressed="${activeScope === 'library'}">${libCount > 0 ? `资料库 · ${libCount}` : '资料库'}</button>
					<button class="album-scope-btn${activeScope === 'full' ? ' is-active' : ''}" type="button" data-scope="full" aria-pressed="${activeScope === 'full'}">${fullTracks ? `完整专辑 · ${fullTracks.length}` : '完整专辑'}</button>`;
				seg.addEventListener('click', (ev) => {
					const btn = ev.target && ev.target.closest ? ev.target.closest('[data-scope]') : null;
					if (!btn || !canSearchCatalog()) {
						return;
					}
					const nextScope = btn.dataset.scope === 'full' ? 'full' : 'library';
					if (detailAlbumScope === nextScope) {
						return;
					}
					detailAlbumScope = nextScope;
					if (nextScope === 'full') {
						requestFullAlbumTracks(album);
					}
					syncAlbumDetailScopeUi(album);
				});
				actionsRow.appendChild(seg);
			}
		}
		banner.appendChild(albumHeroEl);
		container.appendChild(banner);
		const albumSlot = document.createElement('div');
		albumSlot.id = 'detail-tracks-slot';
		if (activeScope === 'full') {
			const fullErr = fullAlbumTracksErrors.get(String(album.id)) || null;
			if (fullErr) {
				albumSlot.appendChild(renderFullAlbumError(album, fullErr));
			} else if (fullTracks) {
				albumSlot.appendChild(trackList(fullTracks, album.title));
			} else {
				albumSlot.appendChild(empty('正在从 Apple Music 加载完整专辑…'));
				requestFullAlbumTracks(album);
			}
		} else {
			albumSlot.appendChild(detailTracks === null ? empty('正在读取曲目…') : trackList(detailTracks, album.title));
		}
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
				runFlyCoverTransition(
					fly,
					targetSleeve,
					'2px 7px 7px 2px',
					null,
					null,
					triggerOpenAlbum,
					ALBUM_MOTION.shelfFlyMs,
				);
			} else {
				requestAnimationFrame(() => requestAnimationFrame(triggerOpenAlbum));
			}
		} else if (pendingFlyTransition) {
			const fly = pendingFlyTransition;
			pendingFlyTransition = null;
			const targetBox = container.querySelector(
				caseStyle === 'tape' ? '.hero-tape' : caseStyle === 'crystal-cd' ? '.hero-crystal-disc' : '.hero-art',
			);
			runFlyCoverTransition(fly, targetBox, caseStyle === 'crystal-cd' ? '50%' : '10px');
		} else if (suppressHeroEnterAnim && (caseStyle === 'tape' || caseStyle === 'crystal-cd')) {
			const settledBox = container.querySelector(caseStyle === 'tape' ? '.hero-tape' : '.hero-crystal-disc');
			if (settledBox) {
				settledBox.classList.add('is-fly-settled');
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

const radioToggleBtn = el('radio-toggle');
if (radioToggleBtn) {
	radioToggleBtn.addEventListener('click', () => {
		radioState = { ...(radioState || { phase: 'idle' }), enabled: !radioState.enabled };
		syncRadioUi();
		send({ type: 'toggleRadio', enabled: radioState.enabled });
		showToast(radioState.enabled ? 'AI 电台模式已开启' : 'AI 电台模式已关闭');
	});
}
const radioSkipBtn = el('radio-skip');
if (radioSkipBtn) {
	radioSkipBtn.addEventListener('click', (event) => {
		event.stopPropagation();
		send({ type: 'skipRadioSpeech' });
	});
}
const radioBannerBar = el('radio-banner-bar');
if (radioBannerBar) {
	const toggleTranscript = () => {
		const banner = el('radio-banner');
		if (!banner || banner.hidden) {
			return;
		}
		radioTranscriptExpanded = !radioTranscriptExpanded;
		if (!radioTranscriptExpanded && (!radioState || !radioState.phase || radioState.phase === 'idle')) {
			radioLingerStatus = null;
		}
		syncRadioUi();
	};
	radioBannerBar.addEventListener('click', toggleTranscript);
	radioBannerBar.addEventListener('keydown', (event) => {
		if (event.key === 'Enter' || event.key === ' ') {
			event.preventDefault();
			toggleTranscript();
		}
	});
}
document.addEventListener('click', (event) => {
	if (!radioTranscriptExpanded) {
		return;
	}
	const banner = el('radio-banner');
	if (banner && !banner.hidden && !banner.contains(event.target)) {
		radioTranscriptExpanded = false;
		if (!radioState || !radioState.phase || radioState.phase === 'idle') {
			radioLingerStatus = null;
		}
		syncRadioUi();
	}
});
document.addEventListener('keydown', (event) => {
	if (event.key === 'Escape' && radioTranscriptExpanded) {
		radioTranscriptExpanded = false;
		if (!radioState || !radioState.phase || radioState.phase === 'idle') {
			radioLingerStatus = null;
		}
		syncRadioUi();
	}
});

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

function updateForYouRefreshButton() {
	const btn = el('for-you-refresh');
	if (!btn) {
		return;
	}
	btn.hidden = !(canShowForYou() && page === 'forYou' && !detail);
	btn.classList.toggle('is-loading', !!forYouLoading);
}

function openRecommendationItem(item) {
	if (!item) {
		return;
	}
	const from = 'forYou';
	if (item.kind === 'album') {
		if (item.isLibrary) {
			openDetail({ kind: 'album', id: item.id, label: item.title }, from);
		} else {
			openDetail(
				{
					kind: 'catalog-album',
					id: String(item.id),
					label: item.title,
					artworkUrl: item.artworkUrl,
					subtitle: item.subtitle,
					description: item.description,
					isLibrary: false,
				},
				from,
			);
		}
		return;
	}
	if (item.kind === 'playlist') {
		if (item.isLibrary) {
			openDetail({ kind: 'playlist', id: item.id, label: item.title }, from);
		} else {
			openDetail(
				{
					kind: 'catalog-playlist',
					id: String(item.id),
					label: item.title,
					artworkUrl: item.artworkUrl,
					subtitle: item.subtitle,
					description: item.description,
					isLibrary: false,
				},
				from,
			);
		}
	}
}

function makeForYouCard(item) {
	const cardEl = document.createElement('div');
	cardEl.className = 'fy-card';
	const art = item.artworkUrl
		? `<img class="fy-card-art" src="${artSize(item.artworkUrl, 360)}" alt="" loading="lazy">`
		: '<div class="fy-card-art"></div>';
	cardEl.innerHTML = `
		<div class="fy-card-art-wrap">
			${art}
			<div class="fy-card-overlay">
				<button class="fy-card-play" type="button" title="播放">${svgUse('ic-play')}</button>
				<span class="fy-card-actions"></span>
			</div>
		</div>
		<div class="fy-card-title" title="${escapeHtml(item.title || '')}">${escapeHtml(item.title || '')}</div>
		<div class="fy-card-sub" title="${escapeHtml(item.subtitle || '')}">${escapeHtml(item.subtitle || '')}</div>`;
	cardEl.addEventListener('click', (event) => {
		if (event.target.closest('button')) {
			return;
		}
		openRecommendationItem(item);
	});
	const playBtn = cardEl.querySelector('.fy-card-play');
	playBtn.addEventListener('click', (event) => {
		event.stopPropagation();
		if (item.kind === 'album' && item.isLibrary && canSearchCatalog()) {
			promptPlayAlbum(
				{ id: String(item.id), title: item.title, artist: item.subtitle },
				{ anchor: playBtn },
			);
			return;
		}
		send({
			type: 'playCatalogCollection',
			kind: item.kind,
			id: String(item.id),
			title: item.title,
			isLibrary: !!item.isLibrary,
			shuffled: false,
		});
	});
	if (!item.isLibrary && canManageLibrary()) {
		const addBtn = makeCollectionAddButton(
			{
				kind: item.kind,
				id: String(item.id),
				title: item.title || '',
				subtitle: item.subtitle || '',
			},
			'fy-card-add',
		);
		if (addBtn) {
			cardEl.querySelector('.fy-card-actions').appendChild(addBtn);
		}
	}
	return cardEl;
}

const SHELF_CHEVRON_LEFT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" d="M14.5 5.5 8 12l6.5 6.5"/></svg>';
const SHELF_CHEVRON_RIGHT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" d="M9.5 5.5 16 12l-6.5 6.5"/></svg>';

let forYouShelfResizeObs = null;

function makeShelfNavButton(isPrev) {
	const btn = document.createElement('button');
	btn.type = 'button';
	btn.className = `fy-shelf-nav ${isPrev ? 'is-prev' : 'is-next'}`;
	btn.setAttribute('aria-label', isPrev ? '向左滚动' : '向右滚动');
	btn.innerHTML = isPrev ? SHELF_CHEVRON_LEFT : SHELF_CHEVRON_RIGHT;
	return btn;
}

function wrapShelfWithNav(shelf) {
	const wrap = document.createElement('div');
	wrap.className = 'fy-shelf-wrap';
	const prevBtn = makeShelfNavButton(true);
	const nextBtn = makeShelfNavButton(false);

	const syncShelfArrows = () => {
		const maxScroll = shelf.scrollWidth - shelf.clientWidth;
		prevBtn.classList.toggle('is-active', shelf.scrollLeft > 4);
		nextBtn.classList.toggle('is-active', maxScroll > 4 && shelf.scrollLeft < maxScroll - 4);
	};
	const scrollShelfBy = (dir) => {
		shelf.scrollBy({
			left: dir * Math.max(260, Math.round(shelf.clientWidth * 0.72)),
			behavior: 'smooth',
		});
	};

	prevBtn.addEventListener('click', () => scrollShelfBy(-1));
	nextBtn.addEventListener('click', () => scrollShelfBy(1));
	shelf.addEventListener('scroll', syncShelfArrows, { passive: true });
	wrap.addEventListener('mouseenter', syncShelfArrows);
	wrap.addEventListener('wheel', (event) => {
		if (!event.shiftKey) {
			return;
		}
		const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
		if (!delta) {
			return;
		}
		event.preventDefault();
		shelf.scrollBy({ left: delta, behavior: 'instant' });
	}, { passive: false });

	shelf._syncShelfArrows = syncShelfArrows;
	if (typeof ResizeObserver !== 'undefined') {
		if (!forYouShelfResizeObs) {
			forYouShelfResizeObs = new ResizeObserver((entries) => {
				for (const entry of entries) {
					const node = entry.target;
					if (node && node.isConnected && node._syncShelfArrows) {
						node._syncShelfArrows();
					}
				}
			});
		}
		forYouShelfResizeObs.observe(shelf);
		forYouShelfResizeObs.observe(wrap);
	} else {
		window.addEventListener('resize', syncShelfArrows, { passive: true });
	}

	wrap.append(prevBtn, shelf, nextBtn);
	requestAnimationFrame(syncShelfArrows);
	return wrap;
}

function renderForYouSkeleton() {
	const wrap = document.createElement('div');
	wrap.className = 'fy-skeleton-page fy-page';
	const cards = Array.from({ length: 5 })
		.map(
			() => `
		<div class="fy-skeleton-card">
			<div class="fy-skeleton fy-skeleton-art"></div>
			<div class="fy-skeleton fy-skeleton-line"></div>
			<div class="fy-skeleton fy-skeleton-line short"></div>
		</div>`,
		)
		.join('');
	const rows = Array.from({ length: 6 })
		.map(
			() => `
		<div class="fy-skeleton-row">
			<div class="fy-skeleton fy-skeleton-row-art"></div>
			<div class="fy-skeleton-row-meta">
				<div class="fy-skeleton fy-skeleton-line"></div>
				<div class="fy-skeleton fy-skeleton-line short"></div>
			</div>
		</div>`,
		)
		.join('');
	wrap.innerHTML = `
		<section class="fy-section">
			<div class="fy-skeleton fy-skeleton-head"></div>
			<div class="fy-skeleton-shelf">${cards}</div>
		</section>
		<section class="fy-section">
			<div class="fy-skeleton fy-skeleton-head"></div>
			<div class="fy-skeleton-rows">${rows}</div>
		</section>`;
	return wrap;
}

function makeForYouRetryButton() {
	const retry = document.createElement('button');
	retry.type = 'button';
	retry.className = 'am-play';
	retry.textContent = '重试';
	retry.addEventListener('click', () => {
		if (!canShowForYou()) {
			return;
		}
		forYouLoading = true;
		forYouError = null;
		updateForYouRefreshButton();
		if (page === 'forYou' && !detail) {
			render();
		}
		send({ type: 'loadForYou', force: true });
	});
	return retry;
}

function renderForYou() {
	if (forYouShelfResizeObs) {
		forYouShelfResizeObs.disconnect();
		forYouShelfResizeObs = null;
	}
	el('play-all').style.display = 'none';
	el('shuffle-all').style.display = 'none';
	el('album-sort').hidden = true;
	scroller().onscroll = null;

	const root = document.createElement('div');
	root.className = 'fy-page';

	if (forYouLoading) {
		el('count').textContent = '';
		root.appendChild(renderForYouSkeleton());
		content.replaceChildren(root);
		return;
	}

	if (forYouError && !(forYouData && Array.isArray(forYouData.sections) && forYouData.sections.length)) {
		el('count').textContent = '';
		const stateBox = document.createElement('div');
		stateBox.className = 'fy-state';
		stateBox.innerHTML = `<div class="fy-state-title">无法加载推荐</div><div>${escapeHtml(forYouError)}</div>`;
		stateBox.appendChild(makeForYouRetryButton());
		root.appendChild(stateBox);
		content.replaceChildren(root);
		return;
	}

	if (!forYouData) {
		el('count').textContent = '';
		root.appendChild(renderForYouSkeleton());
		content.replaceChildren(root);
		return;
	}

	el('count').textContent = forYouData.personalized ? '为你定制' : '';
	const cloudAccount = settings && settings.cloudAccount;
	if (cloudAccount && cloudAccount.supported && !forYouData.personalized) {
		const banner = document.createElement('div');
		banner.className = 'fy-cloud-banner';
		const info = document.createElement('div');
		info.className = 'fy-cloud-banner-info';
		const bTitle = document.createElement('div');
		bTitle.className = 'fy-cloud-banner-title';
		bTitle.textContent = cloudAccount.connected
			? '个性化推荐凭据已失效'
			: '绑定 Apple Music 账号以同步专属推荐';
		const bSub = document.createElement('div');
		bSub.className = 'fy-cloud-banner-sub';
		bSub.textContent = cloudAccount.connected
			? '当前已回退到本地资料库推荐；重新登录即可恢复「舒缓歌单」「最爱精选」「最近常听」等专属歌单。'
			: '当前基于本地资料库生成推荐；登录网页账号后即可同步「舒缓歌单」「最爱精选」「最近常听」等专属歌单，完成后会自动关闭浏览器窗口。';
		info.appendChild(bTitle);
		info.appendChild(bSub);
		const actionBtn = document.createElement('button');
		actionBtn.type = 'button';
		actionBtn.className = 'fy-cloud-banner-btn';
		actionBtn.disabled = !!cloudAccount.connecting;
		actionBtn.textContent = cloudAccount.connecting
			? '等待网页登录…'
			: cloudAccount.connected
				? '重新登录同步'
				: '登录同步专属推荐';
		actionBtn.addEventListener('click', () => {
			actionBtn.disabled = true;
			actionBtn.textContent = '正在打开登录窗口…';
			send({ type: 'connectCloudAccount' });
		});
		banner.appendChild(info);
		banner.appendChild(actionBtn);
		root.appendChild(banner);
	}
	const sections = Array.isArray(forYouData.sections) ? forYouData.sections : [];
	if (forYouError) {
		const stateBox = document.createElement('div');
		stateBox.className = 'fy-state fy-state-inline';
		stateBox.innerHTML = `<div>${escapeHtml(forYouError)}</div>`;
		stateBox.appendChild(makeForYouRetryButton());
		root.appendChild(stateBox);
	}
	if (!sections.length) {
		const stateBox = document.createElement('div');
		stateBox.className = 'fy-state';
		stateBox.innerHTML = `<div class="fy-state-title">暂时没有可推荐的内容</div>`;
		stateBox.appendChild(makeForYouRetryButton());
		root.appendChild(stateBox);
		content.replaceChildren(root);
		return;
	}

	for (const section of sections) {
		const sec = document.createElement('section');
		sec.className = 'fy-section';
		const head = document.createElement('div');
		head.className = 'fy-section-head';
		const title = document.createElement('h2');
		title.textContent = section.title || '为你推荐';
		head.appendChild(title);
		if (section.subtitle) {
			const sub = document.createElement('span');
			sub.className = 'fy-section-sub';
			sub.textContent = section.subtitle;
			head.appendChild(sub);
		}
		sec.appendChild(head);
		const items = Array.isArray(section.items) ? section.items : [];
		if (section.layout === 'songs') {
			const tracks = items.map((item) => item.track).filter((track) => track && track.id);
			if (tracks.length) {
				sec.appendChild(renderCompactSongs(tracks, section.title || '为你推荐'));
			}
		} else {
			const shelf = document.createElement('div');
			shelf.className = 'fy-shelf';
			for (const item of items) {
				shelf.appendChild(makeForYouCard(item));
			}
			if (shelf.childElementCount) {
				sec.appendChild(wrapShelfWithNav(shelf));
			}
		}
		if (sec.childElementCount > 1) {
			root.appendChild(sec);
		}
	}

	content.replaceChildren(root);
	primeLazyImages(content);
	markPlayingRow();
}

function render() {
	if (page !== 'settings') {
		radioDirty = false;
	}
	if (page !== 'settings' || detail) {
		if (activeRadioCombo) {
			activeRadioCombo.close();
		}
		radioLiveUi = null;
	}
	if ((detail || page !== 'forYou') && forYouShelfResizeObs) {
		forYouShelfResizeObs.disconnect();
		forYouShelfResizeObs = null;
	}
	updateForYouRefreshButton();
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
		el('album-sort').hidden = true;
		el('count').textContent = '';
		scroller().onscroll = null;
		renderSettings();
		syncRadioProbeUi();
		applyPendingScroll();
		return;
	}
	if (!library) {
		el('play-all').style.display = 'none';
		el('shuffle-all').style.display = 'none';
		el('album-sort').hidden = true;
		content.replaceChildren(empty(auth && auth.authorized ? '正在读取资料库…' : '请先登录'));
		el('count').textContent = '';
		return;
	}

	if (page === 'forYou' && !canShowForYou()) {
		page = 'songs';
		setActiveNav(page);
	}
	const titles = {
		search: '搜索',
		forYou: '为我推荐',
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
	el('album-sort').hidden = page !== 'albums';
	if (page === 'albums') {
		el('album-sort').value = albumSort;
	}
	if (page === 'forYou' && !forYouData && !forYouLoading && !forYouError) {
		forYouLoading = true;
		send({ type: 'loadForYou', force: false });
	}
	rendered = 0;

	if (page === 'search') {
		renderSearch();
	} else if (page === 'forYou') {
		renderForYou();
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
	const manage = canManageLibrary();
	el('count').textContent = `${songs.length} 首`;
	content.innerHTML = `
		<table class="table">
			<colgroup>
				<col class="col-index"><col><col class="col-artist"><col class="col-album"><col class="col-time">${manage ? '<col class="col-actions">' : ''}
			</colgroup>
			<thead><tr><th></th><th>歌曲</th><th>艺人</th><th>专辑</th><th style="text-align:right">时长</th>${manage ? '<th class="col-actions"></th>' : ''}</tr></thead>
			<tbody id="tbody"></tbody>
		</table>`;
	const tbody = el('tbody');
	// Single delegated click listener instead of 3 closures per song row (2,500+ closures saved).
	tbody.addEventListener('click', (e) => {
		if (e.target && e.target.closest && e.target.closest('.lib-action-btn, .lib-del-btn, .lib-add-btn, .col-actions')) {
			return;
		}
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
				jumpToArtist(song.primaryArtist || song.artist, { catalogId: song.catalogId, songTitle: song.title });
			} else if (jumpEl.dataset.jump === 'album') {
				jumpToAlbum(song.album, song.artist, {
					catalogId: song.catalogId,
					albumCatalogId: song.albumCatalogId,
					artworkUrl: song.artworkUrl,
				});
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
	const manage = canManageLibrary();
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
			<td class="col-time">${formatMs(song.durationMs)}</td>${manage ? `<td class="col-actions">${deleteButtonHtml(song.id, song.catalogId || '', song.title, song.artist)}</td>` : ''}`;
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
	const matchIds = new Set();
	if (currentId) {
		matchIds.add(String(currentId));
		if (state && state.catalogId) {
			matchIds.add(`cat:${state.catalogId}`);
			const libMatch = libByCatalogId.get(String(state.catalogId));
			if (libMatch && libMatch.id) {
				matchIds.add(String(libMatch.id));
			}
		} else if (libById.get(String(currentId))?.catalogId) {
			matchIds.add(`cat:${libById.get(String(currentId)).catalogId}`);
		} else if (String(currentId).startsWith('cat:')) {
			const libMatch = libByCatalogId.get(String(currentId).slice(4));
			if (libMatch && libMatch.id) {
				matchIds.add(String(libMatch.id));
			}
		}
	}

	// Targeted DOM update: only touch previously-playing and newly-playing rows instead of scanning all 800+ rows.
	for (const prev of document.querySelectorAll('.playing[data-track-id]')) {
		if (!matchIds.size || !matchIds.has(prev.dataset.trackId)) {
			prev.classList.remove('playing');
		}
	}
	for (const id of matchIds) {
		const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id.replace(/"/g, '\\"');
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
	const heroCrystalDisc = document.querySelector('.hero-crystal-disc:not(.crystal-cd-fly)');
	if (heroCrystalDisc) {
		const albumTitle = heroCrystalDisc.dataset.albumTitle || '';
		const matchesAlbum = !paused && !!state && !!state.album && state.album.trim() === albumTitle.trim();
		heroCrystalDisc.classList.toggle('is-spinning', matchesAlbum);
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
			} else if (viewMode === 'crystal' && returnFly.isCrystalCd) {
				runCrystalCdReturnTransition(returnFly, coverFlow);
			} else {
				const targetNode = coverFlow.nodeForIndex(Math.round(coverFlow.pos));
				const targetArt = targetNode ? targetNode.querySelector('.cf-art, .cf-crystal-disc-img') : null;
				runFlyCoverTransition(
					returnFly,
					targetArt,
					viewMode === 'crystal' ? '50%' : viewMode === 'shelf' ? '2px' : '5px',
					targetNode,
					coverFlow.wrap,
					null,
					viewMode === 'shelf' ? ALBUM_MOTION.shelfFlyMs : ALBUM_MOTION.flyMs,
				);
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
			(ev) => promptPlayAlbum(album, { anchor: ev && ev.currentTarget }),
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
		onPlay(event);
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

function syncVoicePreviewUi() {
	const btn = document.getElementById('radio-voice-preview-btn');
	const badge = document.getElementById('radio-voice-preview-badge');
	const state = radioVoicePreview.state;
	const engineLabel = radioVoicePreview.engineLabel;
	const fallbackUsed = !!radioVoicePreview.fallbackUsed;
	if (btn) {
		const label = btn.querySelector('.radio-voice-preview-label');
		btn.classList.toggle('is-busy', state === 'preparing');
		btn.classList.toggle('is-playing', state === 'speaking');
		btn.setAttribute('aria-pressed', state === 'speaking' ? 'true' : 'false');
		if (label) {
			label.textContent =
				state === 'preparing' ? '正在合成音色…' : state === 'speaking' ? '停止试听' : '试听当前音色';
		}
	}
	if (badge) {
		if (state === 'idle') {
			badge.hidden = true;
			badge.className = 'settings-pill radio-voice-preview-badge';
			badge.textContent = '';
			badge.title = '';
		} else {
			const warn = state === 'speaking' && fallbackUsed;
			badge.hidden = false;
			badge.className =
				'settings-pill radio-voice-preview-badge' +
				(state === 'preparing' ? '' : warn ? ' is-warn' : ' is-ok');
			badge.textContent =
				state === 'preparing'
					? '合成测试语音中…'
					: warn
						? `已降级 · ${engineLabel || '系统语音'}`
						: `正在试听 · ${engineLabel || '当前音色'}`;
			badge.title = fallbackUsed && radioVoicePreview.fallbackReason ? radioVoicePreview.fallbackReason : '';
		}
	}
}

function renderSettings() {
	const authorized = !!auth && auth.authorized;
	if (activeRadioCombo) {
		activeRadioCombo.close();
	}
	radioLiveUi = null;
	const wrapper = document.createElement('div');
	wrapper.className = 'settings-page';
	wrapper.dataset.settingsTab = settingsTab;

	const makeButton = (text, opts = {}) => {
		const btn = document.createElement('button');
		btn.type = 'button';
		btn.className =
			'settings-btn' + (opts.primary ? ' is-primary' : '') + (opts.danger ? ' is-danger' : '');
		btn.textContent = text;
		if (opts.title) {
			btn.title = opts.title;
		}
		if (opts.disabled) {
			btn.disabled = true;
		}
		if (opts.onClick) {
			btn.addEventListener('click', opts.onClick);
		}
		return btn;
	};

	const makeSwitch = (id, checked, ariaLabel, onChange) => {
		const btn = document.createElement('button');
		btn.type = 'button';
		btn.id = id;
		btn.className = 'am-switch';
		btn.setAttribute('role', 'switch');
		btn.setAttribute('aria-label', ariaLabel || '');
		if (checked) {
			btn.classList.add('is-on');
		}
		btn.setAttribute('aria-checked', checked ? 'true' : 'false');
		btn.addEventListener('click', () => {
			const next = !btn.classList.contains('is-on');
			btn.classList.toggle('is-on', next);
			btn.setAttribute('aria-checked', next ? 'true' : 'false');
			if (onChange) {
				onChange(next);
			}
		});
		return btn;
	};

	const makeSelect = (id, options, value, onChange, className = 'am-select settings-select') => {
		const control = document.createElement('select');
		if (id) {
			control.id = id;
		}
		control.className = className;
		for (const opt of options) {
			const o = document.createElement('option');
			o.value = opt.value;
			o.textContent = opt.label;
			if (opt.disabled) {
				o.disabled = true;
			}
			control.appendChild(o);
		}
		control.value = options.some((o) => o.value === value) ? value : options[0] ? options[0].value : '';
		if (onChange) {
			control.addEventListener('change', () => onChange(control.value));
		}
		return control;
	};

	const makeGroup = (title, metaText) => {
		const root = document.createElement('section');
		root.className = 'settings-group';
		const head = document.createElement('div');
		head.className = 'settings-group-head';
		const titleEl = document.createElement('h2');
		titleEl.className = 'settings-group-title';
		titleEl.textContent = title;
		head.appendChild(titleEl);
		if (metaText) {
			const meta = document.createElement('span');
			meta.className = 'settings-group-meta';
			meta.textContent = metaText;
			head.appendChild(meta);
		}
		const card = document.createElement('div');
		card.className = 'settings-card';
		root.append(head, card);
		return { root, card };
	};

	const makeItem = ({
		label,
		hint,
		control,
		valueText,
		badge,
		stacked,
		hintClass,
	}) => {
		const item = document.createElement('div');
		item.className = 'settings-item' + (stacked ? ' is-stacked' : '');
		const main = document.createElement('div');
		main.className = 'settings-item-main';
		const labelEl = document.createElement('div');
		labelEl.className = 'settings-item-label';
		labelEl.textContent = label;
		main.appendChild(labelEl);
		if (hint) {
			const hintEl = document.createElement('div');
			hintEl.className = 'settings-item-hint' + (hintClass ? ` ${hintClass}` : '');
			if (typeof hint === 'string') {
				hintEl.textContent = hint;
			} else {
				hintEl.appendChild(hint);
			}
			main.appendChild(hintEl);
		}
		item.appendChild(main);
		const ctrl = document.createElement('div');
		ctrl.className = 'settings-item-ctrl';
		if (valueText != null && valueText !== '') {
			const valueEl = document.createElement('span');
			valueEl.className = 'settings-item-value';
			valueEl.textContent = String(valueText);
			ctrl.appendChild(valueEl);
		}
		if (badge) {
			ctrl.appendChild(badge);
		}
		if (control) {
			ctrl.appendChild(control);
		}
		item.appendChild(ctrl);
		return item;
	};

	const makeStylePicker = (options, current, onPick) => {
		const picker = document.createElement('div');
		picker.className = 'style-picker';
		const cards = [];
		const activate = (value) => {
			for (const card of cards) {
				card.classList.toggle('is-active', card.dataset.styleValue === value);
				card.setAttribute('aria-pressed', card.dataset.styleValue === value ? 'true' : 'false');
			}
		};
		for (const opt of options) {
			const card = document.createElement('button');
			card.type = 'button';
			card.className = 'style-card';
			card.dataset.styleValue = opt.value;
			const active = opt.value === current;
			card.classList.toggle('is-active', active);
			card.setAttribute('aria-pressed', active ? 'true' : 'false');
			const preview = document.createElement('div');
			preview.className = 'style-card-preview';
			preview.innerHTML = opt.svg;
			const title = document.createElement('div');
			title.className = 'style-card-title';
			title.textContent = opt.title;
			const caption = document.createElement('div');
			caption.className = 'style-card-caption';
			caption.textContent = opt.caption;
			card.append(preview, title, caption);
			card.addEventListener('click', () => {
				activate(opt.value);
				onPick(opt.value);
			});
			cards.push(card);
			picker.appendChild(card);
		}
		return picker;
	};

	const makeRadioInput = (id, placeholder, value, type = 'text') => {
		const control = document.createElement('input');
		control.id = id;
		control.className = 'radio-input';
		control.type = type;
		control.placeholder = placeholder || '';
		control.value = value == null ? '' : String(value);
		control.autocomplete = 'off';
		control.spellcheck = false;
		return control;
	};

	const makeComboInput = (id, placeholder, value, opts = {}) => {
		const wrap = document.createElement('div');
		wrap.className = 'radio-combo';
		const input = makeRadioInput(id, placeholder, value);
		input.classList.add('radio-combo-input');
		const toggle = document.createElement('button');
		toggle.type = 'button';
		toggle.className = 'radio-combo-toggle';
		toggle.setAttribute('aria-label', '展开候选列表');
		toggle.setAttribute('aria-expanded', 'false');
		toggle.innerHTML =
			'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
		const menu = document.createElement('div');
		menu.className = 'radio-combo-menu';
		menu.hidden = true;
		wrap.append(input, toggle, menu);

		let options = normalizeComboOptions(opts.options);
		let isOpen = false;

		const api = {
			wrap,
			input,
			toggle,
			menu,
			open(showAll = true) {
				if (activeRadioCombo && activeRadioCombo !== api) {
					activeRadioCombo.close();
				}
				activeRadioCombo = api;
				isOpen = true;
				menu.hidden = false;
				wrap.classList.add('is-open');
				toggle.setAttribute('aria-expanded', 'true');
				renderMenu(showAll ? '' : input.value.trim(), showAll);
			},
			close() {
				if (!isOpen) {
					return;
				}
				isOpen = false;
				menu.hidden = true;
				wrap.classList.remove('is-open');
				toggle.setAttribute('aria-expanded', 'false');
				if (activeRadioCombo === api) {
					activeRadioCombo = null;
				}
			},
			setOptions(next) {
				options = normalizeComboOptions(next);
				if (isOpen) {
					renderMenu(input.value.trim(), false);
				}
			},
			getOptions() {
				return options;
			},
			refresh() {
				if (isOpen) {
					renderMenu(input.value.trim(), false);
				}
			},
		};

		function renderMenu(filterText, showAll) {
			menu.replaceChildren();
			const query = showAll ? '' : String(filterText || '').trim().toLowerCase();
			const currentValue = input.value.trim();
			const exactMatch = options.some((opt) => opt.value === currentValue);
			let lastGroup = null;
			let shown = 0;
			for (const opt of options) {
				if (query) {
					const haystack = `${opt.value} ${opt.label}`.toLowerCase();
					if (!haystack.includes(query)) {
						continue;
					}
				}
				const group = opt.group || '';
				if (group && group !== lastGroup) {
					const header = document.createElement('div');
					header.className = 'radio-combo-group';
					header.textContent = group;
					menu.appendChild(header);
				}
				lastGroup = group;
				const optionBtn = document.createElement('button');
				optionBtn.type = 'button';
				optionBtn.className = 'radio-combo-option';
				optionBtn.dataset.value = opt.value;
				const selected = opt.value === currentValue;
				optionBtn.classList.toggle('is-selected', selected);
				const check = document.createElement('span');
				check.className = 'radio-combo-check';
				check.innerHTML =
					'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.2 4.2L19 6.8" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
				const main = document.createElement('span');
				main.className = 'radio-combo-option-main';
				const labelEl = document.createElement('span');
				labelEl.className = 'radio-combo-option-label';
				labelEl.textContent = opt.label;
				main.appendChild(labelEl);
				if (opt.label !== opt.value) {
					const valueEl = document.createElement('span');
					valueEl.className = 'radio-combo-option-value';
					valueEl.textContent = opt.value;
					main.appendChild(valueEl);
				}
				optionBtn.append(check, main);
				optionBtn.addEventListener('click', () => {
					input.value = opt.value;
					api.close();
					if (typeof opts.onSelect === 'function') {
						opts.onSelect(opt);
					}
				});
				menu.appendChild(optionBtn);
				shown += 1;
			}
			if (!shown) {
				const emptyEl = document.createElement('div');
				emptyEl.className = 'radio-combo-empty';
				emptyEl.textContent = query ? '没有匹配的候选项' : '暂无候选，可直接输入或点击探测';
				menu.appendChild(emptyEl);
			}
			if (query && !exactMatch) {
				const hint = document.createElement('div');
				hint.className = 'radio-combo-hint';
				hint.textContent = '回车或保存即可使用自定义值';
				menu.appendChild(hint);
			}
		}

		toggle.addEventListener('click', (event) => {
			event.preventDefault();
			event.stopPropagation();
			if (isOpen) {
				api.close();
			} else {
				api.open(true);
			}
		});
		input.addEventListener('click', () => {
			if (!isOpen) {
				api.open(true);
			}
		});
		input.addEventListener('focus', () => {
			if (!isOpen) {
				api.open(true);
			}
		});
		input.addEventListener('input', () => {
			if (isOpen) {
				renderMenu(input.value.trim(), false);
			}
		});
		input.addEventListener('keydown', (event) => {
			if (event.key === 'Escape' && isOpen) {
				event.stopPropagation();
				api.close();
			}
		});

		return api;
	};

	const makeField = (labelText, control, extraClass = '', headerAction = null) => {
		const wrap = document.createElement('div');
		wrap.className = 'radio-field' + (extraClass ? ` ${extraClass}` : '');
		const head = document.createElement('div');
		head.className = 'radio-field-head';
		const lbl = document.createElement('span');
		lbl.className = 'radio-field-label';
		lbl.textContent = labelText;
		head.appendChild(lbl);
		if (headerAction) {
			head.appendChild(headerAction);
		}
		wrap.appendChild(head);
		wrap.appendChild(control);
		return wrap;
	};

	const switchSettingsTab = (nextTab) => {
		if (!SETTINGS_TAB_VALUES.includes(nextTab) || settingsTab === nextTab) {
			return;
		}
		settingsTab = nextTab;
		radioDirty = false;
		saveUiState(true);
		scroller().scrollTop = 0;
		renderSettings();
	};

	const navGroups = [
		{
			heading: '基础设置',
			items: [
				{ id: 'general', label: '常规与播放' },
				{ id: 'appearance', label: '外观与显示' },
			],
		},
		{
			heading: 'AI 电台与模型',
			items: [
				{ id: 'radio', label: 'AI 电台节目' },
				{ id: 'llm', label: '大模型提供商' },
				{ id: 'tts', label: '语音模型后端' },
			],
		},
		{
			heading: '系统',
			items: [{ id: 'advanced', label: '高级与诊断' }],
		},
	];

	const shell = document.createElement('div');
	shell.className = 'settings-shell';

	const tabBar = document.createElement('nav');
	tabBar.className = 'settings-tabs settings-sidebar';
	tabBar.setAttribute('role', 'tablist');
	tabBar.setAttribute('aria-label', '设置分类');
	const radioCfgSummary = (settings && settings.radio) || {};
	const llmCount = Array.isArray(radioCfgSummary.llmProviders) ? radioCfgSummary.llmProviders.length : 0;
	const ttsCount = Array.isArray(radioCfgSummary.ttsProviders) ? radioCfgSummary.ttsProviders.length : 1;

	for (const group of navGroups) {
		const sec = document.createElement('div');
		sec.className = 'settings-nav-section';
		const head = document.createElement('div');
		head.className = 'settings-nav-heading';
		head.textContent = group.heading;
		sec.appendChild(head);
		for (const def of group.items) {
			const btn = document.createElement('button');
			btn.type = 'button';
			btn.className = 'settings-tab';
			btn.setAttribute('role', 'tab');
			btn.dataset.settingsTab = def.id;
			const active = settingsTab === def.id;
			btn.classList.toggle('is-active', active);
			btn.setAttribute('aria-selected', active ? 'true' : 'false');
			btn.tabIndex = active ? 0 : -1;
			const label = document.createElement('span');
			label.className = 'settings-tab-label';
			label.textContent = def.label;
			btn.appendChild(label);
			if (def.id === 'radio') {
				const dot = document.createElement('span');
				dot.className = 'settings-tab-dot';
				dot.hidden = !(radioState && radioState.enabled);
				if (radioState && radioState.phase && radioState.phase !== 'idle') {
					dot.classList.add('is-live');
				}
				btn.appendChild(dot);
			}
			if (def.id === 'llm' && llmCount > 0) {
				const countBadge = document.createElement('span');
				countBadge.className = 'settings-tab-count';
				countBadge.textContent = String(llmCount);
				btn.appendChild(countBadge);
			}
			if (def.id === 'tts' && ttsCount > 0) {
				const countBadge = document.createElement('span');
				countBadge.className = 'settings-tab-count';
				countBadge.textContent = String(ttsCount);
				btn.appendChild(countBadge);
			}
			if (def.id === 'advanced') {
				const failures = (settings && settings.failures) || [];
				if (failures.length > 0) {
					const badge = document.createElement('span');
					badge.className = 'settings-tab-badge';
					badge.textContent = String(failures.length);
					btn.appendChild(badge);
				}
			}
			btn.addEventListener('click', () => switchSettingsTab(def.id));
			sec.appendChild(btn);
		}
		tabBar.appendChild(sec);
	}
	tabBar.addEventListener('keydown', (event) => {
		if (
			event.key !== 'ArrowLeft' &&
			event.key !== 'ArrowRight' &&
			event.key !== 'ArrowUp' &&
			event.key !== 'ArrowDown'
		) {
			return;
		}
		const tabs = [...tabBar.querySelectorAll('.settings-tab')];
		const index = tabs.indexOf(document.activeElement);
		if (index < 0) {
			return;
		}
		const delta = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
		const next = tabs[(index + delta + tabs.length) % tabs.length];
		if (next) {
			event.preventDefault();
			next.focus();
			next.click();
		}
	});
	shell.appendChild(tabBar);

	const panel = document.createElement('div');
	panel.className = 'settings-panel';
	panel.dataset.settingsPanel = settingsTab;
	shell.appendChild(panel);
	wrapper.appendChild(shell);

	const renderGeneralTab = (host) => {
		const accountGroup = makeGroup('账号与资料库');
		const accountPills = document.createElement('span');
		accountPills.className = 'settings-pill-row';
		const statusPill = document.createElement('span');
		statusPill.className = 'settings-pill' + (authorized ? ' is-ok' : '');
		statusPill.textContent = authorized ? '已登录' : '未登录';
		accountPills.appendChild(statusPill);
		const storefront = settings && settings.storefront ? String(settings.storefront).toUpperCase() : '';
		if (authorized && storefront) {
			const sfPill = document.createElement('span');
			sfPill.className = 'settings-mono-pill';
			sfPill.textContent = storefront;
			accountPills.appendChild(sfPill);
		}
		const loginBtn = authorized
			? makeButton('退出登录', { danger: true, onClick: () => send({ type: 'signOut' }) })
			: makeButton('登录', { primary: true, onClick: () => send({ type: 'signIn' }) });
		accountGroup.card.appendChild(
			makeItem({
				label: 'Apple Music 账号',
				hint: authorized
					? `已登录，可播放资料库${storefront ? ` · 商店地区 ${storefront}` : ''}`
					: '登录后可同步资料库并播放歌曲',
				badge: accountPills,
				control: loginBtn,
			}),
		);

		const cloudAccount = settings && settings.cloudAccount;
		if (cloudAccount && cloudAccount.supported) {
			const cloudPill = document.createElement('span');
			cloudPill.className =
				'settings-pill' +
				(cloudAccount.connected ? ' is-ok' : cloudAccount.connecting ? ' is-warn' : '');
			cloudPill.textContent = cloudAccount.connected
				? '已绑定'
				: cloudAccount.connecting
					? '登录中'
					: '未绑定';
			let cloudBtn;
			if (cloudAccount.connecting) {
				cloudBtn = makeButton('等待登录…', { disabled: true });
			} else if (cloudAccount.connected) {
				cloudBtn = makeButton('解绑', {
					danger: true,
					onClick: () => send({ type: 'disconnectCloudAccount' }),
				});
			} else {
				cloudBtn = makeButton('绑定网页账号', {
					primary: true,
					onClick: () => send({ type: 'connectCloudAccount' }),
				});
			}
			accountGroup.card.appendChild(
				makeItem({
					label: '云端个性化推荐',
					hint: cloudAccount.connected
						? '已绑定网页账号，可同步「为我推荐」专属歌单并静默添加到云端资料库'
						: cloudAccount.connecting
							? '已打开登录窗口，完成登录后将自动保存凭据并关闭浏览器窗口'
							: '本地播放免登录；绑定网页账号后可与 Windows 一致同步「舒缓歌单」「最爱精选」等专属推荐',
					badge: cloudPill,
					control: cloudBtn,
				}),
			);
		}

		const counts = settings && settings.library;
		let libHint = '尚未加载，建议刷新一次';
		let libHintClass = '';
		let libBadge = null;
		if (counts) {
			const age = Date.now() - (counts.fetchedAt || 0);
			const stale = age > STALE_MS;
			libHint = `歌曲 ${counts.songs} · 专辑 ${counts.albums} · 歌单 ${counts.playlists} · 更新于 ${describeAge(age)}`;
			if (stale) {
				libHint += ' · 已超过一天，建议刷新';
				libHintClass = 'is-warn';
				libBadge = document.createElement('span');
				libBadge.className = 'settings-pill is-warn';
				libBadge.textContent = '需刷新';
			}
		}
		accountGroup.card.appendChild(
			makeItem({
				label: '资料库同步',
				hint: libHint,
				hintClass: libHintClass,
				badge: libBadge,
				control: makeButton('刷新资料库', { onClick: () => send({ type: 'refresh' }) }),
			}),
		);
		host.appendChild(accountGroup.root);

		const playGroup = makeGroup('播放与语言');
		const backendOpts =
			Array.isArray(settings?.backendOptions) && settings.backendOptions.length
				? settings.backendOptions.map((opt) => ({ ...opt, disabled: opt.available === false }))
				: [{ value: 'auto', label: '自动' }];
		const engineHint =
			settings?.backendId === 'macos-app'
				? '当前：macOS 原生 Music.app（支持无损音质，免网页登录）'
				: settings?.backendId === 'windows-app'
					? '当前：Apple Music Windows 静默客户端（后台静默播放，不弹出桌面窗口）'
					: `当前：${settings?.origin ?? '网页引擎'}（跨平台无 App 模式）`;
		if (backendOpts.length > 1) {
			playGroup.card.appendChild(
				makeItem({
					label: '播放引擎',
					hint: engineHint,
					control: makeSelect('settings-backend-select', backendOpts, settings?.backendMode || 'auto', (value) =>
						send({ type: 'setBackend', value }),
					),
				}),
			);
		} else {
			const originPill = document.createElement('span');
			originPill.className = 'settings-mono-pill';
			originPill.textContent = settings?.origin ?? '';
			playGroup.card.appendChild(
				makeItem({ label: '播放引擎', hint: engineHint, control: originPill }),
			);
		}

		const localStorefront = document.createElement('span');
		localStorefront.className = 'settings-mono-pill';
		localStorefront.textContent = String(settings?.storefront ?? '').toUpperCase();
		playGroup.card.appendChild(
			makeItem({
				label: '商店地区',
				hint: '必须与账号一致，否则仅能试听',
				control: localStorefront,
			}),
		);

		const metaLang =
			settings && ['zh-en', 'en-US', 'storefront'].includes(settings.metadataLanguage)
				? settings.metadataLanguage
				: 'zh-en';
		playGroup.card.appendChild(
			makeItem({
				label: '元数据语言',
				hint: '智能把日区片假名替换为 Apple 官方中文或英文（歌词始终保持原语言）',
				control: makeSelect(
					'settings-metadata-language',
					[
						{ value: 'zh-en', label: '中文 / 英文（智能去日语 · 推荐）' },
						{ value: 'en-US', label: '英文 (en-US)' },
						{ value: 'storefront', label: '跟随账号地区' },
					],
					metaLang,
					(value) => send({ type: 'setMetadataLanguage', value }),
				),
			}),
		);
		host.appendChild(playGroup.root);
	};

	const renderAppearanceTab = (host) => {
		const SVG = {
			grid: '<svg viewBox="0 0 64 44" aria-hidden="true"><rect x="8" y="5" width="22" height="17" rx="5" fill="currentColor" opacity=".62"/><rect x="34" y="5" width="22" height="17" rx="5" fill="currentColor" opacity=".3"/><rect x="8" y="26" width="22" height="13" rx="5" fill="currentColor" opacity=".3"/><rect x="34" y="26" width="22" height="13" rx="5" fill="currentColor" opacity=".62"/></svg>',
			coverflow:
				'<svg viewBox="0 0 64 44" aria-hidden="true"><g fill="currentColor"><path d="M7 12l14-5 5 29-14 5z" opacity=".28"/><rect x="28" y="7" width="14" height="29" rx="2" opacity=".68"/><path d="M46 7l11 5-4 29-11-5z" opacity=".28"/></g></svg>',
			shelf: '<svg viewBox="0 0 64 44" aria-hidden="true"><rect x="7" y="9" width="21" height="25" rx="3" fill="currentColor" opacity=".38"/><circle cx="42" cy="21" r="13" fill="currentColor" opacity=".58"/><circle cx="42" cy="21" r="4" fill="var(--am-bg)"/><rect x="6" y="36" width="52" height="3" rx="1.5" fill="currentColor" opacity=".28"/></svg>',
			tape: '<svg viewBox="0 0 64 44" aria-hidden="true"><rect x="7" y="8" width="50" height="29" rx="6" fill="currentColor" opacity=".26"/><rect x="14" y="14" width="36" height="14" rx="3" fill="currentColor" opacity=".52"/><circle cx="23" cy="21" r="4" fill="var(--am-bg)"/><circle cx="41" cy="21" r="4" fill="var(--am-bg)"/><rect x="18" y="31" width="28" height="3" rx="1.5" fill="currentColor" opacity=".4"/></svg>',
			crystal:
				'<svg viewBox="0 0 64 44" aria-hidden="true"><rect x="12" y="6" width="40" height="32" rx="3" fill="currentColor" opacity=".18" stroke="currentColor" stroke-width="1.6" stroke-opacity=".55"/><rect x="12" y="6" width="7" height="32" rx="1.5" fill="currentColor" opacity=".58"/><circle cx="35" cy="22" r="11.5" fill="currentColor" opacity=".48"/><circle cx="35" cy="22" r="4" fill="var(--am-bg)"/><path d="M22 9l27 0M49 9l0 26" stroke="currentColor" stroke-width="1.2" stroke-opacity=".45"/></svg>',
			cover:
				'<svg viewBox="0 0 64 44" aria-hidden="true"><rect x="19" y="4" width="26" height="26" rx="7" fill="currentColor" opacity=".58"/><rect x="23" y="33" width="18" height="4" rx="2" fill="currentColor" opacity=".28"/><rect x="27" y="39" width="10" height="3" rx="1.5" fill="currentColor" opacity=".18"/></svg>',
			cd: '<svg viewBox="0 0 64 44" aria-hidden="true"><circle cx="32" cy="22" r="16" fill="currentColor" opacity=".46"/><circle cx="32" cy="22" r="7" fill="currentColor" opacity=".28"/><circle cx="32" cy="22" r="2.4" fill="var(--am-bg)"/></svg>',
		};

		const albumGroup = makeGroup('专辑页视图');
		const albumBlock = document.createElement('div');
		albumBlock.className = 'settings-block';
		const albumTitle = document.createElement('div');
		albumTitle.className = 'settings-block-title';
		albumTitle.textContent = '专辑视图';
		const albumHint = document.createElement('div');
		albumHint.className = 'settings-item-hint';
		albumHint.textContent = '网格、Cover Flow 3D、实体唱片、磁带或透明水晶 CD 盒';
		const albumPicker = makeStylePicker(
			[
				{ value: 'grid', title: '网格', caption: '简洁 2×2 封面网格', svg: SVG.grid },
				{ value: 'coverflow', title: 'Cover Flow', caption: '经典 3D 倾斜浏览', svg: SVG.coverflow },
				{ value: 'shelf', title: '实体唱片', caption: '唱片架与黑胶封面', svg: SVG.shelf },
				{ value: 'tape', title: '磁带', caption: '复古卡带封面', svg: SVG.tape },
				{ value: 'crystal', title: '透明 CD 盒', caption: '斜向水晶 CD 盒 3D 展示', svg: SVG.crystal },
			],
			effectiveAlbumView(),
			(value) => {
				albumViewOverride = value;
				saveUiState(true);
				send({ type: 'setAlbumView', value });
			},
		);
		albumBlock.append(albumTitle, albumHint, albumPicker);
		albumGroup.card.appendChild(albumBlock);
		host.appendChild(albumGroup.root);

		const nowGroup = makeGroup('全屏播放界面');
		const nowBlock = document.createElement('div');
		nowBlock.className = 'settings-block';
		const nowTitle = document.createElement('div');
		nowTitle.className = 'settings-block-title';
		nowTitle.textContent = '播放界面样式';
		const nowHint = document.createElement('div');
		nowHint.className = 'settings-item-hint';
		nowHint.textContent = '全屏正在播放页的封面展示方式';
		const nowPicker = makeStylePicker(
			[
				{ value: 'cover', title: '经典封面', caption: '圆角封面与微光背景', svg: SVG.cover },
				{ value: 'cd', title: 'CD 旋转', caption: '黑胶唱盘旋转动画', svg: SVG.cd },
				{ value: 'tape', title: '磁带', caption: '复古卡带播放界面', svg: SVG.tape },
			],
			effectiveNowStyle(),
			(value) => {
				nowStyleOverride = value;
				applyNowStyle();
				saveUiState(true);
				send({ type: 'setNowPlayingStyle', value });
			},
		);
		nowBlock.append(nowTitle, nowHint, nowPicker);
		nowGroup.card.appendChild(nowBlock);
		host.appendChild(nowGroup.root);

		const integrationGroup = makeGroup('工作区集成');
		const statusSwitch = makeSwitch(
			'settings-statusbar-switch',
			settings?.showStatusBar !== false,
			'底部状态栏曲目',
			(next) => {
				if (settings) {
					settings.showStatusBar = next;
				}
				send({ type: 'setStatusBar', value: next });
				showToast(next ? '已在状态栏显示当前曲目' : '已隐藏状态栏曲目');
			},
		);
		integrationGroup.card.appendChild(
			makeItem({
				label: '底部状态栏曲目',
				hint: '在 VS Code 右下角状态栏显示当前播放曲目与播报状态',
				control: statusSwitch,
			}),
		);
		host.appendChild(integrationGroup.root);
	};

	const renderRadioTab = (host) => {
		const cfg = (settings && settings.radio) || {};
		let dirtyBar = null;

		function updateDirtyBar() {
			if (!dirtyBar) {
				return;
			}
			dirtyBar.hidden = !radioDirty;
			dirtyBar.classList.toggle('is-visible', !!radioDirty);
		}

		function markDirty() {
			radioDirty = true;
			updateDirtyBar();
		}

		function collectProgramPatch() {
			return {
				stationName: stationInput.value.trim(),
				hostName: hostInput.value.trim(),
				city: cityInput.value.trim(),
			};
		}

		function applyLocalProgramPatch(patch) {
			if (settings && settings.radio) {
				for (const key of ['enabled', 'transitionStyle', 'stationName', 'hostName', 'city']) {
					if (patch[key] !== undefined) {
						settings.radio[key] = patch[key];
					}
				}
			}
		}

		function saveProgramChanges() {
			if (document.activeElement && typeof document.activeElement.blur === 'function') {
				document.activeElement.blur();
			}
			const patch = {
				enabled: enabledSwitch.classList.contains('is-on'),
				transitionStyle: transitionSelect.value === 'ducking' ? 'ducking' : 'serial',
				...collectProgramPatch(),
			};
			send({ type: 'setRadioConfig', patch });
			radioDirty = false;
			updateDirtyBar();
			applyLocalProgramPatch(patch);
			radioState = { ...(radioState || { phase: 'idle' }), enabled: patch.enabled };
			syncRadioUi();
			showToast('AI 电台节目设置已保存');
		}

		const bindDirtyInput = (input) => {
			input.addEventListener('input', markDirty);
			input.addEventListener('keydown', (event) => {
				if (event.key === 'Enter') {
					event.preventDefault();
					saveProgramChanges();
				}
			});
		};

		// Hero card controls
		const hero = document.createElement('section');
		hero.className = 'radio-hero-card';
		const heroIcon = document.createElement('div');
		heroIcon.className = 'radio-hero-icon';
		heroIcon.innerHTML = svgUse('ic-radio');
		const heroMain = document.createElement('div');
		heroMain.className = 'radio-hero-main';
		const heroTitle = document.createElement('div');
		heroTitle.className = 'radio-hero-title';
		heroTitle.textContent = 'AI 电台主播';
		const heroSub = document.createElement('div');
		heroSub.className = 'radio-hero-sub';
		heroSub.textContent = 'Apple Music 1 风格 · 整张歌单一次编排、自然串联与结尾告别';
		const heroStatus = document.createElement('span');
		heroStatus.id = 'radio-hero-status';
		heroStatus.className = 'settings-pill';
		const initialStatus = radioStatusDescriptor(radioState);
		heroStatus.textContent = initialStatus.label;
		heroStatus.classList.toggle('is-ok', initialStatus.enabled && !initialStatus.live);
		heroStatus.classList.toggle('is-live', initialStatus.live);
		const heroMeta = document.createElement('div');
		heroMeta.className = 'radio-hero-meta';
		heroMeta.append(heroSub, heroStatus);
		heroMain.append(heroTitle, heroMeta);

		const heroActions = document.createElement('div');
		heroActions.className = 'radio-hero-actions';
		const testBtn = document.createElement('button');
		testBtn.id = 'radio-test-btn';
		testBtn.type = 'button';
		testBtn.className = 'radio-secondary-btn';
		testBtn.textContent = '试听主播播报';
		const enabledSwitch = makeSwitch('radio-cfg-enabled', !!cfg.enabled, 'AI 电台总开关', (enabled) => {
			radioState = { ...(radioState || { phase: 'idle' }), enabled };
			if (settings && settings.radio) {
				settings.radio.enabled = enabled;
			}
			syncRadioUi();
			send({ type: 'setRadioConfig', patch: { enabled } });
			showToast(enabled ? 'AI 电台已开启' : 'AI 电台已关闭');
		});
		heroActions.append(testBtn, enabledSwitch);
		hero.append(heroIcon, heroMain, heroActions);
		host.appendChild(hero);

		// Active AI & TTS backends overview cards (jump directly to Provider Studios)
		const overviewGrid = document.createElement('div');
		overviewGrid.className = 'radio-overview-grid';

		const llmList = Array.isArray(cfg.llmProviders) ? cfg.llmProviders : [];
		const activeLlm =
			llmList.find((p) => p.id === cfg.activeLlmProviderId) ||
			llmList[0] ||
			(cfg.llmBaseUrl
				? {
						name: inferRadioLlmProviderName(cfg.llmBaseUrl),
						baseUrl: cfg.llmBaseUrl,
						model: cfg.llmModel || 'deepseek-chat',
						hasApiKey: !!cfg.hasLlmApiKey,
					}
				: null);
		const llmReady = activeLlm
			? !!(activeLlm.baseUrl && (activeLlm.hasApiKey || isLocalRadioBaseUrl(activeLlm.baseUrl)))
			: false;
		const llmOverview = document.createElement('button');
		llmOverview.type = 'button';
		llmOverview.className = 'radio-overview-card';
		llmOverview.dataset.jumpTab = 'llm';
		llmOverview.innerHTML = `
			<div class="radio-overview-head">
				<span class="radio-overview-kicker">大模型文案</span>
				<span class="settings-pill ${llmReady ? 'is-ok' : activeLlm ? 'is-warn' : ''}">${
					llmReady ? '已就绪' : activeLlm ? '待配置 Key' : '内置模板'
				}</span>
			</div>
			<div class="radio-overview-title">${escapeHtml(activeLlm ? activeLlm.name || inferRadioLlmProviderName(activeLlm.baseUrl) : '未配置模型提供商')}</div>
			<div class="radio-overview-meta">${escapeHtml(
				activeLlm
					? `${activeLlm.model || '未选模型'}${llmList.length > 1 ? ` · 共 ${llmList.length} 个提供商` : ''}`
					: '使用内置电台模板文案，点击添加 OpenAI 兼容模型',
			)}</div>
			<div class="radio-overview-link">管理大模型提供商 →</div>`;
		llmOverview.addEventListener('click', () => switchSettingsTab('llm'));

		const ttsList = Array.isArray(cfg.ttsProviders) ? cfg.ttsProviders : [];
		const activeTts =
			ttsList.find((p) => p.id === cfg.activeTtsProviderId) ||
			ttsList[0] || {
				name: inferRadioTtsProviderName(cfg.ttsProvider || 'edge', cfg.ttsBaseUrl || ''),
				provider: cfg.ttsProvider || 'edge',
				voice: cfg.ttsVoice || '',
				model: cfg.ttsModel || '',
				baseUrl: cfg.ttsBaseUrl || '',
				hasApiKey: !!cfg.hasTtsApiKey,
			};
		const ttsReady = isTtsProfileConfigured(activeTts);
		const ttsOverview = document.createElement('button');
		ttsOverview.type = 'button';
		ttsOverview.className = 'radio-overview-card';
		ttsOverview.dataset.jumpTab = 'tts';
		ttsOverview.innerHTML = `
			<div class="radio-overview-head">
				<span class="radio-overview-kicker">语音模型后端</span>
				<span class="settings-pill ${ttsReady ? 'is-ok' : 'is-warn'}">${ttsReady ? '已就绪' : '待配置 Key'}</span>
			</div>
			<div class="radio-overview-title">${escapeHtml(activeTts.name || inferRadioTtsProviderName(activeTts.provider, activeTts.baseUrl))}</div>
			<div class="radio-overview-meta">${escapeHtml(
				[
					radioTtsEngineShortLabel(activeTts.provider),
					activeTts.voice || activeTts.model || '自动音色',
					ttsList.length > 1 ? `共 ${ttsList.length} 个配置` : '',
				]
					.filter(Boolean)
					.join(' · '),
			)}</div>
			<div class="radio-overview-link">管理语音后端与音色 →</div>`;
		ttsOverview.addEventListener('click', () => switchSettingsTab('tts'));

		overviewGrid.append(llmOverview, ttsOverview);
		host.appendChild(overviewGrid);

		// Program identity & transition
		const programGroup = makeGroup('播报与节目', '开播行为、音乐衔接方式与电台身份');
		const transitionSelect = makeSelect(
			'radio-cfg-transition',
			[
				{ value: 'serial', label: '串行播报 + 淡出淡入' },
				{ value: 'ducking', label: '电台压低垫乐 (Ducking)' },
			],
			cfg.transitionStyle === 'ducking' ? 'ducking' : 'serial',
			(value) => {
				const style = value === 'ducking' ? 'ducking' : 'serial';
				if (settings && settings.radio) {
					settings.radio.transitionStyle = style;
				}
				send({ type: 'setRadioConfig', patch: { transitionStyle: style } });
				showToast('过渡风格已更新');
			},
			'am-select radio-input',
		);
		programGroup.card.appendChild(
			makeItem({
				label: '淡入淡出过渡风格',
				hint: '决定播报时背景音乐如何让位',
				control: transitionSelect,
			}),
		);

		const stationInput = makeRadioInput('radio-cfg-station', 'Code FM 音乐电台', cfg.stationName);
		const hostInput = makeRadioInput('radio-cfg-host', '林溪', cfg.hostName);
		const cityInput = makeRadioInput('radio-cfg-city', '留空自动定位', cfg.city);
		bindDirtyInput(stationInput);
		bindDirtyInput(hostInput);
		bindDirtyInput(cityInput);
		const formRow = document.createElement('div');
		formRow.className = 'settings-form-row';
		formRow.append(
			makeField('电台名称', stationInput),
			makeField('主播昵称', hostInput),
			makeField('天气城市', cityInput),
		);
		programGroup.card.appendChild(formRow);
		host.appendChild(programGroup.root);

		testBtn.addEventListener('click', () => {
			testBtn.blur();
			const patch = collectProgramPatch();
			if (radioDirty) {
				radioDirty = false;
				updateDirtyBar();
				applyLocalProgramPatch(patch);
				send({ type: 'testRadioBroadcast', patch });
				showToast('已保存并开始试听主播播报');
			} else {
				send({ type: 'testRadioBroadcast' });
			}
		});

		dirtyBar = document.createElement('div');
		dirtyBar.className = 'settings-dirty-bar';
		dirtyBar.hidden = !radioDirty;
		const dirtyDot = document.createElement('span');
		dirtyDot.className = 'settings-dirty-dot';
		const dirtyText = document.createElement('span');
		dirtyText.className = 'settings-dirty-text';
		dirtyText.textContent = '有未保存的电台节目改动';
		const discardBtn = document.createElement('button');
		discardBtn.type = 'button';
		discardBtn.className = 'settings-dirty-discard';
		discardBtn.textContent = '放弃';
		discardBtn.addEventListener('click', () => {
			radioDirty = false;
			renderSettings();
		});
		const saveBtn = document.createElement('button');
		saveBtn.id = 'radio-save-btn';
		saveBtn.type = 'button';
		saveBtn.className = 'radio-primary-btn settings-dirty-save';
		saveBtn.textContent = '保存更改';
		saveBtn.addEventListener('click', () => {
			saveBtn.blur();
			saveProgramChanges();
		});
		dirtyBar.append(dirtyDot, dirtyText, discardBtn, saveBtn);
		host.appendChild(dirtyBar);
		updateDirtyBar();
	};

	const renderLlmTab = (host) => {
		const cfg = (settings && settings.radio) || {};
		let dirtyBar = null;
		const initialProviders = Array.isArray(cfg.llmProviders)
			? cfg.llmProviders.map((item) => ({
					id: String(item.id || ''),
					name: String(item.name || ''),
					baseUrl: String(item.baseUrl || ''),
					model: String(item.model || ''),
					hasApiKey: !!item.hasApiKey,
					draftApiKey: '',
					clearApiKey: false,
				}))
			: [];
		if (initialProviders.length === 0 && (cfg.llmBaseUrl || cfg.hasLlmApiKey)) {
			initialProviders.push({
				id: 'default',
				name: inferRadioLlmProviderName(cfg.llmBaseUrl || ''),
				baseUrl: String(cfg.llmBaseUrl || ''),
				model: String(cfg.llmModel || 'deepseek-chat'),
				hasApiKey: !!cfg.hasLlmApiKey,
				draftApiKey: '',
				clearApiKey: false,
			});
		}
		let llmProvidersDraft = initialProviders;
		let activeLlmProviderId =
			(cfg.activeLlmProviderId && llmProvidersDraft.some((p) => p.id === cfg.activeLlmProviderId)
				? cfg.activeLlmProviderId
				: llmProvidersDraft[0]?.id) || '';
		if (!selectedLlmProviderId || !llmProvidersDraft.some((p) => p.id === selectedLlmProviderId)) {
			selectedLlmProviderId = activeLlmProviderId || llmProvidersDraft[0]?.id || '';
		}
		let llmProvidersTouched = false;

		function getSelectedLlmProvider() {
			return llmProvidersDraft.find((p) => p.id === selectedLlmProviderId) || null;
		}

		function isProviderConfigured(item) {
			if (!item || !item.baseUrl) {
				return false;
			}
			const hasKey = item.clearApiKey ? false : !!(item.draftApiKey || item.hasApiKey);
			return hasKey || isLocalRadioBaseUrl(item.baseUrl);
		}

		function syncSelectedProviderFromInputs(createIfNeeded = false) {
			const baseUrl = llmBaseUrlInput.value.trim();
			const model = llmModelInput.value.trim();
			const name = llmNameInput.value.trim();
			const draftKey = llmKeyInput.value.trim();
			let current = getSelectedLlmProvider();
			if (!current && createIfNeeded && (baseUrl || draftKey || name)) {
				current = {
					id: `llm-${Date.now().toString(36)}`,
					name: name || inferRadioLlmProviderName(baseUrl),
					baseUrl,
					model: model || 'deepseek-chat',
					hasApiKey: false,
					draftApiKey: draftKey,
					clearApiKey: false,
				};
				llmProvidersDraft.push(current);
				selectedLlmProviderId = current.id;
				if (!activeLlmProviderId) {
					activeLlmProviderId = current.id;
				}
				llmProvidersTouched = true;
			}
			if (!current) {
				return;
			}
			current.name = name || current.name || inferRadioLlmProviderName(baseUrl);
			current.baseUrl = baseUrl;
			current.model = model;
			if (draftKey) {
				current.draftApiKey = draftKey;
				current.clearApiKey = false;
			}
		}

		function buildLlmProvidersPatchList() {
			return llmProvidersDraft.map((item) => {
				const entry = {
					id: item.id,
					name: (item.name || '').trim() || inferRadioLlmProviderName(item.baseUrl),
					baseUrl: (item.baseUrl || '').trim(),
					model: (item.model || '').trim() || 'deepseek-chat',
				};
				if (item.clearApiKey) {
					entry.apiKey = '';
					entry.clearApiKey = true;
				} else if (item.draftApiKey) {
					entry.apiKey = item.draftApiKey;
				}
				return entry;
			});
		}

		function updateDirtyBar() {
			if (!dirtyBar) {
				return;
			}
			dirtyBar.hidden = !radioDirty;
			dirtyBar.classList.toggle('is-visible', !!radioDirty);
		}

		function markDirty() {
			radioDirty = true;
			updateDirtyBar();
		}

		function syncSidebarLlmCount() {
			const tabBtn = tabBar.querySelector('.settings-tab[data-settings-tab="llm"]');
			if (!tabBtn) {
				return;
			}
			let badge = tabBtn.querySelector('.settings-tab-count');
			if (llmProvidersDraft.length > 0) {
				if (!badge) {
					badge = document.createElement('span');
					badge.className = 'settings-tab-count';
					tabBtn.appendChild(badge);
				}
				badge.textContent = String(llmProvidersDraft.length);
			} else if (badge) {
				badge.remove();
			}
		}

		function applyLocalLlmPatch() {
			if (settings && settings.radio) {
				const r = settings.radio;
				r.llmProviders = llmProvidersDraft.map((item) => ({
					id: item.id,
					name: (item.name || '').trim() || inferRadioLlmProviderName(item.baseUrl),
					baseUrl: (item.baseUrl || '').trim(),
					model: (item.model || '').trim() || 'deepseek-chat',
					hasApiKey: item.clearApiKey ? false : !!(item.draftApiKey || item.hasApiKey),
				}));
				r.activeLlmProviderId = activeLlmProviderId;
				const activeItem = r.llmProviders.find((p) => p.id === activeLlmProviderId);
				if (activeItem) {
					r.hasLlmApiKey = !!activeItem.hasApiKey;
					r.llmBaseUrl = activeItem.baseUrl;
					r.llmModel = activeItem.model;
				} else {
					r.hasLlmApiKey = false;
					r.llmBaseUrl = '';
				}
			}
			for (const item of llmProvidersDraft) {
				if (item.clearApiKey) {
					item.hasApiKey = false;
					item.clearApiKey = false;
				} else if (item.draftApiKey) {
					item.hasApiKey = true;
				}
				item.draftApiKey = '';
			}
			llmKeyInput.value = '';
			syncSidebarLlmCount();
			refreshLlmStudioUi();
		}

		function saveLlmChanges(toastText = '大模型提供商配置已保存') {
			if (document.activeElement && typeof document.activeElement.blur === 'function') {
				document.activeElement.blur();
			}
			syncSelectedProviderFromInputs(true);
			if (activeLlmProviderId && !llmProvidersDraft.some((p) => p.id === activeLlmProviderId)) {
				activeLlmProviderId = llmProvidersDraft[0]?.id || '';
			}
			if (!activeLlmProviderId && llmProvidersDraft.length > 0) {
				activeLlmProviderId = selectedLlmProviderId || llmProvidersDraft[0].id;
			}
			const patch = {
				llmProviders: buildLlmProvidersPatchList(),
				activeLlmProviderId,
			};
			const active = llmProvidersDraft.find((p) => p.id === activeLlmProviderId);
			if (active) {
				patch.llmBaseUrl = (active.baseUrl || '').trim();
				patch.llmModel = (active.model || '').trim() || 'deepseek-chat';
				if (active.draftApiKey) {
					patch.llmApiKey = active.draftApiKey;
				}
			}
			send({ type: 'setRadioConfig', patch });
			radioDirty = false;
			llmProvidersTouched = false;
			updateDirtyBar();
			applyLocalLlmPatch();
			if (toastText) {
				showToast(toastText);
			}
		}

		// Top Studio Header
		const header = document.createElement('div');
		header.className = 'provider-studio-header';
		const headerCopy = document.createElement('div');
		headerCopy.className = 'provider-studio-copy';
		const headerTitle = document.createElement('div');
		headerTitle.className = 'settings-group-title';
		headerTitle.textContent = '大模型提供商';
		const headerSub = document.createElement('div');
		headerSub.className = 'settings-group-sub';
		headerSub.textContent = '配置多个 OpenAI 兼容模型提供商，随时探测模型列表、测试响应并一键切换';
		headerCopy.append(headerTitle, headerSub);
		const diagBtn = makeButton('查看诊断日志', {
			onClick: () => send({ type: 'showDiagnostics' }),
		});
		diagBtn.classList.add('settings-inline-btn');
		header.append(headerCopy, diagBtn);
		host.appendChild(header);

		// Pi-style Master-Detail Studio
		const studio = document.createElement('div');
		studio.className = 'provider-studio';

		const listPane = document.createElement('aside');
		listPane.className = 'provider-list-pane';
		const listHead = document.createElement('div');
		listHead.className = 'provider-list-head';
		const listTitle = document.createElement('span');
		listTitle.className = 'provider-list-title';
		listTitle.textContent = '提供商列表';
		const addProviderToggle = document.createElement('button');
		addProviderToggle.type = 'button';
		addProviderToggle.id = 'radio-llm-add-provider-btn';
		addProviderToggle.className = 'radio-llm-add-btn';
		addProviderToggle.textContent = '+ 新增';
		listHead.append(listTitle, addProviderToggle);

		let presetTrayOpen = llmProvidersDraft.length === 0;
		const presetBar = document.createElement('div');
		presetBar.id = 'radio-llm-preset-bar';
		presetBar.className = 'radio-llm-preset-bar provider-preset-drawer';
		const presetCaption = document.createElement('span');
		presetCaption.className = 'radio-llm-preset-label';
		presetCaption.textContent = '选择模板快速新增';
		presetBar.appendChild(presetCaption);
		const presetChipsWrap = document.createElement('div');
		presetChipsWrap.className = 'provider-preset-grid';
		for (const preset of RADIO_LLM_PROVIDER_PRESETS) {
			const chip = document.createElement('button');
			chip.type = 'button';
			chip.className = 'radio-llm-preset-chip';
			chip.dataset.preset = preset.key;
			chip.textContent = `+ ${preset.name}`;
			chip.addEventListener('click', () => {
				syncSelectedProviderFromInputs(false);
				const baseName = preset.name;
				let uniqueName = baseName;
				let suffix = 2;
				while (llmProvidersDraft.some((p) => p.name === uniqueName)) {
					uniqueName = `${baseName} ${suffix}`;
					suffix += 1;
				}
				const created = {
					id: `llm-${preset.key}-${Date.now().toString(36)}`,
					name: uniqueName,
					baseUrl: preset.baseUrl,
					model: preset.model,
					hasApiKey: false,
					draftApiKey: '',
					clearApiKey: false,
				};
				llmProvidersDraft.push(created);
				selectedLlmProviderId = created.id;
				if (!activeLlmProviderId) {
					activeLlmProviderId = created.id;
				}
				llmProvidersTouched = true;
				presetTrayOpen = false;
				radioLlmTestState = { busy: false, providerId: created.id, model: created.model, result: null };
				radioProbeState.llm = { busy: false, baseUrl: created.baseUrl, result: null };
				llmModelCombo.setOptions(RADIO_LLM_MODEL_SUGGESTIONS);
				loadSelectedProviderIntoInputs();
				refreshLlmStudioUi();
				syncRadioProbeUi();
				markDirty();
				if (preset.key === 'custom') {
					llmNameInput.focus();
				} else if (preset.key === 'ollama') {
					llmModelInput.focus();
				} else {
					llmKeyInput.focus();
				}
			});
			presetChipsWrap.appendChild(chip);
		}
		presetBar.appendChild(presetChipsWrap);

		addProviderToggle.addEventListener('click', () => {
			presetTrayOpen = !presetTrayOpen;
			refreshLlmStudioUi();
		});

		const providerBar = document.createElement('div');
		providerBar.id = 'radio-llm-provider-bar';
		providerBar.className = 'provider-list';
		listPane.append(listHead, presetBar, providerBar);

		// Right Detail Pane
		const detailPane = document.createElement('section');
		detailPane.className = 'provider-detail-pane';

		const detailHead = document.createElement('div');
		detailHead.className = 'provider-detail-head';
		const detailTitleWrap = document.createElement('div');
		detailTitleWrap.className = 'provider-detail-title-wrap';
		const detailTitle = document.createElement('div');
		detailTitle.className = 'provider-detail-title';
		const detailMeta = document.createElement('div');
		detailMeta.className = 'provider-detail-meta';
		const llmStatusPill = document.createElement('span');
		llmStatusPill.className = 'settings-pill';
		const detailHostHint = document.createElement('span');
		detailHostHint.className = 'provider-detail-host';
		detailMeta.append(llmStatusPill, detailHostHint);
		detailTitleWrap.append(detailTitle, detailMeta);

		const detailActions = document.createElement('div');
		detailActions.className = 'provider-detail-actions';
		const activateProviderBtn = makeButton('设为当前启用', {
			primary: true,
			onClick: () => {
				syncSelectedProviderFromInputs(true);
				const sel = getSelectedLlmProvider();
				if (!sel) {
					return;
				}
				activeLlmProviderId = sel.id;
				saveLlmChanges(`已启用大模型提供商：${sel.name || inferRadioLlmProviderName(sel.baseUrl)}`);
			},
		});
		activateProviderBtn.id = 'radio-llm-activate-btn';
		activateProviderBtn.classList.add('settings-inline-btn');

		const deleteProviderBtn = makeButton('删除', {
			danger: true,
			onClick: () => {
				const idx = llmProvidersDraft.findIndex((p) => p.id === selectedLlmProviderId);
				if (idx < 0) {
					return;
				}
				const removed = llmProvidersDraft[idx];
				llmProvidersDraft.splice(idx, 1);
				llmProvidersTouched = true;
				const fallbackId = llmProvidersDraft[Math.min(idx, llmProvidersDraft.length - 1)]?.id || '';
				selectedLlmProviderId = fallbackId;
				if (activeLlmProviderId === removed.id) {
					activeLlmProviderId = fallbackId;
				}
				radioLlmTestState = { busy: false, providerId: '', model: '', result: null };
				radioProbeState.llm = { busy: false, baseUrl: '', result: null };
				loadSelectedProviderIntoInputs();
				refreshLlmStudioUi();
				syncRadioProbeUi();
				if (!radioDirty) {
					saveLlmChanges(`已删除提供商「${removed.name || removed.baseUrl || '未命名'}」`);
				} else {
					markDirty();
					showToast(`已删除提供商「${removed.name || removed.baseUrl || '未命名'}」`);
				}
			},
		});
		deleteProviderBtn.id = 'radio-llm-delete-provider-btn';
		deleteProviderBtn.classList.add('settings-inline-btn');
		detailActions.append(activateProviderBtn, deleteProviderBtn);
		detailHead.append(detailTitleWrap, detailActions);

		const initSel = getSelectedLlmProvider();
		const llmNameInput = makeRadioInput(
			'radio-cfg-llm-name',
			'例如 DeepSeek / 阿里云百炼 / OpenRouter',
			initSel ? initSel.name : '',
		);
		const llmBaseUrlInput = makeRadioInput(
			'radio-cfg-llm-base-url',
			'https://api.deepseek.com/v1',
			initSel ? initSel.baseUrl : cfg.llmBaseUrl,
		);
		const llmModelCombo = makeComboInput(
			'radio-cfg-llm-model',
			'deepseek-chat',
			initSel ? initSel.model : cfg.llmModel,
			{
				options: RADIO_LLM_MODEL_SUGGESTIONS,
				onSelect: () => {
					syncSelectedProviderFromInputs(true);
					refreshLlmStudioUi();
					markDirty();
				},
			},
		);
		const llmModelInput = llmModelCombo.input;
		const llmKeyInput = makeRadioInput(
			'radio-cfg-llm-key',
			(initSel ? initSel.hasApiKey : cfg.hasLlmApiKey)
				? '已配置（留空保持不变）'
				: '留空使用内置电台模板文案（本地模型可留空）',
			'',
			'password',
		);

		const clearLlmBtn = makeButton('清空 Key', {
			danger: true,
			onClick: () => {
				const selected = getSelectedLlmProvider();
				if (selected) {
					selected.hasApiKey = false;
					selected.draftApiKey = '';
					selected.clearApiKey = true;
					llmProvidersTouched = true;
					llmKeyInput.value = '';
					if (!radioDirty) {
						saveLlmChanges(`已清空「${selected.name || '当前提供商'}」的 API Key`);
					} else {
						markDirty();
						refreshLlmStudioUi();
						showToast(`已清空「${selected.name || '当前提供商'}」的 API Key`);
					}
					return;
				}
				send({ type: 'setRadioConfig', patch: { llmApiKey: '' } });
				if (settings && settings.radio) {
					settings.radio.hasLlmApiKey = false;
				}
				llmKeyInput.value = '';
				refreshLlmStudioUi();
				showToast('已清空大模型 API Key');
			},
		});
		clearLlmBtn.classList.add('settings-inline-btn', 'radio-field-action');

		function loadSelectedProviderIntoInputs() {
			const sel = getSelectedLlmProvider();
			if (sel) {
				llmNameInput.value = sel.name || '';
				llmBaseUrlInput.value = sel.baseUrl || '';
				llmModelInput.value = sel.model || '';
				llmKeyInput.value = sel.draftApiKey || '';
			} else {
				llmNameInput.value = '';
				llmBaseUrlInput.value = '';
				llmModelInput.value = 'deepseek-chat';
				llmKeyInput.value = '';
			}
		}

		function refreshLlmStudioUi() {
			const sel = getSelectedLlmProvider();
			const selHasKey = sel
				? !sel.clearApiKey && !!(sel.draftApiKey || sel.hasApiKey)
				: !!cfg.hasLlmApiKey;
			const selReady = sel
				? isProviderConfigured(sel)
				: !!(cfg.hasLlmApiKey && cfg.llmBaseUrl);
			const isActive = !!sel && sel.id === activeLlmProviderId;

			detailTitle.textContent = sel
				? sel.name || inferRadioLlmProviderName(sel.baseUrl)
				: '新建大模型提供商';
			detailHostHint.textContent = sel && sel.baseUrl ? sel.baseUrl : '未填写 Base URL';
			if (selReady) {
				llmStatusPill.className = 'settings-pill is-ok';
				llmStatusPill.textContent = isActive ? '已启用 · 就绪' : '已配置';
			} else if (sel) {
				llmStatusPill.className = 'settings-pill is-warn';
				llmStatusPill.textContent = '待配置 Key';
			} else {
				llmStatusPill.className = 'settings-pill';
				llmStatusPill.textContent = '使用内置模板';
			}

			if (sel && isActive) {
				activateProviderBtn.textContent = '当前已启用 ✓';
				activateProviderBtn.disabled = true;
				activateProviderBtn.classList.remove('is-primary');
			} else {
				activateProviderBtn.textContent = '设为当前启用';
				activateProviderBtn.disabled = !sel;
				activateProviderBtn.classList.add('is-primary');
			}
			activateProviderBtn.hidden = !sel;
			deleteProviderBtn.hidden = !sel;
			clearLlmBtn.hidden = !selHasKey;
			llmKeyInput.placeholder = selHasKey
				? '已配置（留空保持不变）'
				: '留空使用内置电台模板文案（本地模型可留空）';
			presetBar.hidden = !presetTrayOpen;
			addProviderToggle.textContent = presetTrayOpen ? '收起' : '+ 新增';

			providerBar.replaceChildren();
			if (llmProvidersDraft.length === 0) {
				const emptyEl = document.createElement('div');
				emptyEl.className = 'provider-list-empty';
				emptyEl.textContent = '暂无提供商，点击上方模板快速新增，或在右侧直接填写保存';
				providerBar.appendChild(emptyEl);
				return;
			}
			for (const item of llmProvidersDraft) {
				const rowBtn = document.createElement('button');
				rowBtn.type = 'button';
				rowBtn.className =
					'provider-list-item' +
					(item.id === selectedLlmProviderId ? ' is-selected' : '') +
					(item.id === activeLlmProviderId ? ' is-active' : '');
				rowBtn.dataset.providerId = item.id;

				const dot = document.createElement('span');
				dot.className = 'provider-dot' + (isProviderConfigured(item) ? ' is-ready' : '');

				const body = document.createElement('span');
				body.className = 'provider-item-body';
				const top = document.createElement('span');
				top.className = 'provider-item-top';
				const nameEl = document.createElement('span');
				nameEl.className = 'provider-item-name';
				nameEl.textContent = item.name || inferRadioLlmProviderName(item.baseUrl);
				top.appendChild(nameEl);
				if (item.id === activeLlmProviderId) {
					const badge = document.createElement('span');
					badge.className = 'provider-active-pill';
					badge.textContent = '使用中';
					top.appendChild(badge);
				}
				const sub = document.createElement('span');
				sub.className = 'provider-item-sub';
				sub.textContent = item.model || '未选模型';
				body.append(top, sub);
				rowBtn.append(dot, body);
				rowBtn.addEventListener('click', () => {
					if (item.id === selectedLlmProviderId) {
						return;
					}
					syncSelectedProviderFromInputs(false);
					selectedLlmProviderId = item.id;
					radioLlmTestState = { busy: false, providerId: item.id, model: item.model, result: null };
					radioProbeState.llm = { busy: false, baseUrl: item.baseUrl, result: null };
					llmModelCombo.setOptions(RADIO_LLM_MODEL_SUGGESTIONS);
					loadSelectedProviderIntoInputs();
					refreshLlmStudioUi();
					syncRadioProbeUi();
				});
				providerBar.appendChild(rowBtn);
			}
		}

		const bindLlmDraftInput = (input) => {
			input.addEventListener('input', () => {
				syncSelectedProviderFromInputs(true);
				refreshLlmStudioUi();
				markDirty();
			});
			input.addEventListener('keydown', (event) => {
				if (event.key === 'Enter') {
					event.preventDefault();
					saveLlmChanges();
				}
			});
		};
		bindLlmDraftInput(llmNameInput);
		bindLlmDraftInput(llmBaseUrlInput);
		bindLlmDraftInput(llmModelInput);
		bindLlmDraftInput(llmKeyInput);

		const llmProbeRow = document.createElement('div');
		llmProbeRow.className = 'radio-probe-row provider-action-bar';
		const llmProbeBtn = document.createElement('button');
		llmProbeBtn.type = 'button';
		llmProbeBtn.id = 'radio-llm-probe-btn';
		llmProbeBtn.className = 'radio-probe-btn';
		llmProbeBtn.innerHTML =
			'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.34 5.66" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M20 4v7h-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg><span class="radio-probe-btn-label">探测可用模型</span>';
		const llmTestBtn = document.createElement('button');
		llmTestBtn.type = 'button';
		llmTestBtn.id = 'radio-llm-test-btn';
		llmTestBtn.className = 'radio-probe-btn is-test';
		llmTestBtn.innerHTML =
			'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg><span class="radio-probe-btn-label">测试模型响应</span>';
		const llmSaveBtn = document.createElement('button');
		llmSaveBtn.type = 'button';
		llmSaveBtn.id = 'radio-llm-save-btn';
		llmSaveBtn.className = 'radio-primary-btn provider-save-btn';
		llmSaveBtn.textContent = '保存配置';
		llmSaveBtn.addEventListener('click', () => {
			llmSaveBtn.blur();
			saveLlmChanges();
		});
		const llmStatusWrap = document.createElement('div');
		llmStatusWrap.className = 'provider-status-stack';
		const llmProbeStatus = document.createElement('span');
		llmProbeStatus.id = 'radio-llm-probe-status';
		llmProbeStatus.className = 'radio-probe-status';
		const llmTestStatus = document.createElement('span');
		llmTestStatus.id = 'radio-llm-test-status';
		llmTestStatus.className = 'radio-probe-status radio-llm-test-status';
		llmTestStatus.hidden = true;
		llmStatusWrap.append(llmProbeStatus, llmTestStatus);
		llmProbeRow.append(llmProbeBtn, llmTestBtn, llmSaveBtn);

		llmProbeBtn.addEventListener('click', () => {
			if (radioProbeState.llm.busy) {
				return;
			}
			llmProbeBtn.blur();
			if (activeRadioCombo) {
				activeRadioCombo.close();
			}
			const baseUrl = llmBaseUrlInput.value.trim();
			radioProbeState.llm = {
				busy: true,
				baseUrl,
				result: radioProbeState.llm.result,
			};
			syncRadioProbeUi();
			send({
				type: 'probeRadioService',
				request: {
					target: 'llm',
					providerId: selectedLlmProviderId || undefined,
					provider: 'openai',
					baseUrl,
					apiKey: llmKeyInput.value.trim(),
					model: llmModelInput.value.trim(),
				},
			});
		});

		llmTestBtn.addEventListener('click', () => {
			if (radioLlmTestState.busy) {
				return;
			}
			llmTestBtn.blur();
			if (activeRadioCombo) {
				activeRadioCombo.close();
			}
			const baseUrl = llmBaseUrlInput.value.trim();
			const model = llmModelInput.value.trim();
			radioLlmTestState = {
				busy: true,
				providerId: selectedLlmProviderId,
				model,
				result: radioLlmTestState.result,
			};
			syncRadioProbeUi();
			send({
				type: 'testRadioLlm',
				request: {
					providerId: selectedLlmProviderId || undefined,
					baseUrl,
					apiKey: llmKeyInput.value.trim(),
					model,
				},
			});
		});

		const llmGrid = document.createElement('div');
		llmGrid.className = 'radio-form-grid';
		llmGrid.append(
			makeField('提供者名称', llmNameInput, 'is-full'),
			makeField('Base URL', llmBaseUrlInput, 'is-full'),
			makeField('API Key', llmKeyInput, '', clearLlmBtn),
			makeField('Model', llmModelCombo.wrap),
		);

		const llmFoot = document.createElement('div');
		llmFoot.className = 'provider-detail-foot';
		const llmNote = document.createElement('span');
		llmNote.className = 'settings-inline-note';
		llmNote.textContent = 'API Key 仅保存在本机设置中，留空不会覆盖已保存的 Key；未启用提供商时自动使用内置电台模板。';
		llmFoot.appendChild(llmNote);

		detailPane.append(detailHead, llmGrid, llmProbeRow, llmStatusWrap, llmFoot);
		studio.append(listPane, detailPane);
		host.appendChild(studio);

		refreshLlmStudioUi();

		radioLiveUi = {
			applyProbeResult(target, result) {
				if (target !== 'llm') {
					return;
				}
				const list = mergeProbedModelOptions(result);
				if (list.length) {
					llmModelCombo.setOptions(list);
				}
			},
		};
		if (radioProbeState.llm.result && radioProbeState.llm.baseUrl === llmBaseUrlInput.value.trim()) {
			radioLiveUi.applyProbeResult('llm', radioProbeState.llm.result, false);
		}

		dirtyBar = document.createElement('div');
		dirtyBar.className = 'settings-dirty-bar';
		dirtyBar.hidden = !radioDirty;
		const dirtyDot = document.createElement('span');
		dirtyDot.className = 'settings-dirty-dot';
		const dirtyText = document.createElement('span');
		dirtyText.className = 'settings-dirty-text';
		dirtyText.textContent = '有未保存的模型提供商改动';
		const discardBtn = document.createElement('button');
		discardBtn.type = 'button';
		discardBtn.className = 'settings-dirty-discard';
		discardBtn.textContent = '放弃';
		discardBtn.addEventListener('click', () => {
			radioDirty = false;
			renderSettings();
		});
		const saveBtn = document.createElement('button');
		saveBtn.id = 'radio-save-btn';
		saveBtn.type = 'button';
		saveBtn.className = 'radio-primary-btn settings-dirty-save';
		saveBtn.textContent = '保存更改';
		saveBtn.addEventListener('click', () => {
			saveBtn.blur();
			saveLlmChanges();
		});
		dirtyBar.append(dirtyDot, dirtyText, discardBtn, saveBtn);
		host.appendChild(dirtyBar);
		updateDirtyBar();
	};

	const renderTtsTab = (host) => {
		const cfg = (settings && settings.radio) || {};
		let dirtyBar = null;
		const initialProfiles = Array.isArray(cfg.ttsProviders)
			? cfg.ttsProviders.map((item) => ({
					id: String(item.id || ''),
					name: String(item.name || ''),
					provider: RADIO_TTS_PROVIDER_VALUES.includes(item.provider) ? item.provider : 'edge',
					baseUrl: String(item.baseUrl || ''),
					region: String(item.region || ''),
					style: String(item.style || ''),
					model: String(item.model || ''),
					voice: String(item.voice || ''),
					hasApiKey: !!item.hasApiKey,
					draftApiKey: '',
					clearApiKey: false,
				}))
			: [];
		if (initialProfiles.length === 0) {
			const fallbackEngine = RADIO_TTS_PROVIDER_VALUES.includes(cfg.ttsProvider) ? cfg.ttsProvider : 'edge';
			initialProfiles.push({
				id: `tts-${fallbackEngine}`,
				name: inferRadioTtsProviderName(fallbackEngine, cfg.ttsBaseUrl || ''),
				provider: fallbackEngine,
				baseUrl: String(cfg.ttsBaseUrl || ''),
				region: String(cfg.ttsRegion || (fallbackEngine === 'azure' ? 'eastasia' : '')),
				style: String(cfg.ttsStyle || ''),
				model: String(cfg.ttsModel || getRadioTtsSpec(fallbackEngine).defaultModel || ''),
				voice: String(cfg.ttsVoice || ''),
				hasApiKey: !!cfg.hasTtsApiKey,
				draftApiKey: '',
				clearApiKey: false,
			});
		}
		let ttsProfilesDraft = initialProfiles;
		let activeTtsProviderId =
			(cfg.activeTtsProviderId && ttsProfilesDraft.some((p) => p.id === cfg.activeTtsProviderId)
				? cfg.activeTtsProviderId
				: ttsProfilesDraft[0]?.id) || '';
		if (!selectedTtsProviderId || !ttsProfilesDraft.some((p) => p.id === selectedTtsProviderId)) {
			selectedTtsProviderId = activeTtsProviderId || ttsProfilesDraft[0]?.id || '';
		}

		function getSelectedTtsProfile() {
			return ttsProfilesDraft.find((p) => p.id === selectedTtsProviderId) || ttsProfilesDraft[0] || null;
		}

		function buildTtsProvidersPatchList() {
			return ttsProfilesDraft.map((item) => {
				const entry = {
					id: item.id,
					name: (item.name || '').trim() || inferRadioTtsProviderName(item.provider, item.baseUrl),
					provider: item.provider,
					baseUrl: (item.baseUrl || '').trim(),
					region: (item.region || '').trim(),
					style: (item.style || '').trim(),
					model: (item.model || '').trim(),
					voice: (item.voice || '').trim(),
				};
				if (item.clearApiKey) {
					entry.apiKey = '';
					entry.clearApiKey = true;
				} else if (item.draftApiKey) {
					entry.apiKey = item.draftApiKey;
				}
				return entry;
			});
		}

		function updateDirtyBar() {
			if (!dirtyBar) {
				return;
			}
			dirtyBar.hidden = !radioDirty;
			dirtyBar.classList.toggle('is-visible', !!radioDirty);
		}

		function markDirty() {
			radioDirty = true;
			updateDirtyBar();
		}

		function syncSidebarTtsCount() {
			const tabBtn = tabBar.querySelector('.settings-tab[data-settings-tab="tts"]');
			if (!tabBtn) {
				return;
			}
			let badge = tabBtn.querySelector('.settings-tab-count');
			if (ttsProfilesDraft.length > 0) {
				if (!badge) {
					badge = document.createElement('span');
					badge.className = 'settings-tab-count';
					tabBtn.appendChild(badge);
				}
				badge.textContent = String(ttsProfilesDraft.length);
			} else if (badge) {
				badge.remove();
			}
		}

		function syncSelectedTtsFromInputs() {
			const current = getSelectedTtsProfile();
			if (!current) {
				return;
			}
			current.name = ttsNameInput.value.trim() || inferRadioTtsProviderName(activeProvider, ttsBaseUrlInput.value);
			current.provider = activeProvider;
			current.baseUrl = ttsBaseUrlInput.value.trim();
			current.region = ttsRegionInput.value.trim();
			current.style = ttsStyleSelect.value;
			current.model = ttsModelInput.value.trim();
			current.voice = ttsVoiceInput.value.trim();
			const draftKey = ttsKeyInput.value.trim();
			if (draftKey) {
				current.draftApiKey = draftKey;
				current.clearApiKey = false;
			}
		}

		function applyLocalTtsPatch() {
			if (settings && settings.radio) {
				const r = settings.radio;
				r.ttsProviders = ttsProfilesDraft.map((item) => ({
					id: item.id,
					name: (item.name || '').trim() || inferRadioTtsProviderName(item.provider, item.baseUrl),
					provider: item.provider,
					baseUrl: (item.baseUrl || '').trim(),
					region: (item.region || '').trim(),
					style: (item.style || '').trim(),
					model: (item.model || '').trim(),
					voice: (item.voice || '').trim(),
					hasApiKey: item.clearApiKey ? false : !!(item.draftApiKey || item.hasApiKey),
				}));
				r.activeTtsProviderId = activeTtsProviderId;
				const activeItem = r.ttsProviders.find((p) => p.id === activeTtsProviderId) || r.ttsProviders[0];
				if (activeItem) {
					r.ttsProvider = activeItem.provider;
					r.ttsBaseUrl = activeItem.baseUrl;
					r.ttsRegion = activeItem.region;
					r.ttsStyle = activeItem.style;
					r.ttsModel = activeItem.model;
					r.ttsVoice = activeItem.voice;
					r.hasTtsApiKey = !!activeItem.hasApiKey;
				}
			}
			for (const item of ttsProfilesDraft) {
				if (item.clearApiKey) {
					item.hasApiKey = false;
					item.clearApiKey = false;
				} else if (item.draftApiKey) {
					item.hasApiKey = true;
				}
				item.draftApiKey = '';
			}
			ttsKeyInput.value = '';
			syncSidebarTtsCount();
			refreshTtsStudioUi();
		}

		function buildTtsSavePatch() {
			syncSelectedTtsFromInputs();
			if (!ttsProfilesDraft.some((p) => p.id === activeTtsProviderId) && ttsProfilesDraft.length > 0) {
				activeTtsProviderId = ttsProfilesDraft[0].id;
			}
			const activeItem = ttsProfilesDraft.find((p) => p.id === activeTtsProviderId) || ttsProfilesDraft[0];
			const patch = {
				ttsProviders: buildTtsProvidersPatchList(),
				activeTtsProviderId,
			};
			if (activeItem) {
				patch.ttsProvider = activeItem.provider;
				patch.ttsBaseUrl = activeItem.baseUrl;
				patch.ttsRegion = activeItem.region;
				patch.ttsStyle = activeItem.style;
				patch.ttsModel = activeItem.model;
				patch.ttsVoice = activeItem.voice;
				if (activeItem.draftApiKey) {
					patch.ttsApiKey = activeItem.draftApiKey;
				}
			}
			return patch;
		}

		function saveTtsChanges(toastText = '语音模型配置已保存') {
			if (document.activeElement && typeof document.activeElement.blur === 'function') {
				document.activeElement.blur();
			}
			const patch = buildTtsSavePatch();
			send({ type: 'setRadioConfig', patch });
			radioDirty = false;
			updateDirtyBar();
			applyLocalTtsPatch();
			syncSettingsLiveUi();
			if (toastText) {
				showToast(toastText);
			}
		}

		// Top Studio Header
		const header = document.createElement('div');
		header.className = 'provider-studio-header';
		const headerCopy = document.createElement('div');
		headerCopy.className = 'provider-studio-copy';
		const headerTitle = document.createElement('div');
		headerTitle.className = 'settings-group-title';
		headerTitle.textContent = '语音模型后端';
		const headerSub = document.createElement('div');
		headerSub.className = 'settings-group-sub';
		headerSub.textContent =
			'管理多套语音合成配置（Edge / ElevenLabs / 阿里云百炼 / Azure / Google / OpenAI 兼容 / 系统语音），随时试听并切换';
		headerCopy.append(headerTitle, headerSub);
		const diagBtn = makeButton('查看诊断日志', {
			onClick: () => send({ type: 'showDiagnostics' }),
		});
		diagBtn.classList.add('settings-inline-btn');
		header.append(headerCopy, diagBtn);
		host.appendChild(header);

		// Pi-style Master-Detail TTS Studio
		const studio = document.createElement('div');
		studio.className = 'provider-studio';

		const listPane = document.createElement('aside');
		listPane.className = 'provider-list-pane';
		const listHead = document.createElement('div');
		listHead.className = 'provider-list-head';
		const listTitle = document.createElement('span');
		listTitle.className = 'provider-list-title';
		listTitle.textContent = '语音后端列表';
		const addTtsToggle = document.createElement('button');
		addTtsToggle.type = 'button';
		addTtsToggle.id = 'radio-tts-add-provider-btn';
		addTtsToggle.className = 'radio-llm-add-btn';
		addTtsToggle.textContent = '+ 新增';
		listHead.append(listTitle, addTtsToggle);

		let presetTrayOpen = false;
		const presetBar = document.createElement('div');
		presetBar.id = 'radio-tts-preset-bar';
		presetBar.className = 'radio-llm-preset-bar provider-preset-drawer';
		const presetCaption = document.createElement('span');
		presetCaption.className = 'radio-llm-preset-label';
		presetCaption.textContent = '选择语音后端预设';
		presetBar.appendChild(presetCaption);
		const presetChipsWrap = document.createElement('div');
		presetChipsWrap.className = 'provider-preset-grid';
		for (const preset of RADIO_TTS_PROVIDER_PRESETS) {
			const chip = document.createElement('button');
			chip.type = 'button';
			chip.className = 'radio-llm-preset-chip';
			chip.dataset.preset = preset.key;
			chip.textContent = `+ ${preset.name}`;
			chip.addEventListener('click', () => {
				syncSelectedTtsFromInputs();
				let uniqueName = preset.name;
				let suffix = 2;
				while (ttsProfilesDraft.some((p) => p.name === uniqueName)) {
					uniqueName = `${preset.name} ${suffix}`;
					suffix += 1;
				}
				const created = {
					id: `tts-${preset.key}-${Date.now().toString(36)}`,
					name: uniqueName,
					provider: preset.provider,
					baseUrl: preset.baseUrl || '',
					region: preset.region || '',
					style: preset.style || '',
					model: preset.model || '',
					voice: preset.voice || '',
					hasApiKey: false,
					draftApiKey: '',
					clearApiKey: false,
				};
				ttsProfilesDraft.push(created);
				selectedTtsProviderId = created.id;
				presetTrayOpen = false;
				radioProbeState.tts = { busy: false, provider: created.provider, baseUrl: created.baseUrl, result: null };
				loadSelectedTtsIntoInputs();
				refreshTtsStudioUi();
				syncRadioProbeUi();
				markDirty();
				if (created.provider === 'edge' || created.provider === 'system') {
					ttsVoiceInput.focus();
				} else {
					ttsKeyInput.focus();
				}
			});
			presetChipsWrap.appendChild(chip);
		}
		presetBar.appendChild(presetChipsWrap);
		addTtsToggle.addEventListener('click', () => {
			presetTrayOpen = !presetTrayOpen;
			refreshTtsStudioUi();
		});

		const providerBar = document.createElement('div');
		providerBar.id = 'radio-tts-provider-bar';
		providerBar.className = 'provider-list';
		listPane.append(listHead, presetBar, providerBar);

		// Right Detail Pane
		const detailPane = document.createElement('section');
		detailPane.className = 'provider-detail-pane';

		const detailHead = document.createElement('div');
		detailHead.className = 'provider-detail-head';
		const detailTitleWrap = document.createElement('div');
		detailTitleWrap.className = 'provider-detail-title-wrap';
		const detailTitle = document.createElement('div');
		detailTitle.className = 'provider-detail-title';
		const detailMeta = document.createElement('div');
		detailMeta.className = 'provider-detail-meta';
		const ttsStatusPill = document.createElement('span');
		ttsStatusPill.className = 'settings-pill';
		const ttsEngineBadge = document.createElement('span');
		ttsEngineBadge.className = 'settings-mono-pill';
		detailMeta.append(ttsStatusPill, ttsEngineBadge);
		detailTitleWrap.append(detailTitle, detailMeta);

		const detailActions = document.createElement('div');
		detailActions.className = 'provider-detail-actions';
		const activateTtsBtn = makeButton('设为当前语音', {
			primary: true,
			onClick: () => {
				syncSelectedTtsFromInputs();
				const sel = getSelectedTtsProfile();
				if (!sel) {
					return;
				}
				activeTtsProviderId = sel.id;
				saveTtsChanges(`已启用语音后端：${sel.name || inferRadioTtsProviderName(sel.provider, sel.baseUrl)}`);
			},
		});
		activateTtsBtn.id = 'radio-tts-activate-btn';
		activateTtsBtn.classList.add('settings-inline-btn');

		const deleteTtsBtn = makeButton('删除', {
			danger: true,
			onClick: () => {
				if (ttsProfilesDraft.length <= 1) {
					return;
				}
				const idx = ttsProfilesDraft.findIndex((p) => p.id === selectedTtsProviderId);
				if (idx < 0) {
					return;
				}
				const removed = ttsProfilesDraft[idx];
				ttsProfilesDraft.splice(idx, 1);
				const fallbackId = ttsProfilesDraft[Math.min(idx, ttsProfilesDraft.length - 1)]?.id || '';
				selectedTtsProviderId = fallbackId;
				if (activeTtsProviderId === removed.id) {
					activeTtsProviderId = fallbackId;
				}
				radioProbeState.tts = { busy: false, provider: '', baseUrl: '', result: null };
				loadSelectedTtsIntoInputs();
				refreshTtsStudioUi();
				syncRadioProbeUi();
				if (!radioDirty) {
					saveTtsChanges(`已删除语音配置「${removed.name || '未命名'}」`);
				} else {
					markDirty();
					showToast(`已删除语音配置「${removed.name || '未命名'}」`);
				}
			},
		});
		deleteTtsBtn.id = 'radio-tts-delete-provider-btn';
		deleteTtsBtn.classList.add('settings-inline-btn');
		detailActions.append(activateTtsBtn, deleteTtsBtn);
		detailHead.append(detailTitleWrap, detailActions);

		const initProfile = getSelectedTtsProfile();
		const initialProvider = initProfile ? initProfile.provider : 'edge';

		const ttsNameInput = makeRadioInput(
			'radio-cfg-tts-name',
			'例如 Edge 免费语音 / 阿里云百炼 / Azure 晓晓',
			initProfile ? initProfile.name : '',
		);
		const ttsNameField = makeField('配置名称', ttsNameInput);

		const ttsProviderSelect = makeSelect(
			'radio-cfg-tts-provider',
			[
				{ value: 'edge', label: 'Edge TTS（免费 · 400+ 音色 · 推荐）' },
				{ value: 'elevenlabs', label: 'ElevenLabs（超拟真多语种 · 支持克隆音色）' },
				{ value: 'azure', label: 'Azure TTS（每月 50 万字符免费 · 支持情感）' },
				{ value: 'google', label: 'Google Cloud TTS（每月 100 万字符免费）' },
				{ value: 'dashscope', label: '阿里云百炼 / 千问 TTS（DashScope 原生）' },
				{ value: 'openai', label: 'OpenAI 兼容 API（SiliconFlow / OpenAI / Kokoro）' },
				{ value: 'system', label: '系统本地语音（Windows 瑶瑶 / macOS）' },
			],
			initialProvider,
			null,
			'am-select radio-input',
		);
		const ttsProviderField = makeField('语音引擎', ttsProviderSelect);

		const ttsProviderNote = document.createElement('div');
		ttsProviderNote.id = 'radio-tts-provider-note';
		ttsProviderNote.className = 'radio-provider-note';

		const initialOpenAiVendor = detectOpenAiVendorUi(
			initProfile ? initProfile.baseUrl : '',
			initProfile ? initProfile.model : '',
		);
		const ttsVoiceCombo = makeComboInput(
			'radio-cfg-tts-voice',
			'留空自动',
			initProfile ? initProfile.voice : '',
			{
				options:
					initialProvider === 'openai'
						? initialOpenAiVendor.voices
						: initialProvider === 'dashscope'
							? dashscopeVoicesForModelUi(initProfile ? initProfile.model : '')
							: (RADIO_VOICE_PRESETS[initialProvider] || RADIO_VOICE_PRESETS.edge).filter(
									(opt) => opt.value !== '__custom__',
								),
				onSelect: (opt) => handleVoiceSelect(opt),
			},
		);
		const ttsVoiceInput = ttsVoiceCombo.input;
		const ttsVoiceField = makeField('音色 (Voice ID)', ttsVoiceCombo.wrap);

		const ttsBaseUrlInput = makeRadioInput(
			'radio-cfg-tts-base-url',
			'https://api.siliconflow.cn/v1',
			initProfile ? initProfile.baseUrl : '',
		);
		const ttsBaseUrlField = makeField('Base URL', ttsBaseUrlInput);

		const ttsModelCombo = makeComboInput(
			'radio-cfg-tts-model',
			'tts-1',
			initProfile ? initProfile.model : '',
			{
				options: initialOpenAiVendor.models,
				onSelect: () => {
					syncSelectedTtsFromInputs();
					refreshVendorSuggestions();
					refreshTtsStudioUi();
					markDirty();
				},
			},
		);
		const ttsModelInput = ttsModelCombo.input;
		const ttsModelField = makeField('Model', ttsModelCombo.wrap);

		const ttsRegionInput = makeRadioInput(
			'radio-cfg-tts-region',
			'eastasia / eastus / japaneast',
			(initProfile && initProfile.region) || 'eastasia',
		);
		const ttsRegionField = makeField('Azure 区域 (Region)', ttsRegionInput);

		const ttsStyleSelect = makeSelect(
			'radio-cfg-tts-style',
			[
				{ value: '', label: '默认自然' },
				{ value: 'chat', label: '聊天对话' },
				{ value: 'newscast', label: '新闻播报' },
				{ value: 'cheerful', label: '轻快愉悦' },
				{ value: 'gentle', label: '温柔舒缓' },
				{ value: 'calm', label: '沉稳冷静' },
				{ value: 'affectionate', label: '亲切温暖' },
			],
			(initProfile && initProfile.style) || '',
			null,
			'am-select radio-input',
		);
		const ttsStyleField = makeField('情感风格', ttsStyleSelect);

		const ttsKeyInput = makeRadioInput('radio-cfg-tts-key', '', '', 'password');
		const clearTtsBtn = makeButton('清空 Key', {
			danger: true,
			onClick: () => {
				const sel = getSelectedTtsProfile();
				if (sel) {
					sel.hasApiKey = false;
					sel.draftApiKey = '';
					sel.clearApiKey = true;
					ttsKeyInput.value = '';
					if (!radioDirty) {
						saveTtsChanges(`已清空「${sel.name || '当前语音后端'}」的 API Key`);
					} else {
						markDirty();
						refreshTtsStudioUi();
						showToast(`已清空「${sel.name || '当前语音后端'}」的 API Key`);
					}
					return;
				}
				send({ type: 'setRadioConfig', patch: { ttsApiKey: '' } });
				ttsKeyInput.value = '';
				showToast('已清空语音 API Key');
			},
		});
		clearTtsBtn.classList.add('settings-inline-btn', 'radio-field-action');
		const ttsKeyField = makeField('API Key', ttsKeyInput, '', clearTtsBtn);
		const ttsKeyLabel = ttsKeyField.querySelector('.radio-field-label');
		const ttsBaseUrlLabel = ttsBaseUrlField.querySelector('.radio-field-label');

		const bindTtsDraftInput = (input) => {
			input.addEventListener('input', () => {
				syncSelectedTtsFromInputs();
				refreshTtsStudioUi();
				markDirty();
			});
			input.addEventListener('keydown', (event) => {
				if (event.key === 'Enter') {
					event.preventDefault();
					saveTtsChanges();
				}
			});
		};
		bindTtsDraftInput(ttsNameInput);
		bindTtsDraftInput(ttsVoiceInput);
		bindTtsDraftInput(ttsBaseUrlInput);
		bindTtsDraftInput(ttsModelInput);
		bindTtsDraftInput(ttsRegionInput);
		bindTtsDraftInput(ttsKeyInput);
		ttsBaseUrlInput.addEventListener('input', refreshVendorSuggestions);
		ttsModelInput.addEventListener('input', refreshVendorSuggestions);

		const ttsGrid = document.createElement('div');
		ttsGrid.className = 'radio-form-grid';

		let activeProvider = initialProvider;
		const providerFields = {
			name: ttsNameField,
			provider: ttsProviderField,
			baseUrl: ttsBaseUrlField,
			model: ttsModelField,
			region: ttsRegionField,
			style: ttsStyleField,
			key: ttsKeyField,
			voice: ttsVoiceField,
		};
		const configurableFieldKeys = ['baseUrl', 'model', 'region', 'style', 'key', 'voice'];
		const setFieldVisible = (wrap, visible) => {
			if (!wrap) {
				return;
			}
			wrap.hidden = !visible;
			wrap.classList.toggle('hidden', !visible);
		};
		const providerVoicePresets = (provider) => {
			if (provider === 'openai') {
				return detectOpenAiVendorUi(ttsBaseUrlInput.value, ttsModelInput.value).voices;
			}
			if (provider === 'dashscope') {
				return dashscopeVoicesForModelUi(ttsModelInput.value);
			}
			return (RADIO_VOICE_PRESETS[provider] || RADIO_VOICE_PRESETS.edge).filter(
				(opt) => opt.value !== '__custom__',
			);
		};
		const defaultVoiceForProvider = (provider) => {
			const presets = providerVoicePresets(provider);
			return presets.length ? presets[0].value : '';
		};
		const syncProviderComboOptions = (provider) => {
			if (provider === 'openai') {
				const vendor = detectOpenAiVendorUi(ttsBaseUrlInput.value, ttsModelInput.value);
				ttsVoiceCombo.setOptions(vendor.voices);
				ttsModelCombo.setOptions(vendor.models);
			} else if (provider === 'dashscope') {
				const baseUrl = ttsBaseUrlInput.value.trim();
				const state = radioProbeState.tts;
				const probedExact =
					!!state.result &&
					!state.busy &&
					state.provider === 'dashscope' &&
					state.baseUrl === baseUrl;
				if (!probedExact) {
					ttsModelCombo.setOptions(RADIO_DASHSCOPE_MODELS);
				}
				ttsVoiceCombo.setOptions(dashscopeVoicesForModelUi(ttsModelInput.value));
			} else if (provider === 'elevenlabs') {
				const baseUrl = ttsBaseUrlInput.value.trim();
				const state = radioProbeState.tts;
				const probedExact =
					!!state.result &&
					!state.busy &&
					state.provider === 'elevenlabs' &&
					state.baseUrl === baseUrl;
				if (!probedExact) {
					ttsModelCombo.setOptions(RADIO_ELEVENLABS_MODELS);
					ttsVoiceCombo.setOptions(providerVoicePresets('elevenlabs'));
				}
			} else {
				ttsVoiceCombo.setOptions(providerVoicePresets(provider));
				ttsModelCombo.setOptions([]);
			}
		};
		function refreshVendorSuggestions() {
			const baseUrl = ttsBaseUrlInput.value.trim();
			const state = radioProbeState.tts;
			if (activeProvider === 'dashscope') {
				const probedExact =
					!!state.result &&
					!state.busy &&
					state.provider === 'dashscope' &&
					state.baseUrl === baseUrl;
				if (!probedExact) {
					ttsModelCombo.setOptions(RADIO_DASHSCOPE_MODELS);
				}
				ttsVoiceCombo.setOptions(dashscopeVoicesForModelUi(ttsModelInput.value));
				return;
			}
			if (activeProvider !== 'openai') {
				return;
			}
			const probedExact =
				!!state.result &&
				!state.busy &&
				state.provider === 'openai' &&
				state.baseUrl === baseUrl;
			if (probedExact) {
				return;
			}
			const vendor = detectOpenAiVendorUi(baseUrl, ttsModelInput.value);
			ttsVoiceCombo.setOptions(vendor.voices);
			ttsModelCombo.setOptions(vendor.models);
		}
		function applyStyleHints(styles) {
			const unique = [];
			for (const raw of styles || []) {
				const val = String(raw || '').trim();
				if (val && !unique.includes(val)) {
					unique.push(val);
				}
			}
			if (!unique.length) {
				return;
			}
			const labels = {
				chat: '聊天对话',
				newscast: '新闻播报',
				cheerful: '轻快愉悦',
				gentle: '温柔舒缓',
				calm: '沉稳冷静',
				affectionate: '亲切温暖',
				sad: '悲伤',
				angry: '愤怒',
				fearful: '恐惧',
				excited: '兴奋',
				friendly: '友好',
				hopeful: '充满希望',
				shouting: '呼喊',
				terrified: '惊恐',
				unfriendly: '冷淡',
				whispering: '耳语',
				embarrassed: '尴尬',
				disgruntled: '不满',
				serious: '严肃',
				relieved: '释然',
			};
			const current = ttsStyleSelect.value;
			const values = ['', ...unique];
			ttsStyleSelect.replaceChildren();
			for (const val of values) {
				const opt = document.createElement('option');
				opt.value = val;
				opt.textContent = val ? labels[val] || val : '默认自然';
				ttsStyleSelect.appendChild(opt);
			}
			ttsStyleSelect.value = values.includes(current) ? current : '';
			ttsStyleSelect.title = `可用情感风格：${unique.join(' / ')}`;
		}
		function handleVoiceSelect(opt) {
			const value = opt && opt.value != null ? String(opt.value) : '';
			ttsVoiceInput.value = value;
			syncSelectedTtsFromInputs();
			if (Array.isArray(opt && opt.styles) && opt.styles.length) {
				applyStyleHints(opt.styles);
			}
			refreshTtsStudioUi();
			if (!radioDirty) {
				saveTtsChanges('音色已更新');
			} else {
				markDirty();
			}
		}
		const applyFieldLayout = (provider, visible) => {
			const spec = getRadioTtsSpec(provider);
			const fullFlags = spec.fullWidth || {};
			for (const key of configurableFieldKeys) {
				const wrap = providerFields[key];
				setFieldVisible(wrap, visible[key] !== false);
				wrap.classList.toggle('is-full', fullFlags[key] === true);
			}
			const ordered = (spec.fieldOrder || ['name', 'provider', 'voice'])
				.map((k) => providerFields[k])
				.filter(Boolean);
			ttsGrid.replaceChildren(...ordered);
		};
		const applyProviderUi = (provider, switchVoice) => {
			const nextProvider = RADIO_TTS_PROVIDER_VALUES.includes(provider) ? provider : 'edge';
			const spec = getRadioTtsSpec(nextProvider);
			const previousProvider = activeProvider;
			const prevSpec = getRadioTtsSpec(previousProvider);
			const switchingProvider = switchVoice && previousProvider !== nextProvider;
			if (switchingProvider) {
				const previousPresets = providerVoicePresets(previousProvider).map((opt) => opt.value);
				const currentModel = ttsModelInput.value.trim();
				if (spec.defaultModel && (!currentModel || currentModel === prevSpec.defaultModel || currentModel === 'tts-1')) {
					ttsModelInput.value = spec.defaultModel;
				}
				const currentVoice = ttsVoiceInput.value.trim();
				const nextPresets = providerVoicePresets(nextProvider).map((opt) => opt.value);
				const knownPreviousVoices = [
					'alloy',
					'zh-CN-XiaoxiaoNeural',
					'cmn-CN-Wavenet-A',
					'longanhuan_v3.1',
					'21m00Tcm4TlvDq8ikWAM',
				];
				if (
					!currentVoice ||
					(previousPresets.includes(currentVoice) && !nextPresets.includes(currentVoice)) ||
					(knownPreviousVoices.includes(currentVoice) && !nextPresets.includes(currentVoice))
				) {
					ttsVoiceInput.value = defaultVoiceForProvider(nextProvider);
				}
			}
			activeProvider = nextProvider;
			ttsProviderSelect.value = nextProvider;
			syncProviderComboOptions(nextProvider);
			ttsProviderNote.textContent = RADIO_TTS_PROVIDER_NOTES[nextProvider] || RADIO_TTS_PROVIDER_NOTES.edge;
			applyFieldLayout(nextProvider, spec.visible);
			const sel = getSelectedTtsProfile();
			const selHasKey = sel ? !sel.clearApiKey && !!(sel.draftApiKey || sel.hasApiKey) : false;
			const savedKeyPlaceholder = selHasKey ? '已配置（留空保持不变）' : '';
			const labels = spec.labels || {};
			const placeholders = spec.placeholders || {};
			if (ttsBaseUrlLabel && labels.baseUrl) {
				ttsBaseUrlLabel.textContent = labels.baseUrl;
			}
			if (placeholders.baseUrl) {
				ttsBaseUrlInput.placeholder = placeholders.baseUrl;
			}
			if (ttsKeyLabel && labels.key) {
				ttsKeyLabel.textContent = labels.key;
			}
			if (placeholders.key || savedKeyPlaceholder) {
				ttsKeyInput.placeholder = savedKeyPlaceholder || placeholders.key || '';
			}
			if (placeholders.model) {
				ttsModelInput.placeholder = placeholders.model;
			}
			if (placeholders.voice) {
				ttsVoiceInput.placeholder = placeholders.voice;
			}
			if (ttsProbeBtn) {
				ttsProbeBtn.hidden = nextProvider === 'system';
			}
			const probeState = radioProbeState.tts;
			if (
				probeState.result &&
				probeState.provider === nextProvider &&
				probeState.baseUrl === ttsBaseUrlInput.value.trim()
			) {
				const mergedModels = mergeProbedModelOptions(probeState.result);
				if (mergedModels.length) {
					ttsModelCombo.setOptions(mergedModels);
				}
				if (Array.isArray(probeState.result.voices) && probeState.result.voices.length) {
					ttsVoiceCombo.setOptions(probeState.result.voices);
				}
			}
			syncRadioProbeUi();
		};

		function loadSelectedTtsIntoInputs() {
			const sel = getSelectedTtsProfile();
			if (!sel) {
				return;
			}
			ttsNameInput.value = sel.name || '';
			ttsBaseUrlInput.value = sel.baseUrl || '';
			ttsRegionInput.value = sel.region || (sel.provider === 'azure' ? 'eastasia' : '');
			ttsStyleSelect.value = sel.style || '';
			ttsModelInput.value = sel.model || '';
			ttsVoiceInput.value = sel.voice || defaultVoiceForProvider(sel.provider);
			ttsKeyInput.value = sel.draftApiKey || '';
			applyProviderUi(sel.provider, false);
		}

		function refreshTtsStudioUi() {
			const sel = getSelectedTtsProfile();
			const selHasKey = sel ? !sel.clearApiKey && !!(sel.draftApiKey || sel.hasApiKey) : false;
			const selReady = sel ? isTtsProfileConfigured(sel) : false;
			const isActive = !!sel && sel.id === activeTtsProviderId;

			detailTitle.textContent = sel
				? sel.name || inferRadioTtsProviderName(sel.provider, sel.baseUrl)
				: '语音后端配置';
			ttsEngineBadge.textContent = sel ? radioTtsEngineShortLabel(sel.provider) : 'Edge';
			if (selReady) {
				ttsStatusPill.className = 'settings-pill is-ok';
				ttsStatusPill.textContent = isActive ? '已启用 · 就绪' : '已配置';
			} else {
				ttsStatusPill.className = 'settings-pill is-warn';
				ttsStatusPill.textContent = '待配置 Key';
			}
			if (sel && isActive) {
				activateTtsBtn.textContent = '当前已启用 ✓';
				activateTtsBtn.disabled = true;
				activateTtsBtn.classList.remove('is-primary');
			} else {
				activateTtsBtn.textContent = '设为当前语音';
				activateTtsBtn.disabled = !sel;
				activateTtsBtn.classList.add('is-primary');
			}
			deleteTtsBtn.hidden = ttsProfilesDraft.length <= 1;
			clearTtsBtn.hidden = !selHasKey;
			presetBar.hidden = !presetTrayOpen;
			addTtsToggle.textContent = presetTrayOpen ? '收起' : '+ 新增';

			providerBar.replaceChildren();
			for (const item of ttsProfilesDraft) {
				const rowBtn = document.createElement('button');
				rowBtn.type = 'button';
				rowBtn.className =
					'provider-list-item' +
					(item.id === selectedTtsProviderId ? ' is-selected' : '') +
					(item.id === activeTtsProviderId ? ' is-active' : '');
				rowBtn.dataset.providerId = item.id;

				const dot = document.createElement('span');
				dot.className = 'provider-dot' + (isTtsProfileConfigured(item) ? ' is-ready' : '');

				const body = document.createElement('span');
				body.className = 'provider-item-body';
				const top = document.createElement('span');
				top.className = 'provider-item-top';
				const nameEl = document.createElement('span');
				nameEl.className = 'provider-item-name';
				nameEl.textContent = item.name || inferRadioTtsProviderName(item.provider, item.baseUrl);
				top.appendChild(nameEl);
				if (item.id === activeTtsProviderId) {
					const badge = document.createElement('span');
					badge.className = 'provider-active-pill';
					badge.textContent = '使用中';
					top.appendChild(badge);
				}
				const sub = document.createElement('span');
				sub.className = 'provider-item-sub';
				sub.textContent = [
					radioTtsEngineShortLabel(item.provider),
					item.voice || item.model || '自动音色',
				].join(' · ');
				body.append(top, sub);
				rowBtn.append(dot, body);
				rowBtn.addEventListener('click', () => {
					if (item.id === selectedTtsProviderId) {
						return;
					}
					syncSelectedTtsFromInputs();
					selectedTtsProviderId = item.id;
					radioProbeState.tts = { busy: false, provider: item.provider, baseUrl: item.baseUrl, result: null };
					loadSelectedTtsIntoInputs();
					refreshTtsStudioUi();
					syncRadioProbeUi();
				});
				providerBar.appendChild(rowBtn);
			}
		}

		const ttsActionRow = document.createElement('div');
		ttsActionRow.className = 'radio-probe-row provider-action-bar';
		const ttsProbeBtn = document.createElement('button');
		ttsProbeBtn.type = 'button';
		ttsProbeBtn.id = 'radio-tts-probe-btn';
		ttsProbeBtn.className = 'radio-probe-btn';
		ttsProbeBtn.innerHTML =
			'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.34 5.66" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M20 4v7h-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg><span class="radio-probe-btn-label">探测可用音色</span>';

		const previewBtn = document.createElement('button');
		previewBtn.type = 'button';
		previewBtn.id = 'radio-voice-preview-btn';
		previewBtn.className = 'radio-voice-preview-btn';
		previewBtn.innerHTML =
			'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5L6 9H2v6h4l5 4V5z" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M15.5 8.5a5 5 0 0 1 0 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
		const previewLabel = document.createElement('span');
		previewLabel.className = 'radio-voice-preview-label';
		previewLabel.textContent = '试听当前音色';
		previewBtn.appendChild(previewLabel);
		const previewBadge = document.createElement('span');
		previewBadge.id = 'radio-voice-preview-badge';
		previewBadge.className = 'settings-pill radio-voice-preview-badge';
		previewBadge.hidden = true;

		const ttsSaveBtn = document.createElement('button');
		ttsSaveBtn.type = 'button';
		ttsSaveBtn.id = 'radio-tts-save-btn';
		ttsSaveBtn.className = 'radio-primary-btn provider-save-btn';
		ttsSaveBtn.textContent = '保存配置';
		ttsSaveBtn.addEventListener('click', () => {
			ttsSaveBtn.blur();
			saveTtsChanges();
		});
		ttsActionRow.append(ttsProbeBtn, previewBtn, previewBadge, ttsSaveBtn);

		const ttsStatusWrap = document.createElement('div');
		ttsStatusWrap.className = 'provider-status-stack';
		const ttsProbeStatus = document.createElement('span');
		ttsProbeStatus.id = 'radio-tts-probe-status';
		ttsProbeStatus.className = 'radio-probe-status';
		ttsStatusWrap.appendChild(ttsProbeStatus);

		const ttsFoot = document.createElement('div');
		ttsFoot.className = 'provider-detail-foot';
		const ttsNote = document.createElement('span');
		ttsNote.className = 'settings-inline-note';
		ttsNote.textContent = '试听播放一段固定测试语音（不调用大模型）；API Key 仅保存在本机设置中，留空保持不变。';
		ttsFoot.appendChild(ttsNote);

		ttsProviderSelect.addEventListener('change', () => {
			applyProviderUi(ttsProviderSelect.value, true);
			syncSelectedTtsFromInputs();
			refreshTtsStudioUi();
			markDirty();
		});
		ttsStyleSelect.addEventListener('change', () => {
			syncSelectedTtsFromInputs();
			if (!radioDirty) {
				saveTtsChanges('情感风格已更新');
			} else {
				markDirty();
			}
		});
		ttsProbeBtn.addEventListener('click', () => {
			if (radioProbeState.tts.busy) {
				return;
			}
			ttsProbeBtn.blur();
			if (activeRadioCombo) {
				activeRadioCombo.close();
			}
			const provider = activeProvider;
			const baseUrl = ttsBaseUrlInput.value.trim();
			radioProbeState.tts = {
				busy: true,
				provider,
				baseUrl,
				result: radioProbeState.tts.result,
			};
			syncRadioProbeUi();
			send({
				type: 'probeRadioService',
				request: {
					target: 'tts',
					providerId: selectedTtsProviderId || undefined,
					provider,
					baseUrl,
					apiKey: ttsKeyInput.value.trim(),
					region: ttsRegionInput.value.trim(),
					model: ttsModelInput.value.trim(),
				},
			});
		});

		previewBtn.addEventListener('click', () => {
			previewBtn.blur();
			if (radioVoicePreview.state === 'preparing' || radioVoicePreview.state === 'speaking') {
				radioVoicePreview = { state: 'idle', engineLabel: '', fallbackUsed: false };
				syncVoicePreviewUi();
				send({ type: 'stopRadioVoicePreview' });
				return;
			}
			radioVoicePreview = { state: 'preparing', engineLabel: '', fallbackUsed: false };
			syncVoicePreviewUi();
			if (radioDirty) {
				const patch = buildTtsSavePatch();
				radioDirty = false;
				updateDirtyBar();
				applyLocalTtsPatch();
				send({ type: 'previewRadioVoice', patch, providerId: selectedTtsProviderId });
			} else {
				send({ type: 'previewRadioVoice', providerId: selectedTtsProviderId });
			}
		});

		detailPane.append(detailHead, ttsProviderNote, ttsGrid, ttsActionRow, ttsStatusWrap, ttsFoot);
		studio.append(listPane, detailPane);
		host.appendChild(studio);

		// Global voice playback parameters (speed & volume)
		const tuningGroup = makeGroup('全局播报声音参数', '对所有语音引擎生效，拖动后立即保存');
		const speed = Number.isFinite(Number(cfg.ttsSpeed)) ? Number(cfg.ttsSpeed) : 1;
		const speedWrap = document.createElement('div');
		speedWrap.className = 'radio-range-row';
		const speedInput = document.createElement('input');
		speedInput.id = 'radio-cfg-tts-speed';
		speedInput.className = 'radio-range';
		speedInput.type = 'range';
		speedInput.min = '0.85';
		speedInput.max = '1.25';
		speedInput.step = '0.05';
		speedInput.value = String(speed);
		speedInput.setAttribute('aria-label', '主播语速');
		const speedValue = document.createElement('span');
		speedValue.className = 'radio-range-value';
		const formatSpeed = (v) => `${Number(v).toFixed(2)}x`;
		speedValue.textContent = formatSpeed(speed);
		speedInput.addEventListener('input', () => {
			speedValue.textContent = formatSpeed(speedInput.value);
		});
		speedInput.addEventListener('change', () => {
			const value = Number(speedInput.value) || 1;
			speedValue.textContent = formatSpeed(value);
			if (settings && settings.radio) {
				settings.radio.ttsSpeed = value;
			}
			send({ type: 'setRadioConfig', patch: { ttsSpeed: value } });
			showToast(`语速已设为 ${formatSpeed(value)}`);
		});
		speedWrap.append(speedInput, speedValue);

		const rawVolume = cfg.voiceVolume == null ? 1 : Number(cfg.voiceVolume);
		const voiceVolume = Number.isFinite(rawVolume) ? Math.min(1.5, Math.max(0.2, rawVolume)) : 1;
		const volumeWrap = document.createElement('div');
		volumeWrap.className = 'radio-range-row';
		const voiceVolumeInput = document.createElement('input');
		voiceVolumeInput.id = 'radio-cfg-voice-volume';
		voiceVolumeInput.className = 'radio-range';
		voiceVolumeInput.type = 'range';
		voiceVolumeInput.min = '0.2';
		voiceVolumeInput.max = '1.5';
		voiceVolumeInput.step = '0.05';
		voiceVolumeInput.value = String(voiceVolume);
		voiceVolumeInput.setAttribute('aria-label', '主播音量');
		voiceVolumeInput.title = '已开启广播响度均衡；100% 与音乐齐平，最高可调至 150%';
		const voiceVolumeValue = document.createElement('span');
		voiceVolumeValue.className = 'radio-range-value';
		const formatVolume = (v) => `${Math.round(Number(v) * 100)}%`;
		voiceVolumeValue.textContent = formatVolume(voiceVolume);
		voiceVolumeInput.addEventListener('input', () => {
			voiceVolumeValue.textContent = formatVolume(voiceVolumeInput.value);
		});
		voiceVolumeInput.addEventListener('change', () => {
			const value = Number(voiceVolumeInput.value) || 1;
			voiceVolumeValue.textContent = formatVolume(value);
			if (settings && settings.radio) {
				settings.radio.voiceVolume = value;
			}
			send({ type: 'setRadioConfig', patch: { voiceVolume: value } });
			showToast(`主播音量已设为 ${formatVolume(value)}`);
		});
		volumeWrap.append(voiceVolumeInput, voiceVolumeValue);

		const tuningGrid = document.createElement('div');
		tuningGrid.className = 'radio-form-grid';
		tuningGrid.append(makeField('语速', speedWrap), makeField('主播音量', volumeWrap));
		tuningGroup.card.appendChild(tuningGrid);
		host.appendChild(tuningGroup.root);

		if (!ttsVoiceInput.value.trim()) {
			ttsVoiceInput.value = defaultVoiceForProvider(initialProvider);
		}
		applyProviderUi(initialProvider, false);
		refreshTtsStudioUi();
		syncVoicePreviewUi();

		radioLiveUi = {
			applyProbeResult(target, result, fresh = false) {
				if (target !== 'tts') {
					return;
				}
				if (result.provider && result.provider !== activeProvider) {
					return;
				}
				const models = mergeProbedModelOptions(result);
				const voices = normalizeComboOptions(result.voices);
				if (models.length) {
					ttsModelCombo.setOptions(models);
				}
				if (voices.length) {
					ttsVoiceCombo.setOptions(voices);
				}
				if (fresh && activeProvider === 'openai' && result.ok) {
					const recommended = normalizeComboOptions(result.recommendedModels);
					const currentModel = ttsModelInput.value.trim();
					const modelValues = models.map((item) => item.value);
					const shouldReplace =
						!currentModel ||
						(currentModel === 'tts-1' &&
							result.vendorHint !== 'OpenAI' &&
							!modelValues.includes('tts-1'));
					if (recommended.length > 0 && shouldReplace) {
						ttsModelInput.value = recommended[0].value;
						syncSelectedTtsFromInputs();
						markDirty();
						ttsModelCombo.refresh();
					}
					const currentVoice = ttsVoiceInput.value.trim();
					const voiceValues = voices.map((item) => item.value);
					const shouldReplaceVoice =
						!currentVoice ||
						(currentVoice === 'alloy' &&
							result.vendorHint !== 'OpenAI' &&
							!voiceValues.includes('alloy'));
					if (voices.length > 0 && shouldReplaceVoice) {
						ttsVoiceInput.value = voices[0].value;
						syncSelectedTtsFromInputs();
						markDirty();
						ttsVoiceCombo.refresh();
					}
				}
				if (fresh && activeProvider === 'dashscope' && result.ok) {
					const recommended = normalizeComboOptions(result.recommendedModels);
					const currentModel = ttsModelInput.value.trim();
					if (recommended.length > 0 && (!currentModel || currentModel === 'tts-1')) {
						ttsModelInput.value = recommended[0].value;
						syncSelectedTtsFromInputs();
						markDirty();
						ttsModelCombo.refresh();
					}
					const currentVoice = ttsVoiceInput.value.trim();
					if (voices.length > 0 && (!currentVoice || currentVoice === 'alloy')) {
						ttsVoiceInput.value = voices[0].value;
						syncSelectedTtsFromInputs();
						markDirty();
						ttsVoiceCombo.refresh();
					}
				}
				if (fresh) {
					const selected = voices.find((item) => item.value === ttsVoiceInput.value.trim());
					if (selected && Array.isArray(selected.styles) && selected.styles.length) {
						applyStyleHints(selected.styles);
					}
					refreshTtsStudioUi();
				}
			},
		};
		const storedTtsResult = radioProbeState.tts.result;
		if (storedTtsResult && storedTtsResult.provider === initialProvider) {
			radioLiveUi.applyProbeResult('tts', storedTtsResult, false);
		}

		dirtyBar = document.createElement('div');
		dirtyBar.className = 'settings-dirty-bar';
		dirtyBar.hidden = !radioDirty;
		const dirtyDot = document.createElement('span');
		dirtyDot.className = 'settings-dirty-dot';
		const dirtyText = document.createElement('span');
		dirtyText.className = 'settings-dirty-text';
		dirtyText.textContent = '有未保存的语音后端改动';
		const discardBtn = document.createElement('button');
		discardBtn.type = 'button';
		discardBtn.className = 'settings-dirty-discard';
		discardBtn.textContent = '放弃';
		discardBtn.addEventListener('click', () => {
			radioDirty = false;
			renderSettings();
		});
		const saveBtn = document.createElement('button');
		saveBtn.id = 'radio-save-btn';
		saveBtn.type = 'button';
		saveBtn.className = 'radio-primary-btn settings-dirty-save';
		saveBtn.textContent = '保存更改';
		saveBtn.addEventListener('click', () => {
			saveBtn.blur();
			saveTtsChanges();
		});
		dirtyBar.append(dirtyDot, dirtyText, discardBtn, saveBtn);
		host.appendChild(dirtyBar);
		updateDirtyBar();
	};

	const renderAdvancedTab = (host) => {
		const cache = settings && settings.cache;
		const cacheGroup = makeGroup('存储与缓存');
		const cacheBlock = document.createElement('div');
		cacheBlock.className = 'settings-block';
		const cacheRow = document.createElement('div');
		cacheRow.className = 'settings-block-row';
		if (cache) {
			const metrics = document.createElement('div');
			metrics.className = 'settings-metrics';
			for (const [label, value] of [
				['歌词', cache.lyrics],
				['曲目表', cache.tracks],
				['封面', cache.covers],
			]) {
				const chip = document.createElement('span');
				chip.className = 'settings-metric-chip';
				const l = document.createElement('span');
				l.textContent = label;
				const v = document.createElement('strong');
				v.textContent = String(value ?? 0);
				chip.append(l, v);
				metrics.appendChild(chip);
			}
			const sizePill = document.createElement('span');
			sizePill.className = 'settings-mono-pill';
			sizePill.textContent = `${Math.round((cache.bytes || 0) / 1024)} KB`;
			cacheRow.append(metrics, sizePill);
		} else {
			const none = document.createElement('div');
			none.className = 'settings-item-hint';
			none.textContent = '缓存尚未初始化';
			cacheRow.appendChild(none);
		}
		cacheRow.appendChild(makeButton('清空缓存', { danger: true, onClick: () => send({ type: 'clearCache' }) }));
		cacheBlock.appendChild(cacheRow);
		cacheGroup.card.appendChild(cacheBlock);
		host.appendChild(cacheGroup.root);

		const failures = (settings && settings.failures) || [];
		const diagGroup = makeGroup('诊断与开发');
		const diagPill = document.createElement('span');
		diagPill.className = 'settings-pill ' + (failures.length ? 'is-danger' : 'is-ok');
		diagPill.textContent = failures.length ? `${failures.length} 条错误` : '正常 · 0 条错误';
		const lastFailure = failures.length ? failures[failures.length - 1] : null;
		diagGroup.card.appendChild(
			makeItem({
				label: '运行诊断',
				hint: lastFailure
					? `最近一次失败：${lastFailure.scope} · ${lastFailure.message}`
					: '暂无记录的错误',
				badge: diagPill,
				control: makeButton('打开诊断日志', { onClick: () => send({ type: 'showDiagnostics' }) }),
			}),
		);

		const portPill = document.createElement('span');
		portPill.className = 'settings-mono-pill';
		portPill.textContent = String(settings?.debugPort ?? '');
		diagGroup.card.appendChild(
			makeItem({
				label: '内部调试端口',
				hint: '浏览器引擎内部通信端口，修改后需重载窗口',
				badge: portPill,
				control: makeButton('打开 VS Code 设置', { onClick: () => send({ type: 'openSettings' }) }),
			}),
		);
		host.appendChild(diagGroup.root);
	};

	if (settingsTab === 'appearance') {
		renderAppearanceTab(panel);
	} else if (settingsTab === 'radio') {
		renderRadioTab(panel);
	} else if (settingsTab === 'llm') {
		renderLlmTab(panel);
	} else if (settingsTab === 'tts') {
		renderTtsTab(panel);
	} else if (settingsTab === 'advanced') {
		renderAdvancedTab(panel);
	} else {
		renderGeneralTab(panel);
	}

	content.replaceChildren(wrapper);
	if ((settingsTab === 'radio' || settingsTab === 'llm' || settingsTab === 'tts') && page === 'settings' && !detail) {
		syncRadioProbeUi();
	}
}

const RADIO_TTS_PROVIDER_VALUES = ['edge', 'azure', 'google', 'dashscope', 'elevenlabs', 'openai', 'system'];
const RADIO_TTS_PROVIDER_NOTES = {
	edge: '无需 API Key，直接使用微软 Edge 在线神经语音（晓晓 / 云希 / 云扬等），网络不可用时自动降级为系统语音。',
	azure: '微软官方认知服务，免费层每月 50 万字符，延迟低且支持情感风格（需填写 Subscription Key 与区域）。',
	google: 'Google Cloud 语音合成，免费层每月 100 万字符；如国内直连受限，可在下方填写海外反代 Endpoint。',
	dashscope:
		'阿里云百炼 / 千问原生 TTS 协议（支持 qwen-audio-3.1-tts-flash、qwen3-tts-flash 等），自动解析并下载 JSON 中的音频链接；可填完整端点 URL 或基础域名，留空默认使用 DashScope 官方地址。',
	elevenlabs:
		'ElevenLabs 超拟真多语种语音（使用 xi-api-key 认证），支持 eleven_multilingual_v2 / eleven_flash_v2_5 与你的克隆音色；点击探测可拉取账号音色库，如国内访问受限可填写反代 Base URL。',
	openai: '支持标准 OpenAI /v1/audio/speech 兼容接口（SiliconFlow CosyVoice2、OpenAI TTS、本地 Kokoro、One-API 等）；阿里云百炼 / 千问原生 TTS 请选上方「阿里云百炼 / 千问 TTS」。API Key 留空时自动复用大模型 Key。',
	system: '完全离线运行，直接调用系统内置语音（Windows 优先使用 Microsoft Yaoyao / Kangkang，macOS 使用系统 say）。',
};
const RADIO_ELEVENLABS_MODELS = [
	{ value: 'eleven_multilingual_v2', label: 'eleven_multilingual_v2 · 多语种旗舰（中文推荐）', group: 'ElevenLabs 语音模型' },
	{ value: 'eleven_flash_v2_5', label: 'eleven_flash_v2_5 · 超低延迟 / 32 语种', group: 'ElevenLabs 语音模型' },
	{ value: 'eleven_turbo_v2_5', label: 'eleven_turbo_v2_5 · 高速均衡 / 32 语种', group: 'ElevenLabs 语音模型' },
	{ value: 'eleven_v3', label: 'eleven_v3 · 最新高表现力模型', group: 'ElevenLabs 语音模型' },
];
const RADIO_ELEVENLABS_VOICES = [
	{ value: '21m00Tcm4TlvDq8ikWAM', label: 'Rachel · 温暖叙事女声（推荐）', group: 'ElevenLabs 预置音色' },
	{ value: 'EXAVITQu4vr4xnSDxMaL', label: 'Sarah · 自然亲切女声', group: 'ElevenLabs 预置音色' },
	{ value: 'Xb7hH8MSUJpSbSDYk0k2', label: 'Alice · 清晰播报女声', group: 'ElevenLabs 预置音色' },
	{ value: 'FGY2WhTYpPnrIDTdsKH5', label: 'Laura · 灵动活泼女声', group: 'ElevenLabs 预置音色' },
	{ value: 'pNInz6obpgDQGcFmaJgB', label: 'Adam · 沉稳播音男声', group: 'ElevenLabs 预置音色' },
	{ value: 'nPczCjzI2devNBz1zQrb', label: 'Brian · 深沉叙事男声', group: 'ElevenLabs 预置音色' },
	{ value: 'cjVigY5qzO86Huf0OWal', label: 'Eric · 友好自然男声', group: 'ElevenLabs 预置音色' },
	{ value: 'JBFqnCBsd6RMkjVDRZzb', label: 'George · 温暖磁性男声', group: 'ElevenLabs 预置音色' },
];
const RADIO_TTS_PROVIDER_SPECS = {
	edge: {
		shortLabel: 'Edge TTS',
		defaultName: 'Edge 免费语音',
		defaultModel: '',
		requiresKey: false,
		visible: { baseUrl: false, model: false, region: false, style: false, key: false },
		fullWidth: { voice: true },
		fieldOrder: ['name', 'provider', 'voice'],
		placeholders: { voice: 'zh-CN-XiaoxiaoNeural 等，或自定义 ID' },
		probeLabel: '刷新在线音色列表',
		probeHint: '点击刷新在线音色列表',
	},
	elevenlabs: {
		shortLabel: 'ElevenLabs',
		defaultName: 'ElevenLabs',
		defaultModel: 'eleven_multilingual_v2',
		requiresKey: true,
		visible: { baseUrl: true, model: true, region: false, style: false, key: true },
		fullWidth: { baseUrl: true, key: true },
		fieldOrder: ['name', 'provider', 'baseUrl', 'key', 'model', 'voice'],
		labels: { baseUrl: '自定义代理 / Base URL（可选）', key: 'ElevenLabs API Key (xi-api-key)' },
		placeholders: {
			baseUrl: '留空默认 https://api.elevenlabs.io，或填反代地址',
			key: 'ElevenLabs API Key（sk_...）',
			model: 'eleven_multilingual_v2',
			voice: '21m00Tcm4TlvDq8ikWAM（Rachel）或自定义 Voice ID',
		},
		probeLabel: '探测模型与音色',
		probeHint: '填好 ElevenLabs API Key 后点击探测，拉取你的音色库与模型列表',
	},
	azure: {
		shortLabel: 'Azure',
		defaultName: 'Azure Speech',
		defaultModel: '',
		requiresKey: true,
		visible: { baseUrl: true, model: false, region: true, style: true, key: true },
		fullWidth: { baseUrl: true },
		fieldOrder: ['name', 'provider', 'region', 'key', 'baseUrl', 'voice', 'style'],
		labels: { baseUrl: '自定义 Endpoint（可选）', key: 'Azure Subscription Key' },
		placeholders: {
			baseUrl: '留空使用区域默认 Endpoint，也可填自定义地址',
			key: 'Azure 门户获取的 Subscription Key',
			voice: 'zh-CN-XiaoxiaoNeural 等，或自定义 ID',
		},
		probeLabel: '探测可用音色',
		probeHint: '填好 Azure 区域与 Key 后点击探测可用音色',
	},
	google: {
		shortLabel: 'Google',
		defaultName: 'Google Cloud TTS',
		defaultModel: '',
		requiresKey: true,
		visible: { baseUrl: true, model: false, region: false, style: false, key: true },
		fullWidth: { baseUrl: false, voice: true },
		fieldOrder: ['name', 'provider', 'key', 'baseUrl', 'voice'],
		labels: { baseUrl: '自定义代理 / Endpoint（可选）', key: 'Google Cloud API Key' },
		placeholders: {
			baseUrl: '留空直连 googleapis，或填海外反代 URL',
			key: 'Google Cloud Text-to-Speech API Key',
			voice: 'cmn-CN-Wavenet-A 等，或自定义 ID',
		},
		probeLabel: '探测可用音色',
		probeHint: '填好 Google Cloud API Key 后点击探测可用音色',
	},
	dashscope: {
		shortLabel: 'DashScope',
		defaultName: '阿里云百炼语音',
		defaultModel: 'qwen-audio-3.1-tts-flash',
		requiresKey: true,
		visible: { baseUrl: true, model: true, region: false, style: false, key: true },
		fullWidth: { baseUrl: true, key: true },
		fieldOrder: ['name', 'provider', 'baseUrl', 'key', 'model', 'voice'],
		labels: { baseUrl: 'Endpoint / Base URL（可选）', key: '百炼 API Key' },
		placeholders: {
			baseUrl: '留空默认 dashscope.aliyuncs.com，或填完整 SpeechSynthesizer / Workspace URL',
			key: '阿里云百炼 / 千问 API Key（sk-...）',
			model: 'qwen-audio-3.1-tts-flash',
			voice: 'longanhuan_v3.1 / Cherry / 自定义音色 ID',
		},
		probeLabel: '探测模型与音色',
		probeHint: '可填百炼 API Key 与地址后点击探测，或直接下拉选用推荐模型与音色',
	},
	openai: {
		shortLabel: 'OpenAI 兼容',
		defaultName: 'OpenAI 兼容语音',
		defaultModel: 'tts-1',
		requiresKey: true,
		visible: { baseUrl: true, model: true, region: false, style: false, key: true },
		fullWidth: { baseUrl: true, key: true },
		fieldOrder: ['name', 'provider', 'baseUrl', 'key', 'model', 'voice'],
		labels: { baseUrl: 'Base URL', key: 'API Key' },
		placeholders: {
			baseUrl: 'https://api.siliconflow.cn/v1',
			key: '留空复用大模型 Key',
			model: 'tts-1',
			voice: 'alloy / nova / 自定义音色名',
		},
		probeLabel: '探测模型与音色',
		probeHint: '填好 Base URL 与 Key 后点击探测，自动获取可用模型与音色',
	},
	system: {
		shortLabel: '系统语音',
		defaultName: '系统本地语音',
		defaultModel: '',
		requiresKey: false,
		visible: { baseUrl: false, model: false, region: false, style: false, key: false },
		fullWidth: { voice: true },
		fieldOrder: ['name', 'provider', 'voice'],
		placeholders: { voice: '留空自动选择最佳中文系统音色' },
		probeLabel: '探测可用音色',
		probeHint: '',
	},
};
function getRadioTtsSpec(provider) {
	return RADIO_TTS_PROVIDER_SPECS[provider] || RADIO_TTS_PROVIDER_SPECS.edge;
}
const RADIO_DASHSCOPE_MODELS = [
	{ value: 'qwen-audio-3.1-tts-flash', label: 'qwen-audio-3.1-tts-flash · 超低延迟 / 3.1 新版', group: 'DashScope 语音模型' },
	{ value: 'qwen-audio-3.1-tts-plus', label: 'qwen-audio-3.1-tts-plus · 高表现力 / 3.1 旗舰', group: 'DashScope 语音模型' },
	{ value: 'qwen3-tts-flash', label: 'qwen3-tts-flash · Qwen3 多语种快速版', group: 'DashScope 语音模型' },
	{ value: 'qwen-tts', label: 'qwen-tts · 通义千问语音合成', group: 'DashScope 语音模型' },
	{ value: 'cosyvoice-v2', label: 'cosyvoice-v2 · CosyVoice v2', group: 'DashScope 语音模型' },
];
function dashscopeVoicesForModelUi(model) {
	const audioVoices = [
		{ value: 'longanhuan_v3.1', label: 'longanhuan_v3.1 · 欢快自然女声（默认）', group: 'Qwen-Audio-3.1 推荐音色' },
		{ value: 'longanfengyue_v3.1', label: 'longanfengyue_v3.1 · 温婉古风女声', group: 'Qwen-Audio-3.1 推荐音色' },
		{ value: 'longxiaochun_v3.1', label: 'longxiaochun_v3.1 · 温柔知性女声', group: 'Qwen-Audio-3.1 推荐音色' },
		{ value: 'longxiaoxia_v3.1', label: 'longxiaoxia_v3.1 · 亲切自然女声', group: 'Qwen-Audio-3.1 推荐音色' },
		{ value: 'longshuo_v3.1', label: 'longshuo_v3.1 · 沉稳播报男声', group: 'Qwen-Audio-3.1 推荐音色' },
		{ value: 'longcheng_v3.1', label: 'longcheng_v3.1 · 阳光青年男声', group: 'Qwen-Audio-3.1 推荐音色' },
		{ value: 'longhua_v3.1', label: 'longhua_v3.1 · 活泼灵动女声', group: 'Qwen-Audio-3.1 推荐音色' },
		{ value: 'longwan_v3.1', label: 'longwan_v3.1 · 大气播音女声', group: 'Qwen-Audio-3.1 推荐音色' },
	];
	const qwen3Voices = [
		{ value: 'Cherry', label: 'Cherry · 温暖女声', group: 'Qwen3-TTS 推荐音色' },
		{ value: 'Serena', label: 'Serena · 温柔女声', group: 'Qwen3-TTS 推荐音色' },
		{ value: 'Ethan', label: 'Ethan · 阳光男声', group: 'Qwen3-TTS 推荐音色' },
		{ value: 'Chelsie', label: 'Chelsie · 清甜女声', group: 'Qwen3-TTS 推荐音色' },
		{ value: 'Vivian', label: 'Vivian · 明亮女声', group: 'Qwen3-TTS 推荐音色' },
		{ value: 'Ryan', label: 'Ryan · 磁性男声', group: 'Qwen3-TTS 推荐音色' },
		{ value: 'Dylan', label: 'Dylan · 北京话男声', group: 'Qwen3-TTS 推荐音色' },
		{ value: 'Eric', label: 'Eric · 成都话男声', group: 'Qwen3-TTS 推荐音色' },
		{ value: 'Uncle_Fu', label: 'Uncle_Fu · 沉稳男声', group: 'Qwen3-TTS 推荐音色' },
	];
	if (/qwen3-tts|qwen-tts/i.test(String(model || ''))) {
		return [...qwen3Voices, ...audioVoices];
	}
	return [...audioVoices, ...qwen3Voices];
}
const RADIO_MICROSOFT_VOICE_PRESETS = [
	{ value: 'zh-CN-XiaoxiaoNeural', label: '晓晓 · 温暖自然女声（推荐）' },
	{ value: 'zh-CN-YunxiNeural', label: '云希 · 阳光青年男声' },
	{ value: 'zh-CN-YunyangNeural', label: '云扬 · 新闻播报男声' },
	{ value: 'zh-CN-XiaoyiNeural', label: '晓伊 · 活泼清新女声' },
	{ value: 'zh-CN-YunjianNeural', label: '云健 · 沉稳解说男声' },
	{ value: 'zh-CN-liaoning-XiaobeiNeural', label: '晓北 · 东北风趣女声' },
	{ value: 'zh-TW-HsiaoChenNeural', label: '曉臻 · 台湾温柔女声' },
	{ value: 'zh-HK-HiuGaaiNeural', label: '曉佳 · 粤语女声' },
	{ value: 'en-US-EmmaMultilingualNeural', label: 'Emma · 多语种自然女声' },
	{ value: '__custom__', label: '自定义音色 ID…' },
];
const RADIO_VOICE_PRESETS = {
	edge: RADIO_MICROSOFT_VOICE_PRESETS,
	azure: RADIO_MICROSOFT_VOICE_PRESETS,
	google: [
		{ value: 'cmn-CN-Wavenet-A', label: '普通话女声 A（WaveNet · 免费层）' },
		{ value: 'cmn-CN-Wavenet-B', label: '普通话男声 B（WaveNet · 免费层）' },
		{ value: 'cmn-CN-Wavenet-C', label: '普通话男声 C（WaveNet）' },
		{ value: 'cmn-CN-Wavenet-D', label: '普通话女声 D（WaveNet）' },
		{ value: 'cmn-CN-Standard-A', label: '普通话女声 A（Standard）' },
		{ value: 'cmn-TW-Wavenet-A', label: '台湾国语女声 A（WaveNet）' },
		{ value: 'yue-HK-Standard-A', label: '粤语女声 A（Standard）' },
		{ value: 'cmn-CN-Chirp3-HD-Aoede', label: 'Aoede（Chirp 3 HD 高清女声）' },
		{ value: '__custom__', label: '自定义音色 ID…' },
	],
	dashscope: dashscopeVoicesForModelUi('qwen-audio-3.1-tts-flash'),
	elevenlabs: RADIO_ELEVENLABS_VOICES,
	openai: [
		{ value: 'alloy', label: 'alloy（通用）' },
		{ value: 'nova', label: 'nova（自然女声）' },
		{ value: 'shimmer', label: 'shimmer（柔和女声）' },
		{ value: 'echo', label: 'echo（沉稳男声）' },
		{ value: 'onyx', label: 'onyx（低沉男声）' },
		{ value: '__custom__', label: '自定义模型/音色名…' },
	],
	system: [
		{ value: '', label: '自动选择最佳中文系统音色（推荐）' },
		{ value: 'Microsoft Yaoyao', label: 'Microsoft Yaoyao（Windows 女声）' },
		{ value: 'Microsoft Kangkang', label: 'Microsoft Kangkang（Windows 男声）' },
		{ value: 'Microsoft Huihui', label: 'Microsoft Huihui（Windows 标准）' },
		{ value: 'Tingting', label: 'Tingting（macOS 中文女声）' },
		{ value: '__custom__', label: '自定义系统音色…' },
	],
};

const RADIO_LLM_MODEL_SUGGESTIONS = [
	{ value: 'deepseek-chat', label: 'deepseek-chat · DeepSeek', group: '常用模型' },
	{ value: 'deepseek-reasoner', label: 'deepseek-reasoner · DeepSeek 推理', group: '常用模型' },
	{ value: 'qwen-plus', label: 'qwen-plus · 通义千问', group: '常用模型' },
	{ value: 'qwen-max', label: 'qwen-max · 通义千问', group: '常用模型' },
	{ value: 'gpt-4o-mini', label: 'gpt-4o-mini · OpenAI', group: '常用模型' },
];

const RADIO_LLM_PROVIDER_PRESETS = [
	{ key: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
	{
		key: 'dashscope',
		name: '阿里云百炼',
		baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
		model: 'qwen-plus',
	},
	{
		key: 'openrouter',
		name: 'OpenRouter',
		baseUrl: 'https://openrouter.ai/api/v1',
		model: 'openrouter/free',
	},
	{
		key: 'siliconflow',
		name: '硅基流动',
		baseUrl: 'https://api.siliconflow.cn/v1',
		model: 'Qwen/Qwen2.5-7B-Instruct',
	},
	{ key: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
	{
		key: 'anthropic',
		name: 'Anthropic',
		baseUrl: 'https://api.anthropic.com',
		model: 'claude-3-5-haiku-latest',
	},
	{
		key: 'gemini',
		name: 'Google Gemini',
		baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
		model: 'gemini-2.5-flash',
	},
	{ key: 'ollama', name: '本地 Ollama', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5:7b' },
	{ key: 'custom', name: '自定义', baseUrl: '', model: '' },
];

const RADIO_TTS_PROVIDER_PRESETS = [
	{
		key: 'edge',
		name: 'Edge 免费语音',
		provider: 'edge',
		voice: 'zh-CN-XiaoxiaoNeural',
	},
	{
		key: 'elevenlabs',
		name: 'ElevenLabs',
		provider: 'elevenlabs',
		model: 'eleven_multilingual_v2',
		voice: '21m00Tcm4TlvDq8ikWAM',
	},
	{
		key: 'dashscope',
		name: '阿里云百炼',
		provider: 'dashscope',
		model: 'qwen-audio-3.1-tts-flash',
		voice: 'longanhuan_v3.1',
	},
	{
		key: 'azure',
		name: 'Azure Speech',
		provider: 'azure',
		region: 'eastasia',
		voice: 'zh-CN-XiaoxiaoNeural',
		style: 'chat',
	},
	{
		key: 'google',
		name: 'Google Cloud TTS',
		provider: 'google',
		voice: 'cmn-CN-Wavenet-A',
	},
	{
		key: 'siliconflow-tts',
		name: '硅基流动语音',
		provider: 'openai',
		baseUrl: 'https://api.siliconflow.cn/v1',
		model: 'FunAudioLLM/CosyVoice2-0.5B',
		voice: 'FunAudioLLM/CosyVoice2-0.5B:anna',
	},
	{
		key: 'openai-tts',
		name: 'OpenAI TTS',
		provider: 'openai',
		baseUrl: 'https://api.openai.com/v1',
		model: 'tts-1',
		voice: 'nova',
	},
	{
		key: 'system',
		name: '系统本地语音',
		provider: 'system',
		voice: '',
	},
];

function radioTtsEngineShortLabel(provider) {
	return getRadioTtsSpec(provider).shortLabel || String(provider || 'Edge TTS');
}

function inferRadioTtsProviderName(provider, baseUrl = '') {
	if (provider === 'openai') {
		const raw = String(baseUrl || '').trim().toLowerCase();
		if (raw.includes('siliconflow')) {
			return '硅基流动语音';
		}
		if (raw.includes('openai.com')) {
			return 'OpenAI TTS';
		}
		if (isLocalRadioBaseUrl(baseUrl)) {
			return '本地 TTS 服务';
		}
	}
	return getRadioTtsSpec(provider).defaultName || 'OpenAI 兼容语音';
}

function isTtsProfileConfigured(item) {
	if (!item) {
		return false;
	}
	const spec = getRadioTtsSpec(item.provider);
	if (!spec.requiresKey) {
		return true;
	}
	const hasKey = item.clearApiKey ? false : !!(item.draftApiKey || item.hasApiKey);
	if (item.provider === 'openai' && isLocalRadioBaseUrl(item.baseUrl)) {
		return true;
	}
	return hasKey;
}

function isLocalRadioBaseUrl(url) {
	try {
		const host = new URL(String(url || '').trim()).hostname.toLowerCase();
		return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
	} catch {
		return false;
	}
}

function inferRadioLlmProviderName(baseUrl) {
	const raw = String(baseUrl || '').trim().toLowerCase();
	if (!raw) {
		return '默认提供者';
	}
	if (raw.includes('deepseek')) {
		return 'DeepSeek';
	}
	if (raw.includes('dashscope') || raw.includes('aliyuncs')) {
		return '阿里云百炼';
	}
	if (raw.includes('openrouter')) {
		return 'OpenRouter';
	}
	if (raw.includes('siliconflow')) {
		return '硅基流动';
	}
	if (raw.includes('moonshot')) {
		return 'Moonshot';
	}
	if (raw.includes('bigmodel') || raw.includes('zhipu')) {
		return '智谱 GLM';
	}
	if (raw.includes('googleapis.com')) {
		return 'Google Gemini';
	}
	if (raw.includes('anthropic')) {
		return 'Anthropic';
	}
	if (raw.includes('openai.com')) {
		return 'OpenAI';
	}
	if (isLocalRadioBaseUrl(baseUrl)) {
		return '本地 Ollama';
	}
	try {
		return new URL(baseUrl).hostname || '自定义提供者';
	} catch {
		return '自定义提供者';
	}
}

const RADIO_OPENAI_VENDOR_PRESETS = {
	qwen: {
		label: '千问 / Qwen',
		models: [
			{ value: 'qwen3-tts-flash', label: 'qwen3-tts-flash · OpenAI 兼容网关', group: '千问语音模型' },
		],
		voices: [
			{ value: 'Cherry', label: 'Cherry · 温暖女声', group: '千问音色' },
			{ value: 'Serena', label: 'Serena · 温柔女声', group: '千问音色' },
			{ value: 'Ethan', label: 'Ethan · 阳光男声', group: '千问音色' },
			{ value: 'Chelsie', label: 'Chelsie · 清甜女声', group: '千问音色' },
			{ value: 'Vivian', label: 'Vivian · 明亮女声', group: '千问音色' },
			{ value: 'Ryan', label: 'Ryan · 磁性男声', group: '千问音色' },
			{ value: 'Dylan', label: 'Dylan · 北京话男声', group: '千问音色' },
			{ value: 'Eric', label: 'Eric · 成都话男声', group: '千问音色' },
			{ value: 'Uncle_Fu', label: 'Uncle_Fu · 沉稳男声', group: '千问音色' },
		],
	},
	siliconflow: {
		label: 'SiliconFlow',
		models: [
			{
				value: 'FunAudioLLM/CosyVoice2-0.5B',
				label: 'FunAudioLLM/CosyVoice2-0.5B · CosyVoice2',
				group: 'SiliconFlow 语音模型',
			},
			{
				value: 'fishaudio/fish-speech-1.5',
				label: 'fishaudio/fish-speech-1.5',
				group: 'SiliconFlow 语音模型',
			},
		],
		voices: [
			{
				value: 'FunAudioLLM/CosyVoice2-0.5B:alex',
				label: 'alex · 沉稳男声',
				group: 'CosyVoice2 音色',
			},
			{
				value: 'FunAudioLLM/CosyVoice2-0.5B:anna',
				label: 'anna · 温柔女声',
				group: 'CosyVoice2 音色',
			},
			{
				value: 'FunAudioLLM/CosyVoice2-0.5B:bella',
				label: 'bella · 活泼女声',
				group: 'CosyVoice2 音色',
			},
			{
				value: 'FunAudioLLM/CosyVoice2-0.5B:benjamin',
				label: 'benjamin · 低沉男声',
				group: 'CosyVoice2 音色',
			},
			{
				value: 'FunAudioLLM/CosyVoice2-0.5B:claire',
				label: 'claire · 知性女声',
				group: 'CosyVoice2 音色',
			},
			{
				value: 'FunAudioLLM/CosyVoice2-0.5B:david',
				label: 'david · 温暖男声',
				group: 'CosyVoice2 音色',
			},
			{
				value: 'FunAudioLLM/CosyVoice2-0.5B:diana',
				label: 'diana · 清亮女声',
				group: 'CosyVoice2 音色',
			},
		],
	},
	openai: {
		label: 'OpenAI',
		models: [
			{ value: 'tts-1', label: 'tts-1 · 低延迟 · 经济', group: 'OpenAI 语音模型' },
			{ value: 'tts-1-hd', label: 'tts-1-hd · 高保真', group: 'OpenAI 语音模型' },
			{ value: 'gpt-4o-mini-tts', label: 'gpt-4o-mini-tts · 最新 · 可指令控制', group: 'OpenAI 语音模型' },
		],
		voices: [
			{ value: 'alloy', label: 'alloy · 通用', group: 'OpenAI 音色' },
			{ value: 'ash', label: 'ash · 自然', group: 'OpenAI 音色' },
			{ value: 'ballad', label: 'ballad · 叙事', group: 'OpenAI 音色' },
			{ value: 'coral', label: 'coral · 温暖女声', group: 'OpenAI 音色' },
			{ value: 'echo', label: 'echo · 沉稳男声', group: 'OpenAI 音色' },
			{ value: 'fable', label: 'fable · 故事感', group: 'OpenAI 音色' },
			{ value: 'nova', label: 'nova · 自然女声', group: 'OpenAI 音色' },
			{ value: 'onyx', label: 'onyx · 低沉男声', group: 'OpenAI 音色' },
			{ value: 'sage', label: 'sage · 沉静', group: 'OpenAI 音色' },
			{ value: 'shimmer', label: 'shimmer · 柔和女声', group: 'OpenAI 音色' },
			{ value: 'verse', label: 'verse · 诗意', group: 'OpenAI 音色' },
		],
	},
};

function normalizeComboOptions(list) {
	if (!Array.isArray(list)) {
		return [];
	}
	const out = [];
	for (const item of list) {
		if (!item) {
			continue;
		}
		if (typeof item === 'string') {
			const value = item.trim();
			if (value) {
				out.push({ value, label: value, group: '', styles: undefined });
			}
			continue;
		}
		const value = item.value == null ? '' : String(item.value).trim();
		if (!value) {
			continue;
		}
		const label = item.label == null || item.label === '' ? value : String(item.label);
		out.push({
			value,
			label,
			group: item.group ? String(item.group) : '',
			styles: Array.isArray(item.styles) ? item.styles : undefined,
		});
	}
	return out;
}

function mergeProbedModelOptions(result) {
	if (!result || typeof result !== 'object') {
		return [];
	}
	const recommended = normalizeComboOptions(result.recommendedModels);
	const all = normalizeComboOptions(result.models);
	if (!recommended.length) {
		return all;
	}
	const seen = new Set(recommended.map((item) => item.value));
	const rest = all
		.filter((item) => !seen.has(item.value))
		.map((item) => ({ ...item, group: item.group || '全部模型' }));
	return [...recommended, ...rest];
}

function detectOpenAiVendorUi(baseUrl, model) {
	const url = String(baseUrl || '');
	const mdl = String(model || '');
	let vendor = 'openai';
	if (/qianwenaiapi\.com/i.test(url)) {
		vendor = 'qwen';
	} else if (/siliconflow/i.test(url)) {
		vendor = 'siliconflow';
	} else if (/qwen3-tts|qwen-tts|cosyvoice|sambert/i.test(mdl)) {
		vendor = 'qwen';
	}
	const preset = RADIO_OPENAI_VENDOR_PRESETS[vendor] || RADIO_OPENAI_VENDOR_PRESETS.openai;
	return {
		vendor,
		vendorHint: preset.label,
		models: preset.models,
		voices: preset.voices,
	};
}

function radioTtsProbeLabel(provider, busy) {
	if (busy) {
		return '正在探测…';
	}
	return getRadioTtsSpec(provider).probeLabel || '探测可用音色';
}

function radioTtsProbeHint(provider) {
	return getRadioTtsSpec(provider).probeHint ?? '';
}

function syncRadioProbeUi() {
	const ttsBtn = document.getElementById('radio-tts-probe-btn');
	const ttsStatus = document.getElementById('radio-tts-probe-status');
	const ttsSelect = document.getElementById('radio-cfg-tts-provider');
	const ttsProvider = ttsSelect ? ttsSelect.value : 'edge';
	const ttsState = radioProbeState.tts;
	if (ttsBtn) {
		const labelEl = ttsBtn.querySelector('.radio-probe-btn-label');
		if (labelEl) {
			labelEl.textContent = radioTtsProbeLabel(ttsProvider, ttsState.busy);
		}
		ttsBtn.disabled = !!ttsState.busy;
		ttsBtn.classList.toggle('is-busy', !!ttsState.busy);
		ttsBtn.hidden = ttsProvider === 'system';
		ttsBtn.classList.toggle('hidden', ttsProvider === 'system');
	}
	if (ttsStatus) {
		let text = '';
		let extra = '';
		if (ttsState.busy) {
			text = '正在探测…';
			extra = ' is-busy';
		} else if (
			ttsState.result &&
			(!ttsState.result.provider || ttsState.result.provider === ttsProvider)
		) {
			const res = ttsState.result;
			text = res.summary || res.error || (res.ok ? '探测完成' : '探测失败');
			extra = res.ok ? ' is-ok' : ' is-error';
		} else {
			text = radioTtsProbeHint(ttsProvider);
		}
		ttsStatus.textContent = text;
		ttsStatus.className = 'radio-probe-status' + extra;
		ttsStatus.hidden = !text;
	}
	const llmBtn = document.getElementById('radio-llm-probe-btn');
	const llmStatus = document.getElementById('radio-llm-probe-status');
	const llmState = radioProbeState.llm;
	if (llmBtn) {
		const labelEl = llmBtn.querySelector('.radio-probe-btn-label');
		if (labelEl) {
			labelEl.textContent = llmState.busy ? '正在探测…' : '探测可用模型';
		}
		llmBtn.disabled = !!llmState.busy;
		llmBtn.classList.toggle('is-busy', !!llmState.busy);
	}
	if (llmStatus) {
		let text = '';
		let extra = '';
		if (llmState.busy) {
			text = '正在探测…';
			extra = ' is-busy';
		} else if (llmState.result) {
			const res = llmState.result;
			text = res.summary || res.error || (res.ok ? '探测完成' : '探测失败');
			extra = res.ok ? ' is-ok' : ' is-error';
		} else {
			text = '填好 Base URL 与 Key 后点击探测可用模型';
		}
		llmStatus.textContent = text;
		llmStatus.className = 'radio-probe-status' + extra;
		llmStatus.hidden = !text;
	}
	const llmTestBtn = document.getElementById('radio-llm-test-btn');
	const llmTestStatus = document.getElementById('radio-llm-test-status');
	const testState = radioLlmTestState;
	if (llmTestBtn) {
		const labelEl = llmTestBtn.querySelector('.radio-probe-btn-label');
		if (labelEl) {
			labelEl.textContent = testState.busy ? '正在测试…' : '测试模型响应';
		}
		llmTestBtn.disabled = !!testState.busy;
		llmTestBtn.classList.toggle('is-busy', !!testState.busy);
	}
	if (llmTestStatus) {
		let text = '';
		let extra = '';
		if (testState.busy) {
			text = `正在测试 ${testState.model || '模型'} 响应…`;
			extra = ' is-busy';
		} else if (testState.result) {
			const res = testState.result;
			text = res.summary || res.error || (res.ok ? '模型响应正常' : '测试失败');
			extra = res.ok ? ' is-ok' : ' is-error';
		}
		llmTestStatus.textContent = text;
		llmTestStatus.className = 'radio-probe-status radio-llm-test-status' + extra;
		llmTestStatus.hidden = !text;
	}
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

// ---------------------------------------------------------------- AI radio UI

const RADIO_KIND_LABELS = {
	'daily-opening': '每日开播 · 天气问候',
	'slot-greeting': '时段问候',
	'context-intro': '歌单导听',
	'track-intro': '曲目衔接',
	closing: '收尾告别',
};
let radioBannerHideTimer = null;
let radioPrepareShowTimer = null;
let radioLingerTimer = null;
let radioTranscriptExpanded = false;
let radioLingerStatus = null;

function applyRadioSettingsConfig() {
	const cfg = settings && settings.radio;
	if (cfg && typeof cfg.enabled === 'boolean') {
		radioState = { ...(radioState || { phase: 'idle' }), enabled: cfg.enabled };
	}
}

function isEditingRadioSettings() {
	const active = document.activeElement;
	if (!active || !active.closest) {
		return false;
	}
	const tag = active.tagName;
	if (tag !== 'INPUT' && tag !== 'SELECT' && tag !== 'TEXTAREA') {
		return false;
	}
	return !!active.closest('[data-settings-panel="radio"]');
}

function radioProviderShortName() {
	const provider =
		(settings && settings.radio && settings.radio.ttsProvider) ||
		(radioState && radioState.provider) ||
		'edge';
	return (
		{
			edge: 'Edge',
			azure: 'Azure',
			google: 'Google',
			openai: 'OpenAI',
			system: '系统语音',
		}[provider] || 'Edge'
	);
}

function radioStatusDescriptor(status) {
	const source = status || { enabled: false, phase: 'idle' };
	const enabled = !!source.enabled;
	const phase = source.phase || 'idle';
	const live = phase === 'speaking' || phase === 'preparing' || phase === 'fading';
	let label = '已关闭';
	if (enabled) {
		label = live ? '播报中 · ON AIR' : `已开启 · ${radioProviderShortName()}`;
	}
	return { enabled, live, label };
}

function syncSettingsLiveUi() {
	if (page !== 'settings' || detail) {
		return;
	}
	const status = radioStatusDescriptor(radioState);
	const dot = document.querySelector('.settings-tab-dot');
	if (dot) {
		const phase = (radioState && radioState.phase) || 'idle';
		dot.hidden = !status.enabled;
		dot.classList.toggle('is-live', phase !== 'idle');
	}
	const heroStatus = el('radio-hero-status');
	if (heroStatus) {
		heroStatus.textContent = status.label;
		heroStatus.classList.toggle('is-ok', status.enabled && !status.live);
		heroStatus.classList.toggle('is-live', status.live);
	}
	const master = el('radio-cfg-enabled');
	if (master) {
		master.classList.toggle('is-on', status.enabled);
		master.setAttribute('aria-checked', status.enabled ? 'true' : 'false');
	}
	const advancedTab = document.querySelector('.settings-tab[data-settings-tab="advanced"]');
	if (advancedTab) {
		const failures = (settings && settings.failures) || [];
		let badge = advancedTab.querySelector('.settings-tab-badge');
		if (failures.length > 0) {
			if (!badge) {
				badge = document.createElement('span');
				badge.className = 'settings-tab-badge';
				advancedTab.appendChild(badge);
			}
			badge.textContent = String(failures.length);
		} else if (badge) {
			badge.remove();
		}
	}
}

function syncRadioUi() {
	const status = radioState || { enabled: false, phase: 'idle' };
	syncSettingsLiveUi();
	const enabled = !!status.enabled;
	const phase = status.phase || 'idle';
	const live = phase === 'speaking' || phase === 'preparing' || phase === 'fading';
	const toggle = el('radio-toggle');
	if (toggle) {
		toggle.classList.toggle('is-on', enabled);
		toggle.classList.toggle('is-live', live);
		toggle.title = enabled ? 'AI 电台模式：已开启（点击关闭）' : '开启 AI 电台模式';
	}
	const banner = el('radio-banner');
	if (!banner) {
		return;
	}
	if (radioBannerHideTimer) {
		clearTimeout(radioBannerHideTimer);
		radioBannerHideTimer = null;
	}
	if (radioPrepareShowTimer) {
		clearTimeout(radioPrepareShowTimer);
		radioPrepareShowTimer = null;
	}

	if (phase === 'speaking' && status.script) {
		radioLingerStatus = { ...status };
		if (radioLingerTimer) {
			clearTimeout(radioLingerTimer);
			radioLingerTimer = null;
		}
	} else if (phase === 'preparing') {
		radioLingerStatus = null;
		if (radioLingerTimer) {
			clearTimeout(radioLingerTimer);
			radioLingerTimer = null;
		}
	}

	let displayStatus = status;
	let displayPhase = phase;
	if (!phase || phase === 'idle') {
		if (radioTranscriptExpanded && radioLingerStatus && radioLingerStatus.script) {
			displayStatus = radioLingerStatus;
			displayPhase = 'ended';
			if (!radioLingerTimer) {
				radioLingerTimer = setTimeout(() => {
					radioLingerTimer = null;
					radioLingerStatus = null;
					radioTranscriptExpanded = false;
					syncRadioUi();
				}, 6500);
			}
		} else {
			if (radioLingerTimer) {
				clearTimeout(radioLingerTimer);
				radioLingerTimer = null;
			}
			radioLingerStatus = null;
			radioTranscriptExpanded = false;
			banner.classList.remove('is-visible', 'is-expanded', 'is-speaking', 'is-preparing', 'is-fading', 'is-ended');
			radioBannerHideTimer = setTimeout(() => {
				banner.hidden = true;
				radioBannerHideTimer = null;
			}, 220);
			return;
		}
	}

	const hostName = displayStatus.anchorName || '林溪';
	const stationName = displayStatus.stationName || 'Code FM 音乐电台';
	const meta = el('radio-banner-meta');
	if (meta) {
		meta.textContent = hostName;
	}
	const station = el('radio-banner-station');
	if (station) {
		station.textContent = stationName;
	}
	const kind = el('radio-banner-kind');
	if (kind) {
		const kindLabel = RADIO_KIND_LABELS[displayStatus.segmentKind] || '';
		kind.textContent = kindLabel;
		kind.hidden = !kindLabel;
	}
	const engine = el('radio-banner-engine');
	if (engine) {
		const sourceTag =
			displayStatus.usedLlm === true ? 'AI' : displayStatus.usedLlm === false ? '模板' : '';
		const engineParts = [sourceTag, displayStatus.engineLabel || ''].filter(Boolean);
		const engineLabel = engineParts.join(' · ');
		engine.textContent = engineLabel;
		engine.hidden = !engineLabel;
	}
	const scriptText =
		displayPhase === 'preparing'
			? displayStatus.trackTitle
				? '正在为《' + displayStatus.trackTitle + '》准备电台播报…'
				: '正在准备电台播报…'
			: displayStatus.script || '';
	const script = el('radio-banner-script');
	if (script && script.textContent !== scriptText) {
		script.textContent = scriptText;
	}
	const sub = el('radio-banner-sub');
	if (sub) {
		if (displayPhase === 'preparing') {
			sub.textContent = displayStatus.trackTitle
				? '正在准备《' + displayStatus.trackTitle + '》播报…'
				: '正在准备播报…';
		} else if (displayPhase === 'fading') {
			sub.textContent = radioTranscriptExpanded ? '渐入音乐中 · 点击收起' : '渐入音乐中…';
		} else if (displayPhase === 'ended') {
			sub.textContent = '本段播报已结束 · 点击收起';
		} else {
			sub.textContent = radioTranscriptExpanded ? '正在播报 · 点击收起台词' : '正在播报 · 点击展开台词';
		}
	}

	const transcript = el('radio-transcript');
	const canExpand = Boolean(scriptText);
	const expanded = canExpand && radioTranscriptExpanded;
	if (transcript) {
		transcript.hidden = !expanded;
	}
	const bar = el('radio-banner-bar');
	if (bar) {
		bar.setAttribute('aria-expanded', expanded ? 'true' : 'false');
	}
	const skip = el('radio-skip');
	if (skip) {
		skip.hidden = !(displayStatus.canSkip !== false && (displayPhase === 'speaking' || displayPhase === 'preparing'));
	}

	banner.classList.toggle('is-expanded', expanded);
	banner.classList.toggle('is-speaking', displayPhase === 'speaking');
	banner.classList.toggle('is-preparing', displayPhase === 'preparing');
	banner.classList.toggle('is-fading', displayPhase === 'fading');
	banner.classList.toggle('is-ended', displayPhase === 'ended');

	if (displayPhase === 'preparing' && banner.hidden) {
		radioPrepareShowTimer = setTimeout(() => {
			radioPrepareShowTimer = null;
			if (radioState && radioState.phase === 'preparing') {
				banner.hidden = false;
				void banner.offsetWidth;
				banner.classList.add('is-visible');
			}
		}, 350);
		return;
	}

	banner.hidden = false;
	void banner.offsetWidth;
	banner.classList.add('is-visible');
}

// ---------------------------------------------------------------- player bar state sync

function updateBar() {
	const has = !!(state && state.trackId);
	const loading = !!(state && state.loading);
	syncPlayingLibButtons();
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
		renderArtistAlbumLinks(el('bar-artist'), state.artist, state.album, {
			catalogId: state.catalogId,
			songTitle: state.title,
			artworkUrl: state.artworkUrl,
		});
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
	renderArtistAlbumLinks(el('now-sub'), state.artist, state.album, {
		catalogId: state.catalogId,
		songTitle: state.title,
		artworkUrl: state.artworkUrl,
	});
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
syncRadioUi();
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
