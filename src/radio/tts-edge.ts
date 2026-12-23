import * as crypto from 'node:crypto';
import * as net from 'node:net';
import * as tls from 'node:tls';
import type { Socket } from 'node:net';

export const EDGE_TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
export const EDGE_CHROMIUM_FULL_VERSION = '143.0.3650.75';
export const EDGE_CHROMIUM_MAJOR = '143';
export const EDGE_SEC_MS_GEC_VERSION = `2-${EDGE_CHROMIUM_FULL_VERSION}`;
export const EDGE_DEFAULT_VOICE = 'zh-CN-XiaoxiaoNeural';

const EDGE_BASE_URL = 'speech.platform.bing.com/consumer/speech/synthesize/readaloud';
const WIN_EPOCH = 11644473600;
const U32_MASK = 0xffffffff;

// ---------------------------------------------------------------------------
// Sec-MS-GEC v2 token generation (ported from edge-tts 7.x drm.py)
// ---------------------------------------------------------------------------

const SHA256_INITIAL = [
	0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];
const SHA256_STATE = [
	0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a, 0x6c006f49, 0x04bd35ab, 0xfeb0a7e4, 0x03effbd2,
];
const SHA256_SCHEDULE = [
	0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0x0cfa32ba, 0xa622ee8c, 0xd1dd9491, 0xc0dd25a0,
	0xf9e70ab6, 0xf0c31573, 0x7058ce4e, 0x7188e606, 0x00e5ab33, 0xd258b060, 0x72766564,
];
const SHA256_ROUND_CONSTANTS = [
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
const SHA256_ADJUSTMENT = 0xc9dc06a7;
const SHA256_BLOCK_CONSTANTS = [
	...SHA256_ROUND_CONSTANTS.slice(0, 14),
	SHA256_ADJUSTMENT,
	...SHA256_ROUND_CONSTANTS.slice(15),
];
const SHA256_SIGMA0_ADJUSTMENT = 0x059c0b80;
const SHA256_SIGMA1_ADJUSTMENT = 0x000b92c0;

const CS64_COEFFICIENTS: [number, number][] = [
	[0xe82e91b1, 0xb32700d0],
	[0x44de24c6, 0x88dff51d],
	[0x3beb65bc, 0x29514038],
	[0xc89c5933, 0xb328cbdf],
	[0x8d1ec211, 0xd405b4d5],
	[0x314ef5d5, 0x26e55f3c],
	[0xe92491b1, 0x607801c6],
	[0xf0a5b9d5, 0x82b2c1fb],
	[0x06064cf3, 0xfa51a3da],
	[0xda79fa60, 0x207cc464],
	[0xbed20560, 0x3c3c74f3],
	[0x89f9c9f8, 0xd2d14b61],
	[0x35fa38c6, 0xbb04a2c1],
	[0xcb49e3c6, 0xc5626167],
];
const CS64_FACTOR = 0x82893933;
const CS64_ADJUSTMENT0 = 0xf2f90b1a;
const CS64_ADJUSTMENT1 = 0x0b1a0000;

function mul32(a: number, b: number): number {
	return Math.imul(a, b) >>> 0;
}

function rol16(value: number): number {
	const v = value >>> 0;
	return ((v << 16) | (v >>> 16)) >>> 0;
}

function rotr32(value: number, shift: number): number {
	const v = value >>> 0;
	return ((v >>> shift) | (v << (32 - shift))) >>> 0;
}

function sigma0(value: number): number {
	const v = value >>> 0;
	return ((v >>> 7) ^ (v << 25) ^ (v >>> 18) ^ (v << 14) ^ (v >>> 3)) >>> 0;
}

function sigma1(value: number): number {
	const v = value >>> 0;
	return ((v >>> 17) ^ (v << 15) ^ (v >>> 19) ^ (v << 13) ^ (v >>> 10)) >>> 0;
}

function sha256Rounds(state: number[], words: number[], firstRound = 0): number[] {
	let [a, b, c, d, e, f, g, h] = state.map((x) => x >>> 0);
	const constants = firstRound === 14 ? SHA256_BLOCK_CONSTANTS : SHA256_ROUND_CONSTANTS;
	for (let index = firstRound; index < 64; index += 1) {
		const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
		const ch = g ^ (e & (f ^ g));
		const t1 = (h + s1 + ch + constants[index] + words[index]) >>> 0;
		const s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
		const maj = (a & b) | (c & (a | b));
		const t2 = (s0 + maj) >>> 0;
		h = g;
		g = f;
		f = e;
		e = (d + t1) >>> 0;
		d = c;
		c = b;
		b = a;
		a = (t1 + t2) >>> 0;
	}
	return [a, b, c, d, e, f, g, h];
}

function expandSha256Schedule(words: number[], firstWord = 16): void {
	for (let index = firstWord; index < 64; index += 1) {
		const x = words[index - 2];
		const y = words[index - 15];
		const s1 = sigma1(x);
		const s0 = sigma0(y);
		words[index] = (s1 + words[index - 7] + s0 + words[index - 16]) >>> 0;
	}
}

function sha256Init(data: Buffer): number[] {
	const words: number[] = new Array(14).fill(0);
	words.push((data[0] << 16) | (data[1] << 8) | data[2]);
	words.push(data.readUInt32BE(3));
	for (let index = 16; index < 30; index += 1) {
		let value = SHA256_SCHEDULE[index - 16];
		if (index - 2 >= 14) {
			value += index === 16 ? sigma1(words[index - 2]) ^ SHA256_SIGMA1_ADJUSTMENT : sigma1(words[index - 2]);
		}
		if (index - 7 >= 14) {
			value += words[index - 7];
		}
		if (index - 15 >= 14) {
			value += index === 29 ? sigma0(words[index - 15]) ^ SHA256_SIGMA0_ADJUSTMENT : sigma0(words[index - 15]);
		}
		words.push(value >>> 0);
	}
	words.push(
		(sigma1(words[28]) +
			words[23] +
			sigma0(words[15]) +
			words[14] +
			SHA256_ADJUSTMENT -
			SHA256_ROUND_CONSTANTS[14]) >>>
			0,
	);
	expandSha256Schedule(words, 31);
	const working = sha256Rounds(SHA256_STATE, words, 14);
	return SHA256_INITIAL.map((value, index) => (value + working[index]) >>> 0);
}

function sha256Digest(data: Buffer): Buffer {
	if (data.length < 7) {
		throw new Error('Token salt must contain at least seven bytes');
	}
	const length = 57 + data.length;
	const zeroCount = ((55 - length) % 64 + 64) % 64;
	const padded = Buffer.alloc(data.length - 7 + 1 + zeroCount + 8);
	data.copy(padded, 0, 7);
	padded[data.length - 7] = 0x80;
	padded.writeBigUInt64BE(BigInt(length) * 8n, padded.length - 8);
	let state = sha256Init(data.subarray(0, 7));
	for (let offset = 0; offset < padded.length; offset += 64) {
		const words: number[] = [];
		for (let i = 0; i < 16; i += 1) {
			words.push(padded.readUInt32BE(offset + i * 4));
		}
		expandSha256Schedule(words, 16);
		const working = sha256Rounds(state, words, 0);
		state = state.map((value, index) => (value + working[index]) >>> 0);
	}
	const digest = Buffer.alloc(32);
	for (let i = 0; i < 8; i += 1) {
		digest.writeUInt32BE(state[i] >>> 0, i * 4);
	}
	return digest;
}

function wordsLe4Even(data: Buffer): number[] {
	const pad = (4 - (data.length % 4)) % 4;
	const padded = Buffer.concat([data, Buffer.alloc(pad)]);
	const words: number[] = [];
	for (let offset = 0; offset < padded.length; offset += 4) {
		words.push(padded.readUInt32LE(offset));
	}
	if (words.length % 2) {
		words.push(0);
	}
	return words;
}

function cs64Digest(data: Buffer, digest: Buffer): [number, number] {
	const keyA = (digest.readUInt32LE(0) | 1) >>> 0;
	const keyB = (digest.readUInt32LE(4) | 1) >>> 0;
	const factors = [mul32(keyA, CS64_FACTOR), mul32(keyB, CS64_FACTOR)];
	const terms: number[] = CS64_COEFFICIENTS.map(([coefficient], index) =>
		mul32(coefficient, factors[index % 2]),
	);
	const offsets: number[] = CS64_COEFFICIENTS.map(([, offset]) => offset);
	const dataWords = wordsLe4Even(Buffer.concat([Buffer.from([0]), data]));
	for (let index = 0; index < dataWords.length; index += 1) {
		const word = dataWords[index];
		let term = mul32(word, index % 2 === 0 ? keyA : keyB);
		let offset = mul32(rol16(word), index % 2 === 0 ? 0xef0569fb : 0xc31713db);
		if (index === 0) {
			term = (term + mul32(CS64_ADJUSTMENT0, factors[0])) >>> 0;
			offset = (offset + CS64_ADJUSTMENT1) >>> 0;
		}
		terms.push(term >>> 0);
		offsets.push(offset >>> 0);
	}
	let swapAcc = 0;
	let swapLast = 0;
	let state = 0;
	let acc = 0;
	for (let index = 0; index < terms.length; index += 2) {
		const x = terms[index];
		const y = terms[index + 1];
		let t = rol16((offsets[index] + x) >>> 0);
		let q = mul32(t, 0x76f50f34);
		swapAcc = (swapAcc + ((mul32(rol16(q), 0xc3efea97) + q) >>> 0)) >>> 0;
		t = rol16((offsets[index + 1] + y) >>> 0);
		q = mul32(t, 0x1881ce3c);
		swapLast = (mul32(rol16(q), 0x35bd1ec9) + q) >>> 0;
		swapAcc = (swapAcc + swapLast) >>> 0;

		state = (mul32(state, keyA) + x) >>> 0;
		state = mul32(rol16(state), 0xcf98b111);
		state = mul32(rol16(state), 0x87085b9f);
		state = mul32(rol16(state), 0x12ceb96d);
		state = mul32(rol16(state), 0x257e1d83);
		acc = (acc + state) >>> 0;
		t = (mul32(state, keyB) + y) >>> 0;
		t = mul32(rol16(t), 0xa27416f5);
		t = mul32(rol16(t), 0xd38396ff);
		state = mul32(rol16(mul32(rol16(t), 0x7c932b89)), 0xbfa49f69);
		acc = (acc + state) >>> 0;
	}
	return [(swapLast ^ state) >>> 0, (swapAcc ^ acc) >>> 0];
}

export function generateSecMsGecV2(unixSeconds: number = Date.now() / 1000): string {
	let ticks = Math.floor(unixSeconds) + WIN_EPOCH;
	ticks -= ticks % 300;
	const ticksStr = (BigInt(ticks) * 10000000n).toString();
	const data = Buffer.from(`${ticksStr}${EDGE_TRUSTED_CLIENT_TOKEN}`, 'ascii');
	const digest = sha256Digest(data);
	const [word0, word1] = cs64Digest(data, digest);
	const cs64 = Buffer.alloc(8);
	cs64.writeUInt32LE(word0, 0);
	cs64.writeUInt32LE(word1, 4);
	return `${cs64.toString('hex').toUpperCase()}-${digest.toString('hex').toUpperCase()}`;
}

// ---------------------------------------------------------------------------
// Text / SSML helpers
// ---------------------------------------------------------------------------

export function formatProsodyRate(speed: number): string {
	const clamped = Math.min(2.0, Math.max(0.5, Number.isFinite(speed) ? speed : 1.0));
	const percent = Math.round((clamped - 1) * 100);
	return `${percent >= 0 ? '+' : ''}${percent}%`;
}

export function escapeXml(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;');
}

export function stripIncompatibleXmlChars(text: string): string {
	return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

function languageFromVoice(voice: string): string {
	const match = /^([a-z]{2,3}-[A-Z]{2})(?:-|$)/.exec(voice);
	return match ? match[1] : 'zh-CN';
}

export function formatProsodyVolume(volumeMultiplier: number): string {
	const raw = Number.isFinite(volumeMultiplier) ? volumeMultiplier : 1.0;
	const v = Math.min(1.5, Math.max(0.2, raw));
	const pct = Math.max(-50, Math.min(100, Math.round(35 + (v - 1.0) * 90)));
	return pct >= 0 ? `+${pct}%` : `${pct}%`;
}

export function buildEdgeSsml(text: string, voice: string, speed: number, volume?: number): string {
	const lang = languageFromVoice(voice);
	const safeText = escapeXml(stripIncompatibleXmlChars(text));
	const volumeAttr = volume === undefined ? '+0%' : formatProsodyVolume(volume);
	return (
		`<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${escapeXml(lang)}'>` +
		`<voice name='${escapeXml(voice)}'>` +
		`<prosody pitch='+0Hz' rate='${formatProsodyRate(speed)}' volume='${volumeAttr}'>` +
		`${safeText}` +
		'</prosody></voice></speak>'
	);
}

export function splitEdgeText(text: string, maxBytes = 2800): string[] {
	const chunks: string[] = [];
	let remaining = text;
	while (Buffer.byteLength(remaining, 'utf8') > maxBytes) {
		let bytes = 0;
		let cutChars = 0;
		for (const ch of remaining) {
			const size = Buffer.byteLength(ch, 'utf8');
			if (bytes + size > maxBytes) {
				break;
			}
			bytes += size;
			cutChars += ch.length;
		}
		if (cutChars === 0) {
			const code = remaining.codePointAt(0);
			cutChars = code !== undefined && code > 0xffff ? 2 : 1;
		}
		const window = remaining.slice(0, cutChars);
		let splitAt = -1;
		const boundary = /[。！？；.!?\n]/g;
		let match: RegExpExecArray | null;
		while ((match = boundary.exec(window)) !== null) {
			splitAt = match.index + match[0].length;
		}
		if (splitAt <= 0) {
			splitAt = cutChars;
		}
		const chunk = remaining.slice(0, splitAt).trim();
		if (chunk) {
			chunks.push(chunk);
		}
		remaining = remaining.slice(splitAt);
	}
	const tail = remaining.trim();
	if (tail) {
		chunks.push(tail);
	}
	return chunks;
}

// ---------------------------------------------------------------------------
// WebSocket transport
// ---------------------------------------------------------------------------

export class EdgeHandshakeError extends Error {
	constructor(
		public readonly statusCode: number,
		public readonly dateHeader?: string,
		message?: string,
	) {
		super(message ?? `HTTP ${statusCode}`);
		this.name = 'EdgeHandshakeError';
	}
}

export interface EdgeConnection {
	sendText(data: string): void;
	close(): void;
	destroy(): void;
	onMessage(handler: (kind: 'text' | 'binary', data: Buffer) => void): void;
	onError(handler: (error: Error) => void): void;
	onClose(handler: () => void): void;
}

export interface EdgeTransportConnectOptions {
	url: string;
	headers: Record<string, string>;
	signal?: AbortSignal;
	timeoutMs: number;
	proxyUrl?: string;
}

export interface EdgeWsTransport {
	connect(options: EdgeTransportConnectOptions): Promise<EdgeConnection>;
}

function abortError(): Error {
	const error = new Error('Aborted');
	error.name = 'AbortError';
	return error;
}

function isNoProxy(host: string): boolean {
	const raw = process.env.NO_PROXY ?? process.env.no_proxy ?? '';
	if (!raw.trim()) {
		return false;
	}
	for (const entry of raw.split(',')) {
		const item = entry.trim().toLowerCase();
		if (!item) {
			continue;
		}
		if (item === '*') {
			return true;
		}
		const withoutPort = item.replace(/:\d+$/, '').replace(/^\./, '');
		const lowerHost = host.toLowerCase();
		if (lowerHost === withoutPort || lowerHost.endsWith(`.${withoutPort}`)) {
			return true;
		}
	}
	return false;
}

function resolveProxyUrl(explicit: string | undefined, host: string): string | undefined {
	const chosen =
		explicit?.trim() ||
		process.env.HTTPS_PROXY ||
		process.env.https_proxy ||
		process.env.HTTP_PROXY ||
		process.env.http_proxy ||
		'';
	if (!chosen) {
		return undefined;
	}
	if (isNoProxy(host)) {
		return undefined;
	}
	return chosen;
}

function readHttpUpgradeResponse(
	socket: Socket,
	signal: AbortSignal | undefined,
	timeoutMs: number,
): Promise<{ status: number; headers: Record<string, string>; rest: Buffer }> {
	return new Promise((resolve, reject) => {
		let buffer = Buffer.alloc(0);
		let settled = false;
		const cleanup = () => {
			socket.removeListener('data', onData);
			socket.removeListener('error', onError);
			socket.removeListener('close', onClose);
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
		};
		const finish = (fn: () => void) => {
			if (settled) {
				return;
			}
			settled = true;
			cleanup();
			fn();
		};
		const onAbort = () => finish(() => reject(abortError()));
		const onError = (error: Error) => finish(() => reject(error));
		const onClose = () =>
			finish(() => reject(new Error('Connection closed during WebSocket handshake')));
		const timer = setTimeout(
			() => finish(() => reject(new Error('WebSocket handshake timeout'))),
			timeoutMs,
		);
		const onData = (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			const headerEnd = buffer.indexOf('\r\n\r\n');
			if (headerEnd < 0) {
				return;
			}
			const headerText = buffer.subarray(0, headerEnd).toString('latin1');
			const lines = headerText.split('\r\n');
			const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})/.exec(lines[0] ?? '');
			if (!statusMatch) {
				finish(() => reject(new Error(`Malformed HTTP response: ${lines[0] ?? ''}`)));
				return;
			}
			const headers: Record<string, string> = {};
			for (const line of lines.slice(1)) {
				const idx = line.indexOf(':');
				if (idx > 0) {
					headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
				}
			}
			const rest = buffer.subarray(headerEnd + 4);
			finish(() => resolve({ status: Number(statusMatch[1]), headers, rest }));
		};
		socket.on('data', onData);
		socket.once('error', onError);
		socket.once('close', onClose);
		signal?.addEventListener('abort', onAbort, { once: true });
		if (signal?.aborted) {
			onAbort();
		}
	});
}

function establishProxyTunnel(
	proxyUrl: string,
	targetHost: string,
	targetPort: number,
	signal: AbortSignal | undefined,
	timeoutMs: number,
): Promise<Socket> {
	return new Promise((resolve, reject) => {
		const parsed = new URL(proxyUrl);
		const proxyHost = parsed.hostname;
		const proxyPort = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
		const socket = net.connect({ host: proxyHost, port: proxyPort });
		let settled = false;
		let buffer = Buffer.alloc(0);
		const cleanup = () => {
			socket.removeListener('data', onData);
			socket.removeListener('error', onError);
			socket.removeListener('close', onClose);
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
		};
		const finish = (fn: () => void) => {
			if (settled) {
				return;
			}
			settled = true;
			cleanup();
			fn();
		};
		const onAbort = () => {
			socket.destroy();
			finish(() => reject(abortError()));
		};
		const onError = (error: Error) => finish(() => reject(error));
		const onClose = () => finish(() => reject(new Error('Proxy closed connection')));
		const timer = setTimeout(() => {
			socket.destroy();
			finish(() => reject(new Error('Proxy CONNECT timeout')));
		}, timeoutMs);
		const onData = (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			const end = buffer.indexOf('\r\n\r\n');
			if (end < 0) {
				return;
			}
			const head = buffer.subarray(0, end).toString('latin1');
			const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})/.exec(head.split('\r\n')[0] ?? '');
			if (!statusMatch || Number(statusMatch[1]) !== 200) {
				socket.destroy();
				finish(() => reject(new Error(`Proxy CONNECT failed: ${head.split('\r\n')[0] ?? ''}`)));
				return;
			}
			socket.removeListener('data', onData);
			finish(() => resolve(socket));
		};
		socket.once('connect', () => {
			const auth = parsed.username
				? `Proxy-Authorization: Basic ${Buffer.from(
						`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`,
					).toString('base64')}\r\n`
				: '';
			socket.write(
				`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${auth}\r\n`,
			);
		});
		socket.on('data', onData);
		socket.once('error', onError);
		socket.once('close', onClose);
		signal?.addEventListener('abort', onAbort, { once: true });
		if (signal?.aborted) {
			onAbort();
		}
	});
}

function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
	const length = payload.length;
	let header: Buffer;
	if (length <= 125) {
		header = Buffer.alloc(2);
		header[1] = 0x80 | length;
	} else if (length <= 0xffff) {
		header = Buffer.alloc(4);
		header[1] = 0x80 | 126;
		header.writeUInt16BE(length, 2);
	} else {
		header = Buffer.alloc(10);
		header[1] = 0x80 | 127;
		header.writeBigUInt64BE(BigInt(length), 2);
	}
	header[0] = 0x80 | (opcode & 0x0f);
	const mask = crypto.randomBytes(4);
	const masked = Buffer.alloc(length);
	for (let i = 0; i < length; i += 1) {
		masked[i] = payload[i] ^ mask[i % 4];
	}
	return Buffer.concat([header, mask, masked]);
}

class TlsWebSocketConnection implements EdgeConnection {
	private buffer = Buffer.alloc(0);
	private messageHandler: ((kind: 'text' | 'binary', data: Buffer) => void) | undefined;
	private errorHandler: ((error: Error) => void) | undefined;
	private closeHandler: (() => void) | undefined;
	private fragmentOpcode: number | undefined;
	private fragments: Buffer[] = [];
	private closed = false;

	constructor(private readonly socket: tls.TLSSocket, initial: Buffer) {
		socket.on('data', (chunk: Buffer) => this.onData(chunk));
		socket.on('error', (error: Error) => this.emitError(error));
		socket.on('close', () => this.emitClose());
		if (initial.length) {
			this.onData(initial);
		}
	}

	onMessage(handler: (kind: 'text' | 'binary', data: Buffer) => void): void {
		this.messageHandler = handler;
	}

	onError(handler: (error: Error) => void): void {
		this.errorHandler = handler;
	}

	onClose(handler: () => void): void {
		this.closeHandler = handler;
	}

	private emitError(error: Error): void {
		if (this.closed) {
			return;
		}
		this.errorHandler?.(error);
	}

	private emitClose(): void {
		if (this.closed) {
			return;
		}
		this.closed = true;
		this.closeHandler?.();
	}

	sendText(data: string): void {
		if (this.closed) {
			return;
		}
		this.socket.write(encodeClientFrame(0x1, Buffer.from(data, 'utf8')));
	}

	private sendControl(opcode: number, payload: Buffer): void {
		if (this.closed) {
			return;
		}
		try {
			this.socket.write(encodeClientFrame(opcode, payload));
		} catch {
			// ignore
		}
	}

	close(): void {
		if (this.closed) {
			return;
		}
		this.sendControl(0x8, Buffer.alloc(0));
		this.destroy();
	}

	destroy(): void {
		this.closed = true;
		try {
			this.socket.destroy();
		} catch {
			// ignore
		}
	}

	private onData(chunk: Buffer): void {
		this.buffer = Buffer.concat([this.buffer, chunk]);
		while (this.buffer.length >= 2) {
			const b0 = this.buffer[0];
			const b1 = this.buffer[1];
			const fin = (b0 & 0x80) !== 0;
			const opcode = b0 & 0x0f;
			const masked = (b1 & 0x80) !== 0;
			let length = b1 & 0x7f;
			let offset = 2;
			if (length === 126) {
				if (this.buffer.length < 4) {
					return;
				}
				length = this.buffer.readUInt16BE(2);
				offset = 4;
			} else if (length === 127) {
				if (this.buffer.length < 10) {
					return;
				}
				const big = this.buffer.readBigUInt64BE(2);
				if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
					this.emitError(new Error('WebSocket frame too large'));
					this.destroy();
					return;
				}
				length = Number(big);
				offset = 10;
			}
			let maskKey: Buffer | undefined;
			if (masked) {
				if (this.buffer.length < offset + 4) {
					return;
				}
				maskKey = this.buffer.subarray(offset, offset + 4);
				offset += 4;
			}
			if (this.buffer.length < offset + length) {
				return;
			}
			let payload = Buffer.from(this.buffer.subarray(offset, offset + length));
			this.buffer = this.buffer.subarray(offset + length);
			if (maskKey) {
				for (let i = 0; i < payload.length; i += 1) {
					payload[i] ^= maskKey[i % 4];
				}
			}
			if (opcode === 0x9) {
				this.sendControl(0xa, payload);
				continue;
			}
			if (opcode === 0xa) {
				continue;
			}
			if (opcode === 0x8) {
				this.sendControl(0x8, Buffer.alloc(0));
				this.destroy();
				return;
			}
			if (opcode === 0x1 || opcode === 0x2) {
				if (fin) {
					this.deliver(opcode, payload);
				} else {
					this.fragmentOpcode = opcode;
					this.fragments = [payload];
				}
				continue;
			}
			if (opcode === 0x0 && this.fragmentOpcode !== undefined) {
				this.fragments.push(payload);
				if (fin) {
					const full = Buffer.concat(this.fragments);
					const originalOpcode = this.fragmentOpcode;
					this.fragmentOpcode = undefined;
					this.fragments = [];
					this.deliver(originalOpcode, full);
				}
			}
		}
	}

	private deliver(opcode: number, payload: Buffer): void {
		if (opcode === 0x1) {
			this.messageHandler?.('text', payload);
		} else if (opcode === 0x2) {
			this.messageHandler?.('binary', payload);
		}
	}
}

export const defaultEdgeWsTransport: EdgeWsTransport = {
	async connect(options: EdgeTransportConnectOptions): Promise<EdgeConnection> {
		const parsed = new URL(options.url);
		const host = parsed.hostname;
		const port = parsed.port ? Number(parsed.port) : 443;
		const proxyUrl = resolveProxyUrl(options.proxyUrl, host);
		let rawSocket: Socket;
		if (proxyUrl) {
			rawSocket = await establishProxyTunnel(
				proxyUrl,
				host,
				port,
				options.signal,
				options.timeoutMs,
			);
		} else {
			rawSocket = await new Promise<Socket>((resolve, reject) => {
				const socket = net.connect({ host, port });
				let settled = false;
				const timer = setTimeout(() => {
					if (!settled) {
						settled = true;
						socket.destroy();
						reject(new Error('TCP connection timeout'));
					}
				}, options.timeoutMs);
				const onAbort = () => {
					socket.destroy();
					if (!settled) {
						settled = true;
						clearTimeout(timer);
						reject(abortError());
					}
				};
				options.signal?.addEventListener('abort', onAbort, { once: true });
				if (options.signal?.aborted) {
					onAbort();
					return;
				}
				socket.once('connect', () => {
					if (!settled) {
						settled = true;
						clearTimeout(timer);
						options.signal?.removeEventListener('abort', onAbort);
						resolve(socket);
					}
				});
				socket.once('error', (error) => {
					if (!settled) {
						settled = true;
						clearTimeout(timer);
						options.signal?.removeEventListener('abort', onAbort);
						reject(error);
					}
				});
			});
		}
		if (options.signal?.aborted) {
			rawSocket.destroy();
			throw abortError();
		}
		const tlsSocket =
			proxyUrl || parsed.protocol === 'wss:'
				? tls.connect({ socket: rawSocket, servername: host })
				: (rawSocket as unknown as tls.TLSSocket);
		await new Promise<void>((resolve, reject) => {
			if (!proxyUrl && parsed.protocol !== 'wss:') {
				resolve();
				return;
			}
			let settled = false;
			const timer = setTimeout(() => {
				if (!settled) {
					settled = true;
					tlsSocket.destroy();
					reject(new Error('TLS handshake timeout'));
				}
			}, options.timeoutMs);
			const onAbort = () => {
				tlsSocket.destroy();
				if (!settled) {
					settled = true;
					clearTimeout(timer);
					reject(abortError());
				}
			};
			options.signal?.addEventListener('abort', onAbort, { once: true });
			if (options.signal?.aborted) {
				onAbort();
				return;
			}
			tlsSocket.once('secureConnect', () => {
				if (!settled) {
					settled = true;
					clearTimeout(timer);
					options.signal?.removeEventListener('abort', onAbort);
					resolve();
				}
			});
			tlsSocket.once('error', (error) => {
				if (!settled) {
					settled = true;
					clearTimeout(timer);
					options.signal?.removeEventListener('abort', onAbort);
					reject(error);
				}
			});
		});

		const wsKey = crypto.randomBytes(16).toString('base64');
		const requestLines = [
			`GET ${parsed.pathname}${parsed.search} HTTP/1.1`,
			`Host: ${host}`,
			'Upgrade: websocket',
			'Connection: Upgrade',
			`Sec-WebSocket-Key: ${wsKey}`,
			'Sec-WebSocket-Version: 13',
		];
		for (const [name, value] of Object.entries(options.headers)) {
			requestLines.push(`${name}: ${value}`);
		}
		tlsSocket.write(`${requestLines.join('\r\n')}\r\n\r\n`);
		const response = await readHttpUpgradeResponse(tlsSocket, options.signal, options.timeoutMs);
		if (response.status !== 101) {
			tlsSocket.destroy();
			throw new EdgeHandshakeError(response.status, response.headers['date']);
		}
		return new TlsWebSocketConnection(tlsSocket, response.rest);
	},
};

// ---------------------------------------------------------------------------
// Synthesis
// ---------------------------------------------------------------------------

let clockSkewSeconds = 0;

function parseServerDate(dateHeader: string | undefined): number | undefined {
	if (!dateHeader) {
		return undefined;
	}
	const parsed = Date.parse(dateHeader);
	if (!Number.isFinite(parsed)) {
		return undefined;
	}
	return parsed / 1000;
}

function jsDateString(unixSeconds: number): string {
	const date = new Date(unixSeconds * 1000);
	const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
	const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
	const pad = (value: number) => String(value).padStart(2, '0');
	return `${days[date.getUTCDay()]} ${months[date.getUTCMonth()]} ${pad(date.getUTCDate())} ${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} GMT+0000 (Coordinated Universal Time)`;
}

function parseHeaderBlock(text: string): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const line of text.split('\r\n')) {
		const idx = line.indexOf(':');
		if (idx > 0) {
			headers[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
		}
	}
	return headers;
}

function parseTextMessage(data: Buffer): { headers: Record<string, string>; body: Buffer } | undefined {
	const end = data.indexOf('\r\n\r\n');
	if (end < 0) {
		return undefined;
	}
	return {
		headers: parseHeaderBlock(data.subarray(0, end).toString('utf8')),
		body: data.subarray(end + 4),
	};
}

function parseBinaryMessage(data: Buffer): { headers: Record<string, string>; body: Buffer } {
	if (data.length < 2) {
		throw new Error('Binary message is missing the header length');
	}
	const headerLength = data.readUInt16BE(0);
	if (headerLength + 2 > data.length) {
		throw new Error('Binary message header length exceeds payload');
	}
	return {
		headers: parseHeaderBlock(data.subarray(2, 2 + headerLength).toString('utf8')),
		body: data.subarray(2 + headerLength),
	};
}

export interface EdgeSynthesisOptions {
	text: string;
	voice: string;
	speed: number;
	volume?: number;
	signal?: AbortSignal;
	timeoutMs?: number;
	proxyUrl?: string;
	transport?: EdgeWsTransport;
}

function buildEdgeUrl(connectId: string, token: string): string {
	return (
		`wss://${EDGE_BASE_URL}/edge/v1` +
		`?TrustedClientToken=${EDGE_TRUSTED_CLIENT_TOKEN}` +
		`&ConnectionId=${connectId}` +
		`&Sec-MS-GEC=${token}` +
		`&Sec-MS-GEC-Version=${EDGE_SEC_MS_GEC_VERSION}`
	);
}

function buildEdgeHeaders(): Record<string, string> {
	const muid = crypto.randomBytes(16).toString('hex').toUpperCase();
	return {
		Pragma: 'no-cache',
		'Cache-Control': 'no-cache',
		Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
		'User-Agent':
			'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' +
			` (KHTML, like Gecko) Chrome/${EDGE_CHROMIUM_MAJOR}.0.0.0 Safari/537.36` +
			` Edg/${EDGE_CHROMIUM_MAJOR}.0.0.0`,
		'Accept-Encoding': 'identity',
		'Accept-Language': 'en-US,en;q=0.9',
		Cookie: `muid=${muid};`,
	};
}

async function synthesizeEdgePart(
	text: string,
	options: EdgeSynthesisOptions,
	allowSkewRetry: boolean,
): Promise<Buffer> {
	const timeoutMs = options.timeoutMs ?? 15_000;
	const transport = options.transport ?? defaultEdgeWsTransport;
	const nowSeconds = Date.now() / 1000 + clockSkewSeconds;
	const token = generateSecMsGecV2(nowSeconds);
	const connectId = crypto.randomUUID().replace(/-/g, '');
	const url = buildEdgeUrl(connectId, token);
	const headers = buildEdgeHeaders();
	const speed = options.speed;

	return new Promise<Buffer>((resolve, reject) => {
		let settled = false;
		let connection: EdgeConnection | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const audioParts: Buffer[] = [];
		let gotAudio = false;

		const cleanup = () => {
			if (timer) {
				clearTimeout(timer);
				timer = undefined;
			}
			options.signal?.removeEventListener('abort', onAbort);
		};
		const fail = (error: unknown) => {
			if (settled) {
				return;
			}
			settled = true;
			cleanup();
			connection?.destroy();
			reject(error instanceof Error ? error : new Error(String(error)));
		};
		const succeed = (value: Buffer) => {
			if (settled) {
				return;
			}
			settled = true;
			cleanup();
			connection?.close();
			resolve(value);
		};
		const onAbort = () => fail(abortError());
		const resetTimer = () => {
			if (timer) {
				clearTimeout(timer);
			}
			timer = setTimeout(() => {
				fail(new Error(`Edge TTS timed out after ${timeoutMs}ms`));
			}, timeoutMs);
		};
		if (options.signal) {
			if (options.signal.aborted) {
				fail(abortError());
				return;
			}
			options.signal.addEventListener('abort', onAbort, { once: true });
		}
		resetTimer();

		transport
			.connect({
				url,
				headers,
				signal: options.signal,
				timeoutMs,
				proxyUrl: options.proxyUrl,
			})
			.then(
				(conn) => {
					if (settled) {
						conn.destroy();
						return;
					}
					connection = conn;
					conn.onMessage((kind, raw) => {
						if (settled) {
							return;
						}
						resetTimer();
						try {
							if (kind === 'text') {
								const parsed = parseTextMessage(raw);
								if (parsed?.headers.Path === 'turn.end') {
									succeed(Buffer.concat(audioParts));
								}
							} else {
								const parsed = parseBinaryMessage(raw);
								if (parsed.headers.Path === 'audio') {
									if (parsed.body.length > 0) {
										audioParts.push(parsed.body);
										gotAudio = true;
									}
								}
							}
						} catch (error) {
							fail(error);
						}
					});
					conn.onError((error) => {
						fail(error);
					});
					conn.onClose(() => {
						if (!settled) {
							fail(new Error('Edge TTS connection closed before turn.end'));
						}
					});
					const timestamp = jsDateString(Date.now() / 1000 + clockSkewSeconds);
					conn.sendText(
						`X-Timestamp:${timestamp}\r\n` +
							'Content-Type:application/json; charset=utf-8\r\n' +
							'Path:speech.config\r\n\r\n' +
							'{"context":{"synthesis":{"audio":{"metadataoptions":{' +
							'"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"true"' +
							'},' +
							'"outputFormat":"audio-24khz-48kbitrate-mono-mp3"' +
							'}}}}\r\n',
					);
					const ssml = buildEdgeSsml(text, options.voice, speed, options.volume);
					conn.sendText(
						`X-RequestId:${connectId}\r\n` +
							'Content-Type:application/ssml+xml\r\n' +
							`X-Timestamp:${timestamp}Z\r\n` +
							'Path:ssml\r\n\r\n' +
							ssml,
					);
				},
				(error) => {
					if (
						allowSkewRetry &&
						error instanceof EdgeHandshakeError &&
						error.statusCode === 403
					) {
						const serverSeconds = parseServerDate(error.dateHeader);
						if (serverSeconds !== undefined) {
							clockSkewSeconds = serverSeconds - Date.now() / 1000;
							settled = true;
							cleanup();
							synthesizeEdgePart(text, options, false).then(resolve, reject);
							return;
						}
					}
					fail(error);
				},
			);
	});
}

export async function synthesizeEdgeSpeech(options: EdgeSynthesisOptions): Promise<Buffer> {
	if (options.signal?.aborted) {
		throw abortError();
	}
	const parts = splitEdgeText(options.text);
	if (parts.length === 0) {
		throw new Error('Edge TTS received empty text');
	}
	const chunks: Buffer[] = [];
	for (const part of parts) {
		if (options.signal?.aborted) {
			throw abortError();
		}
		const buffer = await synthesizeEdgePart(part, options, true);
		if (buffer.length > 0) {
			chunks.push(buffer);
		}
	}
	const total = Buffer.concat(chunks);
	if (total.length === 0) {
		throw new Error('Edge TTS returned no audio');
	}
	return total;
}
