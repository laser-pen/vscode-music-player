import type { Track } from '../core/model';
import { diagnostics } from '../diagnostics';
import {
	extractLlmErrorMessage,
	getLlmProtocolAdapter,
	hasLlmPayloadError,
	inferLlmProviderName,
	isLocalLlmBaseUrl,
	parseLlmResponsePayload,
} from './llm-providers';
import { getTtsProviderAdapter, inferTtsProviderName, isValidTtsProvider } from './tts-providers';
import type {
	NewsHeadline,
	RadioConfig,
	RadioContextInfo,
	RadioGreetingContext,
	RadioLlmProvider,
	RadioSegmentKind,
	RadioTtsProvider,
	RadioTtsProviderProfile,
	WeatherBrief,
} from './types';

export { inferLlmProviderName, inferTtsProviderName };

export interface RadioScriptParams {
	config: RadioConfig;
	track: Track;
	previousTrack?: Track;
	context: RadioContextInfo;
	greeting: RadioGreetingContext;
	signal?: AbortSignal;
}

export interface RadioScriptResult {
	script: string;
	usedLlm: boolean;
	segmentKind: RadioSegmentKind;
}

const LLM_TIMEOUT_MS = 25_000;

function determineSegmentKind(greeting: RadioGreetingContext, context: RadioContextInfo): RadioSegmentKind {
	if (greeting.needDailyBrief) {
		return 'daily-opening';
	}
	if (greeting.needSlotGreeting) {
		return 'slot-greeting';
	}
	if (context.isNewContext) {
		return 'context-intro';
	}
	return 'track-intro';
}

function hashSeed(value: string): number {
	let hash = 2166136261;
	for (let i = 0; i < value.length; i += 1) {
		hash ^= value.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return Math.abs(hash);
}

function pickVariant<T>(variants: readonly T[], seed: number, offset = 0): T {
	const index = (seed + offset * 7919) % variants.length;
	return variants[index < 0 ? index + variants.length : index];
}

function ensureSentence(text: string): string {
	const trimmed = text.trim();
	if (!trimmed) {
		return '';
	}
	return /[。！？!?.]$/.test(trimmed) ? trimmed : `${trimmed}。`;
}

function formatTemp(value: number): string {
	return String(Math.round(value));
}

function buildGreetingSentence(config: RadioConfig, greeting: RadioGreetingContext, seed: number): string {
	const station = config.stationName.trim() || 'Code FM 音乐电台';
	const host = config.hostName.trim() || '林溪';
	const date = greeting.dateText || '';
	const weekday = greeting.weekdayText || '';
	const time = greeting.timeText || '';
	const datePart = date ? `今天是${date}${weekday ? `，${weekday}` : ''}` : weekday ? `今天是${weekday}` : '';
	const timePart = time ? `现在是${time}` : '';
	const clock = [datePart, timePart].filter(Boolean).join('，');

	const templates: Record<RadioGreetingContext['slot'], string[]> = {
		morning: [
			`早上好，欢迎收听${station}，我是${host}。${clock}。`,
			`早安，这里是${station}，我是陪你开始新一天的${host}。${clock}。`,
			`新的一天开始啦，欢迎锁定${station}，我是${host}。${clock}。`,
			`早上好，和${host}一起在${station}开启今天吧。${clock}。`,
		],
		afternoon: [
			`下午好，欢迎收听${station}，我是${host}。${clock}。`,
			`午后时光，这里是${station}，我是${host}。${clock}。`,
			`下午好，和${host}一起在${station}放松一下吧。${clock}。`,
			`欢迎继续收听${station}，我是${host}。${clock}。`,
		],
		evening: [
			`晚上好，欢迎收听${station}，我是${host}。${clock}。`,
			`夜幕降临，这里是${station}，我是${host}。${clock}。`,
			`晚上好，忙碌了一天，欢迎回到${station}，我是${host}。${clock}。`,
			`夜色正好，欢迎锁定${station}，我是${host}。${clock}。`,
		],
	};
	return pickVariant(templates[greeting.slot] ?? templates.evening, seed, 1);
}

function buildWeatherSentence(weather: WeatherBrief, seed: number): string {
	const city = weather.city.trim() || '本地';
	const condition = weather.condition.trim() || '天气平稳';
	const temp = Number.isFinite(weather.tempC) ? formatTemp(weather.tempC) : '';
	const parts: string[] = [];
	if (weather.maxTempC !== undefined && Number.isFinite(weather.maxTempC) && weather.minTempC !== undefined && Number.isFinite(weather.minTempC)) {
		parts.push(`最高${formatTemp(weather.maxTempC)}度，最低${formatTemp(weather.minTempC)}度`);
	} else if (weather.maxTempC !== undefined && Number.isFinite(weather.maxTempC)) {
		parts.push(`最高${formatTemp(weather.maxTempC)}度`);
	} else if (weather.minTempC !== undefined && Number.isFinite(weather.minTempC)) {
		parts.push(`最低${formatTemp(weather.minTempC)}度`);
	}
	const range = parts.length > 0 ? `，${parts[0]}` : '';
	const tempPart = temp ? `，当前气温${temp}度` : '';
	const templates = [
		`先来看看天气，${city}今天${condition}${tempPart}${range}。`,
		`出门前先了解一下天气：${city}今天是${condition}${tempPart}${range}。`,
		`顺便播报一下天气，${city}今天${condition}${tempPart}${range}。`,
	];
	const sentence = pickVariant(templates, seed, 2);
	const tip = weather.tip?.trim();
	return tip ? `${sentence}${ensureSentence(tip)}` : sentence;
}

function buildNewsBlock(news: NewsHeadline[], seed: number): string {
	const items = news.filter((item) => item && item.title && item.title.trim()).slice(0, 3);
	if (items.length === 0) {
		return '';
	}
	const intros = ['再来听听今天的新鲜事。', '快速浏览几条今日要闻。', '接下来是今天的资讯速递。'];
	const parts: string[] = [pickVariant(intros, seed, 3)];
	items.forEach((item, index) => {
		const source = item.source?.trim() || '资讯';
		const title = ensureSentence(item.title);
		const templates =
			index === 0
				? [`来自${source}的消息，${title}`, `${source}报道，${title}`, `首先关注${source}，${title}`]
				: [`接着是${source}的消息，${title}`, `另外，${source}提到，${title}`, `${source}还带来一条，${title}`];
		parts.push(pickVariant(templates, seed, 4 + index));
	});
	return parts.join('');
}

function buildContextSentence(context: RadioContextInfo, seed: number): string {
	const label = context.label?.trim() || '新的歌单';
	const countText = context.trackCount > 0 ? `，一共收录了${context.trackCount}首歌` : '';
	const artists = (context.sampleArtists ?? [])
		.map((artist) => artist?.trim())
		.filter((artist): artist is string => Boolean(artist) && artist !== label)
		.slice(0, 3);
	const artistText = artists.length > 0 ? `，里面有${artists.join('、')}等值得一听的名字` : '';
	let base: string;
	switch (context.kind) {
		case 'playlist':
			base = pickVariant([`接下来要为你开启的是歌单《${label}》`, `下面进入歌单《${label}》`], seed, 5);
			break;
		case 'album': {
			const albumMeta = [
				context.albumYear ? `${context.albumYear}年` : '',
				context.albumArtist ? `${context.albumArtist}的` : '',
			]
				.filter(Boolean)
				.join('');
			base = pickVariant(
				[
					`接下来完整放送${albumMeta}专辑《${label}》`,
					`下面为你打开${albumMeta}专辑《${label}》`,
				],
				seed,
				5,
			);
			break;
		}
		case 'artist':
			base = pickVariant([`接下来是一组来自${label}的作品`, `下面的时间交给${label}`], seed, 5);
			break;
		case 'songs':
			base = pickVariant([`接下来进入《${label}》`, `下面为你播放《${label}》`], seed, 5);
			break;
		case 'search':
			base = pickVariant([`根据你的搜索，我们准备了《${label}》`, `为你找到了一组《${label}》里的歌`], seed, 5);
			break;
		default:
			base = pickVariant([`接下来进入《${label}》`, `下面为你打开《${label}》`], seed, 5);
			break;
	}
	return `${base}${countText}${artistText}。`;
}

function buildTrackIntro(track: Track, previousTrack: Track | undefined, seed: number): string {
	const title = track.title?.trim() || '下一首歌';
	const artist = track.artist?.trim() || '未知歌手';
	const album = track.album?.trim() || '';

	let segue = '';
	if (
		previousTrack &&
		previousTrack.title?.trim() &&
		(previousTrack.id !== track.id || previousTrack.title !== track.title || previousTrack.artist !== track.artist)
	) {
		const prevTitle = previousTrack.title.trim();
		const prevArtist = previousTrack.artist?.trim() || '这位歌手';
		segue = pickVariant(
			[
				`刚刚听完了${prevArtist}的《${prevTitle}》，`,
				`在${prevArtist}的《${prevTitle}》之后，`,
				`把${prevArtist}的《${prevTitle}》轻轻放下，`,
				`从${prevArtist}的《${prevTitle}》走出来，`,
			],
			seed,
			6,
		);
	}

	const trackTemplates = [
		`接下来这首歌是${artist}带来的《${title}》`,
		`下面为你送上${artist}的《${title}》`,
		`下一首是${artist}的《${title}》`,
		`现在一起听${artist}的《${title}》`,
	];
	let sentence = pickVariant(trackTemplates, seed, 7);
	if (album && album !== title) {
		sentence += pickVariant([`，收录在专辑《${album}》里`, `，来自专辑《${album}》`], seed, 8);
	}
	sentence += '。';
	const closing =
		seed % 5 === 0
			? pickVariant(['希望你会喜欢。', '把这一刻交给音乐吧。', '愿它陪你度过这一小段时光。'], seed, 9)
			: '';
	return `${segue}${sentence}${closing}`;
}

export function buildFallbackScript(params: RadioScriptParams): string {
	const { config, track, previousTrack, context, greeting } = params;
	const seed = hashSeed(
		`${track.id}|${track.title}|${track.artist}|${greeting.slot}|${greeting.dateText}|${greeting.timeText}`,
	);
	const parts: string[] = [];

	if (greeting.needSlotGreeting) {
		parts.push(buildGreetingSentence(config, greeting, seed));
	}
	if (greeting.needDailyBrief && greeting.weather) {
		parts.push(buildWeatherSentence(greeting.weather, seed));
	}
	if (context.isNewContext) {
		parts.push(buildContextSentence(context, seed));
	}
	parts.push(buildTrackIntro(track, previousTrack, seed));

	return parts
		.join('')
		.replace(/([。！？])\1+/g, '$1')
		.replace(/\s+/g, ' ')
		.trim();
}

export function sanitizeSpokenScript(input: string): string {
	if (!input) {
		return '';
	}
	let text = String(input);
	text = text.replace(/```[\s\S]*?```/g, ' ');
	text = text.replace(/\[[^\]]*\]/g, ' ');
	text = text.replace(/【[^】]*】/g, ' ');
	text = text.replace(/（[^）]*）/g, ' ');
	text = text.replace(/\([^)]*\)/g, ' ');
	text = text.replace(/^\s*#{1,6}\s*/gm, '');
	text = text.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/gm, '');
	text = text.replace(/[*#`>~_|]+/g, ' ');
	text = text.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/gu, '');
	text = text.replace(/[ \t]+/g, ' ');
	text = text.replace(/\s*\n+\s*/g, ' ');
	text = text.replace(/\s+/g, ' ').trim();
	text = text.replace(/^["'“”‘’「」『』]+/, '').replace(/["'“”‘’「」『』]+$/, '').trim();
	return text;
}

function createAbortError(): Error {
	const error = new Error('Aborted');
	error.name = 'AbortError';
	return error;
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === 'AbortError';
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

function lengthHintFor(segmentKind: RadioSegmentKind): string {
	switch (segmentKind) {
		case 'daily-opening':
			return '160到260个汉字';
		case 'slot-greeting':
			return '100到160个汉字';
		case 'context-intro':
			return '80到130个汉字';
		case 'closing':
			return '45到85个汉字';
		default:
			return '45到85个汉字';
	}
}

function buildSystemPrompt(config: RadioConfig): string {
	const host = config.hostName.trim() || '林溪';
	const station = config.stationName.trim() || 'Code FM 音乐电台';
	return [
		`你是${station}的电台主持人${host}，同时也是一位懂音乐史与唱片文化的资深音乐向导。`,
		'【播报气质】温暖、放松、克制而有洞察力，像真实 FM 电台里品味出众的老朋友在耳边娓娓道来，绝不套话、不报菜名、不播报新闻。',
		'【知识与事实边界】可以结合你确信的公开音乐常识（如专辑发行年份、创作主题与时代背景、艺人风格脉络、公认榜单排名或重要奖项荣誉、代表作背后的真实故事）来提升听歌体验；但绝不编造任何不确定的年份、销量、排名或虚构轶事，不确定时只聊听感氛围与音乐情绪。',
		'【输出格式】只输出可直接朗读的纯中文口播正文：不要 Markdown、不要列表符号、不要表情符号、不要括号或方括号舞台提示、不要标题或解释。',
	].join('\n');
}

function buildUserPrompt(
	params: RadioScriptParams,
	segmentKind: RadioSegmentKind,
): string {
	const { config, track, previousTrack, context, greeting } = params;
	const lines: string[] = [];
	lines.push(`【播报类型】${segmentKind}（建议字数：${lengthHintFor(segmentKind)}）`);
	lines.push('【已知信息】');
	if (greeting.needSlotGreeting) {
		const slotLabel = greeting.slot === 'morning' ? '早晨' : greeting.slot === 'afternoon' ? '下午' : '晚间';
		lines.push(`- 时段问候：${slotLabel}（${greeting.dateText ?? ''} ${greeting.weekdayText ?? ''} ${greeting.timeText ?? ''}）`);
		lines.push(`- 电台与主播：${config.stationName || 'Code FM 音乐电台'} · ${config.hostName || '林溪'}`);
	}
	if (greeting.needDailyBrief) {
		if (greeting.weather) {
			const weather = greeting.weather;
			const temps: string[] = [];
			if (weather.minTempC !== undefined) {
				temps.push(`最低${Math.round(weather.minTempC)}度`);
			}
			if (weather.maxTempC !== undefined) {
				temps.push(`最高${Math.round(weather.maxTempC)}度`);
			}
			lines.push(
				`- 天气：${weather.city}，${weather.condition}，当前${Math.round(weather.tempC)}度` +
					(temps.length ? `，${temps.join('，')}` : '') +
					(weather.tip ? `，建议：${weather.tip}` : ''),
			);
		} else {
			lines.push('- 天气：暂无可用信息（不要编造天气）');
		}
	}
	if (context.isNewContext) {
		lines.push(`- 新开启的播放列表：类型=${context.kind}，名称=《${context.label}》，共 ${context.trackCount} 首`);
		if (context.kind === 'album') {
			if (context.albumArtist) {
				lines.push(`- 专辑艺人：${context.albumArtist}`);
			}
			if (context.albumYear) {
				lines.push(`- 发行年份：${context.albumYear}`);
			}
		}
		if (context.sampleArtists?.length) {
			lines.push(`- 代表艺人：${context.sampleArtists.slice(0, 4).join('、')}`);
		}
		if (context.sampleTitles?.length) {
			lines.push(`- 代表曲目：${context.sampleTitles.slice(0, 4).join('、')}`);
		}
	} else {
		lines.push('- 播放上下文：延续当前列表（无需重复介绍歌单）');
	}
	if (previousTrack) {
		lines.push(`- 上一首：${previousTrack.artist}《${previousTrack.title}》`);
	}
	lines.push(
		`- 即将播放：${track.artist}《${track.title}》${track.album && track.album !== track.title ? `（专辑：《${track.album}》）` : ''}`,
	);
	lines.push('');
	lines.push('【内容编排策略】');
	if (context.isNewContext && context.kind === 'album') {
		lines.push(
			'- 本次播放的是完整专辑：请自然介绍艺人与这张专辑的创作年份、核心主题、风格定位或背景故事（仅使用确信事实），帮助听众沉浸欣赏，再自然引出即将播放的曲目。',
		);
	} else if (context.isNewContext) {
		lines.push(
			'- 本次播放的是非专辑歌单/列表：请用高层次视角（high-level overview）概括整份列表的氛围基调、曲风跨度或亮点阵容，不必逐一报歌名，再引出第1首。',
		);
	} else {
		lines.push(
			'- 本次为单曲切换衔接：如果即将播放的曲目是公认代表作、有确信的榜单成绩/奖项荣誉或有特别故事与意义，请用1-2句凝练点出亮点；否则保持轻盈简洁的情绪过渡即可，不要强行长篇大论或公式化套话。',
		);
	}
	lines.push('只输出一段自然连贯的中文口播正文。');
	return lines.join('\n');
}

export async function generateRadioScript(params: RadioScriptParams): Promise<RadioScriptResult> {
	const { config, greeting, context, signal } = params;
	const segmentKind = determineSegmentKind(greeting, context);
	const fallback = () => ({ script: buildFallbackScript(params), usedLlm: false, segmentKind });

	if (signal?.aborted) {
		throw createAbortError();
	}

	const baseUrl = config.llmBaseUrl?.trim() ?? '';
	const apiKey = config.llmApiKey?.trim() ?? '';
	if (!baseUrl || (!apiKey && !isLocalLlmBaseUrl(baseUrl))) {
		diagnostics.info(
			'radio-script',
			`LLM skipped (${!baseUrl ? 'missing baseUrl' : 'missing apiKey'}), using built-in template (${segmentKind})`,
		);
		return fallback();
	}

	const model = config.llmModel?.trim() || 'deepseek-chat';
	const activeProvider = (config.llmProviders ?? []).find((p) => p.id === config.activeLlmProviderId);
	const adapter = getLlmProtocolAdapter(baseUrl, activeProvider?.protocol);
	const reqSpec = adapter.buildChatRequest({
		baseUrl,
		apiKey,
		model,
		messages: [
			{ role: 'system', content: buildSystemPrompt(config) },
			{ role: 'user', content: buildUserPrompt(params, segmentKind) },
		],
		temperature: 0.85,
		maxTokens: 1200,
	});
	const url = reqSpec.url;
	const startedAt = Date.now();
	diagnostics.info(
		'radio-script',
		`LLM request start model=${model} protocol=${adapter.protocol} segment=${segmentKind} url=${url}`,
	);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS);
	const onOuter = () => controller.abort();
	if (signal) {
		signal.addEventListener('abort', onOuter, { once: true });
	}
	const combinedSignal = controller.signal;
	try {
		const response = await raceAbort(
			fetch(url, {
				method: 'POST',
				headers: reqSpec.headers,
				body: reqSpec.body,
				signal: combinedSignal,
			}),
			combinedSignal,
		);
		if (!response || response.ok === false) {
			const errText =
				response && typeof response.text === 'function'
					? await raceAbort(response.text().catch(() => ''), combinedSignal)
					: '';
			const errPayload = errText ? parseLlmResponsePayload(errText) : undefined;
			const errDetail = errText ? extractLlmErrorMessage(errPayload, errText) : '';
			throw new Error(
				errDetail ? `HTTP ${response?.status ?? 0}: ${errDetail}` : `HTTP ${response?.status ?? 0}`,
			);
		}
		const rawText = await raceAbort(
			typeof response.text === 'function'
				? response.text()
				: response.json().then((data) => JSON.stringify(data)),
			combinedSignal,
		);
		const parsedRes = adapter.parseChatResponse(rawText);
		if (parsedRes.error) {
			throw new Error(parsedRes.error);
		}
		const cleaned = sanitizeSpokenScript(parsedRes.content);
		if (!cleaned) {
			const snippet = rawText.replace(/\s+/g, ' ').trim().slice(0, 180);
			throw new Error(
				parsedRes.reasoning
					? `empty LLM content (reasoning model exhausted output tokens: ${model})`
					: `empty LLM response${snippet ? ` (body: ${snippet})` : ' (empty body)'}`,
			);
		}
		diagnostics.info(
			'radio-script',
			`LLM script OK (${Date.now() - startedAt}ms, ${cleaned.length} chars) model=${model} segment=${segmentKind}`,
		);
		return { script: cleaned, usedLlm: true, segmentKind };
	} catch (error) {
		if (signal?.aborted) {
			diagnostics.info(
				'radio-script',
				`LLM request cancelled by caller (${Date.now() - startedAt}ms) model=${model}`,
			);
			throw createAbortError();
		}
		const latencyMs = Date.now() - startedAt;
		const reason = isAbortError(error)
			? `timeout after ${Math.round(LLM_TIMEOUT_MS / 1000)}s`
			: error instanceof Error
				? error.message
				: String(error);
		diagnostics.error(
			'radio-script',
			`LLM script generation failed (${latencyMs}ms) model=${model} url=${url}: ${reason} — falling back to template`,
		);
		return fallback();
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener('abort', onOuter);
	}
}

export const MAX_PLAYLIST_PLAN_TRACKS = 24;
const PLAYLIST_PLAN_TIMEOUT_MS = 55_000;

export interface RadioPlaylistPlan {
	key: string;
	opening: string;
	transitions: Record<string, string>;
	closing: string;
	usedLlm: boolean;
	createdAt: number;
}

export interface RadioPlaylistPlanParams {
	key: string;
	config: RadioConfig;
	tracks: readonly Track[];
	context: RadioContextInfo;
	greeting: RadioGreetingContext;
	signal?: AbortSignal;
}

export function buildFallbackClosing(
	config: RadioConfig,
	context: RadioContextInfo,
	lastTrack: Track | undefined,
	seed: number,
): string {
	const host = config.hostName.trim() || '林溪';
	const station = config.stationName.trim() || 'Code FM 音乐电台';
	const label = context.label.trim();
	const lastPart = lastTrack
		? `刚刚这首是${lastTrack.artist || '群星'}的《${lastTrack.title}》。`
		: '';
	const listPart = label ? `《${label}》的全部曲目到这里就播完啦。` : '这一轮歌单到这里就全部播完啦。';
	const farewells = [
		`感谢你的收听，我是${station}的${host}，祝你接下来一切顺心，我们下次再见。`,
		`谢谢你陪我听完这一程音乐，我是${host}，期待在${station}与你再次相遇。`,
		`今天的陪伴就到这里，我是${host}，愿好音乐继续陪伴你的每一天，下次见。`,
	];
	return `${lastPart}${listPart}${pickVariant(farewells, seed, 11)}`;
}

export function buildFallbackPlaylistPlan(params: RadioPlaylistPlanParams): RadioPlaylistPlan {
	const { key, config, tracks, context, greeting } = params;
	const firstTrack = tracks[0];
	const opening = firstTrack
		? buildFallbackScript({
				config,
				track: firstTrack,
				context: { ...context, isNewContext: true },
				greeting,
			})
		: '';
	const transitions: Record<string, string> = {};
	const plainGreeting: RadioGreetingContext = {
		...greeting,
		needSlotGreeting: false,
		needDailyBrief: false,
	};
	for (let i = 1; i < tracks.length; i += 1) {
		transitions[tracks[i].id] = buildFallbackScript({
			config,
			track: tracks[i],
			previousTrack: tracks[i - 1],
			context: { ...context, isNewContext: false },
			greeting: plainGreeting,
		});
	}
	const lastTrack = tracks[tracks.length - 1];
	const closing = buildFallbackClosing(
		config,
		context,
		lastTrack,
		hashSeed(`${key}|${lastTrack?.id ?? ''}|closing`),
	);
	return {
		key,
		opening,
		transitions,
		closing,
		usedLlm: false,
		createdAt: Date.now(),
	};
}

function buildPlaylistPlanSystemPrompt(config: RadioConfig): string {
	const host = config.hostName.trim() || '林溪';
	const station = config.stationName.trim() || 'Code FM 音乐电台';
	return [
		`你是${station}的电台主持人${host}，也是一位熟知音乐史与唱片脉络的音乐策展人。请为接下来按顺序播放的整份列表一次性编写连贯、温暖、有松弛感与呼吸节奏的中文电台节目串词。`,
		'【核心策展原则】',
		'1. 事实严谨：允许结合你确信的公开音乐常识（专辑发行年份、创作主题、背景故事、艺人脉络、重要榜单成绩如 Billboard/Oricon/格莱美等荣誉、代表作背后的真实意义），但绝不编造不确定的排名、销量、年份或轶事；不确定的曲目回归音乐情绪与听感体验。',
		'2. 节奏错落、拒绝公式化：切歌串词严禁每首都长篇大论或复用同一套模板句式，要像真实电台一样有“重点深聊、轻盈过渡、极简报幕”三种节奏交替，既自然松弛，又不放过公认优秀或有故事的重点作品。',
		'3. 口语纯净：每段文案均为可直接朗读的纯中文口语正文，不要列表符号、表情符号、括号舞台提示；不要播报新闻。',
		'【输出格式】严格输出合法 JSON 对象，不要包含 Markdown 代码块、解释或多余文字。结构必须为：{"opening":"开场词","transitions":["第1首到第2首的衔接词",...],"closing":"最后一首歌播完后的告别语"}。',
	].join('\n');
}

function buildPlaylistPlanUserPrompt(params: RadioPlaylistPlanParams): string {
	const { config, tracks, context, greeting } = params;
	const isAlbum = context.kind === 'album';
	const hasGreeting = greeting.needSlotGreeting || greeting.needDailyBrief;
	const lines: string[] = [];

	lines.push('【节目与环境信息】');
	lines.push(`- 电台名称：${config.stationName || 'Code FM 音乐电台'}；主持人：${config.hostName || '林溪'}`);
	if (greeting.needSlotGreeting) {
		const slotLabel = greeting.slot === 'morning' ? '早晨' : greeting.slot === 'afternoon' ? '下午' : '晚间';
		lines.push(`- 时段问候：${slotLabel}（${greeting.dateText} ${greeting.weekdayText} ${greeting.timeText}）`);
	}
	if (greeting.needDailyBrief && greeting.weather) {
		const w = greeting.weather;
		const temps: string[] = [];
		if (w.minTempC !== undefined) {
			temps.push(`最低${Math.round(w.minTempC)}度`);
		}
		if (w.maxTempC !== undefined) {
			temps.push(`最高${Math.round(w.maxTempC)}度`);
		}
		lines.push(
			`- 天气：${w.city}，${w.condition}，当前${Math.round(w.tempC)}度` +
				(temps.length ? `，${temps.join('，')}` : '') +
				(w.tip ? `，建议：${w.tip}` : ''),
		);
	}

	lines.push('');
	lines.push('【播放列表上下文】');
	lines.push(`- 列表类型：${isAlbum ? '专辑 (album)' : `非专辑列表 (${context.kind})`}`);
	lines.push(`- 列表名称：《${context.label || '当前歌单'}》（共 ${tracks.length} 首）`);
	if (isAlbum) {
		if (context.albumArtist) {
			lines.push(`- 专辑艺人：${context.albumArtist}`);
		}
		if (context.albumYear) {
			lines.push(`- 发行年份：${context.albumYear}`);
		}
	} else if (context.sampleArtists?.length) {
		lines.push(`- 列表代表艺人：${context.sampleArtists.slice(0, 5).join('、')}`);
	}
	lines.push('- 曲目播放顺序：');
	tracks.forEach((track, idx) => {
		const albumPart = !isAlbum && track.album && track.album !== track.title ? `（专辑：${track.album}）` : '';
		lines.push(`  ${idx + 1}. ${track.artist || '群星'} - 《${track.title}》${albumPart}`);
	});

	lines.push('');
	lines.push('【分字段结构化编写要求】');
	if (isAlbum) {
		lines.push(
			`- opening（专辑深度导赏开场，${hasGreeting ? '130到210字' : '90到155字'}）：` +
				`${hasGreeting ? '先自然问候并带过天气（如有），再' : ''}` +
				'重点介绍艺人与这张专辑的创作年份、风格定位、核心主题或幕后创作背景故事（仅使用确信事实），帮助听众建立聆听语境，最后自然引出第1首开篇曲。',
		);
	} else {
		lines.push(
			`- opening（歌单宏观概览开场，${hasGreeting ? '100到170字' : '65到120字'}）：` +
				`${hasGreeting ? '先自然问候并带过天气（如有），再' : ''}` +
				'给出高层次的整体概览（high-level overview）——提炼这份列表的情绪氛围、曲风脉络或亮点阵容，不必逐一罗列歌名，最后自然引出第1首歌。',
		);
	}

	const transitionCount = Math.max(0, tracks.length - 1);
	lines.push(
		`- transitions（长度必须恰好为 ${transitionCount} 的字符串数组；第 i 项对应播完第 i+1 首、引出第 i+2 首）：`,
	);
	lines.push('  请按以下三档节奏有机穿插、自然随机分配，避免千篇一律的公式化报幕：');
	lines.push(
		'  1) 精选亮点曲目（约占 30%–45%，务必识别并不要放过列表中公认的代表作、热门金曲、拿过权威榜单排名/奖项荣誉或有特别故事与意义的歌曲）：用 50 到 85 字简洁讲出它的荣誉、榜单表现、创作故事或情感意义；',
	);
	lines.push('  2) 轻盈情绪过渡（约占 35%–45%）：用 25 到 45 字自然承接上一首余韵、点出下一首的氛围变化；');
	lines.push('  3) 极简呼吸报幕（约占 15%–25%）：用 12 到 25 字干净利落地报出下一首，把空间留给音乐本身。');
	lines.push('  注意：相邻两段不要使用相同的开头句式（避免反复说“刚刚听完了…接下来…”）。');

	lines.push(
		`- closing（收尾告别语，45到85字）：回味${isAlbum ? '整张专辑' : '这份歌单'}的余韵，温暖道别并期待下次相逢。`,
	);
	lines.push('请直接输出合法 JSON：');
	return lines.join('\n');
}

function parsePlaylistPlanJson(rawContent: string): {
	opening?: string;
	transitions?: unknown[];
	closing?: string;
} | undefined {
	const cleaned = (rawContent || '')
		.trim()
		.replace(/^```(?:json)?\s*/i, '')
		.replace(/\s*```$/i, '')
		.trim();
	if (!cleaned) {
		return undefined;
	}
	try {
		const parsed = JSON.parse(cleaned);
		if (parsed && typeof parsed === 'object') {
			return parsed as { opening?: string; transitions?: unknown[]; closing?: string };
		}
	} catch {
		// Try extracting outermost JSON object
	}
	const start = cleaned.indexOf('{');
	const end = cleaned.lastIndexOf('}');
	if (start >= 0 && end > start) {
		try {
			const parsed = JSON.parse(cleaned.slice(start, end + 1));
			if (parsed && typeof parsed === 'object') {
				return parsed as { opening?: string; transitions?: unknown[]; closing?: string };
			}
		} catch {
			return undefined;
		}
	}
	return undefined;
}

export async function generatePlaylistRadioPlan(
	params: RadioPlaylistPlanParams,
): Promise<RadioPlaylistPlan> {
	const { key, config, tracks, signal } = params;
	const fallback = () => buildFallbackPlaylistPlan(params);

	if (signal?.aborted) {
		throw createAbortError();
	}
	if (!tracks.length) {
		return fallback();
	}

	const baseUrl = config.llmBaseUrl?.trim() ?? '';
	const apiKey = config.llmApiKey?.trim() ?? '';
	if (!baseUrl || (!apiKey && !isLocalLlmBaseUrl(baseUrl))) {
		diagnostics.info(
			'radio-script',
			`playlist LLM plan skipped (${!baseUrl ? 'missing baseUrl' : 'missing apiKey'}), using built-in template (${tracks.length} tracks)`,
		);
		return fallback();
	}

	const model = config.llmModel?.trim() || 'deepseek-chat';
	const activeProvider = (config.llmProviders ?? []).find((p) => p.id === config.activeLlmProviderId);
	const adapter = getLlmProtocolAdapter(baseUrl, activeProvider?.protocol);
	const maxTokens = Math.min(4096, Math.max(1400, tracks.length * 140 + 600));
	const reqSpec = adapter.buildChatRequest({
		baseUrl,
		apiKey,
		model,
		messages: [
			{ role: 'system', content: buildPlaylistPlanSystemPrompt(config) },
			{ role: 'user', content: buildPlaylistPlanUserPrompt(params) },
		],
		temperature: 0.85,
		maxTokens,
	});
	const url = reqSpec.url;
	const startedAt = Date.now();
	diagnostics.info(
		'radio-script',
		`playlist LLM plan start: tracks=${tracks.length} model=${model} protocol=${adapter.protocol} url=${url}`,
	);

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), PLAYLIST_PLAN_TIMEOUT_MS);
	const onOuter = () => controller.abort();
	if (signal) {
		signal.addEventListener('abort', onOuter, { once: true });
	}
	const combinedSignal = controller.signal;
	try {
		const response = await raceAbort(
			fetch(url, {
				method: 'POST',
				headers: reqSpec.headers,
				body: reqSpec.body,
				signal: combinedSignal,
			}),
			combinedSignal,
		);
		if (!response || response.ok === false) {
			const errText =
				response && typeof response.text === 'function'
					? await raceAbort(response.text().catch(() => ''), combinedSignal)
					: '';
			const errPayload = errText ? parseLlmResponsePayload(errText) : undefined;
			const errDetail = errText ? extractLlmErrorMessage(errPayload, errText) : '';
			throw new Error(
				errDetail ? `HTTP ${response?.status ?? 0}: ${errDetail}` : `HTTP ${response?.status ?? 0}`,
			);
		}
		const rawText = await raceAbort(
			typeof response.text === 'function'
				? response.text()
				: response.json().then((data) => JSON.stringify(data)),
			combinedSignal,
		);
		const parsedRes = adapter.parseChatResponse(rawText);
		if (parsedRes.error) {
			throw new Error(parsedRes.error);
		}
		const rawContent = parsedRes.content;
		const parsed = parsePlaylistPlanJson(rawContent);
		if (!parsed) {
			const snippet = rawContent.replace(/\s+/g, ' ').trim().slice(0, 180);
			throw new Error(
				snippet
					? `invalid playlist JSON from LLM (${snippet})`
					: 'empty playlist JSON from LLM',
			);
		}
		const fb = fallback();
		const opening = sanitizeSpokenScript(typeof parsed.opening === 'string' ? parsed.opening : '') || fb.opening;
		const closing = sanitizeSpokenScript(typeof parsed.closing === 'string' ? parsed.closing : '') || fb.closing;
		const rawTransitions = Array.isArray(parsed.transitions) ? parsed.transitions : [];
		const transitions: Record<string, string> = {};
		let llmFilled = 0;
		for (let i = 1; i < tracks.length; i += 1) {
			const candidate = rawTransitions[i - 1];
			const cleaned = typeof candidate === 'string' ? sanitizeSpokenScript(candidate) : '';
			if (cleaned) {
				transitions[tracks[i].id] = cleaned;
				llmFilled += 1;
			} else {
				transitions[tracks[i].id] = fb.transitions[tracks[i].id];
			}
		}
		const usedLlm =
			Boolean(typeof parsed.opening === 'string' && sanitizeSpokenScript(parsed.opening)) ||
			llmFilled > 0 ||
			Boolean(typeof parsed.closing === 'string' && sanitizeSpokenScript(parsed.closing));
		if (!usedLlm) {
			throw new Error('LLM playlist JSON contained no usable scripts');
		}
		diagnostics.info(
			'radio-script',
			`playlist LLM plan OK (${Date.now() - startedAt}ms) model=${model} tracks=${tracks.length} transitions=${llmFilled}/${Math.max(0, tracks.length - 1)}`,
		);
		return {
			key,
			opening,
			transitions,
			closing,
			usedLlm: true,
			createdAt: Date.now(),
		};
	} catch (error) {
		if (signal?.aborted) {
			diagnostics.info(
				'radio-script',
				`playlist LLM plan cancelled (${Date.now() - startedAt}ms) model=${model}`,
			);
			throw createAbortError();
		}
		const latencyMs = Date.now() - startedAt;
		const reason = isAbortError(error)
			? `timeout after ${Math.round(PLAYLIST_PLAN_TIMEOUT_MS / 1000)}s`
			: error instanceof Error
				? error.message
				: String(error);
		diagnostics.error(
			'radio-script',
			`playlist LLM plan failed (${latencyMs}ms) model=${model} url=${url}: ${reason} — falling back to template`,
		);
		return fallback();
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener('abort', onOuter);
	}
}

export interface RadioLlmTestRequest {
	providerId?: string;
	baseUrl?: string;
	apiKey?: string;
	model?: string;
}

export interface RadioLlmTestResult {
	ok: boolean;
	providerId?: string;
	model: string;
	latencyMs: number;
	reply?: string;
	summary: string;
	error?: string;
}

export async function testLlmConnection(
	request: RadioLlmTestRequest,
	savedConfig: RadioConfig,
	opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<RadioLlmTestResult> {
	const providerId = request.providerId?.trim() || undefined;
	const savedProviders = Array.isArray(savedConfig.llmProviders) ? savedConfig.llmProviders : [];
	const matchedProvider = providerId
		? savedProviders.find((item) => item.id === providerId)
		: undefined;
	const requestedBaseUrl = request.baseUrl?.trim() || '';
	const baseUrl =
		requestedBaseUrl ||
		matchedProvider?.baseUrl?.trim() ||
		savedConfig.llmBaseUrl?.trim() ||
		'';
	const normBase = baseUrl.replace(/\/+$/, '').toLowerCase();
	const matchedByUrl =
		!matchedProvider && normBase
			? savedProviders.find(
					(item) => item.baseUrl.trim().replace(/\/+$/, '').toLowerCase() === normBase,
				)
			: undefined;
	const sameAsLegacyBase =
		!requestedBaseUrl ||
		(!!normBase && normBase === (savedConfig.llmBaseUrl || '').trim().replace(/\/+$/, '').toLowerCase());
	const apiKey =
		request.apiKey?.trim() ||
		matchedProvider?.apiKey?.trim() ||
		matchedByUrl?.apiKey?.trim() ||
		(sameAsLegacyBase && (!providerId || providerId === 'default')
			? savedConfig.llmApiKey?.trim() || ''
			: '');
	const model =
		request.model?.trim() ||
		matchedProvider?.model?.trim() ||
		savedConfig.llmModel?.trim() ||
		'deepseek-chat';

	if (!baseUrl) {
		diagnostics.error('radio-llm', `LLM test aborted: missing Base URL (model=${model})`);
		return {
			ok: false,
			providerId,
			model,
			latencyMs: 0,
			summary: '测试失败：请先填写大模型 Base URL',
			error: '缺少 Base URL',
		};
	}
	if (!apiKey && !isLocalLlmBaseUrl(baseUrl)) {
		diagnostics.error('radio-llm', `LLM test aborted: missing API Key (model=${model} url=${baseUrl})`);
		return {
			ok: false,
			providerId,
			model,
			latencyMs: 0,
			summary: '测试失败：请先填写该提供者的 API Key',
			error: '缺少 API Key',
		};
	}

	const adapter = getLlmProtocolAdapter(baseUrl, matchedProvider?.protocol ?? matchedByUrl?.protocol);
	const reqSpec = adapter.buildChatRequest({
		baseUrl,
		apiKey,
		model,
		messages: [{ role: 'user', content: '请仅回复“收到”两个字。' }],
		temperature: 0,
		maxTokens: 128,
	});
	const url = reqSpec.url;
	const timeoutMs = opts.timeoutMs ?? 25_000;
	const fetchImpl = opts.fetchImpl ?? fetch;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const startedAt = Date.now();
	diagnostics.info(
		'radio-llm',
		`LLM test start model=${model} protocol=${adapter.protocol} url=${url} hasKey=${Boolean(apiKey)}`,
	);
	try {
		const response = await fetchImpl(url, {
			method: 'POST',
			headers: { Accept: 'application/json', ...reqSpec.headers },
			body: reqSpec.body,
			signal: controller.signal,
		});
		const latencyMs = Math.max(1, Date.now() - startedAt);
		const rawText = await response.text().catch(() => '');
		const payload = parseLlmResponsePayload(rawText);
		if (!response.ok) {
			const detail = extractLlmErrorMessage(payload, rawText);
			const error = detail ? `HTTP ${response.status}: ${detail}` : `HTTP ${response.status}`;
			const snippet = rawText.replace(/\s+/g, ' ').trim().slice(0, 200);
			diagnostics.error(
				'radio-llm',
				`LLM test FAILED (${latencyMs}ms) model=${model} url=${url}: ${error}`,
				snippet && snippet !== detail ? `raw: ${snippet}` : undefined,
			);
			return {
				ok: false,
				providerId,
				model,
				latencyMs,
				summary: `测试失败：${error}`,
				error,
			};
		}
		const parsedRes = adapter.parseChatResponse(rawText);
		if (parsedRes.error || hasLlmPayloadError(payload)) {
			const detail = parsedRes.error || extractLlmErrorMessage(payload, rawText) || '服务端返回错误';
			diagnostics.error(
				'radio-llm',
				`LLM test HTTP 200 error (${latencyMs}ms) model=${model} url=${url}: ${detail}`,
			);
			return {
				ok: false,
				providerId,
				model,
				latencyMs,
				summary: `测试失败：${detail}`,
				error: detail,
			};
		}
		const reply = (parsedRes.content || parsedRes.reasoning || '').replace(/\s+/g, ' ').trim();
		const hasChoices =
			Array.isArray((payload as { choices?: unknown[] } | undefined)?.choices) ||
			Array.isArray((payload as { content?: unknown[] } | undefined)?.content);
		if (!reply && !hasChoices) {
			const snippet = rawText.replace(/\s+/g, ' ').trim().slice(0, 200);
			const contentType = response.headers?.get?.('content-type') || '';
			diagnostics.error(
				'radio-llm',
				`LLM test unexpected response (${latencyMs}ms) model=${model} url=${url} status=${response.status}${contentType ? ` content-type=${contentType}` : ''}: ${snippet || '<empty body>'}`,
			);
			const detail = snippet ? `响应格式异常：${snippet.slice(0, 120)}` : '接口返回空响应体';
			return {
				ok: false,
				providerId,
				model,
				latencyMs,
				summary: `测试失败：${detail}`,
				error: detail,
			};
		}
		const preview = reply.length > 24 ? `${reply.slice(0, 24)}…` : reply;
		diagnostics.info(
			'radio-llm',
			`LLM test OK (${latencyMs}ms) model=${model}${preview ? ` reply="${preview}"` : ''}`,
		);
		return {
			ok: true,
			providerId,
			model,
			latencyMs,
			reply: preview,
			summary: preview
				? `模型响应正常（${latencyMs} ms）· 回复：“${preview}”`
				: `模型响应正常（${latencyMs} ms）`,
		};
	} catch (error) {
		const latencyMs = Math.max(1, Date.now() - startedAt);
		const cause =
			error instanceof Error && (error as { cause?: unknown }).cause
				? String((error as { cause?: unknown }).cause)
				: '';
		const msg =
			isAbortError(error)
				? `请求超时（${Math.round(timeoutMs / 1000)}s）`
				: error instanceof Error
					? error.message
					: String(error);
		diagnostics.error(
			'radio-llm',
			`LLM test exception (${latencyMs}ms) model=${model} url=${url}: ${msg}`,
			cause ? `cause: ${cause}` : undefined,
		);
		return {
			ok: false,
			providerId,
			model,
			latencyMs,
			summary: `测试失败：${msg}`,
			error: msg,
		};
	} finally {
		clearTimeout(timer);
	}
}

export interface RadioLlmProviderPatch {
	id: string;
	name?: string;
	baseUrl?: string;
	apiKey?: string | null;
	model?: string;
	clearApiKey?: boolean;
}

export function normalizeLlmProviders(raw: unknown): RadioLlmProvider[] {
	if (!Array.isArray(raw)) {
		return [];
	}
	const out: RadioLlmProvider[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < raw.length; i += 1) {
		const item = raw[i];
		if (!item || typeof item !== 'object') {
			continue;
		}
		const rec = item as Record<string, unknown>;
		const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `llm-${i + 1}`;
		if (seen.has(id)) {
			continue;
		}
		seen.add(id);
		const baseUrl = typeof rec.baseUrl === 'string' ? rec.baseUrl.trim() : '';
		const model = typeof rec.model === 'string' ? rec.model.trim() : '';
		const apiKey = typeof rec.apiKey === 'string' ? rec.apiKey.trim() : '';
		const name =
			typeof rec.name === 'string' && rec.name.trim()
				? rec.name.trim()
				: inferLlmProviderName(baseUrl);
		out.push({ id, name, baseUrl, apiKey, model });
	}
	return out;
}

export function mergeLlmProvidersPatch(
	current: {
		llmProviders: readonly RadioLlmProvider[];
		activeLlmProviderId: string;
		llmBaseUrl: string;
		llmApiKey: string;
		llmModel: string;
	},
	patch: {
		llmProviders?: RadioLlmProviderPatch[];
		activeLlmProviderId?: string;
		llmBaseUrl?: string;
		llmModel?: string;
		llmApiKey?: string | null;
		clearLlmApiKey?: boolean;
	},
): {
	llmProviders: RadioLlmProvider[];
	activeLlmProviderId: string;
	llmBaseUrl: string;
	llmApiKey: string;
	llmModel: string;
} {
	const existingById = new Map<string, RadioLlmProvider>();
	for (const item of current.llmProviders) {
		existingById.set(item.id, item);
	}

	const resolvePatchedSecret = (
		existingKey: string,
		incoming: string | null | undefined,
		clear?: boolean,
	): string => {
		if (clear || incoming === null || incoming === '') {
			return '';
		}
		if (typeof incoming === 'string') {
			const trimmed = incoming.trim();
			if (!trimmed) {
				return existingKey;
			}
			if (trimmed === '__CLEAR__' || trimmed === '__clear__') {
				return '';
			}
			return trimmed;
		}
		return existingKey;
	};

	let nextProviders: RadioLlmProvider[];
	if (Array.isArray(patch.llmProviders)) {
		const seen = new Set<string>();
		nextProviders = [];
		for (let i = 0; i < patch.llmProviders.length; i += 1) {
			const item = patch.llmProviders[i];
			if (!item || typeof item !== 'object') {
				continue;
			}
			const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `llm-${i + 1}`;
			if (seen.has(id)) {
				continue;
			}
			seen.add(id);
			const prev = existingById.get(id);
			const baseUrl =
				typeof item.baseUrl === 'string' ? item.baseUrl.trim() : (prev?.baseUrl ?? '');
			const model =
				typeof item.model === 'string' ? item.model.trim() : (prev?.model ?? '');
			const fallbackKey =
				prev?.apiKey ??
				(current.llmProviders.length === 0 &&
				(id === 'default' || (baseUrl && baseUrl === current.llmBaseUrl.trim()))
					? current.llmApiKey
					: '');
			const apiKey = resolvePatchedSecret(fallbackKey, item.apiKey, item.clearApiKey);
			const name =
				typeof item.name === 'string' && item.name.trim()
					? item.name.trim()
					: prev?.name || inferLlmProviderName(baseUrl);
			nextProviders.push({ id, name, baseUrl, apiKey, model });
		}
	} else {
		nextProviders = current.llmProviders.map((item) => ({ ...item }));
	}

	let nextActiveId =
		typeof patch.activeLlmProviderId === 'string'
			? patch.activeLlmProviderId.trim()
			: current.activeLlmProviderId.trim();
	if (nextProviders.length > 0) {
		if (!nextProviders.some((p) => p.id === nextActiveId)) {
			nextActiveId = nextProviders[0].id;
		}
		const activeIdx = nextProviders.findIndex((p) => p.id === nextActiveId);
		const active = { ...nextProviders[activeIdx] };
		if (!Array.isArray(patch.llmProviders) && patch.activeLlmProviderId === undefined) {
			if (typeof patch.llmBaseUrl === 'string') {
				active.baseUrl = patch.llmBaseUrl.trim();
			}
			if (typeof patch.llmModel === 'string') {
				active.model = patch.llmModel.trim();
			}
			active.apiKey = resolvePatchedSecret(active.apiKey, patch.llmApiKey, patch.clearLlmApiKey);
			nextProviders[activeIdx] = active;
		}
		return {
			llmProviders: nextProviders,
			activeLlmProviderId: active.id,
			llmBaseUrl: active.baseUrl,
			llmApiKey: active.apiKey,
			llmModel: active.model || 'deepseek-chat',
		};
	}

	const nextBaseUrl =
		typeof patch.llmBaseUrl === 'string'
			? patch.llmBaseUrl.trim()
			: Array.isArray(patch.llmProviders)
				? ''
				: current.llmBaseUrl;
	const nextModel =
		typeof patch.llmModel === 'string'
			? patch.llmModel.trim()
			: Array.isArray(patch.llmProviders)
				? 'deepseek-chat'
				: current.llmModel;
	const nextApiKey = Array.isArray(patch.llmProviders)
		? ''
		: resolvePatchedSecret(current.llmApiKey, patch.llmApiKey, patch.clearLlmApiKey);
	return {
		llmProviders: [],
		activeLlmProviderId: '',
		llmBaseUrl: nextBaseUrl,
		llmApiKey: nextApiKey,
		llmModel: nextModel,
	};
}

export interface RadioTtsProviderPatch {
	id: string;
	name?: string;
	provider?: RadioTtsProvider;
	baseUrl?: string;
	apiKey?: string | null;
	region?: string;
	model?: string;
	voice?: string;
	style?: string;
	clearApiKey?: boolean;
}

function normalizeTtsProviderKind(raw: unknown): RadioTtsProvider {
	return isValidTtsProvider(raw) ? raw : 'edge';
}

export function normalizeTtsProviders(raw: unknown): RadioTtsProviderProfile[] {
	if (!Array.isArray(raw)) {
		return [];
	}
	const out: RadioTtsProviderProfile[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < raw.length; i += 1) {
		const item = raw[i];
		if (!item || typeof item !== 'object') {
			continue;
		}
		const rec = item as Record<string, unknown>;
		const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `tts-${i + 1}`;
		if (seen.has(id)) {
			continue;
		}
		seen.add(id);
		const provider = normalizeTtsProviderKind(rec.provider);
		const baseUrl = typeof rec.baseUrl === 'string' ? rec.baseUrl.trim() : '';
		const apiKey = typeof rec.apiKey === 'string' ? rec.apiKey.trim() : '';
		const region = typeof rec.region === 'string' ? rec.region.trim() : 'eastasia';
		const model = typeof rec.model === 'string' ? rec.model.trim() : '';
		const voice = typeof rec.voice === 'string' ? rec.voice.trim() : '';
		const style = typeof rec.style === 'string' ? rec.style.trim() : '';
		const name =
			typeof rec.name === 'string' && rec.name.trim()
				? rec.name.trim()
				: inferTtsProviderName(provider, baseUrl);
		out.push({ id, name, provider, baseUrl, apiKey, region, model, voice, style });
	}
	return out;
}

export function mergeTtsProvidersPatch(
	current: {
		ttsProviders: readonly RadioTtsProviderProfile[];
		activeTtsProviderId: string;
		ttsProvider: RadioTtsProvider;
		ttsBaseUrl: string;
		ttsApiKey: string;
		ttsRegion: string;
		ttsModel: string;
		ttsVoice: string;
		ttsStyle: string;
	},
	patch: {
		ttsProviders?: RadioTtsProviderPatch[];
		activeTtsProviderId?: string;
		ttsProvider?: RadioTtsProvider;
		ttsBaseUrl?: string;
		ttsApiKey?: string | null;
		ttsRegion?: string;
		ttsModel?: string;
		ttsVoice?: string;
		ttsStyle?: string;
		clearTtsApiKey?: boolean;
	},
): {
	ttsProviders: RadioTtsProviderProfile[];
	activeTtsProviderId: string;
	ttsProvider: RadioTtsProvider;
	ttsBaseUrl: string;
	ttsApiKey: string;
	ttsRegion: string;
	ttsModel: string;
	ttsVoice: string;
	ttsStyle: string;
} {
	const existingById = new Map<string, RadioTtsProviderProfile>();
	for (const item of current.ttsProviders) {
		existingById.set(item.id, item);
	}

	const resolveSecret = (
		existingKey: string,
		incoming: string | null | undefined,
		clear?: boolean,
	): string => {
		if (clear || incoming === null || incoming === '') {
			return '';
		}
		if (typeof incoming === 'string') {
			const trimmed = incoming.trim();
			if (!trimmed) {
				return existingKey;
			}
			if (trimmed === '__CLEAR__' || trimmed === '__clear__') {
				return '';
			}
			return trimmed;
		}
		return existingKey;
	};

	let nextProviders: RadioTtsProviderProfile[];
	if (Array.isArray(patch.ttsProviders)) {
		const seen = new Set<string>();
		nextProviders = [];
		for (let i = 0; i < patch.ttsProviders.length; i += 1) {
			const item = patch.ttsProviders[i];
			if (!item || typeof item !== 'object') {
				continue;
			}
			const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `tts-${i + 1}`;
			if (seen.has(id)) {
				continue;
			}
			seen.add(id);
			const prev = existingById.get(id);
			const provider = item.provider
				? normalizeTtsProviderKind(item.provider)
				: (prev?.provider ?? 'edge');
			const baseUrl =
				typeof item.baseUrl === 'string' ? item.baseUrl.trim() : (prev?.baseUrl ?? '');
			const region =
				typeof item.region === 'string' ? item.region.trim() : (prev?.region ?? 'eastasia');
			const model =
				typeof item.model === 'string' ? item.model.trim() : (prev?.model ?? '');
			const voice =
				typeof item.voice === 'string' ? item.voice.trim() : (prev?.voice ?? '');
			const style =
				typeof item.style === 'string' ? item.style.trim() : (prev?.style ?? '');
			const fallbackKey =
				prev?.apiKey ??
				(current.ttsProviders.length === 0 && (id === 'default-tts' || provider === current.ttsProvider)
					? current.ttsApiKey
					: '');
			const apiKey = resolveSecret(fallbackKey, item.apiKey, item.clearApiKey);
			const name =
				typeof item.name === 'string' && item.name.trim()
					? item.name.trim()
					: prev?.name || inferTtsProviderName(provider, baseUrl);
			nextProviders.push({ id, name, provider, baseUrl, apiKey, region, model, voice, style });
		}
	} else {
		nextProviders = current.ttsProviders.map((item) => ({ ...item }));
	}

	let nextActiveId =
		typeof patch.activeTtsProviderId === 'string'
			? patch.activeTtsProviderId.trim()
			: current.activeTtsProviderId.trim();
	if (nextProviders.length > 0) {
		if (!nextProviders.some((p) => p.id === nextActiveId)) {
			nextActiveId = nextProviders[0].id;
		}
		const activeIdx = nextProviders.findIndex((p) => p.id === nextActiveId);
		const active = { ...nextProviders[activeIdx] };
		if (!Array.isArray(patch.ttsProviders) && patch.activeTtsProviderId === undefined) {
			if (patch.ttsProvider) {
				active.provider = normalizeTtsProviderKind(patch.ttsProvider);
			}
			if (typeof patch.ttsBaseUrl === 'string') {
				active.baseUrl = patch.ttsBaseUrl.trim();
			}
			if (typeof patch.ttsRegion === 'string') {
				active.region = patch.ttsRegion.trim();
			}
			if (typeof patch.ttsModel === 'string') {
				active.model = patch.ttsModel.trim();
			}
			if (typeof patch.ttsVoice === 'string') {
				active.voice = patch.ttsVoice.trim();
			}
			if (typeof patch.ttsStyle === 'string') {
				active.style = patch.ttsStyle.trim();
			}
			active.apiKey = resolveSecret(active.apiKey, patch.ttsApiKey, patch.clearTtsApiKey);
			nextProviders[activeIdx] = active;
		}
		return {
			ttsProviders: nextProviders,
			activeTtsProviderId: active.id,
			ttsProvider: active.provider,
			ttsBaseUrl: active.baseUrl,
			ttsApiKey: active.apiKey,
			ttsRegion: active.region || 'eastasia',
			ttsModel: active.model || getTtsProviderAdapter(active.provider).defaultModel,
			ttsVoice: active.voice,
			ttsStyle: active.style,
		};
	}

	return {
		ttsProviders: [],
		activeTtsProviderId: '',
		ttsProvider: patch.ttsProvider ? normalizeTtsProviderKind(patch.ttsProvider) : current.ttsProvider,
		ttsBaseUrl: typeof patch.ttsBaseUrl === 'string' ? patch.ttsBaseUrl.trim() : current.ttsBaseUrl,
		ttsApiKey: resolveSecret(current.ttsApiKey, patch.ttsApiKey, patch.clearTtsApiKey),
		ttsRegion: typeof patch.ttsRegion === 'string' ? patch.ttsRegion.trim() : current.ttsRegion,
		ttsModel: typeof patch.ttsModel === 'string' ? patch.ttsModel.trim() : current.ttsModel,
		ttsVoice: typeof patch.ttsVoice === 'string' ? patch.ttsVoice.trim() : current.ttsVoice,
		ttsStyle: typeof patch.ttsStyle === 'string' ? patch.ttsStyle.trim() : current.ttsStyle,
	};
}
