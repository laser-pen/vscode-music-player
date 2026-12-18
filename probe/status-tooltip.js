// The status bar tooltip must not be rewritten by the 2s state poll: assigning
// it tears down the hover the user is reading.
const Module = require('module');
const path = require('path');

// activate() creates cache files under globalStorageUri; clean them up.
const storageDir = require('fs').mkdtempSync(require('os').tmpdir() + '/mp-probe-');
process.on('exit', () => require('fs').rmSync(storageDir, { recursive: true, force: true }));

const writes = { text: [], tooltip: [], fetch: 0 };
const item = {
    text: '', tooltip: '', command: '',
    show() {}, hide() {}, dispose() {},
};
// record assignments instead of storing them directly
const proxy = new Proxy(item, {
    set(target, key, value) {
        if (key === 'text') writes.text.push(value);
        if (key === 'tooltip') writes.tooltip.push(value);
        target[key] = value;
        return true;
    },
});

const stub = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { Active: -1 },
    ConfigurationTarget: { Global: 1 },
    MarkdownString: class {
        constructor(value, supportThemeIcons) {
            this.value = value || '';
            this.supportThemeIcons = !!supportThemeIcons;
            this.isTrusted = false;
            this.supportHtml = false;
        }
        appendMarkdown(chunk) { this.value += chunk; return this; }
        appendText(chunk) { this.value += chunk; return this; }
    },
    window: {
        createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
        createStatusBarItem: () => proxy,
        createWebviewPanel: () => { throw new Error('not used'); },
        showInformationMessage: async () => undefined,
        showErrorMessage: async () => undefined,
    },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => undefined },
    workspace: {
        getConfiguration: () => ({ get: (_k, fallback) => fallback, update: async () => undefined }),
    },
    Uri: { joinPath: (...parts) => ({ fsPath: path.join(...parts), toString: () => parts.join('/') }) },
    env: { openExternal: async () => true },
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    return request === 'vscode' ? stub : originalLoad.call(this, request, parent, isMain);
};

// one pixel of PNG keeps the base64 small but still real
global.fetch = async () => {
    writes.fetch += 1;
    return {
        ok: true,
        headers: { get: () => 'image/jpeg' },
        arrayBuffer: async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer,
    };
};

const { activate, setStatusText } = require('../out/extension.js');

const state = {
    trackId: 'i.2', title: 'A Couple Minutes', artist: 'オリヴィア・ディーン',
    album: 'A Couple Minutes', artworkUrl: 'https://example.test/art.jpg',
    positionMs: 61000, durationMs: 189000, paused: false,
    index: 0, queueLength: 3, volume: 1,
};

(async () => {
    activate({
        subscriptions: [],
        extension: { packageJSON: { version: '0.0.0-probe' } },
        extensionUri: { fsPath: __dirname, scheme: 'file' },
        globalStorageUri: { fsPath: storageDir },
        storageDir,
        globalState: { get: () => undefined, update: async () => undefined, keys: () => [] },
    });

    writes.text.length = 0;
    writes.tooltip.length = 0;

    // five identical polls, as the real 2s timer would produce
    for (let i = 0; i < 5; i += 1) setStatusText(state);
    await new Promise((r) => setTimeout(r, 60));
    console.log('text writes for 5 identical polls   :', writes.text.length);
    console.log('tooltip writes for 5 identical polls:', writes.tooltip.length);
    console.log('artwork fetched                     :', writes.fetch);

    const md = writes.tooltip[writes.tooltip.length - 1];
    const body = typeof md === 'string' ? md : md.value;
    const svgMatch = /src="data:image\/svg\+xml;base64,([^"]+)"/.exec(body);
    const decodedSvg = svgMatch ? Buffer.from(svgMatch[1], 'base64').toString('utf8') : '';
    console.log('has SVG media card                  :', body.includes('<img width="294" height="98"'));
    console.log('has inlined cover in card           :', decodedSvg.includes('data:image/jpeg;base64,'));
    console.log('has prev button                     :', body.includes('command:music.previous'));
    console.log('has play/pause button               :', body.includes('command:music.playPause'));
    console.log('has next button                     :', body.includes('command:music.next'));
    console.log('pause label while playing           :', body.includes('暂停'));
    console.log('duration shown                      :', decodedSvg.includes('3:09'));
    console.log('title in card                       :', decodedSvg.includes('A Couple Minutes'));

    // a real change must still update the tooltip
    const before = writes.tooltip.length;
    setStatusText({ ...state, paused: true });
    await new Promise((r) => setTimeout(r, 60));
    console.log('tooltip rewritten on pause toggle   :', writes.tooltip.length > before);
    const pausedBody = writes.tooltip[writes.tooltip.length - 1].value;
    console.log('play label while paused             :', pausedBody.includes('播放'));

    // cover is cached per track, so a repeat track change costs no request
    const fetches = writes.fetch;
    setStatusText({ ...state, paused: false });
    await new Promise((r) => setTimeout(r, 60));
    console.log('no refetch for a seen track         :', writes.fetch === fetches);
})();
