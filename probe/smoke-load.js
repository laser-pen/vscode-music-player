// Smoke-test the compiled entry point outside VS Code by stubbing the `vscode`
// module. Catches broken imports, missing exports and top-level exceptions that
// tsc cannot see. Never runs activate() against a real editor.
const Module = require('module');
const path = require('path');

const stub = {
	StatusBarAlignment: { Left: 1, Right: 2 },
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
	ViewColumn: { Active: -1 },
	ConfigurationTarget: { Global: 1 },
	window: {
		createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
		createStatusBarItem: () => ({
			show() {}, hide() {}, dispose() {},
			text: '', tooltip: '', command: '',
		}),
		createWebviewPanel: () => {
			throw new Error('createWebviewPanel must not be called by a load test');
		},
		showInformationMessage: async () => undefined,
		showErrorMessage: async (message) => { console.log('  showErrorMessage:', message); },
	},
	commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => undefined },
	workspace: {
		getConfiguration: () => ({
			get: (_key, fallback) => fallback,
			update: async () => undefined,
		}),
	},
	Uri: { joinPath: (...parts) => ({ fsPath: path.join(...parts), toString: () => parts.join('/') }) },
	env: { openExternal: async () => true },
	Memento: class {},
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
	if (request === 'vscode') {
		return stub;
	}
	return originalLoad.call(this, request, parent, isMain);
};

const entry = path.join(__dirname, '..', 'out', 'extension.js');
try {
	const mod = require(entry);
	const exported = Object.keys(mod).sort();
	console.log('loaded OK, exports:', exported.join(', '));
	if (typeof mod.activate !== 'function') {
		console.log('PROBLEM: activate is not a function');
		process.exit(1);
	}

	// exercise activate with a fake context so wiring bugs surface
	const state = new Map();
	const memento = {
		get: (key) => state.get(key),
		update: async (key, value) => { state.set(key, value); },
		keys: () => [...state.keys()],
	};
	let registered = 0;
	stub.commands.registerCommand = (name) => { registered++; return { dispose() {} }; };
	const context = {
		subscriptions: [],
		extension: { packageJSON: { version: '0.0.0-smoke' } },
		extensionUri: { fsPath: path.join(__dirname), scheme: 'file' },
		globalStorageUri: { fsPath: path.join(__dirname, '.smoke-storage') },
		globalState: memento,
		secrets: { get: async () => undefined, store: async () => undefined, delete: async () => undefined },
	};

	mod.activate(context);
	console.log('activate OK, commands registered:', registered);
	console.log('subscriptions:', context.subscriptions.length);
	mod.deactivate();
	console.log('deactivate OK');
} catch (error) {
	console.log('PROBLEM:', error.message);
	process.exit(1);
}
