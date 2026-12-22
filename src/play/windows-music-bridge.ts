import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { powershellPath, toWindowsPath } from './bridge';

interface Pending {
	resolve(value: unknown): void;
	reject(error: Error): void;
	timer: ReturnType<typeof setTimeout>;
}

/**
 * Persistent NDJSON client for `bridge/windows-music-bridge.ps1`.
 * Windows PowerShell 5.1 is required because PowerShell 7 has no WinRT
 * projection for `Windows.Media.Control` (SMTC).
 */
export class WindowsMusicBridge {
	private child: ChildProcess | undefined;
	private ready: Promise<void> | undefined;
	private buffer = '';
	private seq = 0;
	private readonly pending = new Map<number, Pending>();
	private readonly eventHandlers = new Set<(event: string, value: unknown) => void>();
	private stderrTail: string[] = [];
	private disposed = false;
	private consecutiveTimeouts = 0;

	constructor(private readonly scriptPath: string) {}

	/** Subscribe to async push events emitted by the bridge (for example `state`). */
	onEvent(handler: (event: string, value: unknown) => void): () => void {
		this.eventHandlers.add(handler);
		return () => this.eventHandlers.delete(handler);
	}

	/** Start the bridge process eagerly (idempotent). */
	ensureStarted(): Promise<void> {
		return this.start();
	}

	private describeStderr(): string {
		return this.stderrTail.length ? `：${this.stderrTail.join(' | ')}` : '';
	}

	private start(): Promise<void> {
		if (this.disposed) {
			return Promise.reject(new Error('WindowsMusicBridge is disposed'));
		}
		if (this.ready) {
			return this.ready;
		}
		this.ready = new Promise<void>((resolve, reject) => {
			if (!fs.existsSync(this.scriptPath)) {
				reject(new Error(`缺少 Windows 客户端桥接脚本：${this.scriptPath}`));
				return;
			}
			const script = process.platform === 'win32' ? path.resolve(this.scriptPath) : toWindowsPath(path.resolve(this.scriptPath));
			const child = spawn(
				powershellPath(),
				['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script],
				{ stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
			);
			this.child = child;

			let settled = false;
			const startupTimer = setTimeout(() => {
				if (!settled) {
					settled = true;
					reject(new Error(`Windows 客户端桥启动超时${this.describeStderr()}`));
				}
			}, 20_000);

			child.once('spawn', () => {
				if (!settled) {
					settled = true;
					clearTimeout(startupTimer);
					resolve();
				}
			});

			child.stdout?.on('data', (chunk: Buffer) => {
				if (this.child !== child) {
					return;
				}
				this.buffer += chunk.toString('utf8');
				let nl: number;
				while ((nl = this.buffer.indexOf('\n')) >= 0) {
					const line = this.buffer.slice(0, nl).trim();
					this.buffer = this.buffer.slice(nl + 1);
					if (!line) {
						continue;
					}
					let msg: { id?: number; ok?: boolean; value?: unknown; error?: string; event?: string };
					try {
						msg = JSON.parse(line);
					} catch {
						continue;
					}
					if (typeof msg.event === 'string' && typeof msg.id !== 'number') {
						for (const handler of [...this.eventHandlers]) {
							try {
								handler(msg.event, msg.value);
							} catch {
								// isolate listener failures from the bridge read loop
							}
						}
						continue;
					}
					if (typeof msg.id !== 'number') {
						continue;
					}
					const entry = this.pending.get(msg.id);
					if (!entry) {
						continue;
					}
					this.pending.delete(msg.id);
					clearTimeout(entry.timer);
					this.consecutiveTimeouts = 0;
					if (msg.ok) {
						entry.resolve(msg.value);
					} else {
						entry.reject(new Error(msg.error || 'Windows 客户端桥接调用失败'));
					}
				}
			});
			child.stderr?.on('data', (chunk: Buffer) => {
				if (this.child !== child) {
					return;
				}
				const text = chunk.toString('utf8').trim();
				if (text) {
					this.stderrTail.push(text);
					this.stderrTail = this.stderrTail.slice(-6);
				}
			});
			const onDown = (reason: string) => {
				if (!settled) {
					settled = true;
					clearTimeout(startupTimer);
					reject(new Error(reason));
				}
				if (this.child !== child) {
					return;
				}
				for (const [, entry] of this.pending) {
					clearTimeout(entry.timer);
					entry.reject(new Error(reason));
				}
				this.pending.clear();
				this.consecutiveTimeouts = 0;
				this.child = undefined;
				this.ready = undefined;
			};
			child.on('error', (err) => onDown(err.message));
			child.on('exit', (code) => onDown(`Windows 客户端桥已退出（code ${code}）${this.describeStderr()}`));
			child.stdin?.on('error', () => undefined);
		});
		return this.ready;
	}

	private teardownChild(reason: string): void {
		const child = this.child;
		this.child = undefined;
		this.ready = undefined;
		this.buffer = '';
		this.consecutiveTimeouts = 0;
		if (!child) {
			return;
		}
		for (const [, entry] of this.pending) {
			clearTimeout(entry.timer);
			entry.reject(new Error(reason));
		}
		this.pending.clear();
		try {
			child.kill();
		} catch {
			// ignore
		}
	}

	async call<T>(op: string, params: Record<string, unknown> = {}, timeoutMs = 12_000): Promise<T> {
		await this.start();
		const child = this.child;
		if (!child?.stdin) {
			throw new Error('Windows 客户端桥 stdin 不可用');
		}
		const id = ++this.seq;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				const error = new Error(`Windows 客户端桥超时：${op}`);
				this.consecutiveTimeouts += 1;
				const longOp = op === 'playTrack' || timeoutMs >= 20_000;
				console.warn(
					`[windows-music-bridge] ${error.message} (consecutive=${this.consecutiveTimeouts})`,
				);
				if (longOp || this.consecutiveTimeouts >= 2) {
					this.teardownChild(error.message);
				}
				reject(error);
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (value) => resolve(value as T),
				reject,
				timer,
			});
			try {
				child.stdin!.write(JSON.stringify({ id, op, ...params }) + '\n');
			} catch (err) {
				this.pending.delete(id);
				clearTimeout(timer);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	dispose(): void {
		this.disposed = true;
		this.eventHandlers.clear();
		for (const [, entry] of this.pending) {
			clearTimeout(entry.timer);
			entry.reject(new Error('WindowsMusicBridge disposed'));
		}
		this.pending.clear();
		const child = this.child;
		this.child = undefined;
		this.ready = undefined;
		if (child) {
			try {
				child.stdin?.write(JSON.stringify({ id: ++this.seq, op: 'quit' }) + '\n');
			} catch {
				// ignore
			}
			const timer = setTimeout(() => {
				try {
					child.kill();
				} catch {
					// ignore
				}
			}, 800);
			child.once('exit', () => clearTimeout(timer));
		}
	}
}
