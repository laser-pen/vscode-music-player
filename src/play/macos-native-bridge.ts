import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import { MacAutomationPermissionError } from './macos-jxa';

interface Pending {
	resolve(value: unknown): void;
	reject(error: Error): void;
	timer: ReturnType<typeof setTimeout>;
}

/**
 * Persistent NDJSON client for the compiled Swift `bridge/bin/macos-music-helper`
 * Mach-O daemon. Handles precompiled AppleScript playback commands, UserDefaults,
 * CoreAudio sample rate, SQLite3 artwork reads, and `com.apple.Music.playerInfo`
 * DistributedNotificationCenter push events over a single zero-spawn process.
 */
export class MacNativeBridge {
	private child: ChildProcess | undefined;
	private ready: Promise<void> | undefined;
	private buf = '';
	private seq = 0;
	private readonly pending = new Map<number, Pending>();
	private readonly infoListeners = new Set<(info: Record<string, unknown>) => void>();
	private disposed = false;

	constructor(private readonly binaryPath: string) {}

	get isAvailable(): boolean {
		return process.platform === 'darwin' && fs.existsSync(this.binaryPath);
	}

	onPlayerInfo(listener: (info: Record<string, unknown>) => void): () => void {
		this.infoListeners.add(listener);
		return () => this.infoListeners.delete(listener);
	}

	private start(): Promise<void> {
		if (this.disposed) {
			return Promise.reject(new Error('MacNativeBridge is disposed'));
		}
		if (this.ready) {
			return this.ready;
		}
		this.ready = new Promise<void>((resolve, reject) => {
			if (!this.isAvailable) {
				reject(new Error(`helper binary missing: ${this.binaryPath}`));
				return;
			}
			const child = spawn(this.binaryPath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
			this.child = child;
			let settled = false;

			const timer = setTimeout(() => {
				if (!settled) {
					settled = true;
					reject(new Error('macOS native helper startup timeout'));
				}
			}, 8_000);

			child.stdout?.on('data', (chunk: Buffer) => {
				this.buf += chunk.toString('utf8');
				let nl: number;
				while ((nl = this.buf.indexOf('\n')) >= 0) {
					const line = this.buf.slice(0, nl).trim();
					this.buf = this.buf.slice(nl + 1);
					if (!line) {
						continue;
					}
					let msg: {
						event?: string;
						info?: Record<string, unknown>;
						id?: number;
						ok?: boolean;
						value?: unknown;
						error?: string;
						code?: number;
					};
					try {
						msg = JSON.parse(line);
					} catch {
						continue;
					}
					if (msg.event === 'ready') {
						if (!settled) {
							settled = true;
							clearTimeout(timer);
							resolve();
						}
						continue;
					}
					if (msg.event === 'playerInfo' && msg.info) {
						for (const fn of this.infoListeners) {
							try {
								fn(msg.info);
							} catch {
								// ignore listener errors
							}
						}
						continue;
					}
					if (typeof msg.id === 'number') {
						const entry = this.pending.get(msg.id);
						if (!entry) {
							continue;
						}
						this.pending.delete(msg.id);
						clearTimeout(entry.timer);
						if (msg.ok) {
							entry.resolve(msg.value);
						} else if (msg.code === -1743 || /Not authorized to send Apple events/i.test(msg.error ?? '')) {
							entry.reject(new MacAutomationPermissionError(msg.error));
						} else {
							entry.reject(new Error(msg.error || 'macOS native helper failed'));
						}
					}
				}
			});

			const onDown = (reason: string) => {
				clearTimeout(timer);
				if (!settled) {
					settled = true;
					reject(new Error(reason));
				}
				for (const [, p] of this.pending) {
					clearTimeout(p.timer);
					p.reject(new Error(reason));
				}
				this.pending.clear();
				if (this.child === child) {
					this.child = undefined;
					this.ready = undefined;
				}
			};

			child.on('error', (err) => onDown(err.message));
			child.on('exit', (code) => onDown(`macOS native helper exited (${code})`));
			child.stdin?.on('error', () => undefined);
		});
		return this.ready;
	}

	async ensureStarted(): Promise<void> {
		await this.start();
	}

	async call<T>(op: string, params: Record<string, unknown> = {}, timeoutMs = 12_000): Promise<T> {
		await this.start();
		const child = this.child;
		if (!child?.stdin) {
			throw new Error('macOS native helper stdin closed');
		}
		const id = ++this.seq;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`macOS native helper timeout: ${op}`));
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (v) => resolve(v as T),
				reject,
				timer,
			});
			child.stdin!.write(JSON.stringify({ id, op, ...params }) + '\n');
		});
	}

	dispose(): void {
		this.disposed = true;
		this.infoListeners.clear();
		for (const [, p] of this.pending) {
			clearTimeout(p.timer);
			p.reject(new Error('MacNativeBridge disposed'));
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
			const t = setTimeout(() => {
				try {
					child.kill();
				} catch {
					// ignore
				}
			}, 1000);
			child.once('exit', () => clearTimeout(t));
		}
	}
}
