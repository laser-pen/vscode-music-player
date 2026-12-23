import type { RadioLlmProtocol } from './types';

export interface LlmChatMessage {
	role: 'system' | 'user' | 'assistant';
	content: string;
}

export interface LlmChatRequestParams {
	baseUrl: string;
	apiKey?: string;
	model: string;
	messages: LlmChatMessage[];
	temperature?: number;
	maxTokens?: number;
	protocol?: RadioLlmProtocol;
}

export interface LlmHttpRequestSpec {
	url: string;
	headers: Record<string, string>;
	body: string;
}

export interface LlmParsedChatResponse {
	payload: unknown;
	content: string;
	reasoning: string;
	error?: string;
}

export interface LlmProtocolAdapter {
	readonly protocol: RadioLlmProtocol;
	buildChatRequest(params: LlmChatRequestParams): LlmHttpRequestSpec;
	parseChatResponse(rawText: string): LlmParsedChatResponse;
	buildModelsRequest(params: { baseUrl: string; apiKey?: string }): { url: string; headers: Record<string, string> };
}

export function isLocalLlmBaseUrl(baseUrl: string): boolean {
	try {
		const host = new URL(baseUrl).hostname.toLowerCase();
		return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
	} catch {
		return false;
	}
}

export function resolveLlmProtocol(baseUrl: string, explicit?: RadioLlmProtocol): RadioLlmProtocol {
	if (explicit === 'anthropic' || explicit === 'openai-compatible') {
		return explicit;
	}
	const lower = (baseUrl || '').trim().toLowerCase();
	if (lower.includes('api.anthropic.com') || /\/v1\/messages$/i.test(lower)) {
		return 'anthropic';
	}
	return 'openai-compatible';
}

export function inferLlmProviderName(baseUrl: string): string {
	const raw = (baseUrl || '').trim().toLowerCase();
	if (!raw) {
		return '默认提供者';
	}
	if (raw.includes('deepseek')) {
		return 'DeepSeek';
	}
	if (raw.includes('dashscope') || raw.includes('aliyuncs')) {
		return '阿里云百炼';
	}
	if (raw.includes('openrouter')) {
		return 'OpenRouter';
	}
	if (raw.includes('siliconflow')) {
		return '硅基流动';
	}
	if (raw.includes('moonshot')) {
		return 'Moonshot';
	}
	if (raw.includes('bigmodel') || raw.includes('zhipu')) {
		return '智谱 GLM';
	}
	if (raw.includes('googleapis.com') || raw.includes('generativelanguage')) {
		return 'Google Gemini';
	}
	if (raw.includes('anthropic')) {
		return 'Anthropic';
	}
	if (raw.includes('openai.com')) {
		return 'OpenAI';
	}
	if (isLocalLlmBaseUrl(baseUrl)) {
		return '本地 Ollama';
	}
	try {
		return new URL(baseUrl).hostname || '自定义提供者';
	} catch {
		return '自定义提供者';
	}
}

export function parseLlmResponsePayload(rawText: string): unknown {
	const trimmed = (rawText || '').trim();
	if (!trimmed) {
		return undefined;
	}
	try {
		return JSON.parse(trimmed);
	} catch {
		// Fall through to handle OpenRouter keepalive comments or SSE framing.
	}
	const strippedComments = trimmed.replace(/^(?::[^\r\n]*(?:\r?\n|$)|\s+)+/, '').trim();
	if (strippedComments) {
		try {
			return JSON.parse(strippedComments);
		} catch {
			// Fall through to SSE / embedded JSON extraction.
		}
	}
	if (/^data:\s*/m.test(trimmed)) {
		let content = '';
		let reasoning = '';
		let errorPayload: unknown;
		let sawChoice = false;
		for (const rawLine of trimmed.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (!line.startsWith('data:')) {
				continue;
			}
			const dataStr = line.slice(5).trim();
			if (!dataStr || dataStr === '[DONE]') {
				continue;
			}
			try {
				const chunk = JSON.parse(dataStr) as Record<string, unknown>;
				if (chunk.error) {
					errorPayload = chunk;
				}
				const choice = (chunk.choices as Record<string, unknown>[] | undefined)?.[0];
				if (choice) {
					sawChoice = true;
					const delta = (choice.delta ?? choice.message) as Record<string, unknown> | undefined;
					if (typeof delta?.content === 'string') {
						content += delta.content;
					}
					if (typeof delta?.reasoning_content === 'string') {
						reasoning += delta.reasoning_content;
					} else if (typeof delta?.reasoning === 'string') {
						reasoning += delta.reasoning;
					}
				}
			} catch {
				// skip malformed chunk
			}
		}
		if (errorPayload) {
			return errorPayload;
		}
		if (sawChoice) {
			return {
				choices: [
					{
						message: {
							role: 'assistant',
							content,
							...(reasoning ? { reasoning } : {}),
						},
					},
				],
			};
		}
	}
	const firstBrace = strippedComments.indexOf('{');
	const lastBrace = strippedComments.lastIndexOf('}');
	if (firstBrace >= 0 && lastBrace > firstBrace) {
		try {
			return JSON.parse(strippedComments.slice(firstBrace, lastBrace + 1));
		} catch {
			return undefined;
		}
	}
	return undefined;
}

export function hasLlmPayloadError(payload: unknown): boolean {
	if (!payload || typeof payload !== 'object') {
		return false;
	}
	const rec = payload as Record<string, unknown>;
	if (rec.error !== undefined && rec.error !== null && rec.error !== false && rec.error !== '') {
		return true;
	}
	if (rec.type === 'error') {
		return true;
	}
	if (typeof rec.code === 'number' && rec.code >= 400 && !rec.choices && !rec.content) {
		return true;
	}
	return false;
}

export function extractLlmErrorMessage(payload: unknown, rawText: string): string {
	if (payload && typeof payload === 'object') {
		const obj = payload as Record<string, unknown>;
		const err = obj.error;
		if (typeof err === 'string' && err.trim()) {
			return err.trim().slice(0, 220);
		}
		if (err && typeof err === 'object') {
			const errObj = err as Record<string, unknown>;
			const msg =
				(typeof errObj.message === 'string' && errObj.message.trim()) ||
				(typeof errObj.msg === 'string' && errObj.msg.trim()) ||
				'';
			const codeRaw = errObj.code;
			const code =
				typeof codeRaw === 'string'
					? codeRaw.trim()
					: typeof codeRaw === 'number' && Number.isFinite(codeRaw)
						? String(codeRaw)
						: '';
			const metaRaw =
				errObj.metadata && typeof errObj.metadata === 'object'
					? (errObj.metadata as Record<string, unknown>).raw
					: undefined;
			let rawDetail = '';
			if (typeof metaRaw === 'string' && metaRaw.trim()) {
				try {
					const parsedRaw = JSON.parse(metaRaw) as Record<string, unknown>;
					rawDetail = extractLlmErrorMessage(parsedRaw, '');
				} catch {
					rawDetail = metaRaw.trim();
				}
			}
			if (msg) {
				let out = code && !msg.includes(code) ? `${msg} (${code})` : msg;
				if (rawDetail && !out.includes(rawDetail)) {
					out += ` - ${rawDetail.slice(0, 120)}`;
				}
				return out.slice(0, 220);
			}
			if (rawDetail) {
				return (code ? `${rawDetail.slice(0, 120)} (${code})` : rawDetail.slice(0, 120)).slice(0, 220);
			}
		}
		for (const key of ['message', 'detail', 'msg']) {
			const val = obj[key];
			if (typeof val === 'string' && val.trim()) {
				return val.trim().slice(0, 220);
			}
		}
	}
	const clean = rawText.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
	return clean ? clean.slice(0, 140) : '';
}

function extractOpenAiContent(payload: unknown): { content: string; reasoning: string } {
	if (!payload || typeof payload !== 'object') {
		return { content: '', reasoning: '' };
	}
	const rec = payload as {
		choices?: Array<{
			message?: {
				content?: unknown;
				reasoning?: unknown;
				reasoning_content?: unknown;
				reasoning_details?: Array<{ text?: unknown }>;
			};
			text?: unknown;
		}>;
		output_text?: unknown;
	};
	const choice = rec.choices?.[0];
	const msg = choice?.message;
	let content = '';
	if (typeof msg?.content === 'string') {
		content = msg.content.trim();
	} else if (Array.isArray(msg?.content)) {
		content = msg.content
			.map((part) => {
				if (typeof part === 'string') {
					return part;
				}
				if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
					return (part as { text: string }).text;
				}
				return '';
			})
			.join(' ')
			.trim();
	} else if (typeof choice?.text === 'string') {
		content = choice.text.trim();
	} else if (typeof rec.output_text === 'string') {
		content = rec.output_text.trim();
	}

	let reasoning = '';
	if (typeof msg?.reasoning_content === 'string' && msg.reasoning_content.trim()) {
		reasoning = msg.reasoning_content.trim();
	} else if (typeof msg?.reasoning === 'string' && msg.reasoning.trim()) {
		reasoning = msg.reasoning.trim();
	} else if (Array.isArray(msg?.reasoning_details)) {
		reasoning = msg.reasoning_details
			.map((item) => (item && typeof item.text === 'string' ? item.text.trim() : ''))
			.filter(Boolean)
			.join(' ')
			.trim();
	}
	return { content, reasoning };
}

function normalizeOpenAiChatUrl(baseUrl: string): string {
	const trimmed = baseUrl.trim().replace(/\/+$/, '');
	if (trimmed.endsWith('/chat/completions')) {
		return trimmed;
	}
	return `${trimmed}/chat/completions`;
}

function normalizeOpenAiModelsUrl(baseUrl: string): string {
	const trimmed = baseUrl.trim().replace(/\/+$/, '');
	if (!trimmed) {
		return '';
	}
	const root = trimmed
		.replace(/\/(?:audio\/speech|chat\/completions|completions|responses)$/i, '')
		.replace(/\/+$/, '');
	return /\/models$/i.test(root) ? root : `${root}/models`;
}

const openAiCompatibleAdapter: LlmProtocolAdapter = {
	protocol: 'openai-compatible',
	buildChatRequest(params) {
		const headers: Record<string, string> = { 'Content-Type': 'application/json' };
		const apiKey = params.apiKey?.trim() || '';
		if (apiKey) {
			headers.Authorization = `Bearer ${apiKey}`;
		}
		if (params.baseUrl.toLowerCase().includes('openrouter.ai')) {
			headers['HTTP-Referer'] = 'https://github.com/vscode-music-player';
			headers['X-Title'] = 'VS Code Music Player';
		}
		return {
			url: normalizeOpenAiChatUrl(params.baseUrl),
			headers,
			body: JSON.stringify({
				model: params.model,
				messages: params.messages,
				...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
				...(params.maxTokens !== undefined ? { max_tokens: params.maxTokens } : {}),
				stream: false,
			}),
		};
	},
	parseChatResponse(rawText) {
		const payload = parseLlmResponsePayload(rawText);
		if (hasLlmPayloadError(payload)) {
			return {
				payload,
				content: '',
				reasoning: '',
				error: extractLlmErrorMessage(payload, rawText) || 'LLM error payload',
			};
		}
		const { content, reasoning } = extractOpenAiContent(payload);
		return { payload, content, reasoning };
	},
	buildModelsRequest({ baseUrl, apiKey }) {
		const headers: Record<string, string> = { Accept: 'application/json' };
		if (apiKey?.trim()) {
			headers.Authorization = `Bearer ${apiKey.trim()}`;
		}
		return { url: normalizeOpenAiModelsUrl(baseUrl), headers };
	},
};

function normalizeAnthropicRoot(baseUrl: string): string {
	const trimmed = baseUrl.trim().replace(/\/+$/, '');
	if (!trimmed) {
		return 'https://api.anthropic.com';
	}
	return trimmed.replace(/\/v1\/(?:messages|models)$/i, '').replace(/\/v1$/i, '').replace(/\/+$/, '');
}

const anthropicAdapter: LlmProtocolAdapter = {
	protocol: 'anthropic',
	buildChatRequest(params) {
		const root = normalizeAnthropicRoot(params.baseUrl);
		const systemParts = params.messages.filter((m) => m.role === 'system').map((m) => m.content.trim()).filter(Boolean);
		const userMessages = params.messages
			.filter((m) => m.role !== 'system')
			.map((m) => ({ role: m.role, content: m.content }));
		const headers: Record<string, string> = {
			'Content-Type': 'application/json',
			'anthropic-version': '2023-06-01',
		};
		if (params.apiKey?.trim()) {
			headers['x-api-key'] = params.apiKey.trim();
		}
		return {
			url: `${root}/v1/messages`,
			headers,
			body: JSON.stringify({
				model: params.model,
				max_tokens: params.maxTokens ?? 1024,
				...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
				...(systemParts.length > 0 ? { system: systemParts.join('\n\n') } : {}),
				messages: userMessages.length > 0 ? userMessages : [{ role: 'user', content: 'hi' }],
			}),
		};
	},
	parseChatResponse(rawText) {
		const payload = parseLlmResponsePayload(rawText);
		if (hasLlmPayloadError(payload)) {
			return {
				payload,
				content: '',
				reasoning: '',
				error: extractLlmErrorMessage(payload, rawText) || 'Anthropic error payload',
			};
		}
		const rec = payload && typeof payload === 'object' ? (payload as { content?: unknown }) : undefined;
		let content = '';
		let reasoning = '';
		if (Array.isArray(rec?.content)) {
			for (const block of rec.content) {
				if (!block || typeof block !== 'object') {
					continue;
				}
				const b = block as Record<string, unknown>;
				if (b.type === 'text' && typeof b.text === 'string') {
					content = content ? `${content}\n${b.text}` : b.text;
				} else if (b.type === 'thinking' && typeof b.thinking === 'string') {
					reasoning = reasoning ? `${reasoning}\n${b.thinking}` : b.thinking;
				}
			}
		}
		return { payload, content: content.trim(), reasoning: reasoning.trim() };
	},
	buildModelsRequest({ baseUrl, apiKey }) {
		const root = normalizeAnthropicRoot(baseUrl);
		const headers: Record<string, string> = {
			Accept: 'application/json',
			'anthropic-version': '2023-06-01',
		};
		if (apiKey?.trim()) {
			headers['x-api-key'] = apiKey.trim();
		}
		return { url: `${root}/v1/models`, headers };
	},
};

const llmProtocolRegistry = new Map<RadioLlmProtocol, LlmProtocolAdapter>([
	['openai-compatible', openAiCompatibleAdapter],
	['anthropic', anthropicAdapter],
]);

export function registerLlmProtocolAdapter(adapter: LlmProtocolAdapter): void {
	llmProtocolRegistry.set(adapter.protocol, adapter);
}

export function getLlmProtocolAdapter(baseUrl: string, explicit?: RadioLlmProtocol): LlmProtocolAdapter {
	const protocol = resolveLlmProtocol(baseUrl, explicit);
	return llmProtocolRegistry.get(protocol) || openAiCompatibleAdapter;
}
