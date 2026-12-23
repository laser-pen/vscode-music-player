import type { Track } from '../core/model';
import { diagnostics } from '../diagnostics';
import type {
	NewsHeadline,
	RadioConfig,
	RadioContextInfo,
	RadioGreetingContext,
	RadioSegmentKind,
	WeatherBrief,
} from './types';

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

const LLM_TIMEOUT_MS = 12_000;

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
		case 'album':
			base = pickVariant([`接下来完整放送专辑《${label}》`, `下面为你打开专辑《${label}》`], seed, 5);
			break;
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
	if (greeting.needDailyBrief) {
		if (greeting.weather) {
			parts.push(buildWeatherSentence(greeting.weather, seed));
		}
		if (config.includeNews && greeting.news && greeting.news.length > 0) {
			parts.push(buildNewsBlock(greeting.news, seed));
		}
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

function normalizeChatCompletionsUrl(baseUrl: string): string {
	const trimmed = baseUrl.trim().replace(/\/+$/, '');
	if (trimmed.endsWith('/chat/completions')) {
		return trimmed;
	}
	return `${trimmed}/chat/completions`;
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
		default:
			return '45到85个汉字';
	}
}

function buildSystemPrompt(config: RadioConfig): string {
	const host = config.hostName.trim() || '林溪';
	const station = config.stationName.trim() || 'Code FM 音乐电台';
	return (
		`你是${station}的电台主持人${host}。你正在主持一档温暖、放松、有生活气息的中文音乐电台节目。` +
		'请用亲切自然的口语播报，像一个真实的人类 FM DJ 那样娓娓道来。' +
		'只输出可以直接朗读的纯中文口播正文：不要使用 Markdown，不要列表符号，不要表情符号，不要括号或方括号里的舞台提示，' +
		'不要输出标题或解释。可以带一点恰当的问候语和情绪，但不要夸张，不要编造没有提供的事实。'
	);
}

function buildUserPrompt(
	params: RadioScriptParams,
	segmentKind: RadioSegmentKind,
): string {
	const { config, track, previousTrack, context, greeting } = params;
	const lines: string[] = [];
	lines.push(`本次播报类型：${segmentKind}，请控制在${lengthHintFor(segmentKind)}左右。`);
	lines.push('请根据下面的事实，写一段可以直接朗读的电台串词：');
	if (greeting.needSlotGreeting) {
		const slotLabel = greeting.slot === 'morning' ? '早晨' : greeting.slot === 'afternoon' ? '下午' : '晚间';
		lines.push(`- 时段问候：${slotLabel}`);
		lines.push(`- 日期：${greeting.dateText ?? ''}`);
		lines.push(`- 星期：${greeting.weekdayText ?? ''}`);
		lines.push(`- 当前时间：${greeting.timeText ?? ''}`);
		lines.push(`- 电台名称：${config.stationName || 'Code FM 音乐电台'}；主持人：${config.hostName || '林溪'}`);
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
		if (config.includeNews && greeting.news && greeting.news.length > 0) {
			lines.push('- 今日新闻（可自然带过，不要逐字照搬）：');
			greeting.news.slice(0, 3).forEach((headline, index) => {
				lines.push(`  ${index + 1}. ${headline.title}（来源：${headline.source}）`);
			});
		} else {
			lines.push('- 今日新闻：无（不要编造新闻）');
		}
	}
	if (context.isNewContext) {
		lines.push(
			`- 新开启的播放上下文：${context.kind}，名称：${context.label}，歌曲数量：${context.trackCount}`,
		);
		if (context.sampleArtists?.length) {
			lines.push(`- 其中代表歌手：${context.sampleArtists.slice(0, 4).join('、')}`);
		}
		if (context.sampleTitles?.length) {
			lines.push(`- 其中代表歌曲：${context.sampleTitles.slice(0, 3).join('、')}`);
		}
	} else {
		lines.push('- 播放上下文：延续当前歌单，不需要再介绍歌单');
	}
	if (previousTrack) {
		lines.push(`- 上一首：${previousTrack.artist}《${previousTrack.title}》`);
	}
	lines.push(`- 即将播放：${track.artist}《${track.title}》${track.album && track.album !== track.title ? `（专辑：《${track.album}》）` : ''}`);
	lines.push('只输出一段自然连贯的中文口播正文。');
	return lines.join('\n');
}

function extractAssistantContent(payload: unknown): string {
	const choices = (payload as { choices?: { message?: { content?: unknown } }[] } | undefined)?.choices;
	const content = choices?.[0]?.message?.content;
	if (typeof content === 'string') {
		return content;
	}
	if (Array.isArray(content)) {
		return content
			.map((part) => {
				if (typeof part === 'string') {
					return part;
				}
				if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
					return (part as { text: string }).text;
				}
				return '';
			})
			.join(' ');
	}
	return '';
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
	if (!baseUrl || !apiKey) {
		return fallback();
	}

	const url = normalizeChatCompletionsUrl(baseUrl);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS);
	const onOuter = () => controller.abort();
	if (signal) {
		signal.addEventListener('abort', onOuter, { once: true });
	}
	const combinedSignal = controller.signal;
	try {
		const model = config.llmModel?.trim() || 'deepseek-chat';
		const body = JSON.stringify({
			model,
			messages: [
				{ role: 'system', content: buildSystemPrompt(config) },
				{ role: 'user', content: buildUserPrompt(params, segmentKind) },
			],
			temperature: 0.85,
			max_tokens: 420,
		});
		const response = await raceAbort(
			fetch(url, {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${apiKey}`,
					'Content-Type': 'application/json',
				},
				body,
				signal: combinedSignal,
			}),
			combinedSignal,
		);
		if (!response || response.ok === false) {
			throw new Error(`HTTP ${response?.status ?? 0}`);
		}
		const payload = await raceAbort(response.json() as Promise<unknown>, combinedSignal);
		const raw = extractAssistantContent(payload);
		const cleaned = sanitizeSpokenScript(raw);
		if (!cleaned) {
			throw new Error('empty LLM response');
		}
		return { script: cleaned, usedLlm: true, segmentKind };
	} catch (error) {
		if (signal?.aborted) {
			throw createAbortError();
		}
		diagnostics.warn('radio-script', `LLM script generation failed, using template fallback: ${String(error)}`);
		return fallback();
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener('abort', onOuter);
	}
}
