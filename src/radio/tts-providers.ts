import { normalizeWavBuffer } from './audio-gain';
import {
	escapeXml,
	formatProsodyRate,
	formatProsodyVolume,
	synthesizeEdgeSpeech,
	type EdgeWsTransport,
} from './tts-edge';
import type { RadioConfig, RadioTtsProvider } from './types';

export interface TtsProbeOption {
	value: string;
	label: string;
	group?: string;
	styles?: string[];
}

export interface TtsProbeRequest {
	target: 'tts' | 'llm';
	providerId?: string;
	provider?: RadioTtsProvider;
	baseUrl?: string;
	apiKey?: string;
	region?: string;
	model?: string;
}

export interface TtsProbeResult {
	target: 'tts' | 'llm';
	provider?: RadioTtsProvider;
	ok: boolean;
	models: TtsProbeOption[];
	recommendedModels: TtsProbeOption[];
	voices: TtsProbeOption[];
	modelsSource: 'api' | 'none';
	voicesSource: 'api' | 'vendor-preset' | 'builtin' | 'none';
	vendorHint?: string;
	summary: string;
	error?: string;
}

export interface TtsHttpResponse {
	status: number;
	ok: boolean;
	buffer: Buffer;
	text: string;
}

export interface TtsClipResult {
	path?: string;
	text: string;
	engineLabel: string;
	temporary: boolean;
	textOnly?: boolean;
	fallbackReason?: string;
	gainApplied?: boolean;
}

export interface TtsSynthesisContext {
	text: string;
	config: RadioConfig;
	signal?: AbortSignal;
	voiceGain: number;
	edgeTransport?: EdgeWsTransport;
	postTts(
		url: string,
		body: string,
		headers: Record<string, string>,
		signal: AbortSignal | undefined,
		timeoutMs?: number,
	): Promise<TtsHttpResponse>;
	saveTempAudio(
		buffer: Buffer,
		extension: string,
		text: string,
		engineLabel: string,
		signal?: AbortSignal,
	): Promise<TtsClipResult>;
	fetchBinary(url: string, signal?: AbortSignal, timeoutMs?: number): Promise<{
		status: number;
		ok: boolean;
		buffer: Buffer;
		contentType: string;
	}>;
}

export interface TtsProbeFetchResult {
	ok: boolean;
	status: number;
	data: unknown;
	text: string;
	error?: string;
}

export interface TtsProbeHelpers {
	fetchJson(url: string, headers: Record<string, string>): Promise<TtsProbeFetchResult>;
	resolveSavedTtsKey(provider: RadioTtsProvider, requestedBaseUrl: string, savedConfig: RadioConfig, providerId?: string): string;
	extractErrorDetail(data: unknown, rawText: string): string;
}

export interface TtsProviderAdapter {
	readonly id: RadioTtsProvider;
	readonly displayName: string;
	readonly shortLabel: string;
	readonly defaultModel: string;
	readonly defaultVoice: string;
	readonly defaultRegion?: string;
	readonly requiresApiKey: boolean;
	readonly supportsProbe: boolean;
	inferName(baseUrl?: string): string;
	isUsable(config: RadioConfig): boolean;
	resolveVoice(rawVoice: string | undefined, model?: string): string;
	synthesize?(ctx: TtsSynthesisContext): Promise<TtsClipResult>;
	probe(request: TtsProbeRequest, savedConfig: RadioConfig, helpers: TtsProbeHelpers): Promise<TtsProbeResult>;
}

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

export function shortVoiceLabel(voice: string): string {
	return SHORT_VOICE_LABELS[voice] ?? voice;
}

export const ELEVENLABS_MODELS: Array<[string, string]> = [
	['eleven_multilingual_v2', 'eleven_multilingual_v2 · 多语种旗舰（中文自然推荐）'],
	['eleven_flash_v2_5', 'eleven_flash_v2_5 · 超低延迟 / 32 语种'],
	['eleven_turbo_v2_5', 'eleven_turbo_v2_5 · 高速均衡 / 32 语种'],
	['eleven_v3', 'eleven_v3 · 最新高表现力模型'],
];

export const ELEVENLABS_VOICES: Array<[string, string]> = [
	['21m00Tcm4TlvDq8ikWAM', 'Rachel · 温暖叙事女声'],
	['EXAVITQu4vr4xnSDxMaL', 'Sarah · 自然亲切女声'],
	['Xb7hH8MSUJpSbSDYk0k2', 'Alice · 清晰播报女声'],
	['FGY2WhTYpPnrIDTdsKH5', 'Laura · 灵动活泼女声'],
	['pNInz6obpgDQGcFmaJgB', 'Adam · 沉稳播音男声'],
	['nPczCjzI2devNBz1zQrb', 'Brian · 深沉叙事男声'],
	['cjVigY5qzO86Huf0OWal', 'Eric · 友好自然男声'],
	['JBFqnCBsd6RMkjVDRZzb', 'George · 温暖磁性男声'],
];

const ELEVENLABS_VOICE_LABELS = new Map<string, string>(
	ELEVENLABS_VOICES.map(([id, label]) => [id, label.split(' · ')[0]]),
);

export const DEFAULT_ELEVENLABS_VOICE_ID = '21m00Tcm4TlvDq8ikWAM';
export const DEFAULT_ELEVENLABS_MODEL_ID = 'eleven_multilingual_v2';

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

export function normalizeElevenLabsBaseUrl(baseUrl?: string): string {
	let root = (baseUrl || '').trim().replace(/\/+$/, '');
	if (!root) {
		return 'https://api.elevenlabs.io';
	}
	root = root.replace(/\/v1\/(?:text-to-speech(?:\/[^/?#]+)?|voices|models)$/i, '');
	root = root.replace(/\/v1$/i, '');
	return root.replace(/\/+$/, '') || 'https://api.elevenlabs.io';
}

export function resolveElevenLabsVoice(rawVoice: string | undefined): string {
	const voice = rawVoice?.trim() ?? '';
	if (
		!voice ||
		MICROSOFT_NEURAL_VOICE_RE.test(voice) ||
		GOOGLE_VOICE_RE.test(voice) ||
		voice.includes('Microsoft Server Speech') ||
		voice === 'alloy'
	) {
		return DEFAULT_ELEVENLABS_VOICE_ID;
	}
	return voice;
}

export function extractElevenLabsError(rawText: string): string {
	const trimmed = (rawText || '').trim();
	if (!trimmed) {
		return '';
	}
	try {
		const parsed = JSON.parse(trimmed) as {
			detail?: { message?: unknown; status?: unknown } | string;
			message?: unknown;
			error?: { message?: unknown } | string;
		};
		if (typeof parsed.detail === 'string' && parsed.detail.trim()) {
			return parsed.detail.trim().slice(0, 200);
		}
		if (parsed.detail && typeof parsed.detail === 'object') {
			const msg = typeof parsed.detail.message === 'string' ? parsed.detail.message.trim() : '';
			const status = typeof parsed.detail.status === 'string' ? parsed.detail.status.trim() : '';
			if (msg) {
				return msg.slice(0, 200);
			}
			if (status) {
				return status.slice(0, 200);
			}
		}
		if (typeof parsed.message === 'string' && parsed.message.trim()) {
			return parsed.message.trim().slice(0, 200);
		}
		if (typeof parsed.error === 'string' && parsed.error.trim()) {
			return parsed.error.trim().slice(0, 200);
		}
		if (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string') {
			return parsed.error.message.trim().slice(0, 200);
		}
	} catch {
		// fall through to raw snippet
	}
	return trimmed.replace(/\s+/g, ' ').slice(0, 200);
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

function normalizeOpenAiSpeechUrl(baseUrl: string): string {
	const trimmed = baseUrl.trim().replace(/\/+$/, '');
	if (trimmed.endsWith('/audio/speech')) {
		return trimmed;
	}
	return `${trimmed}/audio/speech`;
}

// ---------- Adapter implementations ----------

const edgeAdapter: TtsProviderAdapter = {
	id: 'edge',
	displayName: 'Edge',
	shortLabel: 'Edge TTS',
	defaultModel: '',
	defaultVoice: 'zh-CN-XiaoxiaoNeural',
	requiresApiKey: false,
	supportsProbe: true,
	inferName: () => 'Edge 免费语音',
	isUsable: () => true,
	resolveVoice(rawVoice) {
		const voice = rawVoice?.trim() ?? '';
		if (voice && (MICROSOFT_NEURAL_VOICE_RE.test(voice) || voice.includes('Microsoft Server Speech'))) {
			return voice;
		}
		return 'zh-CN-XiaoxiaoNeural';
	},
	async synthesize(ctx) {
		const voice = this.resolveVoice(ctx.config.ttsVoice);
		const speed = clamp(Number(ctx.config.ttsSpeed ?? 1.0), 0.5, 2.0);
		const buffer = await synthesizeEdgeSpeech({
			text: ctx.text,
			voice,
			speed,
			volume: ctx.voiceGain,
			signal: ctx.signal,
			transport: ctx.edgeTransport,
		});
		if (ctx.signal?.aborted) {
			throw createAbortError();
		}
		if (buffer.length === 0) {
			throw new Error('empty Edge TTS audio response');
		}
		return ctx.saveTempAudio(buffer, 'mp3', ctx.text, `Edge ${shortVoiceLabel(voice)}`, ctx.signal);
	},
	async probe() {
		throw new Error('edge probe delegated to probe.ts');
	},
};

const azureAdapter: TtsProviderAdapter = {
	id: 'azure',
	displayName: 'Azure',
	shortLabel: 'Azure',
	defaultModel: '',
	defaultVoice: 'zh-CN-XiaoxiaoNeural',
	defaultRegion: 'eastasia',
	requiresApiKey: true,
	supportsProbe: true,
	inferName: () => 'Azure Speech',
	isUsable: () => true,
	resolveVoice(rawVoice) {
		return edgeAdapter.resolveVoice(rawVoice);
	},
	async synthesize(ctx) {
		const apiKey = ctx.config.ttsApiKey?.trim() || '';
		if (!apiKey) {
			throw new Error('Azure TTS requires music.radio.ttsApiKey');
		}
		const region = ctx.config.ttsRegion?.trim() || 'eastasia';
		let endpoint = ctx.config.ttsBaseUrl?.trim() || '';
		if (endpoint) {
			const trimmed = endpoint.replace(/\/+$/, '');
			endpoint =
				/\/v1$/i.test(trimmed) || /cognitiveservices\/v1$/i.test(trimmed)
					? trimmed
					: `${trimmed}/cognitiveservices/v1`;
		} else {
			endpoint = `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`;
		}
		const voice = this.resolveVoice(ctx.config.ttsVoice);
		const langMatch = /^([a-z]{2,3}-[A-Z]{2})/.exec(voice);
		const lang = langMatch ? langMatch[1] : 'zh-CN';
		const rate = formatProsodyRate(Number(ctx.config.ttsSpeed ?? 1.0));
		const volAttr = formatProsodyVolume(ctx.voiceGain);
		const style = ctx.config.ttsStyle?.trim() || '';
		const buildSsml = (withStyle: boolean): string => {
			const prosody = `<prosody rate="${escapeXml(rate)}" volume="${escapeXml(volAttr)}">${escapeXml(ctx.text)}</prosody>`;
			const styled =
				withStyle && style ? `<mstts:express-as style="${escapeXml(style)}">${prosody}</mstts:express-as>` : prosody;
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
		let result = await ctx.postTts(endpoint, buildSsml(Boolean(style)), headers, ctx.signal);
		if (result.status === 400 && style) {
			result = await ctx.postTts(endpoint, buildSsml(false), headers, ctx.signal);
		}
		if (!result.ok) {
			const detail = result.text ? `: ${result.text.slice(0, 200)}` : '';
			throw new Error(`Azure TTS HTTP ${result.status}${detail}`);
		}
		if (result.buffer.length === 0) {
			throw new Error('empty Azure TTS audio response');
		}
		return ctx.saveTempAudio(result.buffer, 'mp3', ctx.text, `Azure ${shortVoiceLabel(voice)}`, ctx.signal);
	},
	async probe() {
		throw new Error('azure probe delegated to probe.ts');
	},
};

const googleAdapter: TtsProviderAdapter = {
	id: 'google',
	displayName: 'Google',
	shortLabel: 'Google',
	defaultModel: '',
	defaultVoice: 'cmn-CN-Wavenet-A',
	requiresApiKey: true,
	supportsProbe: true,
	inferName: () => 'Google Cloud TTS',
	isUsable: () => true,
	resolveVoice(rawVoice) {
		const voice = rawVoice?.trim() ?? '';
		if (voice && GOOGLE_VOICE_RE.test(voice) && !/Neural$/i.test(voice)) {
			return voice;
		}
		return 'cmn-CN-Wavenet-A';
	},
	async synthesize(ctx) {
		const apiKey = ctx.config.ttsApiKey?.trim() || '';
		if (!apiKey) {
			throw new Error('Google Cloud TTS requires music.radio.ttsApiKey');
		}
		const voice = this.resolveVoice(ctx.config.ttsVoice);
		const langMatch = /^([a-z]{2,3}-[A-Z]{2})/.exec(voice);
		const languageCode = langMatch ? langMatch[1] : 'cmn-CN';
		let endpoint = ctx.config.ttsBaseUrl?.trim() || '';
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
		const speed = clamp(Number(ctx.config.ttsSpeed ?? 1.0), 0.25, 2.0);
		const volumeGainDb = clamp(5 + (ctx.voiceGain - 1) * 8, -12, 10);
		const buildBody = (withRate: boolean): string =>
			JSON.stringify({
				input: { text: ctx.text },
				voice: { languageCode, name: voice },
				audioConfig: {
					audioEncoding: 'MP3',
					...(withRate ? { speakingRate: speed, volumeGainDb } : {}),
				},
			});
		let result = await ctx.postTts(url, buildBody(true), headers, ctx.signal);
		if (result.status === 400 && (speed !== 1 || volumeGainDb !== 0)) {
			result = await ctx.postTts(url, buildBody(false), headers, ctx.signal);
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
		return ctx.saveTempAudio(audio, 'mp3', ctx.text, `Google ${voice}`, ctx.signal);
	},
	async probe() {
		throw new Error('google probe delegated to probe.ts');
	},
};

const dashScopeAdapter: TtsProviderAdapter = {
	id: 'dashscope',
	displayName: 'DashScope',
	shortLabel: 'DashScope',
	defaultModel: 'qwen-audio-3.1-tts-flash',
	defaultVoice: 'longanhuan_v3.1',
	requiresApiKey: true,
	supportsProbe: true,
	inferName: () => '阿里云百炼语音',
	isUsable: () => true,
	resolveVoice(rawVoice, model) {
		return resolveDashScopeVoice(model, rawVoice);
	},
	async synthesize(ctx) {
		const apiKey = ctx.config.ttsApiKey?.trim() || '';
		if (!apiKey) {
			throw new Error('DashScope TTS requires music.radio.ttsApiKey');
		}
		const model = ctx.config.ttsModel?.trim() || 'qwen-audio-3.1-tts-flash';
		const voice = resolveDashScopeVoice(model, ctx.config.ttsVoice);
		const urls = normalizeDashScopeSpeechUrls(ctx.config.ttsBaseUrl || '', model);
		const headers: Record<string, string> = {
			Authorization: `Bearer ${apiKey}`,
			'Content-Type': 'application/json',
			Accept: 'application/json',
		};
		const buildPrimaryBody = (url: string): string =>
			/SpeechSynthesizer$/i.test(url)
				? JSON.stringify({ model, input: { text: ctx.text, voice, format: 'wav', sample_rate: 24000 } })
				: JSON.stringify({ model, input: { text: ctx.text, voice, language_type: 'Chinese' } });
		const minimalBody = JSON.stringify({ model, input: { text: ctx.text, voice } });

		let result: TtsHttpResponse | undefined;
		for (let index = 0; index < urls.length; index += 1) {
			const url = urls[index];
			let current = await ctx.postTts(url, buildPrimaryBody(url), headers, ctx.signal);
			if (current.status === 400) {
				current = await ctx.postTts(url, minimalBody, headers, ctx.signal);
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
				const parsedErr = JSON.parse(result.text) as { message?: unknown; error?: unknown; code?: unknown };
				const errObj = parsedErr?.error;
				if (typeof parsedErr?.message === 'string') {
					detail = parsedErr.message;
				} else if (errObj && typeof errObj === 'object' && typeof (errObj as Record<string, unknown>).message === 'string') {
					detail = (errObj as Record<string, unknown>).message as string;
				} else if (typeof errObj === 'string') {
					detail = errObj;
				}
				if (!detail && typeof parsedErr?.code === 'string') {
					detail = parsedErr.code;
				}
			} catch {
				detail = result.text;
			}
			detail = (detail || result.text).replace(/\s+/g, ' ').trim().slice(0, 200);
			throw new Error(detail ? `DashScope TTS HTTP ${result.status}: ${detail}` : `DashScope TTS HTTP ${result.status}`);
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
			const dl = await ctx.fetchBinary(audioUrl, ctx.signal);
			if (!dl.ok) {
				throw new Error(`DashScope audio download failed (HTTP ${dl.status})`);
			}
			if (dl.buffer.length === 0) {
				throw new Error('DashScope audio download returned empty audio');
			}
			buffer = dl.buffer;
			let pathname = '';
			try {
				pathname = new URL(audioUrl).pathname.toLowerCase();
			} catch {
				pathname = '';
			}
			if (dl.contentType.includes('wav') || /\.wav$/i.test(pathname)) {
				ext = 'wav';
			} else if (dl.contentType.includes('mpeg') || dl.contentType.includes('mp3') || /\.mp3$/i.test(pathname)) {
				ext = 'mp3';
			} else {
				ext = buffer.slice(0, 4).toString('ascii') === 'RIFF' ? 'wav' : 'mp3';
			}
		} else {
			throw new Error('DashScope TTS returned no audio URL or data');
		}

		const gainApplied = ext === 'wav';
		if (gainApplied) {
			buffer = normalizeWavBuffer(buffer, ctx.voiceGain);
		}
		const clip = await ctx.saveTempAudio(buffer, ext, ctx.text, `DashScope · ${model}/${voice}`, ctx.signal);
		return gainApplied ? { ...clip, gainApplied: true } : clip;
	},
	async probe() {
		throw new Error('dashscope probe delegated to probe.ts');
	},
};

const elevenLabsAdapter: TtsProviderAdapter = {
	id: 'elevenlabs',
	displayName: 'ElevenLabs',
	shortLabel: 'ElevenLabs',
	defaultModel: DEFAULT_ELEVENLABS_MODEL_ID,
	defaultVoice: DEFAULT_ELEVENLABS_VOICE_ID,
	requiresApiKey: true,
	supportsProbe: true,
	inferName: () => 'ElevenLabs',
	isUsable: () => true,
	resolveVoice(rawVoice) {
		return resolveElevenLabsVoice(rawVoice);
	},
	async synthesize(ctx) {
		const apiKey = ctx.config.ttsApiKey?.trim() || '';
		if (!apiKey) {
			throw new Error('ElevenLabs TTS requires music.radio.ttsApiKey');
		}
		const root = normalizeElevenLabsBaseUrl(ctx.config.ttsBaseUrl);
		const model = ctx.config.ttsModel?.trim() || DEFAULT_ELEVENLABS_MODEL_ID;
		const voiceId = this.resolveVoice(ctx.config.ttsVoice);
		const speed = clamp(Number(ctx.config.ttsSpeed ?? 1.0), 0.7, 1.2);
		const url = `${root}/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`;
		const headers: Record<string, string> = {
			'xi-api-key': apiKey,
			'Content-Type': 'application/json',
			Accept: 'audio/mpeg',
		};
		const buildBody = (withSpeed: boolean): string =>
			JSON.stringify({
				text: ctx.text,
				model_id: model,
				voice_settings: {
					stability: 0.5,
					similarity_boost: 0.75,
					...(withSpeed ? { speed } : {}),
				},
			});

		let result = await ctx.postTts(url, buildBody(true), headers, ctx.signal);
		if ((result.status === 400 || result.status === 422) && speed !== 1.0) {
			result = await ctx.postTts(url, buildBody(false), headers, ctx.signal);
		}
		if (!result.ok) {
			const detail = extractElevenLabsError(result.text);
			throw new Error(detail ? `ElevenLabs TTS HTTP ${result.status}: ${detail}` : `ElevenLabs TTS HTTP ${result.status}`);
		}
		if (result.buffer.length === 0) {
			throw new Error('empty ElevenLabs TTS audio response');
		}
		const voiceLabel = ELEVENLABS_VOICE_LABELS.get(voiceId) || voiceId;
		return ctx.saveTempAudio(result.buffer, 'mp3', ctx.text, `ElevenLabs · ${voiceLabel}`, ctx.signal);
	},
	async probe(request, savedConfig, helpers) {
		const requestedBaseUrl = request.baseUrl?.trim() || '';
		const root = normalizeElevenLabsBaseUrl(requestedBaseUrl || savedConfig.ttsBaseUrl);
		const apiKey =
			request.apiKey?.trim() ||
			helpers.resolveSavedTtsKey('elevenlabs', requestedBaseUrl, savedConfig, request.providerId);
		const builtinModels: TtsProbeOption[] = ELEVENLABS_MODELS.map(([value, label]) => ({
			value,
			label,
			group: 'ElevenLabs 推荐模型',
		}));
		const builtinVoices: TtsProbeOption[] = ELEVENLABS_VOICES.map(([value, label]) => ({
			value,
			label,
			group: 'ElevenLabs 预置音色',
		}));
		const base: TtsProbeResult = {
			target: 'tts',
			provider: 'elevenlabs',
			ok: false,
			models: builtinModels,
			recommendedModels: builtinModels,
			voices: builtinVoices,
			modelsSource: 'none',
			voicesSource: 'builtin',
			vendorHint: 'ElevenLabs',
			summary: '',
		};
		if (!apiKey) {
			return {
				...base,
				summary: '请先填写 ElevenLabs API Key',
				error: '缺少 ElevenLabs API Key',
			};
		}
		const headers = {
			Accept: 'application/json',
			'xi-api-key': apiKey,
		};
		const [voicesRes, modelsRes] = await Promise.all([
			helpers.fetchJson(`${root}/v1/voices`, headers),
			helpers.fetchJson(`${root}/v1/models`, headers),
		]);
		if (!voicesRes.ok) {
			const detail = voicesRes.error || extractElevenLabsError(voicesRes.text) || helpers.extractErrorDetail(voicesRes.data, voicesRes.text);
			const error = voicesRes.status
				? `HTTP ${voicesRes.status}${detail ? `: ${detail}` : ''}`
				: detail || '探测请求失败';
			return { ...base, summary: `探测失败：${error}`, error };
		}

		// Parse voices: custom/cloned first, premade second
		const rawVoices =
			voicesRes.data &&
			typeof voicesRes.data === 'object' &&
			Array.isArray((voicesRes.data as Record<string, unknown>).voices)
				? ((voicesRes.data as Record<string, unknown>).voices as unknown[])
				: [];
		const customVoices: TtsProbeOption[] = [];
		const premadeVoices: TtsProbeOption[] = [];
		const seenVoiceIds = new Set<string>();
		for (const item of rawVoices) {
			if (!item || typeof item !== 'object') {
				continue;
			}
			const rec = item as Record<string, unknown>;
			const id = typeof rec.voice_id === 'string' ? rec.voice_id.trim() : '';
			if (!id || seenVoiceIds.has(id)) {
				continue;
			}
			seenVoiceIds.add(id);
			const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : id;
			const category = typeof rec.category === 'string' ? rec.category.trim().toLowerCase() : '';
			const labels = rec.labels && typeof rec.labels === 'object' ? (rec.labels as Record<string, unknown>) : {};
			const tags = [labels.accent, labels.gender, labels.description]
				.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
				.map((v) => v.trim())
				.slice(0, 2);
			const label = tags.length > 0 ? `${name} · ${tags.join(' / ')}` : name;
			const isPersonal = category === 'cloned' || category === 'generated' || category === 'professional';
			const option: TtsProbeOption = {
				value: id,
				label,
				group: isPersonal ? '我的音色 / Cloned' : 'ElevenLabs 音色库',
			};
			if (isPersonal) {
				customVoices.push(option);
			} else {
				premadeVoices.push(option);
			}
		}
		const voices = [...customVoices, ...premadeVoices];

		// Parse models (best-effort; scoped keys may not have models_read permission)
		let models: TtsProbeOption[] = builtinModels;
		let recommendedModels: TtsProbeOption[] = builtinModels;
		let modelsSource: 'api' | 'none' = 'none';
		if (modelsRes.ok && Array.isArray(modelsRes.data)) {
			const discovered: TtsProbeOption[] = [];
			const seenModelIds = new Set<string>();
			for (const item of modelsRes.data) {
				if (!item || typeof item !== 'object') {
					continue;
				}
				const rec = item as Record<string, unknown>;
				if (rec.can_do_text_to_speech === false) {
					continue;
				}
				const id = typeof rec.model_id === 'string' ? rec.model_id.trim() : '';
				if (!id || seenModelIds.has(id)) {
					continue;
				}
				seenModelIds.add(id);
				const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : id;
				discovered.push({
					value: id,
					label: name === id ? id : `${id} · ${name}`,
					group: /multilingual_v2|flash_v2_5|turbo_v2_5|eleven_v3/i.test(id)
						? 'ElevenLabs 推荐模型'
						: '其他语音模型',
				});
			}
			if (discovered.length > 0) {
				const preferred = discovered.filter((m) => m.group === 'ElevenLabs 推荐模型');
				const rest = discovered.filter((m) => m.group !== 'ElevenLabs 推荐模型');
				models = [...preferred, ...rest];
				recommendedModels = preferred.length > 0 ? preferred : discovered.slice(0, 4);
				modelsSource = 'api';
			}
		}

		return {
			...base,
			ok: true,
			models,
			recommendedModels,
			voices: voices.length > 0 ? voices : builtinVoices,
			modelsSource,
			voicesSource: voices.length > 0 ? 'api' : 'builtin',
			summary:
				modelsSource === 'api'
					? `已获取 ${voices.length} 个 ElevenLabs 音色，${models.length} 个语音模型`
					: `已获取 ${voices.length} 个 ElevenLabs 音色（内置推荐模型）`,
		};
	},
};

const openAiTtsAdapter: TtsProviderAdapter = {
	id: 'openai',
	displayName: 'OpenAI-compatible',
	shortLabel: 'OpenAI 兼容',
	defaultModel: 'tts-1',
	defaultVoice: 'alloy',
	requiresApiKey: true,
	supportsProbe: true,
	inferName(baseUrl = '') {
		const lower = (baseUrl || '').trim().toLowerCase();
		if (lower.includes('siliconflow')) {
			return '硅基流动语音';
		}
		if (lower.includes('dashscope') || lower.includes('aliyuncs')) {
			return '千问语音网关';
		}
		if (lower.includes('openai.com')) {
			return 'OpenAI TTS';
		}
		return 'OpenAI 兼容语音';
	},
	isUsable(config) {
		return Boolean(config.ttsBaseUrl?.trim());
	},
	resolveVoice(rawVoice) {
		return rawVoice?.trim() || 'alloy';
	},
	async synthesize(ctx) {
		const url = normalizeOpenAiSpeechUrl(ctx.config.ttsBaseUrl);
		const apiKey = ctx.config.ttsApiKey?.trim() || ctx.config.llmApiKey?.trim() || '';
		const model = ctx.config.ttsModel?.trim() || 'tts-1';
		const voice = this.resolveVoice(ctx.config.ttsVoice);
		const speed = clamp(Number(ctx.config.ttsSpeed ?? 1.0), 0.75, 1.4);
		const headers: Record<string, string> = { 'Content-Type': 'application/json' };
		if (apiKey) {
			headers.Authorization = `Bearer ${apiKey}`;
		}
		const result = await ctx.postTts(
			url,
			JSON.stringify({ model, input: ctx.text, voice, speed, response_format: 'mp3' }),
			headers,
			ctx.signal,
		);
		if (!result.ok) {
			let detail = '';
			const trimmed = result.text.trim();
			if (trimmed) {
				try {
					const parsed = JSON.parse(trimmed) as { error?: { message?: unknown } | string; message?: unknown };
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
			detail = detail.replace(/\s+/g, ' ').trim().slice(0, 200);
			throw new Error(detail ? `HTTP ${result.status}: ${detail}` : `HTTP ${result.status}`);
		}
		if (result.buffer.length === 0) {
			throw new Error('empty TTS audio response');
		}
		return ctx.saveTempAudio(result.buffer, 'mp3', ctx.text, `OpenAI TTS · ${model}/${voice}`, ctx.signal);
	},
	async probe() {
		throw new Error('openai probe delegated to probe.ts');
	},
};

const systemAdapter: TtsProviderAdapter = {
	id: 'system',
	displayName: 'System',
	shortLabel: '系统语音',
	defaultModel: '',
	defaultVoice: '',
	requiresApiKey: false,
	supportsProbe: false,
	inferName: () => '系统本地语音',
	isUsable: () => false,
	resolveVoice(rawVoice) {
		return rawVoice?.trim() ?? '';
	},
	async probe() {
		throw new Error('system probe delegated to probe.ts');
	},
};

export const TTS_PROVIDER_IDS: readonly RadioTtsProvider[] = [
	'edge',
	'azure',
	'google',
	'dashscope',
	'elevenlabs',
	'openai',
	'system',
];

const ttsRegistry = new Map<RadioTtsProvider, TtsProviderAdapter>([
	['edge', edgeAdapter],
	['azure', azureAdapter],
	['google', googleAdapter],
	['dashscope', dashScopeAdapter],
	['elevenlabs', elevenLabsAdapter],
	['openai', openAiTtsAdapter],
	['system', systemAdapter],
]);

export function registerTtsProviderAdapter(adapter: TtsProviderAdapter): void {
	ttsRegistry.set(adapter.id, adapter);
}

export function isValidTtsProvider(value: unknown): value is RadioTtsProvider {
	return typeof value === 'string' && ttsRegistry.has(value as RadioTtsProvider);
}

export function getTtsProviderAdapter(provider: RadioTtsProvider | undefined): TtsProviderAdapter {
	return (provider && ttsRegistry.get(provider)) || edgeAdapter;
}

export function listTtsProviderAdapters(): TtsProviderAdapter[] {
	return Array.from(ttsRegistry.values());
}

export function resolveVoiceForProvider(provider: RadioTtsProvider, rawVoice: string | undefined, model?: string): string {
	return getTtsProviderAdapter(provider).resolveVoice(rawVoice, model);
}

export function inferTtsProviderName(provider: RadioTtsProvider, baseUrl = ''): string {
	return getTtsProviderAdapter(provider).inferName(baseUrl);
}
