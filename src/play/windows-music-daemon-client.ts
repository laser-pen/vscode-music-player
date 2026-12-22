import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { readJsonFile } from '../shared-paths';
import {
	computeDaemonVersion,
	daemonDiscoveryPath,
	daemonLockPath,
	isPidAlive,
	type DaemonDiscoveryRecord,
	type DaemonOp,
	type DaemonRequest,
} from './windows-music-daemon-protocol';

export interface WindowsMusicDaemonClientOptions {
	daemonScriptPath: string;
	bridgeScriptPath: string;
	sharedCacheDir: string;
	storefront: string;
	version?: string;
	nodeExecPath?: string;
	connectTimeoutMs?: number;
}

interface PendingCall {
	resolve(value: unknown): void;
	reject(error: Error): void;
	timer: ReturnType<typeof setTimeout>;
}

interface AuthWaiter {
	socket: net.Socket;
	settled: boolean;
	timer: ReturnType<typeof setTimeout>;
	resolve(): void;
	reject(error: Error): void;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export class WindowsMusicDaemonClient {
	readonly expectedVersion: string;
	readonly discoveryPath: string;

	private readonly options: WindowsMusicDaemonClientOptions;
	private readonly connectTimeoutMs: number;
	private socket: net.Socket | undefined;
	private authed = false;
	private readonly buffers = new WeakMap<net.Socket, string>();
	private readonly pending = new Map<number, PendingCall>();
	private readonly eventHandlers = new Set<(event: string, value: unknown) => void>();
	private nextId = 1;
	private connectPromise: Promise<void> | undefined;
	private authWaiter: AuthWaiter | undefined;
	private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	private reconnectDelayMs = 250;
	private disposed = false;

	constructor(options: WindowsMusicDaemonClientOptions) {
		this.options = options;
		const daemonDir = path.dirname(options.daemonScriptPath);
		this.expectedVersion =
			options.version ??
			computeDaemonVersion([
				options.daemonScriptPath,
				path.join(daemonDir, 'windows-music-daemon-core.js'),
				path.join(daemonDir, 'windows-music-daemon-protocol.js'),
				options.bridgeScriptPath,
			]);
		this.discoveryPath = daemonDiscoveryPath(options.sharedCacheDir);
		this.connectTimeoutMs =
			typeof options.connectTimeoutMs === 'number' && options.connectTimeoutMs > 0
				? options.connectTimeoutMs
				: 1500;
	}

	get isConnected(): boolean {
		return !!this.socket && this.authed && !this.socket.destroyed;
	}

	get version(): string {
		return this.expectedVersion;
	}

	get connected(): boolean {
		return this.isConnected;
	}

	get connectedVersion(): string | undefined {
		return this.record?.version;
	}

	private record: DaemonDiscoveryRecord | undefined;

	onEvent(handler: (event: string, value: unknown) => void): () => void {
		this.eventHandlers.add(handler);
		return () => this.eventHandlers.delete(handler);
	}

	private dispatchEvent(event: string, value: unknown): void {
		for (const handler of [...this.eventHandlers]) {
			try {
				handler(event, value);
			} catch {
				// isolate listener errors
			}
		}
	}

	ensureConnected(): Promise<void> {
		if (this.disposed) {
			return Promise.reject(new Error('WindowsMusicDaemonClient is disposed'));
		}
		if (this.isConnected) {
			return Promise.resolve();
		}
		if (this.connectPromise) {
			return this.connectPromise;
		}
		const task = this.doEnsureConnected();
		this.connectPromise = task;
		const clear = () => {
			if (this.connectPromise === task) {
				this.connectPromise = undefined;
			}
		};
		task.then(clear, clear);
		return task;
	}

	private async doEnsureConnected(): Promise<void> {
		let oldPid: number | undefined;
		let rec = readJsonFile<DaemonDiscoveryRecord>(this.discoveryPath);
		if (rec && isPidAlive(rec.pid)) {
			oldPid = rec.pid;
			if (rec.version === this.expectedVersion) {
				try {
					await this.openConnection(rec, this.connectTimeoutMs);
					return;
				} catch {
					// stale record/socket; try replacing below
				}
			} else {
				await this.shutdownOldDaemon(rec);
				await this.waitForPidExit(rec.pid, 2000);
			}
		}

		rec = readJsonFile<DaemonDiscoveryRecord>(this.discoveryPath);
		if (rec && isPidAlive(rec.pid) && rec.version === this.expectedVersion) {
			oldPid = rec.pid;
			try {
				await this.openConnection(rec, this.connectTimeoutMs);
				return;
			} catch {
				// keep going to spawn a fresh daemon
			}
		}

		const lockFd = await this.acquireLock(8000);
		try {
			rec = readJsonFile<DaemonDiscoveryRecord>(this.discoveryPath);
			if (rec && isPidAlive(rec.pid)) {
				oldPid = rec.pid;
				if (rec.version === this.expectedVersion) {
					try {
						await this.openConnection(rec, this.connectTimeoutMs);
						return;
					} catch {
						// fall through and spawn
					}
				}
			}
			const childState = this.spawnDaemon();
			await this.waitForDaemon(6000, oldPid, childState);
		} finally {
			this.releaseLock(lockFd);
		}
	}

	private attachSocketListeners(socket: net.Socket): void {
		this.buffers.set(socket, '');
		socket.on('data', (chunk: Buffer) => this.handleSocketData(socket, chunk));
		socket.on('error', (err) => {
			const waiter = this.authWaiter;
			if (waiter && waiter.socket === socket && !waiter.settled) {
				this.failAuthWaiter(waiter, err);
			}
			socket.destroy();
		});
		socket.on('close', () => this.handleSocketClose(socket));
	}

	private openConnection(rec: DaemonDiscoveryRecord, timeoutMs: number): Promise<void> {
		if (this.disposed) {
			return Promise.reject(new Error('WindowsMusicDaemonClient is disposed'));
		}
		const socket = net.createConnection({
			host: rec.host || '127.0.0.1',
			port: rec.port,
		});
		this.attachSocketListeners(socket);
		this.socket = socket;
		this.authed = false;
		return new Promise<void>((resolve, reject) => {
			const waiter: AuthWaiter = {
				socket,
				settled: false,
				timer: setTimeout(() => {
					if (waiter.settled) {
						return;
					}
					this.failAuthWaiter(waiter, new Error('Windows music daemon connect timeout'));
				}, timeoutMs),
				resolve: () => resolve(),
				reject: (err) => reject(err),
			};
			waiter.timer.unref?.();
			this.authWaiter = waiter;
			socket.once('connect', () => {
				try {
					socket.write(JSON.stringify({ auth: rec.token }) + '\n');
				} catch (err) {
					this.failAuthWaiter(
						waiter,
						err instanceof Error ? err : new Error(String(err)),
					);
				}
			});
		});
	}

	private failAuthWaiter(waiter: AuthWaiter, error: Error): void {
		if (waiter.settled) {
			return;
		}
		waiter.settled = true;
		clearTimeout(waiter.timer);
		if (this.authWaiter === waiter) {
			this.authWaiter = undefined;
		}
		if (this.socket === waiter.socket) {
			this.socket = undefined;
			this.authed = false;
		}
		try {
			waiter.socket.destroy();
		} catch {
			// ignore
		}
		waiter.reject(error);
	}

	private handleSocketData(socket: net.Socket, chunk: Buffer): void {
		let buffer = this.buffers.get(socket) ?? '';
		buffer += chunk.toString('utf8');
		let nl: number;
		while ((nl = buffer.indexOf('\n')) >= 0) {
			const line = buffer.slice(0, nl).trim();
			buffer = buffer.slice(nl + 1);
			if (!line) {
				continue;
			}
			let msg: {
				id?: unknown;
				ok?: unknown;
				value?: unknown;
				error?: unknown;
				event?: unknown;
			};
			try {
				msg = JSON.parse(line);
			} catch {
				continue;
			}
			if (!msg || typeof msg !== 'object') {
				continue;
			}
			if (typeof msg.event === 'string') {
				if (msg.event === 'hello') {
					const waiter = this.authWaiter;
					if (waiter && waiter.socket === socket && !waiter.settled) {
						waiter.settled = true;
						clearTimeout(waiter.timer);
						if (this.authWaiter === waiter) {
							this.authWaiter = undefined;
						}
						this.socket = socket;
						this.authed = true;
						this.record = readJsonFile<DaemonDiscoveryRecord>(this.discoveryPath) ?? this.record;
						this.reconnectDelayMs = 250;
						this.clearReconnectTimer();
						this.dispatchEvent('hello', msg.value);
						waiter.resolve();
						continue;
					}
				}
				if (this.authWaiter && this.authWaiter.socket === socket) {
					continue;
				}
				this.dispatchEvent(msg.event, msg.value);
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
				} else {
					entry.reject(
						new Error(typeof msg.error === 'string' ? msg.error : 'daemon request failed'),
					);
				}
			}
		}
		this.buffers.set(socket, buffer);
	}

	private handleSocketClose(socket: net.Socket): void {
		this.buffers.delete(socket);
		const waiter = this.authWaiter;
		if (waiter && waiter.socket === socket && !waiter.settled) {
			waiter.settled = true;
			clearTimeout(waiter.timer);
			if (this.authWaiter === waiter) {
				this.authWaiter = undefined;
			}
			waiter.reject(new Error('Windows music daemon closed before authentication'));
		}
		if (this.socket === socket) {
			const wasAuthed = this.authed;
			this.socket = undefined;
			this.authed = false;
			this.rejectAllPending(new Error('Windows music daemon connection closed'));
			if (wasAuthed && !this.disposed) {
				this.scheduleReconnect();
			}
		}
	}

	private rejectAllPending(error: Error): void {
		for (const [, entry] of this.pending) {
			clearTimeout(entry.timer);
			entry.reject(error);
		}
		this.pending.clear();
	}

	private clearReconnectTimer(): void {
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = undefined;
		}
	}

	private scheduleReconnect(): void {
		if (this.disposed || this.reconnectTimer) {
			return;
		}
		const delay = this.reconnectDelayMs;
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = undefined;
			if (this.disposed) {
				return;
			}
			void this.ensureConnected().then(
				() => {
					this.reconnectDelayMs = 250;
				},
				() => {
					this.reconnectDelayMs = Math.min(3000, this.reconnectDelayMs * 2);
					this.scheduleReconnect();
				},
			);
		}, delay);
		this.reconnectTimer.unref?.();
	}

	async call<T>(
		op: DaemonOp | string,
		params: Record<string, unknown> = {},
		timeoutMs = 12_000,
	): Promise<T> {
		if (this.disposed) {
			throw new Error('WindowsMusicDaemonClient is disposed');
		}
		await this.ensureConnected();
		const socket = this.socket;
		if (!socket || socket.destroyed) {
			throw new Error('Windows music daemon socket unavailable');
		}
		const id = this.nextId++;
		return await new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`Windows music daemon request timeout: ${op}`));
			}, timeoutMs);
			if (typeof timer.unref === 'function') {
				timer.unref();
			}
			this.pending.set(id, {
				resolve: (value) => resolve(value as T),
				reject,
				timer,
			});
			try {
				const request: DaemonRequest = { ...params, id, op: op as DaemonOp };
				socket.write(JSON.stringify(request) + '\n');
			} catch (err) {
				this.pending.delete(id);
				clearTimeout(timer);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	private async shutdownOldDaemon(rec: DaemonDiscoveryRecord): Promise<void> {
		await new Promise<void>((resolve) => {
			let finished = false;
			let buffer = '';
			const socket = net.createConnection({
				host: rec.host || '127.0.0.1',
				port: rec.port,
			});
			const finish = () => {
				if (finished) {
					return;
				}
				finished = true;
				clearTimeout(timer);
				socket.removeAllListeners();
				try {
					socket.destroy();
				} catch {
					// ignore
				}
				resolve();
			};
			const timer = setTimeout(finish, 2000);
			timer.unref?.();
			socket.once('connect', () => {
				try {
					socket.write(JSON.stringify({ auth: rec.token }) + '\n');
					socket.write(JSON.stringify({ id: 1, op: 'shutdown' }) + '\n');
				} catch {
					finish();
				}
			});
			socket.on('data', (chunk: Buffer) => {
				buffer += chunk.toString('utf8');
				let nl: number;
				while ((nl = buffer.indexOf('\n')) >= 0) {
					const line = buffer.slice(0, nl).trim();
					buffer = buffer.slice(nl + 1);
					if (!line) {
						continue;
					}
					try {
						const msg = JSON.parse(line) as { id?: unknown };
						if (msg && msg.id === 1) {
							finish();
							return;
						}
					} catch {
						// ignore malformed line
					}
				}
			});
			socket.on('error', finish);
			socket.on('close', finish);
		});
	}

	private async waitForPidExit(pid: number, timeoutMs: number): Promise<void> {
		const start = Date.now();
		while (Date.now() - start < timeoutMs && isPidAlive(pid)) {
			await sleep(50);
		}
	}

	private async acquireLock(timeoutMs: number): Promise<number> {
		const lockPath = daemonLockPath(this.options.sharedCacheDir);
		try {
			fs.mkdirSync(this.options.sharedCacheDir, { recursive: true });
		} catch {
			// let openSync surface the real failure
		}
		const start = Date.now();
		while (true) {
			try {
				const fd = fs.openSync(lockPath, 'wx');
				try {
					fs.writeSync(fd, `${process.pid} ${Date.now()}`);
				} catch {
					// metadata is informative only
				}
				return fd;
			} catch (err) {
				const code = (err as NodeJS.ErrnoException | undefined)?.code;
				if (code !== 'EEXIST') {
					throw err;
				}
				try {
					const stat = fs.statSync(lockPath);
					if (Date.now() - stat.mtimeMs > 10_000) {
						try {
							fs.unlinkSync(lockPath);
						} catch {
							// another window may have released it
						}
						continue;
					}
				} catch {
					continue;
				}
				if (Date.now() - start > timeoutMs) {
					throw new Error('Timed out waiting for Windows music daemon lock');
				}
				await sleep(50);
			}
		}
	}

	private releaseLock(fd: number): void {
		try {
			fs.closeSync(fd);
		} catch {
			// ignore
		}
		try {
			fs.unlinkSync(daemonLockPath(this.options.sharedCacheDir));
		} catch {
			// ignore
		}
	}

	private spawnDaemon(): { getError(): Error | undefined; hasExited(): boolean } {
		const node = this.options.nodeExecPath ?? process.execPath;
		const args = [
			this.options.daemonScriptPath,
			'--bridge',
			this.options.bridgeScriptPath,
			'--cache-dir',
			this.options.sharedCacheDir,
			'--storefront',
			this.options.storefront,
			'--version',
			this.expectedVersion,
		];
		let spawnError: Error | undefined;
		let exited = false;
		const child = spawn(node, args, {
			detached: true,
			stdio: 'ignore',
			windowsHide: true,
			env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
		});
		child.on('error', (err) => {
			spawnError = err;
		});
		child.on('exit', () => {
			exited = true;
		});
		child.unref();
		return {
			getError: () => spawnError,
			hasExited: () => exited,
		};
	}

	private async waitForDaemon(
		timeoutMs: number,
		oldPid: number | undefined,
		childState: { getError(): Error | undefined; hasExited(): boolean },
	): Promise<void> {
		const start = Date.now();
		while (Date.now() - start < timeoutMs) {
			if (this.disposed) {
				throw new Error('WindowsMusicDaemonClient is disposed');
			}
			const spawnError = childState.getError();
			if (spawnError) {
				throw spawnError;
			}
			if (childState.hasExited()) {
				// It may have already written a live discovery record before exiting;
				// check once below rather than failing prematurely.
				const probe = readJsonFile<DaemonDiscoveryRecord>(this.discoveryPath);
				if (!probe || !isPidAlive(probe.pid)) {
					throw new Error('Windows music daemon exited before becoming ready');
				}
			}
			const rec = readJsonFile<DaemonDiscoveryRecord>(this.discoveryPath);
			if (
				rec &&
				rec.pid !== oldPid &&
				rec.version === this.expectedVersion &&
				isPidAlive(rec.pid)
			) {
				try {
					await this.openConnection(rec, Math.min(this.connectTimeoutMs, 1000));
					this.record = rec;
					return;
				} catch {
					// daemon still initialising; keep polling
				}
			}
			await sleep(50);
		}
		throw new Error('Timed out waiting for Windows music daemon to start');
	}

	dispose(): void {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		this.clearReconnectTimer();
		const waiter = this.authWaiter;
		if (waiter && !waiter.settled) {
			waiter.settled = true;
			clearTimeout(waiter.timer);
			this.authWaiter = undefined;
			waiter.reject(new Error('WindowsMusicDaemonClient disposed'));
		}
		const socket = this.socket;
		this.socket = undefined;
		this.authed = false;
		this.rejectAllPending(new Error('WindowsMusicDaemonClient disposed'));
		if (socket) {
			this.buffers.delete(socket);
			try {
				socket.destroy();
			} catch {
				// ignore
			}
		}
		this.eventHandlers.clear();
	}
}
