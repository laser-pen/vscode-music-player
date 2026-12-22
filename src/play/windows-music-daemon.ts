import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { readJsonFile, writeJsonFileAtomic } from '../shared-paths';
import { WindowsMusicBridge } from './windows-music-bridge';
import {
	WindowsMusicDaemonCore,
	type DaemonBridgeLike,
} from './windows-music-daemon-core';
import {
	daemonDiscoveryPath,
	type DaemonDiscoveryRecord,
	type DaemonEvent,
	type DaemonReply,
} from './windows-music-daemon-protocol';

export interface WindowsMusicDaemonServerOptions {
	bridgeScriptPath?: string;
	bridgePath?: string;
	sharedCacheDir?: string;
	cacheDir?: string;
	storefront?: string;
	version?: string;
	graceMs?: number;
	idleMs?: number;
	idleExitMs?: number;
	bridge?: DaemonBridgeLike;
	core?: WindowsMusicDaemonCore;
	queueFilePath?: string;
	isolateDelayMs?: number;
	preNavLeadMs?: number;
	pollIntervalMs?: number;
	onExit?: (code: number) => void;
	onShutdown?: () => void;
}

interface ClientMessage {
	id?: unknown;
	op?: unknown;
	auth?: unknown;
	[key: string]: unknown;
}

export class WindowsMusicDaemonServer {
	private readonly options: WindowsMusicDaemonServerOptions;
	private readonly cacheDir: string;
	private readonly discoveryFile: string;
	private readonly graceMs: number;
	private bridge: DaemonBridgeLike | undefined;
	private core: WindowsMusicDaemonCore | undefined;
	private server: net.Server | undefined;
	private record: DaemonDiscoveryRecord | undefined;
	private token = '';
	private readonly sockets = new Set<net.Socket>();
	private readonly authedSockets = new Set<net.Socket>();
	private idleTimer: ReturnType<typeof setTimeout> | undefined;
	private unsubState: (() => void) | undefined;
	private unsubQueue: (() => void) | undefined;
	private shutdownPromise: Promise<void> | undefined;
	private closing = false;
	private started = false;

	constructor(
		optionsOrCore: WindowsMusicDaemonServerOptions | WindowsMusicDaemonCore,
		maybeOptions?: Partial<WindowsMusicDaemonServerOptions>,
	) {
		const options: WindowsMusicDaemonServerOptions =
			optionsOrCore && typeof (optionsOrCore as WindowsMusicDaemonCore).handleOp === 'function'
				? { ...(maybeOptions ?? {}), core: optionsOrCore as WindowsMusicDaemonCore }
				: (optionsOrCore as WindowsMusicDaemonServerOptions);
		this.options = options;
		const cacheDir = options.sharedCacheDir ?? options.cacheDir ?? path.join(process.cwd(), 'cache');
		this.cacheDir = cacheDir;
		this.discoveryFile = daemonDiscoveryPath(cacheDir);
		const grace = options.graceMs ?? options.idleMs ?? options.idleExitMs ?? 60_000;
		this.graceMs = Number.isFinite(grace) && grace >= 0 ? grace : 60_000;
	}

	get discoveryPath(): string {
		return this.discoveryFile;
	}

	get port(): number | undefined {
		return this.record?.port;
	}

	get address(): { host: string; port: number } | undefined {
		return this.record ? { host: this.record.host, port: this.record.port } : undefined;
	}

	get discoveryRecord(): DaemonDiscoveryRecord | undefined {
		return this.record;
	}

	get connectedClients(): number {
		return this.authedSockets.size;
	}

	get coreInstance(): WindowsMusicDaemonCore | undefined {
		return this.core;
	}

	async start(): Promise<DaemonDiscoveryRecord> {
		if (this.started && this.record) {
			return this.record;
		}
		const bridge =
			this.options.bridge ??
			new WindowsMusicBridge(
				this.options.bridgeScriptPath ?? this.options.bridgePath ?? '',
			);
		this.bridge = bridge;
		const core =
			this.options.core ??
			new WindowsMusicDaemonCore({
				storefront: this.options.storefront ?? 'jp',
				bridge,
				queueFilePath:
					this.options.queueFilePath ?? path.join(this.cacheDir, 'queue.json'),
				isolateDelayMs: this.options.isolateDelayMs,
				preNavLeadMs: this.options.preNavLeadMs,
				pollIntervalMs: this.options.pollIntervalMs,
			});
		this.core = core;
		this.token = crypto.randomBytes(24).toString('hex');

		this.server = net.createServer((socket) => this.handleSocket(socket));
		this.server.on('error', () => undefined);
		await new Promise<void>((resolve, reject) => {
			const server = this.server!;
			const onError = (err: Error) => {
				server.off('listening', onListening);
				reject(err);
			};
			const onListening = () => {
				server.off('error', onError);
				resolve();
			};
			server.once('error', onError);
			server.once('listening', onListening);
			server.listen(0, '127.0.0.1');
		});
		const address = this.server.address();
		const port = typeof address === 'object' && address ? address.port : 0;
		const record: DaemonDiscoveryRecord = {
			pid: process.pid,
			host: '127.0.0.1',
			port,
			token: this.token,
			version: this.options.version ?? 'dev',
			platform: process.platform,
			startedAt: Date.now(),
		};
		this.record = record;
		await writeJsonFileAtomic(this.discoveryFile, record);
		this.unsubState = core.onState((state, stateCode) => {
			this.broadcast({ event: 'state', value: { state, stateCode } });
		});
		this.unsubQueue = core.onQueue((queue) => {
			this.broadcast({ event: 'queue', value: queue });
		});
		this.started = true;
		void bridge.ensureStarted().catch(() => undefined);
		this.scheduleIdleExit();
		return record;
	}

	private handleSocket(socket: net.Socket): void {
		this.sockets.add(socket);
		let buffer = '';
		let authed = false;
		const authTimer = setTimeout(() => {
			if (!authed) {
				socket.destroy();
			}
		}, 3000);
		authTimer.unref?.();
		const cleanup = () => {
			clearTimeout(authTimer);
			this.sockets.delete(socket);
			if (authed) {
				this.authedSockets.delete(socket);
				if (this.authedSockets.size === 0) {
					this.scheduleIdleExit();
				}
			}
		};

		socket.on('data', (chunk: Buffer) => {
			if (this.closing) {
				return;
			}
			buffer += chunk.toString('utf8');
			let nl: number;
			while ((nl = buffer.indexOf('\n')) >= 0) {
				const line = buffer.slice(0, nl).trim();
				buffer = buffer.slice(nl + 1);
				if (!line) {
					continue;
				}
				let msg: ClientMessage;
				try {
					msg = JSON.parse(line) as ClientMessage;
				} catch {
					if (!authed) {
						socket.destroy();
						return;
					}
					continue;
				}
				if (!authed) {
					if (!msg || typeof msg.auth !== 'string' || msg.auth !== this.token) {
						socket.destroy();
						return;
					}
					authed = true;
					clearTimeout(authTimer);
					this.cancelIdleExit();
					this.authedSockets.add(socket);
					this.send(socket, {
						event: 'hello',
						value: this.core!.getHelloPayload(),
					});
					continue;
				}
				if (typeof msg.id !== 'number' || typeof msg.op !== 'string') {
					continue;
				}
				const id = msg.id;
				const op = msg.op;
				const params: Record<string, unknown> = {};
				for (const [key, value] of Object.entries(msg)) {
					if (key !== 'id' && key !== 'op') {
						params[key] = value;
					}
				}
				if (op === 'shutdown') {
					const reply = JSON.stringify({ id, ok: true, value: true }) + '\n';
					try {
						socket.write(reply, () => {
							void this.shutdown();
						});
					} catch {
						void this.shutdown();
					}
					return;
				}
				void this.core!.handleOp(op, params).then(
					(value) => {
						if (!socket.destroyed) {
							this.send(socket, { id, ok: true, value });
						}
					},
					(err) => {
						if (!socket.destroyed) {
							this.send(socket, {
								id,
								ok: false,
								error: err instanceof Error ? err.message : String(err),
							});
						}
					},
				);
			}
		});
		socket.on('error', () => {
			socket.destroy();
		});
		socket.on('close', cleanup);
	}

	private send(socket: net.Socket, message: DaemonEvent | DaemonReply): void {
		if (socket.destroyed || !socket.writable) {
			return;
		}
		try {
			socket.write(JSON.stringify(message) + '\n');
		} catch {
			// dropped socket
		}
	}

	private broadcast(event: DaemonEvent): void {
		if (this.closing) {
			return;
		}
		const line = JSON.stringify(event) + '\n';
		for (const socket of [...this.authedSockets]) {
			if (socket.destroyed || !socket.writable) {
				continue;
			}
			try {
				socket.write(line);
			} catch {
				// dropped socket
			}
		}
	}

	private cancelIdleExit(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		}
	}

	private scheduleIdleExit(): void {
		if (this.closing) {
			return;
		}
		this.cancelIdleExit();
		this.idleTimer = setTimeout(() => {
			this.idleTimer = undefined;
			if (!this.closing && this.authedSockets.size === 0) {
				void this.shutdown();
			}
		}, this.graceMs);
		this.idleTimer.unref?.();
	}

	shutdown(): Promise<void> {
		if (this.shutdownPromise) {
			return this.shutdownPromise;
		}
		this.shutdownPromise = this.performShutdown();
		return this.shutdownPromise;
	}

	close(): Promise<void> {
		return this.shutdown();
	}

	stop(): Promise<void> {
		return this.shutdown();
	}

	private async performShutdown(): Promise<void> {
		this.closing = true;
		this.cancelIdleExit();
		this.unsubState?.();
		this.unsubQueue?.();
		this.unsubState = undefined;
		this.unsubQueue = undefined;
		try {
			this.core?.dispose();
		} catch {
			// best effort
		}
		if (this.record) {
			const current = readJsonFile<DaemonDiscoveryRecord>(this.discoveryFile);
			if (current && current.pid === process.pid) {
				try {
					fs.unlinkSync(this.discoveryFile);
				} catch {
					// already gone
				}
			}
		}
		for (const socket of [...this.sockets]) {
			try {
				socket.destroy();
			} catch {
				// ignore
			}
		}
		this.sockets.clear();
		this.authedSockets.clear();
		const server = this.server;
		this.server = undefined;
		if (server) {
			await new Promise<void>((resolve) => {
				try {
					server.close(() => resolve());
				} catch {
					resolve();
				}
			});
		}
		try {
			this.options.onShutdown?.();
		} catch {
			// ignore
		}
		if (this.options.onExit) {
			try {
				this.options.onExit(0);
			} catch {
				// ignore
			}
		}
	}
}

function parseCliArgs(argv: string[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (!arg.startsWith('--')) {
			continue;
		}
		const eq = arg.indexOf('=');
		if (eq >= 0) {
			out[arg.slice(2, eq)] = arg.slice(eq + 1);
			continue;
		}
		const key = arg.slice(2);
		const next = argv[i + 1];
		if (next !== undefined && !next.startsWith('--')) {
			out[key] = next;
			i += 1;
		} else {
			out[key] = 'true';
		}
	}
	return out;
}

if (require.main === module) {
	const args = parseCliArgs(process.argv.slice(2));
	const bridgeScriptPath = args.bridge;
	const sharedCacheDir = args['cache-dir'];
	const storefront = args.storefront || 'jp';
	const version = args.version || 'dev';
	const idleRaw = args['idle-ms'];
	const graceMs = idleRaw !== undefined ? Number(idleRaw) : undefined;
	if (!bridgeScriptPath || !sharedCacheDir) {
		console.error('usage: windows-music-daemon --bridge <path> --cache-dir <dir> --storefront <sf> --version <ver> [--idle-ms <ms>]');
		process.exit(2);
	}
	const server = new WindowsMusicDaemonServer({
		bridgeScriptPath,
		sharedCacheDir,
		storefront,
		version,
		graceMs: Number.isFinite(graceMs) ? graceMs : undefined,
		onExit: (code) => process.exit(code),
	});
	server.start().catch((err) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exit(1);
	});
	const stop = () => {
		void server.shutdown();
	};
	process.on('SIGTERM', stop);
	process.on('SIGINT', stop);
}
