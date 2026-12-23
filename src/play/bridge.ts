import { execFile, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCdpWebSocket, type WebSocketLike } from './ws-client';

const READY_TIMEOUT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 45_000;
const LAUNCH_TIMEOUT_MS = 150_000;

const HEADLESS_BLOCKED_URLS = [
	'*.mzstatic.com/image/*',
	'*.woff',
	'*.woff2',
	'*.ttf',
	'*.otf',
	'*.png',
	'*.jpg',
	'*.jpeg',
	'*.webp',
	'*.gif',
];

export interface BridgeOptions {
	port: number;
	/** Browser user-data-dir. Defaults to OS shared root `/browser`. */
	profileDir?: string;
	/** Optional custom path to a Widevine-capable Chromium browser executable. */
	browserPath?: string;
	/** Path to `bridge/grace-watchdog.js` for cross-platform detached idle shutdown. */
	watchdogScriptPath?: string;
	startUrl: string;
	/** Seconds to keep headless browser warm after the last VS Code window closes (default 300). */
	graceSeconds?: number;
}

export type WindowMode = 'hidden' | 'visible';

interface Pending {
	resolve(value: unknown): void;
	reject(error: Error): void;
	timer: ReturnType<typeof setTimeout>;
}

export interface DetectedBrowser {
	name: string;
	path: string;
}

export function powershellPath(): string {
	if (process.platform === 'win32') {
		return 'powershell.exe';
	}
	return '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
}

export function toWindowsPath(linuxPath: string): string {
	if (process.platform === 'win32') {
		return linuxPath;
	}
	const distro = process.env.WSL_DISTRO_NAME ?? 'Ubuntu';
	const normalized = linuxPath.replace(/\//g, '\\').replace(/^\\/, '');
	return `\\\\wsl.localhost\\${distro}\\${normalized}`;
}

function defaultNativeProfileDir(): string {
	if (process.platform === 'darwin') {
		return path.join(os.homedir(), 'Library', 'Application Support', 'music-player', 'browser');
	}
	const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
	return path.join(local, 'music-player', 'browser');
}

export function detectInstalledBrowsers(customPath?: string): DetectedBrowser[] {
	const found: DetectedBrowser[] = [];
	const seen = new Set<string>();
	const addIfExists = (name: string, p: string | undefined) => {
		if (!p) {
			return;
		}
		const trimmed = p.trim();
		if (!trimmed || seen.has(trimmed)) {
			return;
		}
		if (fs.existsSync(trimmed)) {
			seen.add(trimmed);
			found.push({ name, path: trimmed });
		}
	};

	addIfExists('Custom Browser', customPath);

	if (process.platform === 'darwin') {
		const homeApps = path.join(os.homedir(), 'Applications');
		const candidates: [string, string][] = [
			['Google Chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
			['Google Chrome', path.join(homeApps, 'Google Chrome.app/Contents/MacOS/Google Chrome')],
			['Microsoft Edge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
			['Microsoft Edge', path.join(homeApps, 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge')],
			['Brave Browser', '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'],
			['Brave Browser', path.join(homeApps, 'Brave Browser.app/Contents/MacOS/Brave Browser')],
		];
		for (const [name, p] of candidates) {
			addIfExists(name, p);
		}
	} else if (process.platform === 'win32') {
		const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
		const candidates: [string, string][] = [
			['Microsoft Edge', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'],
			['Microsoft Edge', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'],
			['Google Chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
			['Google Chrome', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'],
			['Google Chrome', path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')],
			['Brave Browser', 'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe'],
		];
		for (const [name, p] of candidates) {
			addIfExists(name, p);
		}
	}
	return found;
}

function findBrowserBinary(customPath?: string): DetectedBrowser | undefined {
	return detectInstalledBrowsers(customPath)[0];
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

interface CdpTarget {
	type?: string;
	url?: string;
	webSocketDebuggerUrl?: string;
}

/**
 * Unified CDP transport:
 * - On Windows native & macOS VS Code: talks directly to a Widevine-capable
 *   Chromium browser (Edge / Chrome / Brave) on 127.0.0.1 with zero shell
 *   bridge overhead (<10ms connect).
 * - On WSL Remote VS Code: uses `bridge/cdp-bridge.ps1` across the WSL interop
 *   boundary so Windows Edge's loopback port stays reachable.
 *
 * Both paths support real-time `Runtime.bindingCalled` (`__mpPush`) events and
 * headless asset blocking.
 */
export class CdpBridge {
	private readonly useDirectNative: boolean;
	private readonly pushListeners = new Set<(payload: string) => void>();

	// PowerShell bridge state (WSL)
	private child: ChildProcess | undefined;
	private seq = 0;
	private readonly pending = new Map<number, Pending>();
	private stdoutBuffer = '';
	private ready: Promise<void> | undefined;
	private stderrTail: string[] = [];

	// Direct native CDP state (Windows & macOS)
	private ws: WebSocketLike | undefined;
	private wsSeq = 0;
	private readonly wsPending = new Map<number, Pending>();
	private nativeRegistered = false;
	private browserMode: WindowMode | undefined;

	private attached = false;
	private mode: WindowMode = 'hidden';

	constructor(private readonly scriptPath: string, private readonly options: BridgeOptions) {
		this.useDirectNative = process.platform === 'win32' || process.platform === 'darwin';
	}

	get isAttached(): boolean {
		return this.attached;
	}

	/** Subscribe to real-time `__mpPush` events emitted from MusicKit inside the page. */
	onPush(listener: (payload: string) => void): () => void {
		this.pushListeners.add(listener);
		return () => this.pushListeners.delete(listener);
	}

	private emitPush(payload: string): void {
		for (const listener of this.pushListeners) {
			try {
				listener(payload);
			} catch {
				// Listener errors must never break the bridge loop.
			}
		}
	}

	async attach(mode: WindowMode = 'hidden'): Promise<void> {
		this.mode = mode;
		if (this.useDirectNative) {
			await this.nativeAttach(mode);
			this.attached = true;
			return;
		}
		await this.start();
		await this.request('launch', { headlessOnly: mode === 'visible' });
		this.attached = true;
	}

	async probe(): Promise<boolean> {
		if (this.attached) {
			return true;
		}
		if (this.useDirectNative) {
			try {
				const target = await this.nativeFindTarget();
				if (!target?.webSocketDebuggerUrl) {
					return false;
				}
				await this.nativeConnectSocket(target.webSocketDebuggerUrl);
				this.attached = true;
				return true;
			} catch {
				return false;
			}
		}
		try {
			await this.start();
			const targets = (await this.request('targets', {})) as CdpTarget[];
			const hasPlayer =
				Array.isArray(targets) &&
				targets.some((t) => t.type === 'page' && (t.url ?? '').includes('music.apple.com'));
			this.attached = hasPlayer;
			return hasPlayer;
		} catch {
			return false;
		}
	}

	async evaluate<T = unknown>(expression: string): Promise<T> {
		if (this.useDirectNative) {
			try {
				await this.nativeEnsureSocket();
				const res = (await this.nativeInvokeCdp('Runtime.evaluate', {
					expression,
					returnByValue: true,
					awaitPromise: true,
				})) as { result?: { value?: T }; exceptionDetails?: { text?: string } };
				if (res.exceptionDetails) {
					throw new Error(`page exception: ${res.exceptionDetails.text ?? 'unknown'}`);
				}
				return res.result?.value as T;
			} catch (error) {
				this.attached = false;
				throw error;
			}
		}
		try {
			return (await this.request('evaluate', { expression })) as T;
		} catch (error) {
			this.attached = false;
			throw error;
		}
	}

	async send<T = unknown>(method: string, params: unknown = {}): Promise<T> {
		if (this.useDirectNative) {
			try {
				await this.nativeEnsureSocket();
				return (await this.nativeInvokeCdp(method, params)) as T;
			} catch (error) {
				this.attached = false;
				throw error;
			}
		}
		try {
			return (await this.request('send', { method, params })) as T;
		} catch (error) {
			this.attached = false;
			throw error;
		}
	}

	async close(): Promise<void> {
		this.attached = false;
		if (this.useDirectNative) {
			this.nativeCloseSocket();
			const profileDir = this.nativeProfileDir();
			const wasRegistered = this.nativeRegistered;
			this.nativeRegistered = false;
			const lastClient = wasRegistered ? this.nativeUnregisterClient(profileDir) : true;
			if (lastClient) {
				try {
					const res = await fetch(`http://127.0.0.1:${this.options.port}/json/version`);
					if (res.ok) {
						const ver = (await res.json()) as { webSocketDebuggerUrl?: string };
						if (ver.webSocketDebuggerUrl) {
							await new Promise<void>((resolve) => {
								const sock = createCdpWebSocket(ver.webSocketDebuggerUrl!);
								const t = setTimeout(() => {
									sock.close();
									resolve();
								}, 1500);
								sock.addEventListener('open', () => {
									sock.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
									setTimeout(() => {
										clearTimeout(t);
										sock.close();
										resolve();
									}, 150);
								});
								sock.addEventListener('error', () => {
									clearTimeout(t);
									resolve();
								});
							});
						}
					}
				} catch {
					// ignore
				}
			}
			return;
		}
		this.dispose();
	}

	dispose(): void {
		const graceSeconds = this.options.graceSeconds ?? 300;
		if (this.useDirectNative) {
			this.nativeCloseSocket();
			const profileDir = this.nativeProfileDir();
			if (this.nativeUnregisterClient(profileDir)) {
				this.nativeScheduleGraceWatchdog(profileDir, graceSeconds);
			}
			return;
		}
		const child = this.child;
		this.child = undefined;
		this.ready = undefined;
		if (!child) {
			return;
		}
		try {
			child.stdin?.write(JSON.stringify({ op: 'quit', port: this.options.port, profileDir: this.options.profileDir, graceSeconds }) + '\n');
		} catch {
			// the process is already gone
		}
		const timer = setTimeout(() => child.kill(), 3000);
		child.once('exit', () => clearTimeout(timer));
	}

	// ------------------------------------------------------------ Direct native CDP (Windows & macOS)

	private nativeProfileDir(): string {
		return this.options.profileDir || defaultNativeProfileDir();
	}

	private async nativeGetTargets(): Promise<CdpTarget[]> {
		try {
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), 1500);
			try {
				const res = await fetch(`http://127.0.0.1:${this.options.port}/json`, { signal: ctrl.signal });
				if (!res.ok) {
					return [];
				}
				return (await res.json()) as CdpTarget[];
			} finally {
				clearTimeout(timer);
			}
		} catch {
			return [];
		}
	}

	private async nativeFindTarget(): Promise<CdpTarget | undefined> {
		const targets = await this.nativeGetTargets();
		return targets.find(
			(t) => t.type === 'page' && t.webSocketDebuggerUrl && (t.url ?? '').includes('music.apple.com'),
		);
	}

	private async nativePortOpen(): Promise<boolean> {
		try {
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), 500);
			try {
				const res = await fetch(`http://127.0.0.1:${this.options.port}/json/version`, { signal: ctrl.signal });
				return res.ok;
			} finally {
				clearTimeout(timer);
			}
		} catch {
			return false;
		}
	}

	private nativeStoredMode(profileDir: string): WindowMode | undefined {
		try {
			const val = fs.readFileSync(path.join(profileDir, '.bridge-mode'), 'utf8').trim();
			return val === 'visible' || val === 'hidden' ? val : undefined;
		} catch {
			return undefined;
		}
	}

	private nativeRegisterClient(profileDir: string): void {
		if (this.nativeRegistered) {
			return;
		}
		try {
			const dir = path.join(profileDir, '.clients');
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, String(process.pid)), String(process.pid), 'ascii');
			this.nativeRegistered = true;
		} catch {
			// best effort
		}
	}

	private nativeUnregisterClient(profileDir: string): boolean {
		const dir = path.join(profileDir, '.clients');
		if (!fs.existsSync(dir)) {
			return true;
		}
		try {
			fs.rmSync(path.join(dir, String(process.pid)), { force: true });
			let alive = 0;
			for (const name of fs.readdirSync(dir)) {
				const pid = Number(name);
				if (!Number.isInteger(pid) || pid <= 0) {
					fs.rmSync(path.join(dir, name), { force: true });
					continue;
				}
				try {
					process.kill(pid, 0);
					alive += 1;
				} catch {
					fs.rmSync(path.join(dir, name), { force: true });
				}
			}
			return alive === 0;
		} catch {
			return true;
		}
	}

	private nativeScheduleGraceWatchdog(profileDir: string, graceSeconds: number): void {
		const watchdogScript =
			this.options.watchdogScriptPath || path.join(path.dirname(this.scriptPath), 'grace-watchdog.js');
		if (fs.existsSync(watchdogScript)) {
			try {
				const proc = spawn(
					process.execPath,
					[watchdogScript, profileDir, String(this.options.port), String(graceSeconds)],
					{
						detached: true,
						stdio: 'ignore',
						windowsHide: true,
						env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
					},
				);
				proc.unref();
				return;
			} catch {
				// fall through to win32 PowerShell fallback if needed
			}
		}
		if (process.platform !== 'win32') {
			return;
		}
		const escapedProfile = profileDir.replace(/'/g, "''");
		const waitPart =
			graceSeconds > 0
				? `$dir = Join-Path '${escapedProfile}' '.clients'; $dl = (Get-Date).AddSeconds(${graceSeconds}); while ((Get-Date) -lt $dl) { Start-Sleep -Seconds 4; if (Test-Path $dir) { $l = @(Get-ChildItem $dir -File -EA SilentlyContinue | Where-Object { $p=0; [int]::TryParse($_.Name,[ref]$p) -and (Get-Process -Id $p -EA SilentlyContinue) }); if ($l.Count -gt 0) { exit 0 } } };`
				: '';
		const code = `${waitPart} try { $v = Invoke-RestMethod -Uri 'http://127.0.0.1:${this.options.port}/json/version' -TimeoutSec 2 -UseBasicParsing; $ws = New-Object System.Net.WebSockets.ClientWebSocket; if ($ws.ConnectAsync([Uri]$v.webSocketDebuggerUrl, [Threading.CancellationToken]::None).Wait(4000)) { $b = [Text.Encoding]::UTF8.GetBytes('{"id":1,"method":"Browser.close"}'); $s = New-Object ArraySegment[byte] -ArgumentList @(,$b); $ws.SendAsync($s, [Net.WebSockets.WebSocketMessageType]::Text, $true, [Threading.CancellationToken]::None).Wait(3000) | Out-Null; $ws.Abort(); $ws.Dispose() } } catch {}`;
		const encoded = Buffer.from(code, 'utf16le').toString('base64');
		try {
			const proc = spawn(
				'powershell.exe',
				['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
				{ detached: true, stdio: 'ignore', windowsHide: true },
			);
			proc.unref();
		} catch {
			// best effort
		}
	}

	private async nativeCleanupOrphanProfileBrowser(profileDir: string): Promise<void> {
		if (process.platform !== 'darwin') {
			return;
		}
		const needle = `--user-data-dir=${profileDir}`;
		const lines = await new Promise<string[]>((resolve) => {
			execFile('ps', ['-eo', 'pid=,command='], { maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
				if (err || !stdout) {
					resolve([]);
					return;
				}
				resolve(stdout.split('\n'));
			});
		});

		const matchingPids: number[] = [];
		const ports = new Set<number>();
		for (const raw of lines) {
			const line = raw.trim();
			if (!line || !line.includes(needle)) {
				continue;
			}
			const m = line.match(/^(\d+)\s+(.*)$/);
			if (!m) {
				continue;
			}
			const pid = Number(m[1]);
			const cmd = m[2];
			if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
				matchingPids.push(pid);
			}
			const pm = cmd.match(/--remote-debugging-port=(\d+)/);
			if (pm) {
				const p = Number(pm[1]);
				if (p > 0) {
					ports.add(p);
				}
			}
		}

		if (matchingPids.length === 0) {
			return;
		}

		for (const p of ports) {
			try {
				const res = await fetch(`http://127.0.0.1:${p}/json/version`);
				if (res.ok) {
					const ver = (await res.json()) as { webSocketDebuggerUrl?: string };
					if (ver.webSocketDebuggerUrl) {
						await new Promise<void>((resolve) => {
							const sock = createCdpWebSocket(ver.webSocketDebuggerUrl!);
							const t = setTimeout(() => {
								sock.close();
								resolve();
							}, 1500);
							sock.addEventListener('open', () => {
								sock.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
								setTimeout(() => {
									clearTimeout(t);
									sock.close();
									resolve();
								}, 200);
							});
							sock.addEventListener('error', () => {
								clearTimeout(t);
								resolve();
							});
						});
					}
				}
			} catch {
				// ignore
			}
		}

		await sleep(300);
		for (const pid of matchingPids) {
			try {
				process.kill(pid, 'SIGTERM');
			} catch {
				// already exited
			}
		}
		await sleep(250);
	}

	private nativeCloseSocket(): void {
		const sock = this.ws;
		this.ws = undefined;
		for (const [, p] of this.wsPending) {
			clearTimeout(p.timer);
			p.reject(new Error('CDP 连接已关闭'));
		}
		this.wsPending.clear();
		if (sock) {
			try {
				sock.close();
			} catch {
				// ignore
			}
		}
	}

	private async nativeConnectSocket(wsUrl: string): Promise<void> {
		if (this.ws && this.ws.readyState === 1) {
			return;
		}
		this.nativeCloseSocket();
		await new Promise<void>((resolve, reject) => {
			const sock = createCdpWebSocket(wsUrl);
			const timer = setTimeout(() => {
				try {
					sock.close();
				} catch {
					// ignore
				}
				reject(new Error('CDP WebSocket 连接超时'));
			}, 12_000);

			sock.addEventListener('open', () => {
				clearTimeout(timer);
				this.ws = sock;
				resolve();
			});
			sock.addEventListener('error', () => {
				clearTimeout(timer);
				if (this.ws === sock) {
					this.nativeCloseSocket();
				}
				reject(new Error('CDP WebSocket 连接失败'));
			});
			sock.addEventListener('close', () => {
				if (this.ws === sock) {
					this.nativeCloseSocket();
				}
				this.attached = false;
			});
			sock.addEventListener('message', (ev) => {
				const raw = typeof ev.data === 'string' ? ev.data : String(ev.data ?? '');
				// Skip noisy Network.* frames cheaply without JSON parsing
				if (raw.startsWith('{"method":"Network.')) {
					return;
				}
				let msg: { id?: number; method?: string; params?: { name?: string; payload?: string }; result?: unknown; error?: { message?: string } };
				try {
					msg = JSON.parse(raw);
				} catch {
					return;
				}
				if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__mpPush' && typeof msg.params.payload === 'string') {
					this.emitPush(msg.params.payload);
					return;
				}
				if (typeof msg.id === 'number') {
					const entry = this.wsPending.get(msg.id);
					if (!entry) {
						return;
					}
					this.wsPending.delete(msg.id);
					clearTimeout(entry.timer);
					if (msg.error) {
						entry.reject(new Error(msg.error.message ?? 'CDP error'));
					} else {
						entry.resolve(msg.result);
					}
				}
			});
		});

		const profileDir = this.nativeProfileDir();
		this.nativeRegisterClient(profileDir);
		const effectiveMode = this.browserMode ?? this.nativeStoredMode(profileDir) ?? this.mode;
		await this.nativeApplyOptimizations(effectiveMode);
	}

	private async nativeApplyOptimizations(mode: WindowMode): Promise<void> {
		try {
			await this.nativeInvokeCdp('Network.enable', {});
			await this.nativeInvokeCdp('Network.setBlockedURLs', {
				urls: mode === 'hidden' ? HEADLESS_BLOCKED_URLS : [],
			});
		} catch {
			// optional optimization
		}
		try {
			await this.nativeInvokeCdp('Runtime.enable', {});
			await this.nativeInvokeCdp('Runtime.addBinding', { name: '__mpPush' });
		} catch {
			// push is optional; fallback poll remains active
		}
	}

	private async nativeEnsureSocket(): Promise<void> {
		if (this.ws && this.ws.readyState === 1) {
			return;
		}
		const target = await this.nativeFindTarget();
		if (!target?.webSocketDebuggerUrl) {
			throw new Error('browser window is not running');
		}
		await this.nativeConnectSocket(target.webSocketDebuggerUrl);
	}

	private nativeInvokeCdp(method: string, params: unknown = {}): Promise<unknown> {
		const sock = this.ws;
		if (!sock || sock.readyState !== 1) {
			return Promise.reject(new Error('CDP WebSocket 未连接'));
		}
		const id = ++this.wsSeq;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.wsPending.delete(id);
				reject(new Error(`CDP 请求超时：${method}`));
			}, REQUEST_TIMEOUT_MS);
			this.wsPending.set(id, { resolve, reject, timer });
			sock.send(JSON.stringify({ id, method, params }));
		});
	}

	private async nativeAttach(mode: WindowMode): Promise<void> {
		const profileDir = this.nativeProfileDir();
		const currentMode = this.browserMode ?? this.nativeStoredMode(profileDir);
		const portOpen = await this.nativePortOpen();

		if (currentMode && currentMode !== mode && portOpen) {
			try {
				await this.nativeEnsureSocket();
				await this.nativeInvokeCdp('Browser.close', {});
			} catch {
				// ignore
			}
			this.nativeCloseSocket();
			for (let i = 0; i < 60; i++) {
				if (!(await this.nativePortOpen())) {
					break;
				}
				await sleep(120);
			}
			this.browserMode = undefined;
		}

		let target = await this.nativeFindTarget();
		if (!target) {
			if (!(await this.nativePortOpen())) {
				await this.nativeCleanupOrphanProfileBrowser(profileDir);
				const browser = findBrowserBinary(this.options.browserPath);
				if (!browser) {
					throw new Error(
						process.platform === 'darwin'
							? '未检测到支持 Widevine 的浏览器（请安装 Google Chrome / Microsoft Edge / Brave，或在设置 music.browserPath 指定路径）'
							: '未检测到 Microsoft Edge / Google Chrome（请在设置 music.browserPath 指定浏览器路径）',
					);
				}
				fs.mkdirSync(profileDir, { recursive: true });
				const args = [
					`--remote-debugging-port=${this.options.port}`,
					`--user-data-dir=${profileDir}`,
					'--no-first-run',
					'--no-default-browser-check',
					'--autoplay-policy=no-user-gesture-required',
					'--disable-popup-blocking',
					'--disable-extensions',
					'--disable-sync',
					'--disable-background-timer-throttling',
					'--disable-renderer-backgrounding',
					'--disable-backgrounding-occluded-windows',
					...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
					// Do NOT pass --mute-audio=false: Chromium checks HasSwitch("mute-audio"),
					// so any --mute-audio* flag (even =false) silences all audio!
					...(mode === 'hidden' ? ['--headless=new'] : ['--window-size=1180,820']),
					this.options.startUrl,
				];
				const proc = spawn(browser.path, args, { detached: true, stdio: 'ignore' });
				proc.unref();
				this.browserMode = mode;
				fs.writeFileSync(path.join(profileDir, '.bridge-mode'), mode, 'ascii');
			}
			const deadline = Date.now() + 45_000;
			while (!target && Date.now() < deadline) {
				await sleep(120);
				target = await this.nativeFindTarget();
			}
			if (!target?.webSocketDebuggerUrl) {
				throw new Error('the player page did not load (check the debug port and network)');
			}
		}

		await this.nativeConnectSocket(target.webSocketDebuggerUrl!);

		if (mode === 'hidden') {
			const deadline = Date.now() + 45_000;
			while (Date.now() < deadline) {
				try {
					const ok = await this.evaluate<boolean>(
						'(() => { try { const m = window.MusicKit && window.MusicKit.getInstance(); return !!(m && typeof m.isAuthorized === "boolean"); } catch { return false; } })()',
					);
					if (ok) {
						return;
					}
				} catch {
					const refreshed = await this.nativeFindTarget();
					if (refreshed?.webSocketDebuggerUrl) {
						await this.nativeConnectSocket(refreshed.webSocketDebuggerUrl).catch(() => undefined);
					}
				}
				await sleep(350);
			}
			throw new Error('the player page never became usable (MusicKit did not load)');
		}
	}

	// ------------------------------------------------------------ PowerShell bridge (WSL)

	private async start(): Promise<void> {
		if (this.ready) {
			return this.ready;
		}
		this.ready = new Promise<void>((resolve, reject) => {
			const script = toWindowsPath(path.resolve(this.scriptPath));
			if (!fs.existsSync(this.scriptPath)) {
				reject(new Error(`缺少桥接脚本：${this.scriptPath}`));
				return;
			}

			const child = spawn(
				powershellPath(),
				['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script],
				{ stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
			);
			this.child = child;

			const timer = setTimeout(() => {
				reject(new Error(`CDP 桥启动超时${this.describeStderr()}`));
			}, READY_TIMEOUT_MS);

			child.stdout?.on('data', (chunk: Buffer) =>
				this.onStdout(chunk, () => {
					clearTimeout(timer);
					resolve();
				}),
			);
			child.stderr?.on('data', (chunk: Buffer) => {
				const text = chunk.toString('utf8').trim();
				if (text) {
					this.stderrTail.push(text);
					this.stderrTail = this.stderrTail.slice(-6);
				}
			});
			child.on('error', (error) => {
				clearTimeout(timer);
				reject(error);
			});
			child.on('exit', (code) => {
				clearTimeout(timer);
				const suffix = this.describeStderr();
				for (const [, entry] of this.pending) {
					clearTimeout(entry.timer);
					entry.reject(new Error(`CDP 桥已退出（code ${code}）${suffix}`));
				}
				this.pending.clear();
				this.child = undefined;
				this.ready = undefined;
				this.attached = false;
				reject(new Error(`CDP 桥已退出（code ${code}）${suffix}`));
			});
			child.stdin?.on('error', () => undefined);
		});
		return this.ready;
	}

	private describeStderr(): string {
		return this.stderrTail.length ? `：${this.stderrTail.join(' | ')}` : '';
	}

	private onStdout(chunk: Buffer, onReady: () => void): void {
		this.stdoutBuffer += chunk.toString('utf8');
		let index: number;
		while ((index = this.stdoutBuffer.indexOf('\n')) >= 0) {
			const line = this.stdoutBuffer.slice(0, index).trim();
			this.stdoutBuffer = this.stdoutBuffer.slice(index + 1);
			if (!line) {
				continue;
			}
			let message: { event?: string; id?: number; ok?: boolean; value?: unknown; error?: string };
			try {
				message = JSON.parse(line);
			} catch {
				continue;
			}
			if (message.event === 'ready') {
				onReady();
				continue;
			}
			if (message.event === 'push' && typeof message.value === 'string') {
				this.emitPush(message.value);
				continue;
			}
			if (typeof message.id !== 'number') {
				continue;
			}
			const entry = this.pending.get(message.id);
			if (!entry) {
				continue;
			}
			this.pending.delete(message.id);
			clearTimeout(entry.timer);
			if (message.ok) {
				entry.resolve(message.value);
			} else {
				entry.reject(new Error(message.error ?? 'CDP 桥返回失败'));
			}
		}
	}

	private request(op: string, payload: Record<string, unknown>): Promise<unknown> {
		const child = this.child;
		if (!child?.stdin) {
			return Promise.reject(new Error('CDP 桥未运行'));
		}
		const id = ++this.seq;
		const body = JSON.stringify({
			id,
			op,
			port: this.options.port,
			profileDir: this.options.profileDir,
			startUrl: this.options.startUrl,
			mode: this.mode,
			...payload,
		});
		return new Promise<unknown>((resolve, reject) => {
			const budget = op === 'launch' ? LAUNCH_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`CDP 请求超时：${op}`));
			}, budget);
			this.pending.set(id, { resolve, reject, timer });
			child.stdin!.write(body + '\n');
		});
	}
}
