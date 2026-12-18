// A snapshot from an older build must still open instantly: the fields the UI
// needs are stable, so a new one is defaulted rather than the cache discarded.
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');

const writes = [];
const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-mig-'));
process.on('exit', () => fs.rmSync(storageDir, { recursive: true, force: true }));

const stub = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { Active: -1 },
    ConfigurationTarget: { Global: 1 },
    MarkdownString: class { appendMarkdown() { return this; } },
    window: {
        createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
        createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {}, text: '', tooltip: '' }),
        createWebviewPanel: () => { throw new Error('not used'); },
        showInformationMessage: async () => undefined,
        showErrorMessage: async () => undefined,
    },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => undefined },
    workspace: { getConfiguration: () => ({ get: (_k, f) => f, update: async () => undefined }) },
    Uri: { joinPath: (...p) => ({ fsPath: path.join(...p), toString: () => p.join('/') }) },
    env: { openExternal: async () => true },
};
const originalLoad = Module._load;
Module._load = (request, parent, isMain) =>
    request === 'vscode' ? stub : originalLoad.call(this, request, parent, isMain);

const { LIBRARY_SCHEMA } = require('../out/core/model.js');

// `library` lives in module scope, so every run reloads the module rather than
// letting the previous result leak into the next assertion.
function run(cached) {
    writes.length = 0;
    delete require.cache[require.resolve('../out/extension.js')];
    const { activate: activateFresh, currentLibrary: readFresh, needsRefresh: refreshFresh } = require('../out/extension.js');
    const store = new Map(cached ? [['library', cached]] : []);
    activateFresh({
        subscriptions: [],
        extension: { packageJSON: { version: '0.0.0-probe' } },
        extensionUri: { fsPath: __dirname, scheme: 'file' },
        globalStorageUri: { fsPath: storageDir },
        globalState: {
            get: (k) => store.get(k),
            update: async (k, v) => { store.set(k, v); writes.push([k, v]); },
            keys: () => [...store.keys()],
        },
    });
    return { kept: readFresh(), refresh: refreshFresh(), wiped: writes.some(([k, v]) => k === 'library' && v === undefined) };
}

// an older snapshot: no schema field, no trackCount, and it still has a duplicate
const oldSnapshot = {
    songs: [{ id: 'i.1', title: 'One', artist: 'A', album: 'X', durationMs: 1000 }],
    albums: [
        { id: 'l.1', title: 'X', artist: 'A' },
        { id: 'l.2', title: 'X', artist: 'A' },
    ],
    playlists: [],
    artists: [{ name: 'A', trackCount: 1, albumCount: 1 }],
    fetchedAt: 1700000000000,
};

console.log('schema constant      :', LIBRARY_SCHEMA);

let r = run(oldSnapshot);
console.log('older snapshot kept  :', r.kept !== undefined);
console.log('not wiped            :', !r.wiped);
console.log('trackCount defaulted :', r.kept.albums.every((a) => a.trackCount === 0));
console.log('songs preserved      :', r.kept.songs.length === 1);
console.log('schema upgraded      :', r.kept.schema === LIBRARY_SCHEMA);

// a snapshot from the current build is kept untouched
const current = { ...oldSnapshot, schema: LIBRARY_SCHEMA, albums: [{ id: 'l.1', title: 'X', artist: 'A', trackCount: 3 }] };
r = run(current);
console.log('current kept as-is   :', r.kept.albums[0].trackCount === 3);

// freshness: the snapshot is shown either way, but only a stale one refreshes
const DAY = 24 * 60 * 60 * 1000;
function snapshotAged(ms) {
    return { ...oldSnapshot, schema: LIBRARY_SCHEMA, fetchedAt: Date.now() - ms };
}
r = run(snapshotAged(60 * 1000));
console.log('1 min old: shown     :', r.kept !== undefined, '| refresh:', r.refresh, '(want false)');
r = run(snapshotAged(23 * 60 * 60 * 1000));
console.log('23h old  : refresh   :', r.refresh, '(want false)');
r = run(snapshotAged(25 * 60 * 60 * 1000));
console.log('25h old  : refresh   :', r.refresh, '(want true)', '| still shown:', r.kept !== undefined);
r = run({ ...oldSnapshot, schema: LIBRARY_SCHEMA, fetchedAt: 0 });
console.log('no timestamp: refresh:', r.refresh, '(want true)');

// garbage must still be discarded
r = run({ nonsense: true });
console.log('garbage discarded    :', r.kept === undefined && r.wiped);

// nothing cached: no crash, nothing written
r = run(undefined);
console.log('empty start          :', r.kept === undefined && !r.wiped);
