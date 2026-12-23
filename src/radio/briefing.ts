import * as fs from 'fs';
import { readJsonFile, writeJsonFileAtomic } from '../shared-paths';
import {
	DEFAULT_RADIO_CONFIG,
	type NewsHeadline,
	type RadioTimeSlot,
	type WeatherBrief,
} from './types';

const CACHE_TTL_MS = 30 * 60 * 1000;
const NETWORK_TIMEOUT_MS = 4500;

interface DailyState {
	date: string;
	greetedSlots: Partial<Record<RadioTimeSlot, boolean>>;
	dailyBriefDone?: boolean;
}

export interface RadioDailyInspect {
	needSlotGreeting: boolean;
	needDailyBrief: boolean;
	slot: RadioTimeSlot;
	dateText: string;
	weekdayText: string;
	timeText: string;
}

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

export function getTimeSlot(date: Date = new Date()): RadioTimeSlot {
	const hour = date.getHours();
	if (hour >= 5 && hour <= 11) {
		return 'morning';
	}
	if (hour >= 12 && hour <= 17) {
		return 'afternoon';
	}
	return 'evening';
}

export function formatDateInfo(date: Date = new Date()): {
	dateKey: string;
	dateText: string;
	weekdayText: string;
	timeText: string;
} {
	const year = date.getFullYear();
	const month = date.getMonth() + 1;
	const day = date.getDate();
	const hours = date.getHours();
	const minutes = date.getMinutes();
	const pad = (value: number) => String(value).padStart(2, '0');
	return {
		dateKey: `${year}-${pad(month)}-${pad(day)}`,
		dateText: `${month}月${day}日`,
		weekdayText: WEEKDAYS[date.getDay()] ?? '',
		timeText: `${pad(hours)}点${pad(minutes)}分`,
	};
}

export class RadioDailyStateStore {
	private state: DailyState | undefined;

	constructor(private readonly filePath: string) {
		this.state = readJsonFile<DailyState>(filePath);
	}

	private ensureState(now: Date): DailyState {
		const { dateKey } = formatDateInfo(now);
		if (!this.state || this.state.date !== dateKey) {
			this.state = { date: dateKey, greetedSlots: {}, dailyBriefDone: false };
		}
		if (!this.state.greetedSlots) {
			this.state.greetedSlots = {};
		}
		return this.state;
	}

	inspect(now: Date = new Date()): RadioDailyInspect {
		const state = this.ensureState(now);
		const info = formatDateInfo(now);
		const slot = getTimeSlot(now);
		return {
			needSlotGreeting: !state.greetedSlots[slot],
			needDailyBrief: !state.dailyBriefDone,
			slot,
			dateText: info.dateText,
			weekdayText: info.weekdayText,
			timeText: info.timeText,
		};
	}

	async markGreeted(slot: RadioTimeSlot, includedDailyBrief: boolean, now: Date = new Date()): Promise<void> {
		const state = this.ensureState(now);
		state.greetedSlots[slot] = true;
		if (includedDailyBrief) {
			state.dailyBriefDone = true;
		}
		await writeJsonFileAtomic(this.filePath, state);
	}

	reset(): void {
		this.state = undefined;
		try {
			fs.unlinkSync(this.filePath);
		} catch {
			// Best effort; the file may not exist yet.
		}
	}
}

export function describeWmoWeather(code: number): { condition: string; tip: string } {
	if (code === 0) {
		return { condition: '晴朗', tip: '阳光不错，适合出门走走，别忘了补水。' };
	}
	if (code === 1 || code === 2) {
		return { condition: '晴间多云', tip: '天气舒爽，早晚可以备一件薄外套。' };
	}
	if (code === 3) {
		return { condition: '阴天', tip: '云层有点厚，出门记得带伞以防万一。' };
	}
	if (code === 45 || code === 48) {
		return { condition: '有雾', tip: '能见度偏低，出行注意安全。' };
	}
	if (code >= 51 && code <= 57) {
		return { condition: '毛毛雨', tip: '细雨飘飘，出门带把小伞会更从容。' };
	}
	if (code >= 61 && code <= 63) {
		return { condition: '小到中雨', tip: '雨水在路上，记得带伞，路面湿滑慢行。' };
	}
	if (code === 65) {
		return { condition: '大雨', tip: '雨势较猛，尽量减少外出，注意防滑。' };
	}
	if (code === 66 || code === 67) {
		return { condition: '冻雨', tip: '路面可能结冰，出行务必小心。' };
	}
	if (code >= 71 && code <= 77) {
		return { condition: '降雪', tip: '雪天路滑，注意保暖和脚下安全。' };
	}
	if (code >= 80 && code <= 82) {
		return { condition: '阵雨', tip: '阵雨来去匆匆，随身带把伞更稳妥。' };
	}
	if (code === 85 || code === 86) {
		return { condition: '阵雪', tip: '有阵雪，注意保暖，路面小心打滑。' };
	}
	if (code >= 95 && code <= 99) {
		return { condition: '雷阵雨', tip: '雷雨天气，尽量减少户外活动，注意安全。' };
	}
	return { condition: '多云', tip: '天气平稳，适合按自己的节奏安排一天。' };
}

function createAbortError(): Error {
	const error = new Error('Aborted');
	error.name = 'AbortError';
	return error;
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

function createDeadlineSignal(outer: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const onOuter = () => controller.abort();
	if (outer) {
		if (outer.aborted) {
			controller.abort();
		} else {
			outer.addEventListener('abort', onOuter, { once: true });
		}
	}
	return {
		signal: controller.signal,
		cleanup: () => {
			clearTimeout(timer);
			outer?.removeEventListener('abort', onOuter);
		},
	};
}

async function fetchJson<T>(url: string, signal: AbortSignal): Promise<T> {
	if (signal.aborted) {
		throw createAbortError();
	}
	const response = await raceAbort(fetch(url, { signal }), signal);
	if (!response || response.ok === false) {
		throw new Error(`HTTP ${response?.status ?? 0}`);
	}
	return raceAbort(response.json() as Promise<T>, signal);
}

async function fetchText(url: string, signal: AbortSignal): Promise<string> {
	if (signal.aborted) {
		throw createAbortError();
	}
	const response = await raceAbort(fetch(url, { signal }), signal);
	if (!response || response.ok === false) {
		throw new Error(`HTTP ${response?.status ?? 0}`);
	}
	return raceAbort(response.text(), signal);
}

interface OpenMeteoResponse {
	current?: {
		temperature_2m?: number | string;
		weather_code?: number | string;
	};
	daily?: {
		temperature_2m_max?: (number | string)[];
		temperature_2m_min?: (number | string)[];
	};
}

interface GeocodeResponse {
	results?: {
		name?: string;
		latitude?: number;
		longitude?: number;
	}[];
}

interface IpWhoResponse {
	success?: boolean;
	city?: string;
	latitude?: number;
	longitude?: number;
}

interface WttrResponse {
	current_condition?: {
		temp_C?: string | number;
		weather_code?: string | number;
		weatherDesc?: { value?: string }[];
	}[];
	weather?: {
		maxtempC?: string | number;
		mintempC?: string | number;
	}[];
	nearest_area?: {
		areaName?: { value?: string }[];
	}[];
}

function finiteNumber(value: unknown): number | undefined {
	if (value === null || value === undefined || value === '') {
		return undefined;
	}
	const num = Number(value);
	return Number.isFinite(num) ? num : undefined;
}

async function fetchOpenMeteoWeather(
	latitude: number,
	longitude: number,
	cityName: string,
	signal: AbortSignal,
): Promise<WeatherBrief | undefined> {
	const url =
		`https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(String(latitude))}` +
		`&longitude=${encodeURIComponent(String(longitude))}` +
		'&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=1';
	const data = await fetchJson<OpenMeteoResponse>(url, signal);
	const temp = finiteNumber(data?.current?.temperature_2m);
	if (temp === undefined) {
		return undefined;
	}
	const code = finiteNumber(data?.current?.weather_code) ?? 0;
	const { condition, tip } = describeWmoWeather(code);
	const minTempC = finiteNumber(data?.daily?.temperature_2m_min?.[0]);
	const maxTempC = finiteNumber(data?.daily?.temperature_2m_max?.[0]);
	return {
		city: cityName || '本地',
		condition,
		tempC: temp,
		minTempC,
		maxTempC,
		tip,
	};
}

function decodeBasicEntities(text: string): string {
	return text
		.replace(/&amp;/gi, '&')
		.replace(/&lt;/gi, '<')
		.replace(/&gt;/gi, '>')
		.replace(/&quot;/gi, '"')
		.replace(/&#39;|&apos;/gi, "'")
		.replace(/&nbsp;/gi, ' ')
		.trim();
}

function conditionFromDescription(description: string): { condition: string; tip: string } {
	const desc = description.toLowerCase();
	if (/(thunder|storm|lightning)/.test(desc)) {
		return describeWmoWeather(95);
	}
	if (/(snow|sleet|blizzard|flurr)/.test(desc)) {
		return describeWmoWeather(71);
	}
	if (/(shower)/.test(desc)) {
		return describeWmoWeather(80);
	}
	if (/(rain|drizzle)/.test(desc)) {
		return /(heavy|torrential)/.test(desc) ? describeWmoWeather(65) : describeWmoWeather(61);
	}
	if (/(fog|mist|haze)/.test(desc)) {
		return describeWmoWeather(45);
	}
	if (/(overcast|cloudy)/.test(desc)) {
		return describeWmoWeather(3);
	}
	if (/(partly|broken|scattered)/.test(desc)) {
		return describeWmoWeather(2);
	}
	if (/(sunny|clear)/.test(desc)) {
		return describeWmoWeather(0);
	}
	return { condition: description || '多云', tip: '天气平稳，适合按自己的节奏安排一天。' };
}

async function fetchWttrWeather(signal: AbortSignal): Promise<WeatherBrief | undefined> {
	const data = await fetchJson<WttrResponse>('https://wttr.in/?format=j1', signal);
	const current = data?.current_condition?.[0];
	const temp = finiteNumber(current?.temp_C);
	if (temp === undefined) {
		return undefined;
	}
	const description = decodeBasicEntities(String(current?.weatherDesc?.[0]?.value ?? ''));
	const code = finiteNumber(current?.weather_code);
	let weather: { condition: string; tip: string };
	if (description) {
		weather = conditionFromDescription(description);
	} else if (code !== undefined && code <= 99) {
		weather = describeWmoWeather(code);
	} else {
		weather = describeWmoWeather(-1);
	}
	const city = decodeBasicEntities(String(data?.nearest_area?.[0]?.areaName?.[0]?.value ?? '')) || '本地';
	const today = data?.weather?.[0];
	return {
		city,
		condition: weather.condition,
		tempC: temp,
		minTempC: finiteNumber(today?.mintempC),
		maxTempC: finiteNumber(today?.maxtempC),
		tip: weather.tip,
	};
}

interface WeatherCacheEntry {
	at: number;
	value: WeatherBrief;
}

const weatherCache = new Map<string, WeatherCacheEntry>();

export async function fetchWeather(city?: string, signal?: AbortSignal): Promise<WeatherBrief | undefined> {
	const rawCity = (city ?? '').trim();
	const key = rawCity ? rawCity.toLowerCase() : '__auto__';
	const cached = weatherCache.get(key);
	if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
		return cached.value;
	}

	const deadline = createDeadlineSignal(signal, NETWORK_TIMEOUT_MS);
	try {
		let result: WeatherBrief | undefined;
		if (rawCity) {
			try {
				const geo = await fetchJson<GeocodeResponse>(
					`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(rawCity)}&count=1&language=zh`,
					deadline.signal,
				);
				const place = geo?.results?.[0];
				const latitude = finiteNumber(place?.latitude);
				const longitude = finiteNumber(place?.longitude);
				if (place && latitude !== undefined && longitude !== undefined) {
					result = await fetchOpenMeteoWeather(latitude, longitude, String(place.name ?? rawCity), deadline.signal);
				}
			} catch {
				result = undefined;
			}
		} else {
			try {
				const location = await fetchJson<IpWhoResponse>('https://ipwho.is/', deadline.signal);
				const latitude = finiteNumber(location?.latitude);
				const longitude = finiteNumber(location?.longitude);
				if (location?.success !== false && latitude !== undefined && longitude !== undefined) {
					result = await fetchOpenMeteoWeather(
						latitude,
						longitude,
						String(location.city ?? '').trim() || '本地',
						deadline.signal,
					);
				}
			} catch {
				result = undefined;
			}
			if (!result && !deadline.signal.aborted) {
				try {
					result = await fetchWttrWeather(deadline.signal);
				} catch {
					result = undefined;
				}
			}
		}
		if (result) {
			weatherCache.set(key, { at: Date.now(), value: result });
		}
		return result;
	} catch {
		return undefined;
	} finally {
		deadline.cleanup();
	}
}

const NAMED_ENTITIES: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	nbsp: ' ',
	ldquo: '“',
	rdquo: '”',
	lsquo: '‘',
	rsquo: '’',
	mdash: '—',
	ndash: '–',
	hellip: '…',
	middot: '·',
	bull: '•',
};

function safeCodePoint(code: number): string {
	if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) {
		return '';
	}
	try {
		return String.fromCodePoint(code);
	} catch {
		return '';
	}
}

function decodeHtmlEntities(input: string): string {
	let text = input;
	text = text.replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) => safeCodePoint(parseInt(hex, 16)));
	text = text.replace(/&#(\d+);/g, (_match, dec: string) => safeCodePoint(parseInt(dec, 10)));
	text = text.replace(/&([a-zA-Z][a-zA-Z0-9]*);/g, (match, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? match);
	return text;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const NOISY_SUFFIX_LABELS = [
	'36氪',
	'36Kr',
	'少数派',
	'sspai',
	'IT之家',
	'ITHome',
	'爱范儿',
	'虎嗅',
	'品玩',
	'ifanr',
];

function cleanHeadlineTitle(input: string, sourceLabel: string): string {
	let title = input;
	title = title.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '$1');
	title = title.replace(/<[^>]+>/g, ' ');
	title = decodeHtmlEntities(title);
	title = title.replace(/\s+/g, ' ').trim();
	const labels = [...NOISY_SUFFIX_LABELS, sourceLabel].filter(Boolean).map(escapeRegExp);
	if (labels.length > 0) {
		const suffixPattern = new RegExp(`\\s*[-_|｜·—–:]\\s*(?:${labels.join('|')})\\s*$`, 'i');
		for (let i = 0; i < 2; i += 1) {
			const next = title.replace(suffixPattern, '').trim();
			if (next === title) {
				break;
			}
			title = next;
		}
	}
	title = title.replace(/\s+/g, ' ').trim();
	return title;
}

export function parseRssHeadlines(xml: string, sourceLabel: string, limit = 3): NewsHeadline[] {
	if (!xml || limit <= 0) {
		return [];
	}
	const result: NewsHeadline[] = [];
	const seen = new Set<string>();
	const blockPattern = /<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi;
	let match: RegExpExecArray | null;
	while ((match = blockPattern.exec(xml)) !== null) {
		const block = match[2] ?? '';
		const titleMatch = block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
		if (!titleMatch) {
			continue;
		}
		const title = cleanHeadlineTitle(titleMatch[1] ?? '', sourceLabel);
		if (title.length < 6 || seen.has(title)) {
			continue;
		}
		seen.add(title);
		result.push({ title, source: sourceLabel });
		if (result.length >= limit) {
			break;
		}
	}
	return result;
}

function sourceLabelForFeed(feedUrl: string): string {
	try {
		const host = new URL(feedUrl).hostname.toLowerCase();
		if (host.includes('36kr.com')) {
			return '36氪';
		}
		if (host.includes('sspai.com')) {
			return '少数派';
		}
		if (host.includes('ithome.com')) {
			return 'IT之家';
		}
		return host.replace(/^www\./, '') || '资讯';
	} catch {
		return '资讯';
	}
}

interface NewsCacheEntry {
	at: number;
	items: NewsHeadline[];
}

const newsCache = new Map<string, NewsCacheEntry>();

export async function fetchNewsBrief(
	feedUrls?: string[],
	maxItems = 3,
	signal?: AbortSignal,
): Promise<NewsHeadline[]> {
	const feeds = (feedUrls && feedUrls.length > 0 ? feedUrls : DEFAULT_RADIO_CONFIG.newsFeeds)
		.map((url) => (url ?? '').trim())
		.filter(Boolean);
	if (feeds.length === 0 || maxItems <= 0) {
		return [];
	}
	const cacheKey = `${feeds.join('|')}::${maxItems}`;
	const cached = newsCache.get(cacheKey);
	if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
		return cached.items;
	}

	const settled = await Promise.allSettled(
		feeds.map(async (feedUrl) => {
			const deadline = createDeadlineSignal(signal, NETWORK_TIMEOUT_MS);
			try {
				const xml = await fetchText(feedUrl, deadline.signal);
				return parseRssHeadlines(xml, sourceLabelForFeed(feedUrl), Math.max(3, maxItems));
			} finally {
				deadline.cleanup();
			}
		}),
	);

	const lists = settled
		.map((entry) => (entry.status === 'fulfilled' ? entry.value : []))
		.filter((items) => items.length > 0);
	if (lists.length === 0) {
		return [];
	}

	const result: NewsHeadline[] = [];
	const seen = new Set<string>();
	for (let index = 0; result.length < maxItems; index += 1) {
		let added = false;
		for (const items of lists) {
			if (result.length >= maxItems) {
				break;
			}
			const item = items[index];
			if (!item) {
				continue;
			}
			added = true;
			const title = item.title.trim();
			if (!title || seen.has(title)) {
				continue;
			}
			seen.add(title);
			result.push({ title, source: item.source });
		}
		if (!added) {
			break;
		}
	}

	if (result.length > 0) {
		newsCache.set(cacheKey, { at: Date.now(), items: result });
	}
	return result;
}

export function resetBriefingCaches(): void {
	weatherCache.clear();
	newsCache.clear();
}
