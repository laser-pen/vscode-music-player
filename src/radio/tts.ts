import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { diagnostics } from '../diagnostics';
import { isWsl } from '../shared-paths';
import { powershellPath, toWindowsPath } from '../play/bridge';
import type { RadioConfig, RadioTtsProvider } from './types';
import { normalizeWavBuffer, normalizeWavFile } from './audio-gain';
import {
	escapeXml,
	formatProsodyRate,
	formatProsodyVolume,
	synthesizeEdgeSpeech,
	type EdgeWsTransport,
} from './tts-edge';

export interface SynthesizedClip {
	path?: string;
	text: string;
	engineLabel: string;
	temporary: boolean;
	textOnly?: boolean;
	fallbackReason?: string;
	gainApplied?: boolean;
}

export function voiceGainFromConfig(config: RadioConfig): number {
	return clamp(Number(config.voiceVolume ?? 1.0), 0.2, 1.5);
}

const CLOUD_TTS_TIMEOUT_MS = 20_000;
const MICROSOFT_NEURAL_VOICE_RE = /^[a-z]{2,3}-[A-Z]{2}(?:-[a-z]+)?-.+Neural$/i;
const GOOGLE_VOICE_RE = /^[a-z]{2,3}-[A-Z]{2}-.+/;

const SHORT_VOICE_LABELS: Record<string, string> = {
	'zh-CN-XiaoxiaoNeural': '晓晓',
	'zh-CN-YunxiNeural': '云希',
	'zh-CN-YunyangNeural': '云扬',
	'zh-CN-XiaoyiNeural': '晓伊',
	'zh-CN-YunjianNeural': '云健',
	'zh-CN-liaoning-XiaobeiNeural': '晓北',
	'zh-TW-HsiaoChenNeural': '曉臻',
	'zh-HK-HiuGaaiNeural': '曉佳',
};

export function resolveVoiceForProvider(provider: RadioTtsProvider, rawVoice: string | undefined): string {
	const voice = rawVoice?.trim() ?? '';
	if (provider === 'edge' || provider === 'azure') {
		if (
			voice &&
			(MICROSOFT_NEURAL_VOICE_RE.test(voice) || voice.includes('Microsoft Server Speech'))
		) {
			return voice;
		}
		return 'zh-CN-XiaoxiaoNeural';
	}
	if (provider === 'google') {
		if (voice && GOOGLE_VOICE_RE.test(voice) && !/Neural$/i.test(voice)) {
			return voice;
		}
		return 'cmn-CN-Wavenet-A';
	}
	if (provider === 'dashscope') {
		return resolveDashScopeVoice(undefined, rawVoice);
	}
	if (provider === 'openai') {
		return voice || 'alloy';
	}
	return voice;
}

export function resolveDashScopeVoice(model: string | undefined, rawVoice: string | undefined): string {
	const voice = rawVoice?.trim() ?? '';
	if (
		voice &&
		!MICROSOFT_NEURAL_VOICE_RE.test(voice) &&
		!GOOGLE_VOICE_RE.test(voice) &&
		!voice.includes('Microsoft Server Speech')
	) {
		return voice;
	}
	const modelName = model || '';
	if (/qwen-audio-3\.1/i.test(modelName)) {
		return 'longanhuan_v3.1';
	}
	if (/cosyvoice/i.test(modelName)) {
		return 'longmiao';
	}
	if (/qwen3-tts|qwen-tts/i.test(modelName)) {
		return 'Cherry';
	}
	return 'longanhuan_v3.1';
}

export function normalizeDashScopeSpeechUrls(baseUrl: string, model: string): string[] {
	const trimmed = baseUrl.trim().replace(/\/+$/, '');
	if (/\/api\/v1\/services\//i.test(trimmed)) {
		return [trimmed];
	}
	let root = trimmed;
	if (!root) {
		root = 'https://dashscope.aliyuncs.com';
	} else {
		const trailingSuffixRe = /\/(?:compatible-mode\/v1|compatible-mode|api\/v1|v1|audio\/speech|models)$/i;
		while (trailingSuffixRe.test(root)) {
			root = root.replace(trailingSuffixRe, '');
		}
		if (!root) {
			root = 'https://dashscope.aliyuncs.com';
		}
	}
	const speechSynthesizerUrl = `${root}/api/v1/services/audio/tts/SpeechSynthesizer`;
	const multimodalUrl = `${root}/api/v1/services/aigc/multimodal-generation/generation`;
	if (/qwen-audio-3\.1|cosyvoice/i.test(model || '')) {
		return [speechSynthesizerUrl, multimodalUrl];
	}
	return [multimodalUrl, speechSynthesizerUrl];
}

export function shortVoiceLabel(voice: string): string {
	return SHORT_VOICE_LABELS[voice] ?? voice;
}

function clamp(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) {
		return min;
	}
	return Math.min(max, Math.max(min, value));
}

function createAbortError(): Error {
	const error = new Error('Aborted');
	error.name = 'AbortError';
	return error;
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === 'AbortError';
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) {
		return Promise.reject(createAbortError());
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(createAbortError());
		signal.addEventListener('abort', onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener('abort', onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener('abort', onAbort);
				reject(error);
			},
		);
	});
}

async function readOpenAiErrorBody(
	response: Response | undefined,
	signal: AbortSignal,
): Promise<string> {
	if (!response) {
		return '';
	}
	const candidate = response as unknown as {
		text?: () => Promise<string>;
		arrayBuffer?: () => Promise<ArrayBuffer>;
		json?: () => Promise<unknown>;
	};
	if (typeof candidate.text === 'function') {
		return await raceAbort(candidate.text(), signal);
	}
	if (typeof candidate.arrayBuffer === 'function') {
		return Buffer.from(await raceAbort(candidate.arrayBuffer(), signal)).toString('utf8');
	}
	if (typeof candidate.json === 'function') {
		return JSON.stringify(await raceAbort(candidate.json(), signal));
	}
	return '';
}

function sleepResolveOnAbort(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise<void>((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, Math.max(0, ms));
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

function normalizeSpeechUrl(baseUrl: string): string {
	const trimmed = baseUrl.trim().replace(/\/+$/, '');
	if (trimmed.endsWith('/audio/speech')) {
		return trimmed;
	}
	return `${trimmed}/audio/speech`;
}

/**
 * Windows PowerShell cannot reliably write back into WSL `/mnt/c` through the
 * \\wsl.localhost share, so map mounted Windows drives straight to `C:\...` and
 * use the UNC bridge only for paths that live on the Linux filesystem.
 */
function toHelperPath(linuxPath: string): string {
	if (process.platform === 'win32') {
		return linuxPath;
	}
	const resolved = path.resolve(linuxPath);
	const drive = /^\/mnt\/([a-zA-Z])\/(.*)$/.exec(resolved);
	if (drive) {
		return `${drive[1].toUpperCase()}:\\${drive[2].replace(/\//g, '\\')}`;
	}
	return toWindowsPath(resolved);
}

interface PendingCall {
	resolve(value: unknown): void;
	reject(error: Error): void;
	timer: ReturnType<typeof setTimeout>;
}

class WindowsRadioAudioClient {
	private child: ChildProcess | undefined;
	private ready: Promise<void> | undefined;
	private buffer = '';
	private seq = 0;
	private readonly pending = new Map<number, PendingCall>();
	private stderrTail: string[] = [];
	private disposed = false;

	constructor(private readonly scriptPath: string) {}

	get isRunning(): boolean {
		return Boolean(this.child);
	}

	private describeStderr(): string {
		return this.stderrTail.length ? `：${this.stderrTail.join(' | ')}` : '';
	}

	private start(): Promise<void> {
		if (this.disposed) {
			return Promise.reject(new Error('Windows radio audio helper is disposed'));
		}
		if (this.ready) {
			return this.ready;
		}
		this.ready = new Promise<void>((resolve, reject) => {
			if (!fs.existsSync(this.scriptPath)) {
				reject(new Error(`缺少 Windows 音频脚本：${this.scriptPath}`));
				return;
			}
			const script = process.platform === 'win32'
				? path.resolve(this.scriptPath)
				: toWindowsPath(path.resolve(this.scriptPath));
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
					reject(new Error(`Windows 音频助手启动超时${this.describeStderr()}`));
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
					let msg: { id?: number; ok?: boolean; value?: unknown; error?: string };
					try {
						msg = JSON.parse(line);
					} catch {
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
					if (msg.ok) {
						entry.resolve(msg.value);
					} else {
						entry.reject(new Error(msg.error || 'Windows 音频助手调用失败'));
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
				this.child = undefined;
				this.ready = undefined;
			};
			child.on('error', (err) => onDown(err.message));
			child.on('exit', (code) => onDown(`Windows 音频助手已退出（code ${code}）${this.describeStderr()}`));
			child.stdin?.on('error', () => undefined);
		});
		return this.ready;
	}

	async call<T>(op: string, params: Record<string, unknown> = {}, timeoutMs = 12_000): Promise<T> {
		await this.start();
		const child = this.child;
		if (!child?.stdin) {
			throw new Error('Windows 音频助手 stdin 不可用');
		}
		const id = ++this.seq;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`Windows 音频助手超时：${op}`));
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (value) => resolve(value as T),
				reject,
				timer,
			});
			try {
				child.stdin!.write(JSON.stringify({ id, op, ...params }) + '\n');
			} catch (error) {
				this.pending.delete(id);
				clearTimeout(timer);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	dispose(): void {
		this.disposed = true;
		for (const [, entry] of this.pending) {
			clearTimeout(entry.timer);
			entry.reject(new Error('Windows radio audio helper disposed'));
		}
		this.pending.clear();
		const child = this.child;
		this.child = undefined;
		this.ready = undefined;
		if (!child) {
			return;
		}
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

interface CommandResult {
	started: boolean;
	code: number | null;
	aborted: boolean;
	error?: NodeJS.ErrnoException;
}

export class RadioVoiceEngine {
	private readonly tempDir: string;
	private helper: WindowsRadioAudioClient | undefined;
	private activeChild: ChildProcess | undefined;
	private clipCounter = 0;
	private disposed = false;

	constructor(
		private readonly opts: {
			windowsAudioScriptPath: string;
			cacheDir: string;
			edgeTransport?: EdgeWsTransport;
		},
	) {
		this.tempDir = path.join(opts.cacheDir, 'radio-tmp');
	}

	private useWindows(): boolean {
		return process.platform === 'win32' || isWsl();
	}

	private getHelper(): WindowsRadioAudioClient {
		if (!this.helper) {
			this.helper = new WindowsRadioAudioClient(this.opts.windowsAudioScriptPath);
		}
		return this.helper;
	}

	private async ensureTempDir(): Promise<void> {
		await fs.promises.mkdir(this.tempDir, { recursive: true });
	}

	private nextTempFile(extension: string): string {
		this.clipCounter += 1;
		const nonce = Math.random().toString(36).slice(2, 8);
		return path.join(this.tempDir, `radio-${Date.now()}-${this.clipCounter}-${nonce}.${extension}`);
	}

	private async removeFileSafe(filePath: string): Promise<void> {
		try {
			await fs.promises.unlink(filePath);
		} catch {
			// ignore
		}
	}

	async synthesize(text: string, config: RadioConfig, signal?: AbortSignal): Promise<SynthesizedClip> {
		if (signal?.aborted) {
			throw createAbortError();
		}
		if (this.disposed) {
			throw new Error('RadioVoiceEngine is disposed');
		}

		const provider: RadioTtsProvider = config.ttsProvider || 'edge';
		const providerUsable =
			provider !== 'system' &&
			(provider !== 'openai' || Boolean(config.ttsBaseUrl?.trim()));
		let cloudFallbackReason: string | undefined;
		if (providerUsable) {
			try {
				switch (provider) {
					case 'edge':
						return await this.synthesizeEdge(text, config, signal);
					case 'azure':
						return await this.synthesizeAzure(text, config, signal);
					case 'google':
						return await this.synthesizeGoogle(text, config, signal);
					case 'dashscope':
						return await this.synthesizeDashScope(text, config, signal);
					case 'openai':
						return await this.synthesizeOpenAi(text, config, signal);
				}
			} catch (error) {
				if (signal?.aborted || isAbortError(error)) {
					throw createAbortError();
				}
				const label =
					provider === 'openai'
						? 'OpenAI-compatible'
						: provider === 'dashscope'
							? 'DashScope'
							: provider.charAt(0).toUpperCase() + provider.slice(1);
				diagnostics.warn(
					'radio-tts',
					`${label} TTS failed, falling back to system voice: ${errorMessage(error)}`,
				);
				cloudFallbackReason = errorMessage(error);
			}
		}

		if (this.useWindows()) {
			try {
				const clip = await this.synthesizeWindows(text, config, signal);
				return { ...clip, fallbackReason: cloudFallbackReason };
			} catch (error) {
				if (signal?.aborted || isAbortError(error)) {
					throw createAbortError();
				}
				diagnostics.warn('radio-tts', `Windows system voice failed: ${errorMessage(error)}`);
				return {
					text,
					engineLabel: '系统文字播报',
					temporary: false,
					textOnly: true,
					fallbackReason: cloudFallbackReason,
				};
			}
		}

		if (process.platform === 'darwin') {
			try {
				const clip = await this.synthesizeMac(text, config, signal);
				return { ...clip, fallbackReason: cloudFallbackReason };
			} catch (error) {
				if (signal?.aborted || isAbortError(error)) {
					throw createAbortError();
				}
				diagnostics.warn('radio-tts', `macOS say failed: ${errorMessage(error)}`);
				return {
					text,
					engineLabel: '系统文字播报',
					temporary: false,
					textOnly: true,
					fallbackReason: cloudFallbackReason,
				};
			}
		}

		return {
			text,
			engineLabel: '系统文字播报',
			temporary: false,
			textOnly: true,
			fallbackReason: cloudFallbackReason,
		};
	}

	private async postTts(
		url: string,
		body: string,
		headers: Record<string, string>,
		signal: AbortSignal | undefined,
		timeoutMs = CLOUD_TTS_TIMEOUT_MS,
	): Promise<{ status: number; ok: boolean; buffer: Buffer; text: string }> {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		const onOuter = () => controller.abort();
		if (signal) {
			if (signal.aborted) {
				controller.abort();
			} else {
				signal.addEventListener('abort', onOuter, { once: true });
			}
		}
		const combined = controller.signal;
		try {
			const response = await raceAbort(
				fetch(url, { method: 'POST', headers, body, signal: combined }),
				combined,
			);
			if (!response) {
				throw new Error('TTS request failed');
			}
			const status = typeof response.status === 'number' ? response.status : 0;
			const ok = response.ok !== false && status >= 200 && status < 300;
			let buffer: Buffer;
			if (ok && typeof (response as unknown as { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer === 'function') {
				buffer = Buffer.from(await raceAbort(response.arrayBuffer(), combined));
			} else if (typeof (response as unknown as { text?: () => Promise<string> }).text === 'function') {
				buffer = Buffer.from(await raceAbort(response.text(), combined));
			} else if (typeof (response as unknown as { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer === 'function') {
				buffer = Buffer.from(await raceAbort(response.arrayBuffer(), combined));
			} else if (typeof (response as unknown as { json?: () => Promise<unknown> }).json === 'function') {
				buffer = Buffer.from(JSON.stringify(await raceAbort(response.json(), combined)), 'utf8');
			} else {
				buffer = Buffer.alloc(0);
			}
			return { status, ok, buffer, text: buffer.toString('utf8') };
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener('abort', onOuter);
		}
	}

	private async saveTempAudio(
		buffer: Buffer,
		extension: string,
		text: string,
		engineLabel: string,
		signal?: AbortSignal,
	): Promise<SynthesizedClip> {
		if (signal?.aborted) {
			throw createAbortError();
		}
		await this.ensureTempDir();
		const filePath = this.nextTempFile(extension);
		await fs.promises.writeFile(filePath, buffer);
		if (signal?.aborted) {
			await this.removeFileSafe(filePath);
			throw createAbortError();
		}
		return { path: filePath, text, engineLabel, temporary: true };
	}

	private async synthesizeEdge(text: string, config: RadioConfig, signal?: AbortSignal): Promise<SynthesizedClip> {
		const voice = resolveVoiceForProvider('edge', config.ttsVoice);
		const speed = clamp(Number(config.ttsSpeed ?? 1.0), 0.5, 2.0);
		const buffer = await synthesizeEdgeSpeech({
			text,
			voice,
			speed,
			volume: voiceGainFromConfig(config),
			signal,
			transport: this.opts.edgeTransport,
		});
		if (signal?.aborted) {
			throw createAbortError();
		}
		if (buffer.length === 0) {
			throw new Error('empty Edge TTS audio response');
		}
		return this.saveTempAudio(buffer, 'mp3', text, `Edge ${shortVoiceLabel(voice)}`, signal);
	}

	private async synthesizeAzure(text: string, config: RadioConfig, signal?: AbortSignal): Promise<SynthesizedClip> {
		const apiKey = config.ttsApiKey?.trim() || '';
		if (!apiKey) {
			throw new Error('Azure TTS requires music.radio.ttsApiKey');
		}
		const region = config.ttsRegion?.trim() || 'eastasia';
		let endpoint = config.ttsBaseUrl?.trim() || '';
		if (endpoint) {
			const trimmed = endpoint.replace(/\/+$/, '');
			endpoint = /\/v1$/i.test(trimmed) || /cognitiveservices\/v1$/i.test(trimmed)
				? trimmed
				: `${trimmed}/cognitiveservices/v1`;
		} else {
			endpoint = `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`;
		}
		const voice = resolveVoiceForProvider('azure', config.ttsVoice);
		const langMatch = /^([a-z]{2,3}-[A-Z]{2})/.exec(voice);
		const lang = langMatch ? langMatch[1] : 'zh-CN';
		const rate = formatProsodyRate(Number(config.ttsSpeed ?? 1.0));
		const volAttr = formatProsodyVolume(voiceGainFromConfig(config));
		const style = config.ttsStyle?.trim() || '';
		const buildSsml = (withStyle: boolean): string => {
			const prosody = `<prosody rate="${escapeXml(rate)}" volume="${escapeXml(volAttr)}">${escapeXml(text)}</prosody>`;
			const styled =
				withStyle && style
					? `<mstts:express-as style="${escapeXml(style)}">${prosody}</mstts:express-as>`
					: prosody;
			return (
				'<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" ' +
				'xmlns:mstts="https://www.w3.org/2001/mstts" ' +
				`xml:lang="${escapeXml(lang)}">` +
				`<voice name="${escapeXml(voice)}">${styled}</voice></speak>`
			);
		};
		const headers: Record<string, string> = {
			'Ocp-Apim-Subscription-Key': apiKey,
			'Content-Type': 'application/ssml+xml',
			'X-Microsoft-OutputFormat': 'audio-24khz-96kbitrate-mono-mp3',
			'User-Agent': 'vscode-music-player-radio',
		};
		let result = await this.postTts(endpoint, buildSsml(Boolean(style)), headers, signal);
		if (result.status === 400 && style) {
			result = await this.postTts(endpoint, buildSsml(false), headers, signal);
		}
		if (!result.ok) {
			const detail = result.text ? `: ${result.text.slice(0, 200)}` : '';
			throw new Error(`Azure TTS HTTP ${result.status}${detail}`);
		}
		if (result.buffer.length === 0) {
			throw new Error('empty Azure TTS audio response');
		}
		return this.saveTempAudio(result.buffer, 'mp3', text, `Azure ${shortVoiceLabel(voice)}`, signal);
	}

	private async synthesizeGoogle(text: string, config: RadioConfig, signal?: AbortSignal): Promise<SynthesizedClip> {
		const apiKey = config.ttsApiKey?.trim() || '';
		if (!apiKey) {
			throw new Error('Google Cloud TTS requires music.radio.ttsApiKey');
		}
		const voice = resolveVoiceForProvider('google', config.ttsVoice);
		const langMatch = /^([a-z]{2,3}-[A-Z]{2})/.exec(voice);
		const languageCode = langMatch ? langMatch[1] : 'cmn-CN';
		let endpoint = config.ttsBaseUrl?.trim() || '';
		if (endpoint) {
			if (!endpoint.includes(':synthesize')) {
				endpoint = `${endpoint.replace(/\/+$/, '')}/v1/text:synthesize`;
			}
		} else {
			endpoint = 'https://texttospeech.googleapis.com/v1/text:synthesize';
		}
		let url = endpoint;
		const headers: Record<string, string> = { 'Content-Type': 'application/json' };
		if (apiKey.startsWith('ya29.')) {
			headers.Authorization = `Bearer ${apiKey}`;
		} else {
			url += `${url.includes('?') ? '&' : '?'}key=${encodeURIComponent(apiKey)}`;
		}
		const speed = clamp(Number(config.ttsSpeed ?? 1.0), 0.25, 2.0);
		const volumeGainDb = clamp(5 + (voiceGainFromConfig(config) - 1) * 8, -12, 10);
		const buildBody = (withRate: boolean): string =>
			JSON.stringify({
				input: { text },
				voice: { languageCode, name: voice },
				audioConfig: {
					audioEncoding: 'MP3',
					...(withRate ? { speakingRate: speed, volumeGainDb } : {}),
				},
			});
		let result = await this.postTts(url, buildBody(true), headers, signal);
		if (result.status === 400 && (speed !== 1 || volumeGainDb !== 0)) {
			result = await this.postTts(url, buildBody(false), headers, signal);
		}
		if (!result.ok) {
			const detail = result.text ? `: ${result.text.slice(0, 200)}` : '';
			throw new Error(`Google TTS HTTP ${result.status}${detail}`);
		}
		let parsed: { audioContent?: string };
		try {
			parsed = JSON.parse(result.text) as { audioContent?: string };
		} catch {
			throw new Error('Google TTS returned invalid JSON');
		}
		const audio = Buffer.from(parsed.audioContent || '', 'base64');
		if (audio.length === 0) {
			throw new Error('empty Google TTS audio response');
		}
		return this.saveTempAudio(audio, 'mp3', text, `Google ${voice}`, signal);
	}

	private async synthesizeDashScope(
		text: string,
		config: RadioConfig,
		signal?: AbortSignal,
	): Promise<SynthesizedClip> {
		const apiKey = config.ttsApiKey?.trim() || '';
		if (!apiKey) {
			throw new Error('DashScope TTS requires music.radio.ttsApiKey');
		}
		const model = config.ttsModel?.trim() || 'qwen-audio-3.1-tts-flash';
		const voice = resolveDashScopeVoice(model, config.ttsVoice);
		const urls = normalizeDashScopeSpeechUrls(config.ttsBaseUrl || '', model);
		const headers: Record<string, string> = {
			Authorization: `Bearer ${apiKey}`,
			'Content-Type': 'application/json',
			Accept: 'application/json',
		};
		const buildPrimaryBody = (url: string): string =>
			/SpeechSynthesizer$/i.test(url)
				? JSON.stringify({ model, input: { text, voice, format: 'wav', sample_rate: 24000 } })
				: JSON.stringify({ model, input: { text, voice, language_type: 'Chinese' } });
		const minimalBody = JSON.stringify({ model, input: { text, voice } });

		let result: { status: number; ok: boolean; buffer: Buffer; text: string } | undefined;
		for (let index = 0; index < urls.length; index += 1) {
			const url = urls[index];
			let current = await this.postTts(url, buildPrimaryBody(url), headers, signal);
			if (current.status === 400) {
				current = await this.postTts(url, minimalBody, headers, signal);
			}
			if (current.status === 404 && index < urls.length - 1) {
				continue;
			}
			result = current;
			break;
		}
		if (!result) {
			throw new Error('DashScope TTS request failed');
		}
		if (!result.ok) {
			let detail = '';
			try {
				const parsedErr = JSON.parse(result.text) as {
					message?: unknown;
					error?: unknown;
					code?: unknown;
				};
				const errObj = parsedErr?.error;
				if (typeof parsedErr?.message === 'string') {
					detail = parsedErr.message;
				} else if (errObj && typeof errObj === 'object') {
					const errMessage = (errObj as Record<string, unknown>).message;
					if (typeof errMessage === 'string') {
						detail = errMessage;
					}
				} else if (typeof errObj === 'string') {
					detail = errObj;
				}
				if (!detail && typeof parsedErr?.code === 'string') {
					detail = parsedErr.code;
				}
			} catch {
				detail = result.text;
			}
			if (!detail) {
				detail = result.text;
			}
			detail = detail.replace(/\s+/g, ' ').trim().slice(0, 200);
			throw new Error(
				detail ? `DashScope TTS HTTP ${result.status}: ${detail}` : `DashScope TTS HTTP ${result.status}`,
			);
		}

		let parsed: { output?: { audio?: { data?: unknown; url?: unknown } } };
		try {
			parsed = JSON.parse(result.text) as typeof parsed;
		} catch {
			throw new Error('DashScope TTS returned invalid JSON');
		}
		const audio = parsed.output?.audio;
		const audioData = typeof audio?.data === 'string' ? audio.data.trim() : '';
		const audioUrl = typeof audio?.url === 'string' ? audio.url.trim() : '';

		let buffer: Buffer;
		let ext: 'mp3' | 'wav';
		if (audioData) {
			buffer = Buffer.from(audioData, 'base64');
			ext = buffer.slice(0, 4).toString('ascii') === 'RIFF' ? 'wav' : 'mp3';
		} else if (audioUrl) {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), CLOUD_TTS_TIMEOUT_MS);
			const onOuter = () => controller.abort();
			if (signal) {
				if (signal.aborted) {
					controller.abort();
				} else {
					signal.addEventListener('abort', onOuter, { once: true });
				}
			}
			const combined = controller.signal;
			try {
				const dlResponse = await raceAbort(
					fetch(audioUrl, { method: 'GET', signal: combined }),
					combined,
				);
				const dlStatus = typeof dlResponse?.status === 'number' ? dlResponse.status : 0;
				const dlOk = Boolean(dlResponse) && dlResponse.ok !== false && dlStatus >= 200 && dlStatus < 300;
				if (!dlResponse || !dlOk) {
					throw new Error(`DashScope audio download failed (HTTP ${dlStatus})`);
				}
				const candidate = dlResponse as unknown as {
					arrayBuffer?: () => Promise<ArrayBuffer>;
					text?: () => Promise<string>;
				};
				if (typeof candidate.arrayBuffer === 'function') {
					buffer = Buffer.from(await raceAbort(candidate.arrayBuffer(), combined));
				} else if (typeof candidate.text === 'function') {
					buffer = Buffer.from(await raceAbort(candidate.text(), combined));
				} else {
					buffer = Buffer.alloc(0);
				}
				if (buffer.length === 0) {
					throw new Error('DashScope audio download returned empty audio');
				}
				const contentType = (dlResponse.headers?.get?.('content-type') || '').toLowerCase();
				let pathname = '';
				try {
					pathname = new URL(audioUrl).pathname.toLowerCase();
				} catch {
					pathname = '';
				}
				if (contentType.includes('wav')) {
					ext = 'wav';
				} else if (contentType.includes('mpeg') || contentType.includes('mp3')) {
					ext = 'mp3';
				} else if (/\.wav$/i.test(pathname)) {
					ext = 'wav';
				} else if (/\.mp3$/i.test(pathname)) {
					ext = 'mp3';
				} else {
					ext = buffer.slice(0, 4).toString('ascii') === 'RIFF' ? 'wav' : 'mp3';
				}
			} finally {
				clearTimeout(timer);
				signal?.removeEventListener('abort', onOuter);
			}
		} else {
			throw new Error('DashScope TTS returned no audio URL or data');
		}

		const gainApplied = ext === 'wav';
		if (gainApplied) {
			buffer = normalizeWavBuffer(buffer, voiceGainFromConfig(config));
		}
		const clip = await this.saveTempAudio(buffer, ext, text, `DashScope · ${model}/${voice}`, signal);
		return gainApplied ? { ...clip, gainApplied: true } : clip;
	}

	private async synthesizeOpenAi(text: string, config: RadioConfig, signal?: AbortSignal): Promise<SynthesizedClip> {
		const url = normalizeSpeechUrl(config.ttsBaseUrl);
		const apiKey = config.ttsApiKey?.trim() || config.llmApiKey?.trim() || '';
		const model = config.ttsModel?.trim() || 'tts-1';
		const voice = resolveVoiceForProvider('openai', config.ttsVoice);
		const speed = clamp(Number(config.ttsSpeed ?? 1.0), 0.75, 1.4);

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), CLOUD_TTS_TIMEOUT_MS);
		const onOuter = () => controller.abort();
		if (signal) {
			if (signal.aborted) {
				controller.abort();
			} else {
				signal.addEventListener('abort', onOuter, { once: true });
			}
		}
		const combined = controller.signal;
		try {
			const headers: Record<string, string> = { 'Content-Type': 'application/json' };
			if (apiKey) {
				headers.Authorization = `Bearer ${apiKey}`;
			}
			const response = await raceAbort(
				fetch(url, {
					method: 'POST',
					headers,
					body: JSON.stringify({
						model,
						input: text,
						voice,
						speed,
						response_format: 'mp3',
					}),
					signal: combined,
				}),
				combined,
			);
			if (!response || response.ok === false) {
				const status = response?.status ?? 0;
				let detail = '';
				try {
					const raw = await readOpenAiErrorBody(response, combined);
					const trimmed = raw.trim();
					if (trimmed) {
						try {
							const parsed = JSON.parse(trimmed) as {
								error?: { message?: unknown } | string;
								message?: unknown;
							};
							if (typeof parsed?.error === 'string') {
								detail = parsed.error;
							} else if (typeof parsed?.error?.message === 'string') {
								detail = parsed.error.message;
							} else if (typeof parsed?.message === 'string') {
								detail = parsed.message;
							}
						} catch {
							detail = trimmed;
						}
					}
				} catch {
					// ignore body read failures
				}
				detail = detail.replace(/\s+/g, ' ').trim().slice(0, 200);
				throw new Error(detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`);
			}
			let buffer: Buffer;
			if (typeof (response as unknown as { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer === 'function') {
				buffer = Buffer.from(await raceAbort(response.arrayBuffer(), combined));
			} else {
				buffer = Buffer.from(await raceAbort(response.text(), combined));
			}
			if (buffer.length === 0) {
				throw new Error('empty TTS audio response');
			}
			if (signal?.aborted) {
				throw createAbortError();
			}
			await this.ensureTempDir();
			const filePath = this.nextTempFile('mp3');
			await fs.promises.writeFile(filePath, buffer);
			if (signal?.aborted) {
				await this.removeFileSafe(filePath);
				throw createAbortError();
			}
			return {
				path: filePath,
				text,
				engineLabel: `OpenAI TTS · ${model}/${voice}`,
				temporary: true,
			};
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener('abort', onOuter);
		}
	}

	private async synthesizeWindows(text: string, config: RadioConfig, signal?: AbortSignal): Promise<SynthesizedClip> {
		await this.ensureTempDir();
		const outPath = this.nextTempFile('wav');
		const speed = clamp(Number(config.ttsSpeed ?? 1.0), 0.75, 1.4);
		const helper = this.getHelper();
		const callPromise = helper.call<{ path?: string; voice?: string; bytes?: number }>(
			'speakSystem',
			{
				text,
				voice: config.ttsVoice?.trim() || '',
				speed,
				outPath: toHelperPath(outPath),
			},
			45_000,
		);
		const result = signal ? await raceAbort(callPromise, signal) : await callPromise;
		if (signal?.aborted) {
			await this.removeFileSafe(outPath);
			throw createAbortError();
		}
		if (!fs.existsSync(outPath)) {
			throw new Error('system voice produced no audio file');
		}
		const gainApplied = await normalizeWavFile(outPath, voiceGainFromConfig(config));
		if (signal?.aborted) {
			await this.removeFileSafe(outPath);
			throw createAbortError();
		}
		return {
			path: outPath,
			text,
			engineLabel: result?.voice?.trim() || 'Windows 系统语音',
			temporary: true,
			gainApplied,
		};
	}

	private async synthesizeMac(text: string, config: RadioConfig, signal?: AbortSignal): Promise<SynthesizedClip> {
		await this.ensureTempDir();
		const outPath = this.nextTempFile('aiff');
		const speed = clamp(Number(config.ttsSpeed ?? 1.0), 0.75, 1.4);
		const rate = String(Math.round(185 * speed));
		const requestedVoice = config.ttsVoice?.trim() || 'Tingting';
		let labelVoice = requestedVoice;
		let result = await this.runCommand(
			'say',
			['-v', requestedVoice, '-r', rate, '-o', outPath, '--', text],
			signal,
		);
		if (signal?.aborted) {
			await this.removeFileSafe(outPath);
			throw createAbortError();
		}
		if (!result.started || result.code !== 0 || !fs.existsSync(outPath)) {
			result = await this.runCommand('say', ['-r', rate, '-o', outPath, '--', text], signal);
			labelVoice = '系统默认语音';
		}
		if (signal?.aborted) {
			await this.removeFileSafe(outPath);
			throw createAbortError();
		}
		if (!result.started || result.code !== 0 || !fs.existsSync(outPath)) {
			throw new Error(result.error ? result.error.message : `say exited with code ${result.code}`);
		}
		return {
			path: outPath,
			text,
			engineLabel: `macOS ${labelVoice}`,
			temporary: true,
		};
	}

	async play(clip: SynthesizedClip, volume: number, signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) {
			return;
		}
		if (clip.textOnly || !clip.path) {
			await this.waitReadingTime(clip.text, signal);
			return;
		}
		const effectivePlayVol = clip.gainApplied ? 1.0 : volume;
		if (this.useWindows()) {
			try {
				await this.playWindows(clip, clamp(effectivePlayVol, 0, 1), signal);
			} catch (error) {
				if (signal?.aborted || isAbortError(error)) {
					return;
				}
				diagnostics.warn('radio-tts', `Windows audio playback failed: ${errorMessage(error)}`);
				await this.waitReadingTime(clip.text, signal);
			}
			return;
		}
		if (process.platform === 'darwin') {
			try {
				await this.playCommand('afplay', ['-v', String(clamp(effectivePlayVol, 0, 1.5)), clip.path], signal);
			} catch (error) {
				if (signal?.aborted || isAbortError(error)) {
					return;
				}
				diagnostics.warn('radio-tts', `afplay failed: ${errorMessage(error)}`);
				await this.waitReadingTime(clip.text, signal);
			}
			return;
		}

		const candidates: [string, string[]][] = [
			['ffplay', ['-nodisp', '-autoexit', '-loglevel', 'quiet', clip.path]],
			['mpv', ['--no-video', '--really-quiet', clip.path]],
			['aplay', ['-q', clip.path]],
		];
		for (const [command, args] of candidates) {
			if (signal?.aborted) {
				return;
			}
			const result = await this.runCommand(command, args, signal);
			if (result.started) {
				return;
			}
			if (result.error && result.error.code !== 'ENOENT') {
				diagnostics.warn('radio-tts', `${command} failed: ${result.error.message}`);
				return;
			}
		}
		await this.waitReadingTime(clip.text, signal);
	}

	private async playWindows(clip: SynthesizedClip, volume: number, signal?: AbortSignal): Promise<void> {
		if (!clip.path) {
			return;
		}
		const helper = this.getHelper();
		const onAbort = () => {
			if (helper.isRunning) {
				void helper.call('stop', {}, 5000).catch(() => undefined);
			}
		};
		if (signal) {
			signal.addEventListener('abort', onAbort, { once: true });
		}
		const timeoutMs = Math.max(120_000, Math.min(600_000, clip.text.length * 400));
		try {
			await helper.call(
				'playFile',
				{ path: toHelperPath(clip.path), volume: clamp(volume, 0, 1) },
				timeoutMs,
			);
		} finally {
			signal?.removeEventListener('abort', onAbort);
		}
	}

	private async playCommand(command: string, args: string[], signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) {
			return;
		}
		const result = await this.runCommand(command, args, signal);
		if (signal?.aborted || result.aborted) {
			return;
		}
		if (!result.started) {
			throw result.error ?? new Error(`${command} is not available`);
		}
		if (result.code !== 0) {
			throw new Error(`${command} exited with code ${result.code}`);
		}
	}

	private runCommand(command: string, args: string[], signal?: AbortSignal): Promise<CommandResult> {
		return new Promise<CommandResult>((resolve) => {
			if (signal?.aborted) {
				resolve({ started: false, code: null, aborted: true });
				return;
			}
			let child: ChildProcess;
			try {
				child = spawn(command, args, { stdio: 'ignore', windowsHide: true });
			} catch (error) {
				resolve({ started: false, code: null, aborted: false, error: error as NodeJS.ErrnoException });
				return;
			}
			let settled = false;
			let started = false;
			let stopped = false;
			const finish = (result: CommandResult) => {
				if (settled) {
					return;
				}
				settled = true;
				signal?.removeEventListener('abort', onAbort);
				if (this.activeChild === child) {
					this.activeChild = undefined;
				}
				resolve(result);
			};
			const onAbort = () => {
				stopped = true;
				try {
					child.kill('SIGTERM');
				} catch {
					// ignore
				}
			};
			signal?.addEventListener('abort', onAbort, { once: true });
			child.once('spawn', () => {
				started = true;
				if (!this.disposed) {
					this.activeChild = child;
				}
			});
			child.once('error', (error) => {
				finish({ started, code: null, aborted: stopped, error: error as NodeJS.ErrnoException });
			});
			child.once('exit', (code) => {
				finish({ started, code, aborted: stopped || Boolean(signal?.aborted) });
			});
		});
	}

	private async waitReadingTime(text: string, signal?: AbortSignal): Promise<void> {
		const duration = Math.min(12000, Math.max(2500, text.length * 140));
		await sleepResolveOnAbort(duration, signal);
	}

	stop(): void {
		const child = this.activeChild;
		this.activeChild = undefined;
		if (child) {
			try {
				child.kill('SIGTERM');
			} catch {
				// ignore
			}
		}
		const helper = this.helper;
		if (helper && helper.isRunning) {
			void helper.call('stop', {}, 4000).catch(() => undefined);
		}
	}

	async cleanupClip(clip: SynthesizedClip | undefined): Promise<void> {
		if (!clip || !clip.temporary || !clip.path) {
			return;
		}
		const resolved = path.resolve(clip.path);
		const root = path.resolve(this.tempDir);
		if (resolved !== root && !resolved.startsWith(root + path.sep)) {
			return;
		}
		await this.removeFileSafe(resolved);
	}

	dispose(): void {
		this.disposed = true;
		this.stop();
		const helper = this.helper;
		this.helper = undefined;
		if (helper) {
			helper.dispose();
		}
	}
}
