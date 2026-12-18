import * as crypto from 'node:crypto';
import * as net from 'node:net';

export interface WebSocketLike {
	readonly readyState: number;
	send(data: string): void;
	close(): void;
	addEventListener(type: 'open' | 'error' | 'close', listener: () => void): void;
	addEventListener(type: 'message', listener: (event: { data?: unknown }) => void): void;
	addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}

type NativeWebSocketCtor = new (url: string) => WebSocketLike;

function nativeWebSocketCtor(): NativeWebSocketCtor | undefined {
	const ctor = (globalThis as unknown as { WebSocket?: NativeWebSocketCtor }).WebSocket;
	return typeof ctor === 'function' ? ctor : undefined;
}

/**
 * Minimal zero-dependency RFC 6455 WebSocket client over `node:net` for local
 * `ws://127.0.0.1` CDP endpoints. Used only as a fallback when running inside
 * an older VS Code Electron host that lacks `globalThis.WebSocket`.
 */
class MiniLoopbackWebSocket implements WebSocketLike {
	readyState = 0; // CONNECTING
	private socket: net.Socket;
	private handshakeDone = false;
	private buffer: Buffer = Buffer.alloc(0);
	private fragOpcode = 0;
	private fragChunks: Buffer[] = [];
	private readonly listeners = new Map<string, Set<(event: { data?: unknown }) => void>>();

	constructor(urlStr: string) {
		const url = new URL(urlStr);
		const host = url.hostname || '127.0.0.1';
		const port = Number(url.port) || 80;
		const reqPath = `${url.pathname || '/'}${url.search || ''}`;
		const key = crypto.randomBytes(16).toString('base64');

		this.socket = net.createConnection({ host, port }, () => {
			const headers = [
				`GET ${reqPath} HTTP/1.1`,
				`Host: ${host}:${port}`,
				'Upgrade: websocket',
				'Connection: Upgrade',
				`Sec-WebSocket-Key: ${key}`,
				'Sec-WebSocket-Version: 13',
				'',
				'',
			].join('\r\n');
			this.socket.write(headers);
		});

		this.socket.on('data', (chunk: Buffer) => this.onData(chunk));
		this.socket.on('error', () => {
			if (this.readyState !== 3) {
				this.readyState = 3;
				this.emit('error', {});
			}
		});
		this.socket.on('close', () => {
			if (this.readyState !== 3) {
				this.readyState = 3;
			}
			this.emit('close', {});
		});
	}

	addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
		let set = this.listeners.get(type);
		if (!set) {
			set = new Set();
			this.listeners.set(type, set);
		}
		set.add(listener);
	}

	private emit(type: string, event: { data?: unknown }): void {
		const set = this.listeners.get(type);
		if (!set) {
			return;
		}
		for (const fn of set) {
			try {
				fn(event);
			} catch {
				// ignore listener errors
			}
		}
	}

	send(data: string): void {
		if (this.readyState !== 1) {
			return;
		}
		this.writeFrame(0x1, Buffer.from(data, 'utf8'));
	}

	close(): void {
		if (this.readyState === 3) {
			return;
		}
		if (this.readyState === 1) {
			try {
				this.writeFrame(0x8, Buffer.alloc(0));
			} catch {
				// ignore
			}
		}
		this.readyState = 3;
		try {
			this.socket.destroy();
		} catch {
			// ignore
		}
	}

	private writeFrame(opcode: number, payload: Buffer): void {
		const len = payload.length;
		let headerLen = 2;
		if (len >= 126 && len < 65536) {
			headerLen = 4;
		} else if (len >= 65536) {
			headerLen = 10;
		}
		const mask = crypto.randomBytes(4);
		const frame = Buffer.allocUnsafe(headerLen + 4 + len);
		frame[0] = 0x80 | (opcode & 0x0f);
		if (len < 126) {
			frame[1] = 0x80 | len;
		} else if (len < 65536) {
			frame[1] = 0x80 | 126;
			frame.writeUInt16BE(len, 2);
		} else {
			frame[1] = 0x80 | 127;
			frame.writeUInt32BE(Math.floor(len / 0x100000000), 2);
			frame.writeUInt32BE(len >>> 0, 6);
		}
		mask.copy(frame, headerLen);
		const offset = headerLen + 4;
		for (let i = 0; i < len; i++) {
			frame[offset + i] = payload[i] ^ mask[i & 3];
		}
		this.socket.write(frame);
	}

	private onData(chunk: Buffer): void {
		this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;

		if (!this.handshakeDone) {
			const endIdx = this.buffer.indexOf('\r\n\r\n');
			if (endIdx < 0) {
				return;
			}
			const headerText = this.buffer.subarray(0, endIdx).toString('utf8');
			this.buffer = this.buffer.subarray(endIdx + 4);
			if (!headerText.startsWith('HTTP/1.1 101')) {
				this.readyState = 3;
				this.emit('error', {});
				this.socket.destroy();
				return;
			}
			this.handshakeDone = true;
			this.readyState = 1;
			this.emit('open', {});
		}

		while (this.buffer.length >= 2) {
			const b0 = this.buffer[0];
			const b1 = this.buffer[1];
			const fin = (b0 & 0x80) !== 0;
			const opcode = b0 & 0x0f;
			const masked = (b1 & 0x80) !== 0;
			let payloadLen = b1 & 0x7f;
			let pos = 2;

			if (payloadLen === 126) {
				if (this.buffer.length < 4) {
					return;
				}
				payloadLen = this.buffer.readUInt16BE(2);
				pos = 4;
			} else if (payloadLen === 127) {
				if (this.buffer.length < 10) {
					return;
				}
				const hi = this.buffer.readUInt32BE(2);
				const lo = this.buffer.readUInt32BE(6);
				payloadLen = hi * 0x100000000 + lo;
				pos = 10;
			}

			const maskOffset = pos;
			if (masked) {
				pos += 4;
			}
			if (this.buffer.length < pos + payloadLen) {
				return;
			}

			const payload = Buffer.from(this.buffer.subarray(pos, pos + payloadLen));
			if (masked) {
				for (let i = 0; i < payload.length; i++) {
					payload[i] ^= this.buffer[maskOffset + (i & 3)];
				}
			}
			this.buffer = this.buffer.subarray(pos + payloadLen);

			if (opcode === 0x8) {
				this.close();
				return;
			}
			if (opcode === 0x9) {
				this.writeFrame(0xa, payload); // pong
				continue;
			}
			if (opcode === 0xa) {
				continue;
			}

			const effectiveOp = opcode === 0x0 ? this.fragOpcode : opcode;
			if (!fin) {
				if (opcode !== 0x0) {
					this.fragOpcode = opcode;
					this.fragChunks = [payload];
				} else {
					this.fragChunks.push(payload);
				}
				continue;
			}

			const fullPayload =
				opcode === 0x0 && this.fragChunks.length
					? Buffer.concat([...this.fragChunks, payload])
					: payload;
			if (opcode === 0x0) {
				this.fragChunks = [];
				this.fragOpcode = 0;
			}

			if (effectiveOp === 0x1) {
				this.emit('message', { data: fullPayload.toString('utf8') });
			}
		}
	}
}

export function createCdpWebSocket(url: string): WebSocketLike {
	const Native = nativeWebSocketCtor();
	return Native ? new Native(url) : new MiniLoopbackWebSocket(url);
}
