import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { diagnostics } from '../diagnostics';
import { isWsl } from '../shared-paths';
import { powershellPath, toWindowsPath } from '../play/bridge';
import type { RadioConfig, RadioTtsProvider } from './types';
import { normalizeWavFile } from './audio-gain';
import type { EdgeWsTransport } from './tts-edge';
import {
	getTtsProviderAdapter,
	normalizeDashScopeSpeechUrls,
	resolveDashScopeVoice,
	resolveVoiceForProvider,
	shortVoiceLabel,
} from './tts-providers';

export {
	normalizeDashScopeSpeechUrls,
	resolveDashScopeVoice,
	resolveVoiceForProvider,
	shortVoiceLabel,
};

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
		const adapter = getTtsProviderAdapter(provider);
		let cloudFallbackReason: string | undefined;
		if (adapter.synthesize && adapter.isUsable(config)) {
			try {
				return await adapter.synthesize({
					text,
					config,
					signal,
					voiceGain: voiceGainFromConfig(config),
					edgeTransport: this.opts.edgeTransport,
					postTts: (url, body, headers, sig, timeoutMs) =>
						this.postTts(url, body, headers, sig, timeoutMs),
					saveTempAudio: (buffer, extension, txt, engineLabel, sig) =>
						this.saveTempAudio(buffer, extension, txt, engineLabel, sig),
					fetchBinary: (url, sig, timeoutMs) => this.fetchBinary(url, sig, timeoutMs),
				});
			} catch (error) {
				if (signal?.aborted || isAbortError(error)) {
					throw createAbortError();
				}
				diagnostics.error(
					'radio-tts',
					`${adapter.displayName} TTS failed, falling back to system voice: ${errorMessage(error)}`,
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

	private async fetchBinary(
		url: string,
		signal: AbortSignal | undefined,
		timeoutMs = CLOUD_TTS_TIMEOUT_MS,
	): Promise<{ status: number; ok: boolean; buffer: Buffer; contentType: string }> {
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
			const response = await raceAbort(fetch(url, { method: 'GET', signal: combined }), combined);
			const status = typeof response?.status === 'number' ? response.status : 0;
			const ok = Boolean(response) && response.ok !== false && status >= 200 && status < 300;
			let buffer: Buffer;
			const candidate = response as unknown as {
				arrayBuffer?: () => Promise<ArrayBuffer>;
				text?: () => Promise<string>;
			};
			if (typeof candidate?.arrayBuffer === 'function') {
				buffer = Buffer.from(await raceAbort(candidate.arrayBuffer(), combined));
			} else if (typeof candidate?.text === 'function') {
				buffer = Buffer.from(await raceAbort(candidate.text(), combined));
			} else {
				buffer = Buffer.alloc(0);
			}
			const contentType = (response?.headers?.get?.('content-type') || '').toLowerCase();
			return { status, ok, buffer, contentType };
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
