import { diagnostics } from '../diagnostics';
import { getLlmProtocolAdapter } from './llm-providers';
import { getTtsProviderAdapter, shortVoiceLabel } from './tts-providers';
import type { RadioConfig, RadioTtsProvider } from './types';

export interface ProbeOption {
	value: string;
	label: string;
	group?: string;
	styles?: string[];
}

export type RadioProbeTarget = 'tts' | 'llm';

export interface RadioProbeRequest {
	target: RadioProbeTarget;
	providerId?: string;
	provider?: RadioTtsProvider;
	baseUrl?: string;
	apiKey?: string;
	region?: string;
	model?: string;
}

export interface RadioProbeResult {
	target: RadioProbeTarget;
	provider?: RadioTtsProvider;
	ok: boolean;
	models: ProbeOption[];
	recommendedModels: ProbeOption[];
	voices: ProbeOption[];
	modelsSource: 'api' | 'none';
	voicesSource: 'api' | 'vendor-preset' | 'builtin' | 'none';
	vendorHint?: string;
	summary: string;
	error?: string;
}

interface ProbeFetchOptions {
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
}

interface FetchJsonResult {
	ok: boolean;
	status: number;
	data: unknown;
	text: string;
	error?: string;
}

const DEFAULT_PROBE_TIMEOUT_MS = 8000;
const EDGE_VOICES_URL =
	'https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/voices/list?trustedclienttoken=6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const MAX_VOICES = 120;

type ProbeVendor = 'qwen' | 'siliconflow' | 'openai';

const QWEN_VOICE_PRESETS: Array<[string, string]> = [
	['Cherry', 'Cherry · 阳光亲切女声'],
	['Serena', 'Serena · 温柔知性女声'],
	['Ethan', 'Ethan · 沉稳阳光男声'],
	['Chelsie', 'Chelsie · 甜美清新女声'],
	['Vivian', 'Vivian · 自然活力女声'],
	['Ryan', 'Ryan · 播音质感男声'],
	['Dylan', 'Dylan · 北京青年男声'],
	['Eric', 'Eric · 四川风趣男声'],
	['Uncle_Fu', 'Uncle_Fu · 磁性大叔男声'],
	['longmiao', 'longmiao · 灵动女声 / CosyVoice'],
	['longxiaochun', 'longxiaochun · 温柔女声 / CosyVoice'],
	['longshuo', 'longshuo · 播报男声 / CosyVoice'],
];

const SILICONFLOW_VOICE_PRESETS: Array<[string, string]> = [
	['FunAudioLLM/CosyVoice2-0.5B:alex', 'alex · 沉稳男声'],
	['FunAudioLLM/CosyVoice2-0.5B:anna', 'anna · 温柔女声'],
	['FunAudioLLM/CosyVoice2-0.5B:bella', 'bella · 活泼女声'],
	['FunAudioLLM/CosyVoice2-0.5B:benjamin', 'benjamin · 磁性男声'],
	['FunAudioLLM/CosyVoice2-0.5B:charles', 'charles · 稳重男声'],
	['FunAudioLLM/CosyVoice2-0.5B:claire', 'claire · 清亮女声'],
	['FunAudioLLM/CosyVoice2-0.5B:david', 'david · 阳光男声'],
	['FunAudioLLM/CosyVoice2-0.5B:diana', 'diana · 知性女声'],
];

const DASHSCOPE_MODEL_PRESETS: Array<[string, string]> = [
	['qwen-audio-3.1-tts-flash', 'qwen-audio-3.1-tts-flash · 超低延迟 / 3.1 新版'],
	['qwen-audio-3.1-tts-plus', 'qwen-audio-3.1-tts-plus · 高表现力 / 3.1 旗舰'],
	['qwen3-tts-flash', 'qwen3-tts-flash · Qwen3 多语种快速版'],
	['qwen-tts', 'qwen-tts · 通义千问语音合成'],
	['cosyvoice-v2', 'cosyvoice-v2 · CosyVoice v2'],
];

const DASHSCOPE_QWEN_AUDIO_VOICES: Array<[string, string]> = [
	['longanhuan_v3.1', 'longanhuan_v3.1 · 欢快自然女声（默认）'],
	['longanfengyue_v3.1', 'longanfengyue_v3.1 · 温婉古风女声'],
	['longxiaochun_v3.1', 'longxiaochun_v3.1 · 温柔知性女声'],
	['longxiaoxia_v3.1', 'longxiaoxia_v3.1 · 亲切自然女声'],
	['longshuo_v3.1', 'longshuo_v3.1 · 沉稳播报男声'],
	['longcheng_v3.1', 'longcheng_v3.1 · 阳光青年男声'],
	['longhua_v3.1', 'longhua_v3.1 · 活泼灵动女声'],
	['longwan_v3.1', 'longwan_v3.1 · 大气播音女声'],
];

const DASHSCOPE_QWEN3_VOICES: Array<[string, string]> = [
	['Cherry', 'Cherry · 阳光亲切女声'],
	['Serena', 'Serena · 温柔知性女声'],
	['Ethan', 'Ethan · 沉稳阳光男声'],
	['Chelsie', 'Chelsie · 甜美清新女声'],
	['Vivian', 'Vivian · 自然活力女声'],
	['Ryan', 'Ryan · 播音质感男声'],
	['Dylan', 'Dylan · 北京青年男声'],
	['Eric', 'Eric · 四川风趣男声'],
	['Uncle_Fu', 'Uncle_Fu · 磁性大叔男声'],
];

export function dashscopeVoicesForModel(model?: string): ProbeOption[] {
	const qwenAudio = DASHSCOPE_QWEN_AUDIO_VOICES.map(([value, label]) => ({
		value,
		label,
		group: 'Qwen-Audio-3.1 推荐音色',
	}));
	const qwen3 = DASHSCOPE_QWEN3_VOICES.map(([value, label]) => ({
		value,
		label,
		group: 'Qwen3-TTS 推荐音色',
	}));
	if (/qwen3-tts|qwen-tts/i.test(model || '')) {
		return [...qwen3, ...qwenAudio];
	}
	return [...qwenAudio, ...qwen3];
}

const OPENAI_VOICE_PRESETS: Array<[string, string]> = [
	['alloy', 'alloy · 中性平衡'],
	['ash', 'ash · 清晰稳重'],
	['ballad', 'ballad · 抒情柔和'],
	['coral', 'coral · 温暖亲切'],
	['echo', 'echo · 沉稳男声'],
	['fable', 'fable · 叙事英伦'],
	['nova', 'nova · 明快女声'],
	['onyx', 'onyx · 低沉男声'],
	['sage', 'sage · 知性女声'],
	['shimmer', 'shimmer · 轻盈女声'],
	['verse', 'verse · 活力男声'],
];

const SYSTEM_VOICE_PRESETS: Array<[string, string, string]> = [
	['Microsoft Yaoyao', 'Microsoft Yaoyao · 女声（Windows 中文）', '系统内置推荐音色'],
	['Microsoft Kangkang', 'Microsoft Kangkang · 男声（Windows 中文）', '系统内置推荐音色'],
	['Microsoft Huihui', 'Microsoft Huihui · 标准女声（Windows 中文）', '系统内置推荐音色'],
	['Tingting', 'Tingting · 中文女声（macOS）', '系统内置推荐音色'],
	['Meijia', 'Meijia · 台湾女声（macOS）', '系统内置推荐音色'],
	['Sinji', 'Sinji · 粤语女声（macOS）', '系统内置推荐音色'],
];

function stripTrailingSlashes(value: string): string {
	return value.replace(/\/+$/, '');
}

export function normalizeModelsUrl(baseUrl: string): string {
	const trimmed = stripTrailingSlashes(baseUrl.trim());
	if (!trimmed) {
		return '';
	}
	const root = stripTrailingSlashes(
		trimmed.replace(/\/(?:audio\/speech|chat\/completions|completions|responses)$/i, ''),
	);
	if (/\/models$/i.test(root)) {
		return root;
	}
	return `${root}/models`;
}

export function normalizeVoiceListUrls(baseUrl: string): string[] {
	const trimmed = stripTrailingSlashes(baseUrl.trim());
	if (!trimmed) {
		return [];
	}
	const root = stripTrailingSlashes(
		trimmed.replace(/\/(?:audio\/speech|chat\/completions|models)$/i, ''),
	);
	return [`${root}/audio/voices`, `${root}/audio/voice/list`];
}

export function detectOpenAiVendor(
	baseUrl: string,
	model?: string,
	discoveredModels?: ProbeOption[],
): 'qwen' | 'siliconflow' | 'openai' {
	const lowerBase = (baseUrl || '').toLowerCase();
	if (
		lowerBase.includes('qianwenaiapi.com') ||
		lowerBase.includes('dashscope') ||
		lowerBase.includes('aliyuncs.com')
	) {
		return 'qwen';
	}
	if (lowerBase.includes('siliconflow')) {
		return 'siliconflow';
	}
	if (model && /qwen.*tts|cosyvoice|sambert/i.test(model)) {
		return 'qwen';
	}
	if (discoveredModels?.some((item) => /qwen.*tts/i.test(item.value) || /qwen.*tts/i.test(item.label))) {
		return 'qwen';
	}
	return 'openai';
}

export function vendorFallbackVoices(
	vendor: 'qwen' | 'siliconflow' | 'openai',
): { vendorHint: string; voices: ProbeOption[] } {
	if (vendor === 'qwen') {
		return {
			vendorHint: '千问 / Qwen TTS',
			voices: QWEN_VOICE_PRESETS.map(([value, label]) => ({
				value,
				label,
				group: '千问 / Qwen 推荐音色',
			})),
		};
	}
	if (vendor === 'siliconflow') {
		return {
			vendorHint: 'SiliconFlow',
			voices: SILICONFLOW_VOICE_PRESETS.map(([value, label]) => ({
				value,
				label,
				group: 'SiliconFlow CosyVoice2 推荐音色',
			})),
		};
	}
	return {
		vendorHint: 'OpenAI',
		voices: OPENAI_VOICE_PRESETS.map(([value, label]) => ({
			value,
			label,
			group: 'OpenAI 标准音色',
		})),
	};
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function readResponseText(response: Response | undefined): Promise<string> {
	if (!response) {
		return '';
	}
	const candidate = response as unknown as {
		text?: () => Promise<string>;
		arrayBuffer?: () => Promise<ArrayBuffer>;
		json?: () => Promise<unknown>;
	};
	try {
		if (typeof candidate.text === 'function') {
			return await candidate.text();
		}
		if (typeof candidate.arrayBuffer === 'function') {
			return Buffer.from(await candidate.arrayBuffer()).toString('utf8');
		}
		if (typeof candidate.json === 'function') {
			return JSON.stringify(await candidate.json());
		}
	} catch {
		// ignore body read failures
	}
	return '';
}

function parseJsonSafe(text: string): unknown {
	if (!text) {
		return undefined;
	}
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function extractErrorDetail(data: unknown, rawText: string): string {
	let message = '';
	if (data && typeof data === 'object') {
		const obj = data as Record<string, unknown>;
		const err = obj.error;
		if (typeof err === 'string') {
			message = err;
		} else if (err && typeof err === 'object') {
			const errObj = err as Record<string, unknown>;
			if (typeof errObj.message === 'string') {
				message = errObj.message;
			} else if (typeof errObj.msg === 'string') {
				message = errObj.msg;
			}
		}
		if (!message && typeof obj.message === 'string') {
			message = obj.message;
		}
		if (!message && typeof obj.msg === 'string') {
			message = obj.msg;
		}
		if (!message && typeof obj.detail === 'string') {
			message = obj.detail;
		}
	}
	if (!message) {
		message = rawText;
	}
	return message.replace(/\s+/g, ' ').trim().slice(0, 200);
}

async function fetchJson(
	url: string,
	headers: Record<string, string>,
	opts: ProbeFetchOptions,
): Promise<FetchJsonResult> {
	const fetchImpl = opts.fetchImpl ?? fetch;
	const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetchImpl(url, {
			method: 'GET',
			headers,
			signal: controller.signal,
		});
		const status = typeof response?.status === 'number' ? response.status : response ? 200 : 0;
		const ok = Boolean(response) && response.ok !== false && status >= 200 && status < 300;
		const text = await readResponseText(response);
		return { ok, status, data: parseJsonSafe(text), text };
	} catch (error) {
		const aborted =
			(error instanceof Error && (error.name === 'AbortError' || /aborted/i.test(error.message))) ||
			controller.signal.aborted;
		return {
			ok: false,
			status: 0,
			data: undefined,
			text: '',
			error: aborted ? `请求超时（${timeoutMs}ms）` : errorMessage(error),
		};
	} finally {
		clearTimeout(timer);
	}
}

function asString(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

function firstString(obj: Record<string, unknown>, keys: string[]): string {
	for (const key of keys) {
		const value = asString(obj[key]);
		if (value) {
			return value;
		}
	}
	return '';
}

function extractModelIds(data: unknown): string[] {
	let list: unknown[] = [];
	if (Array.isArray(data)) {
		list = data;
	} else if (data && typeof data === 'object') {
		const obj = data as Record<string, unknown>;
		if (Array.isArray(obj.data)) {
			list = obj.data;
		} else if (Array.isArray(obj.models)) {
			list = obj.models;
		}
	}
	const seen = new Set<string>();
	const ids: string[] = [];
	for (const item of list) {
		let id = '';
		if (typeof item === 'string') {
			id = item.trim();
		} else if (item && typeof item === 'object') {
			id = firstString(item as Record<string, unknown>, ['id', 'name', 'model']);
		}
		if (id && !seen.has(id)) {
			seen.add(id);
			ids.push(id);
		}
	}
	return ids;
}

function extractVoiceOptions(data: unknown): ProbeOption[] {
	let list: unknown[] = [];
	if (Array.isArray(data)) {
		list = data;
	} else if (data && typeof data === 'object') {
		const obj = data as Record<string, unknown>;
		for (const key of ['voices', 'data', 'result', 'results']) {
			if (Array.isArray(obj[key])) {
				list = obj[key] as unknown[];
				break;
			}
		}
	}
	const seen = new Set<string>();
	const voices: ProbeOption[] = [];
	for (const item of list) {
		let value = '';
		let label = '';
		if (typeof item === 'string') {
			value = item.trim();
			label = value;
		} else if (item && typeof item === 'object') {
			const obj = item as Record<string, unknown>;
			value = firstString(obj, ['id', 'voice', 'voice_id', 'uri', 'shortName', 'name', 'customName']);
			label = firstString(obj, ['label', 'displayName', 'customName', 'name']) || value;
		}
		if (!value || seen.has(value)) {
			continue;
		}
		seen.add(value);
		voices.push({ value, label: label || value });
	}
	return voices;
}

const LLM_NON_CHAT_RE =
	/tts|whisper|embedding|embed|rerank|moderation|dall-e|imagen|flux|sdxl|stable-diffusion|midjourney|sora|veo|wanx|cosyvoice|kokoro|sambert|\basr\b|\bstt\b/i;
const TTS_MODEL_INCLUDE_RE =
	/tts|speech|audio|cosyvoice|kokoro|fish|bark|vits|sovits|parler|orpheus|f5|chattts|sambert/i;
const TTS_PURE_ASR_RE = /whisper|transcribe|\basr\b|\bstt\b/i;
const TTS_SPEECH_RE = /tts|speech/i;

function buildModelOptions(
	ids: string[],
	recommendedIds: string[],
	recommendedGroup: string,
	allGroup: string,
	markRecommendedInAll: boolean,
): { models: ProbeOption[]; recommendedModels: ProbeOption[] } {
	const recommendedSet = new Set(recommendedIds);
	const recommendedModels = recommendedIds.map((id) => ({
		value: id,
		label: id,
		group: recommendedGroup,
	}));
	const models = ids.map((id) => ({
		value: id,
		label: id,
		group: markRecommendedInAll && recommendedSet.has(id) ? recommendedGroup : allGroup,
	}));
	return { models, recommendedModels };
}

function genderZh(gender: unknown): string {
	const raw = asString(gender).toLowerCase();
	if (raw === 'female' || raw === 'female ') {
		return '女声';
	}
	if (raw === 'male') {
		return '男声';
	}
	return asString(gender);
}

function localeGroupFor(locale: string): string {
	const lower = locale.toLowerCase();
	if (lower === 'zh-cn' || lower.startsWith('zh-cn') || lower === 'cmn-cn' || lower.startsWith('cmn-cn')) {
		return '中文（普通话）';
	}
	if (
		lower.startsWith('zh-tw') ||
		lower.startsWith('zh-hk') ||
		lower.startsWith('zh-') ||
		lower.startsWith('cmn-tw') ||
		lower.startsWith('yue-')
	) {
		return '中文（台湾/粤语）';
	}
	if (lower.startsWith('en-us')) {
		return '英文 / 多语种';
	}
	return '其他语种';
}

function localePriority(locale: string, kind: 'microsoft' | 'google'): number {
	const lower = locale.toLowerCase();
	if (kind === 'google') {
		if (lower.startsWith('cmn-cn')) {
			return 0;
		}
		if (lower.startsWith('cmn-tw') || lower.startsWith('yue-')) {
			return 1;
		}
		if (lower.startsWith('en-us')) {
			return 2;
		}
		return 3;
	}
	if (lower.startsWith('zh-cn')) {
		return 0;
	}
	if (lower.startsWith('zh-tw') || lower.startsWith('zh-hk') || lower.startsWith('zh-')) {
		return 1;
	}
	if (lower.startsWith('en-us')) {
		return 2;
	}
	return 3;
}

function sortAndCapVoices(
	voices: Array<ProbeOption & { _priority: number; _index: number }>,
): ProbeOption[] {
	voices.sort((a, b) => a._priority - b._priority || a._index - b._index);
	return voices.slice(0, MAX_VOICES).map(({ _priority: _p, _index: _i, ...option }) => option);
}

function microsoftVoiceLabel(
	shortName: string,
	fallbackName: string,
	gender: string,
	locale: string,
	preferFallback = false,
): string {
	const shortLabel = shortVoiceLabel(shortName);
	let base = shortLabel;
	if (!base || base === shortName) {
		if (preferFallback && fallbackName) {
			base = fallbackName;
		} else {
			base =
				shortName
					.replace(/^[a-z]{2,3}-[A-Z]{2}(?:-[a-z]+)?-/i, '')
					.replace(/Neural$/i, '')
					.trim() || fallbackName || shortName;
		}
	}
	const g = genderZh(gender);
	const parts = [base];
	if (g) {
		parts.push(g);
	}
	if (locale) {
		parts.push(`(${locale})`);
	}
	return parts.join(' · ').replace(' · (', ' (');
}

function normalizeCompareBaseUrl(url: string | undefined): string {
	return (url || '').trim().replace(/\/+$/, '').toLowerCase();
}

async function probeLlm(request: RadioProbeRequest, savedConfig: RadioConfig, opts: ProbeFetchOptions): Promise<RadioProbeResult> {
	const requestedBaseUrl = request.baseUrl?.trim() || '';
	const baseUrl = requestedBaseUrl || savedConfig.llmBaseUrl?.trim() || '';
	const savedProviders = Array.isArray(savedConfig.llmProviders) ? savedConfig.llmProviders : [];
	const normBase = normalizeCompareBaseUrl(baseUrl);
	const matchedById = request.providerId
		? savedProviders.find((item) => item.id === request.providerId)
		: undefined;
	const matchedProvider =
		matchedById ||
		(normBase ? savedProviders.find((item) => normalizeCompareBaseUrl(item.baseUrl) === normBase) : undefined);
	const sameAsLegacyBase =
		!requestedBaseUrl ||
		(!!normBase && normBase === normalizeCompareBaseUrl(savedConfig.llmBaseUrl));
	const apiKey =
		request.apiKey?.trim() ||
		matchedProvider?.apiKey?.trim() ||
		(sameAsLegacyBase && !matchedById ? savedConfig.llmApiKey?.trim() || '' : '');
	const base: RadioProbeResult = {
		target: 'llm',
		ok: false,
		models: [],
		recommendedModels: [],
		voices: [],
		modelsSource: 'none',
		voicesSource: 'none',
		summary: '',
	};
	if (!baseUrl) {
		return { ...base, summary: '请先填写大模型 Base URL', error: '缺少 Base URL' };
	}
	const llmAdapter = getLlmProtocolAdapter(baseUrl, matchedProvider?.protocol);
	const modelsReq = llmAdapter.buildModelsRequest({ baseUrl, apiKey });
	const result = await fetchJson(modelsReq.url, modelsReq.headers, opts);
	if (!result.ok) {
		const detail = result.error || extractErrorDetail(result.data, result.text);
		const error = detail
			? result.status
				? `HTTP ${result.status}: ${detail}`
				: detail
			: `HTTP ${result.status}`;
		return { ...base, summary: `探测失败：${error}`, error };
	}
	const ids = extractModelIds(result.data);
	const isOpenRouter = normBase.includes('openrouter.ai');
	let recommendedIds = ids.filter((id) => !LLM_NON_CHAT_RE.test(id));
	if (isOpenRouter) {
		const freeIds = recommendedIds.filter((id) => id.endsWith(':free') || id === 'openrouter/free');
		const paidIds = recommendedIds.filter((id) => !id.endsWith(':free') && id !== 'openrouter/free');
		recommendedIds = [...freeIds, ...paidIds];
	}
	const { models, recommendedModels } = buildModelOptions(
		ids,
		recommendedIds,
		isOpenRouter ? '推荐对话模型（免费优先）' : '推荐对话模型',
		'全部模型',
		true,
	);
	return {
		...base,
		ok: true,
		models,
		recommendedModels,
		modelsSource: 'api',
		summary: `已探测到 ${models.length} 个模型（推荐 ${recommendedModels.length} 个对话模型）`,
	};
}

function resolveSavedTtsKey(
	provider: RadioTtsProvider,
	requestedBaseUrl: string,
	savedConfig: RadioConfig,
	providerId?: string,
): string {
	const list = Array.isArray(savedConfig.ttsProviders) ? savedConfig.ttsProviders : [];
	const normReq = normalizeCompareBaseUrl(requestedBaseUrl);
	if (list.length > 0) {
		if (providerId) {
			const byId = list.find((p) => p.id === providerId);
			if (byId) {
				return byId.apiKey.trim();
			}
		}
		const exact = list.find(
			(p) =>
				p.provider === provider &&
				(!normReq || normalizeCompareBaseUrl(p.baseUrl) === normReq) &&
				p.apiKey.trim(),
		);
		if (exact) {
			return exact.apiKey.trim();
		}
		if (!normReq) {
			const sameKind = list.find((p) => p.provider === provider && p.apiKey.trim());
			if (sameKind) {
				return sameKind.apiKey.trim();
			}
		}
	}
	const sameAsActive =
		(savedConfig.ttsProvider ?? 'edge') === provider &&
		(!normReq || normReq === normalizeCompareBaseUrl(savedConfig.ttsBaseUrl));
	return sameAsActive ? savedConfig.ttsApiKey?.trim() || '' : '';
}

async function probeOpenAiTts(
	request: RadioProbeRequest,
	savedConfig: RadioConfig,
	opts: ProbeFetchOptions,
): Promise<RadioProbeResult> {
	const requestedBaseUrl = request.baseUrl?.trim() || '';
	const baseUrl = requestedBaseUrl || savedConfig.ttsBaseUrl?.trim() || '';
	const savedTtsKey = resolveSavedTtsKey('openai', requestedBaseUrl, savedConfig, request.providerId);
	const sameAsLlmBase =
		!!baseUrl &&
		normalizeCompareBaseUrl(baseUrl) === normalizeCompareBaseUrl(savedConfig.llmBaseUrl);
	const apiKey =
		request.apiKey?.trim() ||
		savedTtsKey ||
		(sameAsLlmBase || !savedConfig.ttsProviders?.length ? savedConfig.llmApiKey?.trim() || '' : '');
	const base: RadioProbeResult = {
		target: 'tts',
		provider: 'openai',
		ok: false,
		models: [],
		recommendedModels: [],
		voices: [],
		modelsSource: 'none',
		voicesSource: 'none',
		summary: '',
	};
	if (!baseUrl) {
		return { ...base, summary: '请先填写 Base URL', error: '缺少 Base URL' };
	}
	const headers: Record<string, string> = { Accept: 'application/json' };
	if (apiKey) {
		headers.Authorization = `Bearer ${apiKey}`;
	}

	const modelsResult = await fetchJson(normalizeModelsUrl(baseUrl), headers, opts);
	const modelIds = modelsResult.ok ? extractModelIds(modelsResult.data) : [];
	const recommendedIds = modelIds.filter((id) => {
		if (!TTS_MODEL_INCLUDE_RE.test(id)) {
			return false;
		}
		if (TTS_PURE_ASR_RE.test(id) && !TTS_SPEECH_RE.test(id)) {
			return false;
		}
		return true;
	});
	const { models, recommendedModels } = buildModelOptions(
		modelIds,
		recommendedIds,
		'推荐语音模型',
		'全部模型',
		false,
	);

	let liveVoices: ProbeOption[] = [];
	let liveVoicesFound = false;
	for (const url of normalizeVoiceListUrls(baseUrl)) {
		const voicesResult = await fetchJson(url, headers, opts);
		if (!voicesResult.ok) {
			continue;
		}
		const found = extractVoiceOptions(voicesResult.data);
		if (found.length > 0) {
			liveVoices = found.map((voice) => ({ ...voice, group: '服务端已探测音色' }));
			liveVoicesFound = true;
			break;
		}
	}

	const vendor = detectOpenAiVendor(
		baseUrl,
		request.model || savedConfig.ttsModel,
		recommendedModels,
	);
	const fallback = vendorFallbackVoices(vendor);
	const voices = liveVoicesFound ? liveVoices : fallback.voices;
	const voicesSource: RadioProbeResult['voicesSource'] = liveVoicesFound ? 'api' : 'vendor-preset';
	const modelsSource: RadioProbeResult['modelsSource'] = modelsResult.ok ? 'api' : 'none';
	const result: RadioProbeResult = {
		...base,
		models,
		recommendedModels,
		voices,
		modelsSource,
		voicesSource,
		vendorHint: fallback.vendorHint,
	};

	if (modelsResult.ok || liveVoicesFound) {
		result.ok = true;
		if (modelsResult.ok) {
			if (liveVoicesFound) {
				result.summary = `已探测到 ${models.length} 个模型（${recommendedModels.length} 个语音模型）· ${voices.length} 个服务端音色`;
			} else {
				result.summary = `已探测到 ${models.length} 个模型（${recommendedModels.length} 个语音模型）；接口未提供音色列表，已按 ${fallback.vendorHint} 加载推荐音色`;
			}
		} else {
			result.summary = `已探测到 ${voices.length} 个服务端音色`;
		}
		return result;
	}

	const isAuthError = modelsResult.status === 401 || modelsResult.status === 403;
	const detail = modelsResult.error || extractErrorDetail(modelsResult.data, modelsResult.text);
	let error: string;
	if (isAuthError) {
		error = `鉴权失败 (HTTP ${modelsResult.status})${detail ? `：${detail}` : ''}`;
	} else if (modelsResult.status) {
		error = detail ? `HTTP ${modelsResult.status}: ${detail}` : `HTTP ${modelsResult.status}`;
	} else {
		error = detail || '探测请求失败';
	}
	return {
		...result,
		ok: false,
		summary: `探测失败：${error}`,
		error,
	};
}

async function probeDashScopeTts(
	request: RadioProbeRequest,
	savedConfig: RadioConfig,
	opts: ProbeFetchOptions,
): Promise<RadioProbeResult> {
	const baseUrl = request.baseUrl?.trim() || savedConfig.ttsBaseUrl?.trim() || '';
	const apiKey =
		request.apiKey?.trim() ||
		resolveSavedTtsKey('dashscope', request.baseUrl?.trim() || '', savedConfig, request.providerId);
	const model = request.model?.trim() || savedConfig.ttsModel?.trim() || 'qwen-audio-3.1-tts-flash';
	const voices = dashscopeVoicesForModel(model);
	const builtinModels: ProbeOption[] = DASHSCOPE_MODEL_PRESETS.map(([value, label]) => ({
		value,
		label,
		group: '推荐语音模型',
	}));
	const vendorHint = '阿里云百炼 / DashScope';
	const base: RadioProbeResult = {
		target: 'tts',
		provider: 'dashscope',
		ok: false,
		models: builtinModels,
		recommendedModels: builtinModels,
		voices,
		modelsSource: 'none',
		voicesSource: 'vendor-preset',
		vendorHint,
		summary: '',
	};

	let origin = 'https://dashscope.aliyuncs.com';
	if (baseUrl) {
		try {
			origin = new URL(baseUrl).origin;
		} catch {
			origin = 'https://dashscope.aliyuncs.com';
		}
	}

	if (!apiKey) {
		return {
			...base,
			ok: true,
			summary: '已加载阿里云百炼 / 千问推荐模型与音色（填写 API Key 后可尝试探测账户模型）',
		};
	}

	const headers: Record<string, string> = {
		Accept: 'application/json',
		Authorization: `Bearer ${apiKey}`,
	};
	const result = await fetchJson(`${origin}/compatible-mode/v1/models`, headers, opts);
	if (result.status === 401 || result.status === 403) {
		const error = `鉴权失败 (HTTP ${result.status})`;
		return {
			...base,
			ok: false,
			summary: `探测失败：${error}`,
			error,
		};
	}
	if (result.ok) {
		const modelIds = extractModelIds(result.data);
		const recommendedIds = modelIds.filter((id) => {
			if (!TTS_MODEL_INCLUDE_RE.test(id)) {
				return false;
			}
			if (TTS_PURE_ASR_RE.test(id) && !TTS_SPEECH_RE.test(id)) {
				return false;
			}
			return true;
		});
		const { models, recommendedModels } = buildModelOptions(
			modelIds,
			recommendedIds,
			'推荐语音模型',
			'全部模型',
			false,
		);
		const finalModels = models.length > 0 ? models : builtinModels;
		const finalRecommended = recommendedModels.length > 0 ? recommendedModels : builtinModels;
		return {
			...base,
			ok: true,
			models: finalModels,
			recommendedModels: finalRecommended,
			modelsSource: 'api',
			summary: `已探测到 ${finalModels.length} 个模型（推荐 ${finalRecommended.length} 个语音模型）`,
		};
	}

	return {
		...base,
		ok: true,
		summary: '当前端点未开放模型列表接口，已加载阿里云百炼 / 千问推荐模型与音色',
	};
}

async function probeEdgeTts(opts: ProbeFetchOptions): Promise<RadioProbeResult> {
	const base: RadioProbeResult = {
		target: 'tts',
		provider: 'edge',
		ok: false,
		models: [],
		recommendedModels: [],
		voices: [],
		modelsSource: 'none',
		voicesSource: 'none',
		summary: '',
	};
	const result = await fetchJson(EDGE_VOICES_URL, { Accept: 'application/json' }, opts);
	if (!result.ok) {
		const detail = result.error || extractErrorDetail(result.data, result.text);
		const error = result.status
			? `HTTP ${result.status}${detail ? `: ${detail}` : ''}`
			: detail || '探测请求失败';
		return { ...base, summary: `探测失败：${error}`, error };
	}
	const rawList: unknown[] = Array.isArray(result.data)
		? result.data
		: result.data && typeof result.data === 'object' && Array.isArray((result.data as Record<string, unknown>).voices)
			? ((result.data as Record<string, unknown>).voices as unknown[])
			: [];
	const seen = new Set<string>();
	const items: Array<ProbeOption & { _priority: number; _index: number }> = [];
	let index = 0;
	for (const raw of rawList) {
		if (!raw || typeof raw !== 'object') {
			continue;
		}
		const obj = raw as Record<string, unknown>;
		const shortName = firstString(obj, ['ShortName', 'shortName', 'Name', 'name']);
		if (!shortName || seen.has(shortName)) {
			continue;
		}
		seen.add(shortName);
		const locale = firstString(obj, ['Locale', 'locale']);
		const gender = firstString(obj, ['Gender', 'gender']);
		const friendly = firstString(obj, ['FriendlyName', 'friendlyName']);
		items.push({
			value: shortName,
			label: microsoftVoiceLabel(shortName, friendly, gender, locale),
			group: localeGroupFor(locale),
			_priority: localePriority(locale, 'microsoft'),
			_index: index++,
		});
	}
	const voices = sortAndCapVoices(items);
	return {
		...base,
		ok: true,
		voices,
		voicesSource: 'api',
		summary: `已获取 ${voices.length} 个 Edge 在线音色`,
	};
}

async function probeAzureTts(
	request: RadioProbeRequest,
	savedConfig: RadioConfig,
	opts: ProbeFetchOptions,
): Promise<RadioProbeResult> {
	const apiKey =
		request.apiKey?.trim() ||
		resolveSavedTtsKey('azure', request.baseUrl?.trim() || '', savedConfig, request.providerId);
	const region = request.region?.trim() || savedConfig.ttsRegion?.trim() || 'eastasia';
	const base: RadioProbeResult = {
		target: 'tts',
		provider: 'azure',
		ok: false,
		models: [],
		recommendedModels: [],
		voices: [],
		modelsSource: 'none',
		voicesSource: 'none',
		summary: '',
	};
	if (!apiKey) {
		return { ...base, summary: '请先填写 Azure Subscription Key', error: '缺少 Azure Subscription Key' };
	}
	const customBase = request.baseUrl?.trim() || savedConfig.ttsBaseUrl?.trim() || '';
	let url = `https://${region}.tts.speech.microsoft.com/cognitiveservices/voices/list`;
	if (customBase) {
		try {
			url = `${new URL(customBase).origin}/cognitiveservices/voices/list`;
		} catch {
			// fall back to region endpoint
		}
	}
	const result = await fetchJson(
		url,
		{ Accept: 'application/json', 'Ocp-Apim-Subscription-Key': apiKey },
		opts,
	);
	if (!result.ok) {
		const detail = result.error || extractErrorDetail(result.data, result.text);
		const error = result.status
			? `HTTP ${result.status}${detail ? `: ${detail}` : ''}`
			: detail || '探测请求失败';
		return { ...base, summary: `探测失败：${error}`, error };
	}
	const rawList = Array.isArray(result.data) ? result.data : [];
	const seen = new Set<string>();
	const items: Array<ProbeOption & { _priority: number; _index: number }> = [];
	let index = 0;
	for (const raw of rawList) {
		if (!raw || typeof raw !== 'object') {
			continue;
		}
		const obj = raw as Record<string, unknown>;
		const shortName = firstString(obj, ['ShortName', 'shortName', 'Name', 'name']);
		if (!shortName || seen.has(shortName)) {
			continue;
		}
		seen.add(shortName);
		const locale = firstString(obj, ['Locale', 'locale']);
		const gender = firstString(obj, ['Gender', 'gender']);
		const localName = firstString(obj, ['LocalName', 'localName', 'DisplayName', 'displayName']);
		const styleList = Array.isArray(obj.StyleList) ? (obj.StyleList as string[]) : undefined;
		const option: ProbeOption & { _priority: number; _index: number } = {
			value: shortName,
			label: microsoftVoiceLabel(shortName, localName, gender, locale, true),
			group: localeGroupFor(locale),
			_priority: localePriority(locale, 'microsoft'),
			_index: index++,
		};
		if (styleList) {
			option.styles = styleList;
		}
		items.push(option);
	}
	const voices = sortAndCapVoices(items);
	return {
		...base,
		ok: true,
		voices,
		voicesSource: 'api',
		summary: `已获取 ${voices.length} 个 Azure (${region}) 音色`,
	};
}

async function probeGoogleTts(
	request: RadioProbeRequest,
	savedConfig: RadioConfig,
	opts: ProbeFetchOptions,
): Promise<RadioProbeResult> {
	const apiKey =
		request.apiKey?.trim() || resolveSavedTtsKey('google', request.baseUrl?.trim() || '', savedConfig, request.providerId);
	const base: RadioProbeResult = {
		target: 'tts',
		provider: 'google',
		ok: false,
		models: [],
		recommendedModels: [],
		voices: [],
		modelsSource: 'none',
		voicesSource: 'none',
		summary: '',
	};
	if (!apiKey) {
		return { ...base, summary: '请先填写 Google Cloud API Key', error: '缺少 Google Cloud API Key' };
	}
	const customBase = request.baseUrl?.trim() || savedConfig.ttsBaseUrl?.trim() || '';
	let url = 'https://texttospeech.googleapis.com/v1/voices';
	if (customBase) {
		url = `${customBase
			.replace(/\/v1\/text:synthesize.*$/i, '')
			.replace(/\/+$/, '')}/v1/voices`;
	}
	const headers: Record<string, string> = { Accept: 'application/json' };
	if (apiKey.startsWith('ya29.')) {
		headers.Authorization = `Bearer ${apiKey}`;
	} else {
		url += `${url.includes('?') ? '&' : '?'}key=${encodeURIComponent(apiKey)}`;
	}
	const result = await fetchJson(url, headers, opts);
	if (!result.ok) {
		const detail = result.error || extractErrorDetail(result.data, result.text);
		const error = result.status
			? `HTTP ${result.status}${detail ? `: ${detail}` : ''}`
			: detail || '探测请求失败';
		return { ...base, summary: `探测失败：${error}`, error };
	}
	const rawList =
		result.data &&
		typeof result.data === 'object' &&
		Array.isArray((result.data as Record<string, unknown>).voices)
			? ((result.data as Record<string, unknown>).voices as unknown[])
			: [];
	const seen = new Set<string>();
	const items: Array<ProbeOption & { _priority: number; _index: number }> = [];
	let index = 0;
	for (const raw of rawList) {
		if (!raw || typeof raw !== 'object') {
			continue;
		}
		const obj = raw as Record<string, unknown>;
		const name = firstString(obj, ['name']);
		if (!name || seen.has(name)) {
			continue;
		}
		seen.add(name);
		const codes = Array.isArray(obj.languageCodes)
			? obj.languageCodes.filter((code): code is string => typeof code === 'string')
			: [];
		const locale = codes[0] || '';
		const gender = firstString(obj, ['ssmlGender']);
		const g = genderZh(gender);
		items.push({
			value: name,
			label: g ? `${name} · ${g} (${locale})` : locale ? `${name} (${locale})` : name,
			group: localeGroupFor(locale),
			_priority: localePriority(locale, 'google'),
			_index: index++,
		});
	}
	const voices = sortAndCapVoices(items);
	return {
		...base,
		ok: true,
		voices,
		voicesSource: 'api',
		summary: `已获取 ${voices.length} 个 Google Cloud 音色`,
	};
}

function probeSystemTts(): RadioProbeResult {
	return {
		target: 'tts',
		provider: 'system',
		ok: true,
		models: [],
		recommendedModels: [],
		voices: SYSTEM_VOICE_PRESETS.map(([value, label, group]) => ({ value, label, group })),
		modelsSource: 'none',
		voicesSource: 'builtin',
		summary: '系统本地语音无需网络探测，已加载内置推荐音色',
	};
}

export async function probeRadioService(
	request: RadioProbeRequest,
	savedConfig: RadioConfig,
	opts?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<RadioProbeResult> {
	const options: ProbeFetchOptions = opts ?? {};
	const target = request.target === 'llm' ? 'llm' : 'tts';
	const provider: RadioTtsProvider | undefined =
		target === 'llm' ? undefined : request.provider || savedConfig.ttsProvider || 'edge';
	const displayUrl =
		request.baseUrl?.trim() ||
		(target === 'llm' ? savedConfig.llmBaseUrl?.trim() : savedConfig.ttsBaseUrl?.trim()) ||
		'';
	diagnostics.info(
		'radio-probe',
		`probe start target=${target}${provider ? ` provider=${provider}` : ''}${displayUrl ? ` baseUrl=${displayUrl}` : ''}`,
	);
	let result: RadioProbeResult;
	if (target === 'llm') {
		result = await probeLlm(request, savedConfig, options);
	} else {
		const probeHelpers = {
			fetchJson: (url: string, headers: Record<string, string>) => fetchJson(url, headers, options),
			resolveSavedTtsKey,
			extractErrorDetail,
		};
		switch (provider) {
			case 'openai':
				result = await probeOpenAiTts(request, savedConfig, options);
				break;
			case 'edge':
				result = await probeEdgeTts(options);
				break;
			case 'azure':
				result = await probeAzureTts(request, savedConfig, options);
				break;
			case 'google':
				result = await probeGoogleTts(request, savedConfig, options);
				break;
			case 'dashscope':
				result = await probeDashScopeTts(request, savedConfig, options);
				break;
			case 'system':
				result = probeSystemTts();
				break;
			default: {
				const adapter = getTtsProviderAdapter(provider);
				result = await adapter.probe(request, savedConfig, probeHelpers);
				break;
			}
		}
	}
	if (result.ok) {
		diagnostics.info(
			'radio-probe',
			`probe OK target=${target}${provider ? ` provider=${provider}` : ''} models=${result.models.length} voices=${result.voices.length}: ${result.summary}`,
		);
	} else {
		diagnostics.error(
			'radio-probe',
			`probe FAILED target=${target}${provider ? ` provider=${provider}` : ''}${displayUrl ? ` baseUrl=${displayUrl}` : ''}: ${result.error || result.summary}`,
		);
	}
	return result;
}
