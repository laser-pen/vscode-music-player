import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { describe, it, afterEach } from 'node:test';

const require = createRequire(import.meta.url);
const {
	getTimeSlot,
	RadioDailyStateStore,
	parseRssHeadlines,
	fetchWeather,
	fetchNewsBrief,
	resetBriefingCaches,
} = require('../out/radio/briefing.js');
const { buildFallbackScript, generateRadioScript } = require('../out/radio/script.js');
const { RadioVoiceEngine, resolveVoiceForProvider } = require('../out/radio/tts.js');
const {
	EDGE_SEC_MS_GEC_VERSION,
	EDGE_TRUSTED_CLIENT_TOKEN,
	EdgeHandshakeError,
	generateSecMsGecV2,
	formatProsodyRate,
	buildEdgeSsml,
	splitEdgeText,
	synthesizeEdgeSpeech,
} = require('../out/radio/tts-edge.js');
const { RadioController } = require('../out/radio/controller.js');
const { DEFAULT_RADIO_CONFIG } = require('../out/radio/types.js');
const { powershellPath, toWindowsPath } = require('../out/play/bridge.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGINAL_FETCH = globalThis.fetch;
const tempDirs = [];

function makeTempDir(prefix = 'ai-radio-') {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	globalThis.fetch = ORIGINAL_FETCH;
	resetBriefingCaches();
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function headersToObject(headers) {
	const out = {};
	if (!headers) {
		return out;
	}
	if (typeof headers.forEach === 'function') {
		headers.forEach((value, key) => {
			out[key] = value;
		});
		return out;
	}
	for (const [key, value] of Object.entries(headers)) {
		out[key] = value;
	}
	return out;
}

function headerOf(record, name) {
	const target = name.toLowerCase();
	for (const [key, value] of Object.entries(record.headers)) {
		if (key.toLowerCase() === target) {
			return value;
		}
	}
	return undefined;
}

function useFetch(handler) {
	const calls = [];
	globalThis.fetch = async (input, init = {}) => {
		const url = typeof input === 'string' ? input : String(input);
		const record = {
			url,
			method: String(init.method || 'GET').toUpperCase(),
			headers: headersToObject(init.headers),
			body: init.body,
			init,
		};
		calls.push(record);
		const response = await handler(record, calls.length - 1);
		if (!response) {
			throw new Error(`Unhandled fetch mock for ${record.method} ${url}`);
		}
		return response;
	};
	return { calls };
}

function jsonResponse(status, body) {
	return {
		ok: status >= 200 && status < 300,
		status,
		json: async () => body,
		text: async () => JSON.stringify(body),
	};
}

function textResponse(status, body) {
	return {
		ok: status >= 200 && status < 300,
		status,
		text: async () => body,
		json: async () => ({}),
	};
}

function errorResponse(status) {
	return {
		ok: false,
		status,
		text: async () => '',
		json: async () => ({}),
	};
}

function audioResponse(status, bytes) {
	return {
		ok: status >= 200 && status < 300,
		status,
		arrayBuffer: async () => bytes,
		text: async () => bytes.toString('utf8'),
	};
}

function edgeAudioFrame(bytes, requestId = 'req-edge-test') {
	const header = Buffer.from(
		`X-RequestId:${requestId}\r\nContent-Type:audio/mpeg\r\nPath:audio\r\n`,
		'utf8',
	);
	const frame = Buffer.alloc(2 + header.length + bytes.length);
	frame.writeUInt16BE(header.length, 0);
	header.copy(frame, 2);
	bytes.copy(frame, 2 + header.length);
	return frame;
}

function edgeTurnEndFrame() {
	return Buffer.from('Path:turn.end\r\n\r\n{}', 'utf8');
}

function createMockEdgeTransport(options = {}) {
	const { failFirstWith, audioChunks = [Buffer.from('ID3-edge-default')] } = options;
	const connectCalls = [];
	const connections = [];
	const transport = {
		async connect(connectOptions) {
			const index = connectCalls.length;
			connectCalls.push(connectOptions);
			if (failFirstWith && index === 0) {
				throw typeof failFirstWith === 'function' ? failFirstWith(connectOptions) : failFirstWith;
			}
			const handlers = {};
			const connection = {
				options: connectOptions,
				sent: [],
				closed: false,
				destroyed: false,
				sendText(data) {
					connection.sent.push(data);
					if (!data.includes('Path:ssml')) {
						return;
					}
					setImmediate(() => {
						for (const chunk of audioChunks) {
							handlers.message?.('binary', edgeAudioFrame(Buffer.from(chunk), `req-${index}`));
						}
						handlers.message?.('text', edgeTurnEndFrame());
					});
				},
				close() {
					connection.closed = true;
				},
				destroy() {
					connection.destroyed = true;
				},
				onMessage(handler) {
					handlers.message = handler;
				},
				onError(handler) {
					handlers.error = handler;
				},
				onClose(handler) {
					handlers.close = handler;
				},
			};
			connections.push(connection);
			return connection;
		},
	};
	return { transport, connectCalls, connections };
}

function makeRadioConfig(overrides = {}) {
	return {
		...DEFAULT_RADIO_CONFIG,
		enabled: true,
		transitionStyle: 'serial',
		stationName: 'Test FM 测试台',
		hostName: '林溪',
		city: '深圳',
		includeNews: false,
		newsFeeds: [],
		voiceVolume: 0.95,
		...overrides,
	};
}

function makeTrack(id, title = `Song ${id}`, artist = '测试歌手') {
	return {
		id,
		title,
		artist,
		album: `${title} Album`,
		durationMs: 180000,
	};
}

function makeContext(overrides = {}) {
	return {
		label: '通勤歌单',
		kind: 'playlist',
		trackCount: 3,
		sampleArtists: ['测试歌手'],
		sampleTitles: ['Song'],
		isNewContext: false,
		...overrides,
	};
}

function createBackend(options = {}) {
	const state = {
		volume: options.initialVolume ?? 0.9,
		pauseCalls: 0,
		setVolumeCalls: 0,
	};
	return {
		state,
		async setVolume(value) {
			state.volume = value;
			state.setVolumeCalls += 1;
			options.onVolume?.(value);
		},
		async pause() {
			state.pauseCalls += 1;
			options.onPause?.();
		},
	};
}

function createVoiceEngine(options = {}) {
	const state = {
		synthesizeCalls: 0,
		playCalls: 0,
		stopCalls: 0,
		cleanupCalls: 0,
		clips: [],
		playVolumes: [],
		playEvents: [],
		disposed: false,
	};
	let resolveFirstSynth;
	const firstSynth = new Promise((resolve) => {
		resolveFirstSynth = resolve;
	});
	let resolvePlayStarted;
	const playStarted = new Promise((resolve) => {
		resolvePlayStarted = resolve;
	});
	const abortError = () => {
		const error = new Error('Aborted');
		error.name = 'AbortError';
		return error;
	};
	return {
		state,
		firstSynth,
		playStarted,
		async synthesize(text, config, signal) {
			if (signal?.aborted) {
				throw abortError();
			}
			state.synthesizeCalls += 1;
			const clip = {
				text,
				engineLabel: 'Fake TTS',
				temporary: true,
				path: `/tmp/radio-fake-${state.synthesizeCalls}.mp3`,
			};
			state.clips.push(clip);
			resolveFirstSynth(clip);
			return clip;
		},
		async play(clip, volume, signal) {
			state.playCalls += 1;
			state.playVolumes.push(volume);
			state.playEvents.push({
				clipPath: clip?.path,
				volume,
				backendVolume: options.getBackendVolume?.(),
			});
			resolvePlayStarted({ clip, volume });
			if (options.onPlay) {
				await options.onPlay({ clip, volume, signal });
			}
			if (signal?.aborted) {
				throw abortError();
			}
			if (options.playDelayMs > 0) {
				await new Promise((resolve, reject) => {
					if (signal?.aborted) {
						reject(abortError());
						return;
					}
					const onAbort = () => {
						clearTimeout(timer);
						reject(abortError());
					};
					const timer = setTimeout(() => {
						signal?.removeEventListener('abort', onAbort);
						resolve();
					}, options.playDelayMs);
					signal?.addEventListener('abort', onAbort, { once: true });
				});
			}
		},
		stop() {
			state.stopCalls += 1;
		},
		async cleanupClip() {
			state.cleanupCalls += 1;
		},
		dispose() {
			state.disposed = true;
		},
	};
}

function createDailyStore(overrides = {}) {
	const state = {
		needSlotGreeting: false,
		needDailyBrief: false,
		slot: 'morning',
		dateText: '12月23日',
		weekdayText: '星期二',
		timeText: '09点00分',
		...overrides,
	};
	const marked = [];
	return {
		state,
		marked,
		inspect() {
			return { ...state };
		},
		async markGreeted(slot, includedDailyBrief) {
			marked.push({ slot, includedDailyBrief });
			state.needSlotGreeting = false;
			state.slot = slot;
			if (includedDailyBrief) {
				state.needDailyBrief = false;
			}
		},
	};
}

function createController(options = {}) {
	const statuses = [];
	const daily = options.daily ?? createDailyStore();
	const voice = options.voice ?? createVoiceEngine();
	const backend = options.backend ?? createBackend();
	const config = options.config ?? makeRadioConfig();
	const sharedCacheDir = options.sharedCacheDir ?? makeTempDir('ai-radio-controller-');
	const controller = new RadioController({
		getConfig: () => config,
		getBackend: () => backend,
		getLastState: () => options.lastState ?? { volume: 0.9 },
		sharedCacheDir,
		windowsAudioScriptPath: path.join(ROOT, 'bridge', 'windows-radio-audio.ps1'),
		onAutoAdvance: options.onAutoAdvance ?? (async () => {}),
		onStatusChange: (status) => statuses.push({ ...status }),
		dailyStore: daily,
		voiceEngine: voice,
		fetchWeatherFn: options.fetchWeatherFn ?? (async () => undefined),
		fetchNewsFn: options.fetchNewsFn ?? (async () => []),
		generateScriptFn:
			options.generateScriptFn ??
			(async ({ track }) => ({ script: `脚本-${track.id}`, usedLlm: false, segmentKind: 'track-intro' })),
		fadeStepMs: options.fadeStepMs ?? 0,
	});
	return { controller, statuses, daily, voice, backend, config };
}

function makeScriptParams(overrides = {}) {
	const config = makeRadioConfig({
		includeNews: true,
		newsFeeds: ['https://36kr.com/feed'],
		...overrides.config,
	});
	const greeting = {
		needSlotGreeting: true,
		needDailyBrief: true,
		slot: 'morning',
		dateText: '12月23日',
		weekdayText: '星期二',
		timeText: '09点30分',
		weather: {
			city: '深圳',
			condition: '晴朗',
			tempC: 22.4,
			minTempC: 18.2,
			maxTempC: 26.7,
			tip: '阳光不错，适合出门走走，别忘了补水。',
		},
		news: [
			{ title: '城市地铁新线路今日开通运营', source: '36氪' },
			{ title: '新款显示器开始支持高刷新率', source: '少数派' },
		],
		...overrides.greeting,
	};
	const context = {
		label: '清晨通勤歌单',
		kind: 'playlist',
		trackCount: 12,
		sampleArtists: ['周杰伦', '陈奕迅'],
		sampleTitles: ['晴天', '十年'],
		isNewContext: true,
		...overrides.context,
	};
	const track = makeTrack('t1', '晴天', '周杰伦');
	return {
		config,
		track,
		previousTrack: makeTrack('t0', '稻香', '周杰伦'),
		context,
		greeting,
		...overrides,
	};
}

describe('Radio time slots and daily state', () => {
	it('maps local hours into morning, afternoon and evening slots', () => {
		const at = (hour, minute = 0) => new Date(2026, 11, 23, hour, minute, 0, 0);
		assert.equal(getTimeSlot(at(5, 0)), 'morning');
		assert.equal(getTimeSlot(at(11, 59)), 'morning');
		assert.equal(getTimeSlot(at(12, 0)), 'afternoon');
		assert.equal(getTimeSlot(at(17, 59)), 'afternoon');
		assert.equal(getTimeSlot(at(18, 0)), 'evening');
		assert.equal(getTimeSlot(at(23, 30)), 'evening');
		assert.equal(getTimeSlot(at(0, 15)), 'evening');
		assert.equal(getTimeSlot(at(4, 59)), 'evening');
	});

	it('persists per-slot greetings and daily brief state across slots and days', async () => {
		const dir = makeTempDir();
		const file = path.join(dir, 'radio-daily.json');
		const store = new RadioDailyStateStore(file);
		const morning = new Date(2026, 11, 23, 8, 30, 0, 0);
		const afternoon = new Date(2026, 11, 23, 14, 10, 0, 0);
		const evening = new Date(2026, 11, 23, 20, 5, 0, 0);
		const nextDay = new Date(2026, 11, 24, 7, 0, 0, 0);

		let info = store.inspect(morning);
		assert.equal(info.slot, 'morning');
		assert.equal(info.needSlotGreeting, true);
		assert.equal(info.needDailyBrief, true);

		await store.markGreeted('morning', true, morning);
		info = store.inspect(morning);
		assert.equal(info.needSlotGreeting, false);
		assert.equal(info.needDailyBrief, false);

		const reloaded = new RadioDailyStateStore(file);
		info = reloaded.inspect(morning);
		assert.equal(info.needSlotGreeting, false);
		assert.equal(info.needDailyBrief, false);

		info = reloaded.inspect(afternoon);
		assert.equal(info.slot, 'afternoon');
		assert.equal(info.needSlotGreeting, true);
		assert.equal(info.needDailyBrief, false);

		await reloaded.markGreeted('afternoon', false, afternoon);
		info = reloaded.inspect(afternoon);
		assert.equal(info.needSlotGreeting, false);
		assert.equal(info.needDailyBrief, false);

		info = reloaded.inspect(evening);
		assert.equal(info.slot, 'evening');
		assert.equal(info.needSlotGreeting, true);
		assert.equal(info.needDailyBrief, false);

		info = reloaded.inspect(nextDay);
		assert.equal(info.slot, 'morning');
		assert.equal(info.needSlotGreeting, true);
		assert.equal(info.needDailyBrief, true);
	});
});

describe('Weather and RSS news parsing', () => {
	it('parseRssHeadlines cleans CDATA, entities, item/entry tags, noise and enforces the limit', () => {
		const xml = `<?xml version="1.0" encoding="UTF-8"?>
			<rss><channel>
				<item><title><![CDATA[OpenAI 发布新一代模型 &amp; 开发者工具]]></title></item>
				<item><title>短</title></item>
				<item><title>少数派 &quot;年度&quot; 应用推荐 &#39;榜单&#39; - 36氪</title></item>
				<item><title><![CDATA[OpenAI 发布新一代模型 &amp; 开发者工具]]></title></item>
				<entry><title>Another entry headline &#38; more</title></entry>
			</channel></rss>`;

		const headlines = parseRssHeadlines(xml, '测试源', 10);
		assert.deepEqual(headlines, [
			{ title: 'OpenAI 发布新一代模型 & 开发者工具', source: '测试源' },
			{ title: '少数派 "年度" 应用推荐 \'榜单\'', source: '测试源' },
			{ title: 'Another entry headline & more', source: '测试源' },
		]);
		assert.equal(parseRssHeadlines(xml, '测试源', 2).length, 2);
		assert.deepEqual(parseRssHeadlines(xml, '测试源', 0), []);
		assert.deepEqual(parseRssHeadlines('<rss><item><title>短</title></item></rss>', '测试源', 5), []);
	});

	it('fetchWeather parses Open-Meteo geocoding and forecast into Chinese weather', async () => {
		resetBriefingCaches();
		const { calls } = useFetch((record) => {
			if (record.url.includes('geocoding-api.open-meteo.com')) {
				return jsonResponse(200, {
					results: [{ name: '深圳', latitude: 22.54, longitude: 114.05 }],
				});
			}
			if (record.url.includes('api.open-meteo.com')) {
				return jsonResponse(200, {
					current: { temperature_2m: 22.4, weather_code: 61 },
					daily: { temperature_2m_max: [26.2], temperature_2m_min: [18.6] },
				});
			}
			return errorResponse(404);
		});

		const weather = await fetchWeather('深圳测试', new AbortController().signal);
		assert.ok(weather);
		assert.equal(weather.city, '深圳');
		assert.equal(weather.condition, '小到中雨');
		assert.equal(weather.tempC, 22.4);
		assert.equal(weather.maxTempC, 26.2);
		assert.equal(weather.minTempC, 18.6);
		assert.match(weather.tip, /带伞/);
		assert.equal(calls.length, 2);
		assert.ok(calls[0].url.includes(`name=${encodeURIComponent('深圳测试')}`));
		assert.ok(calls[1].url.includes('latitude=22.54'));
		assert.ok(calls[1].url.includes('longitude=114.05'));
	});

	it('fetchWeather returns undefined without throwing when the network fails', async () => {
		resetBriefingCaches();
		const { calls } = useFetch(() => errorResponse(500));
		await assert.doesNotReject(async () => {
			assert.equal(await fetchWeather('失败城市'), undefined);
		});
		assert.equal(calls.length, 1);

		resetBriefingCaches();
		useFetch(() => {
			throw new Error('network down');
		});
		await assert.doesNotReject(async () => {
			assert.equal(await fetchWeather('抛错城市'), undefined);
		});
	});

	it('fetchNewsBrief interleaves feeds and survives a failing feed', async () => {
		resetBriefingCaches();
		const feedA = 'https://36kr.com/feed-ai-radio-test';
		const feedB = 'https://sspai.com/feed-ai-radio-test';
		const feedC = 'https://news.example.invalid/feed-ai-radio-test';
		const xmlA = `<rss><channel>
			<item><title>Alpha headline one</title></item>
			<item><title>Alpha headline two</title></item>
			<item><title>Alpha headline three</title></item>
		</channel></rss>`;
		const xmlB = `<rss><channel>
			<item><title>Beta headline one</title></item>
			<item><title>Beta headline two</title></item>
			<item><title>Beta headline three</title></item>
		</channel></rss>`;
		const { calls } = useFetch((record) => {
			if (record.url === feedA) {
				return textResponse(200, xmlA);
			}
			if (record.url === feedB) {
				return textResponse(200, xmlB);
			}
			if (record.url === feedC) {
				return errorResponse(500);
			}
			return errorResponse(404);
		});

		const news = await fetchNewsBrief([feedA, feedB, feedC], 3);
		assert.equal(calls.length, 3);
		assert.deepEqual(news, [
			{ title: 'Alpha headline one', source: '36氪' },
			{ title: 'Beta headline one', source: '少数派' },
			{ title: 'Alpha headline two', source: '36氪' },
		]);
	});
});

describe('Radio script generation', () => {
	it('buildFallbackScript includes greeting, date/time, weather, news, context and track details', () => {
		const params = makeScriptParams();
		const script = buildFallbackScript(params);

		assert.match(script, /早上好|早安|新的一天开始啦/);
		assert.ok(script.includes(params.config.stationName));
		assert.ok(script.includes(params.config.hostName));
		assert.ok(script.includes('12月23日'));
		assert.ok(script.includes('星期二'));
		assert.ok(script.includes('09点30分'));
		assert.ok(script.includes('深圳'));
		assert.ok(script.includes('晴朗'));
		assert.ok(script.includes('22'));
		assert.ok(script.includes('27'));
		assert.ok(script.includes('18'));
		assert.ok(script.includes(params.greeting.weather.tip));
		assert.ok(script.includes(params.greeting.news[0].title));
		assert.ok(script.includes('36氪'));
		assert.ok(script.includes('清晨通勤歌单'));
		assert.ok(script.includes('12首歌'));
		assert.ok(script.includes('周杰伦'));
		assert.ok(script.includes('晴天'));
		assert.ok(script.includes(params.track.album));
		assert.ok(script.includes('稻香'));
	});

	it('buildFallbackScript greets afternoon/evening without repeating the daily brief and handles album intros', () => {
		const params = makeScriptParams();
		const hiddenWeather = { ...params.greeting.weather, city: '隐藏城市', tip: '隐藏天气建议' };
		const hiddenNews = [{ title: '隐藏新闻标题不该出现', source: '隐藏来源' }];

		for (const [slot, pattern] of [
			['afternoon', /下午好|午后时光|欢迎继续收听/],
			['evening', /晚上好|夜幕降临|夜色正好/],
		]) {
			const script = buildFallbackScript({
				...params,
				greeting: {
					...params.greeting,
					slot,
					needSlotGreeting: true,
					needDailyBrief: false,
					weather: hiddenWeather,
					news: hiddenNews,
				},
				context: { ...params.context, label: '隐藏歌单', isNewContext: false },
			});
			assert.match(script, pattern);
			assert.ok(script.includes('12月23日'));
			assert.ok(script.includes('09点30分'));
			assert.ok(script.includes('晴天'));
			assert.ok(script.includes('周杰伦'));
			assert.ok(!script.includes('隐藏城市'));
			assert.ok(!script.includes('隐藏天气建议'));
			assert.ok(!script.includes('隐藏新闻标题不该出现'));
			assert.ok(!script.includes('隐藏歌单'));
		}

		const regular = buildFallbackScript({
			...params,
			greeting: {
				...params.greeting,
				needSlotGreeting: false,
				needDailyBrief: false,
				weather: hiddenWeather,
				news: hiddenNews,
			},
			context: { ...params.context, label: '隐藏歌单', isNewContext: false },
		});
		assert.ok(!/早上好|下午好|晚上好/.test(regular));
		assert.ok(!regular.includes('隐藏城市'));
		assert.ok(!regular.includes('隐藏新闻标题不该出现'));
		assert.ok(!regular.includes('隐藏歌单'));
		assert.ok(regular.includes('晴天'));
		assert.ok(regular.includes('周杰伦'));

		const albumIntro = buildFallbackScript({
			...params,
			greeting: { ...params.greeting, needSlotGreeting: false, needDailyBrief: false },
			context: { ...params.context, label: '范特西', kind: 'album', isNewContext: true },
		});
		assert.ok(albumIntro.includes('专辑'));
		assert.ok(albumIntro.includes('范特西'));
	});

	it('generateRadioScript calls /chat/completions and sanitizes markdown, emojis and stage cues', async () => {
		const params = makeScriptParams();
		const config = {
			...params.config,
			llmBaseUrl: 'https://llm.example.com/v1/',
			llmApiKey: 'sk-test-key',
			llmModel: 'deepseek-chat',
		};
		const rawContent =
			'# 早上好\n**欢迎收听** [轻快音乐] (微笑) 😊 今天天气很好，适合听歌。\n- 第一首送给你们。';
		const { calls } = useFetch((record) => {
			if (record.url === 'https://llm.example.com/v1/chat/completions') {
				return jsonResponse(200, {
					choices: [{ message: { content: rawContent } }],
				});
			}
			return errorResponse(404);
		});

		const result = await generateRadioScript({ ...params, config });
		assert.equal(result.usedLlm, true);
		assert.equal(result.segmentKind, 'daily-opening');
		assert.equal(calls.length, 1);
		assert.equal(calls[0].method, 'POST');
		assert.equal(headerOf(calls[0], 'authorization'), 'Bearer sk-test-key');
		assert.equal(headerOf(calls[0], 'content-type'), 'application/json');
		const payload = JSON.parse(calls[0].body);
		assert.equal(payload.model, 'deepseek-chat');
		assert.equal(payload.messages[0].role, 'system');
		assert.equal(payload.messages[1].role, 'user');
		assert.ok(payload.messages[1].content.includes('晴天'));
		assert.ok(payload.messages[1].content.includes('深圳'));
		assert.ok(!result.script.includes('#'));
		assert.ok(!result.script.includes('**'));
		assert.ok(!result.script.includes('轻快音乐'));
		assert.ok(!result.script.includes('微笑'));
		assert.ok(!/😊/.test(result.script));
		assert.ok(result.script.includes('早上好'));
		assert.ok(result.script.includes('欢迎收听'));
		assert.ok(result.script.includes('今天天气很好'));
	});

	it('generateRadioScript falls back to the template on HTTP 500 or a missing API key', async () => {
		const params = makeScriptParams();
		const configured = {
			...params,
			config: {
				...params.config,
				llmBaseUrl: 'https://llm.example.com/v1',
				llmApiKey: 'sk-test-key',
			},
		};

		const failedFetch = useFetch(() => errorResponse(500));
		const failed = await generateRadioScript(configured);
		assert.equal(failed.usedLlm, false);
		assert.equal(failed.segmentKind, 'daily-opening');
		assert.equal(failed.script, buildFallbackScript(configured));
		assert.equal(failedFetch.calls.length, 1);

		const missingKeyFetch = useFetch(() => jsonResponse(200, { choices: [] }));
		const missingKeyConfig = { ...configured, config: { ...configured.config, llmApiKey: '' } };
		const missingKey = await generateRadioScript(missingKeyConfig);
		assert.equal(missingKey.usedLlm, false);
		assert.equal(missingKey.script, buildFallbackScript(missingKeyConfig));
		assert.equal(missingKeyFetch.calls.length, 0);
	});
});

describe('Edge TTS helpers and transport', () => {
	it('generateSecMsGecV2 produces deterministic tokens scoped to 300-second windows', () => {
		const windowStart = 1700000100;
		const token = generateSecMsGecV2(windowStart);
		assert.match(token, /^[0-9A-F]{16}-[0-9A-F]{64}$/);
		assert.equal(generateSecMsGecV2(windowStart), token);
		assert.equal(generateSecMsGecV2(windowStart + 1), token);
		assert.equal(generateSecMsGecV2(windowStart + 299), token);
		const next = generateSecMsGecV2(windowStart + 300);
		assert.match(next, /^[0-9A-F]{16}-[0-9A-F]{64}$/);
		assert.notEqual(next, token);
		assert.equal(generateSecMsGecV2(windowStart - 1), generateSecMsGecV2(windowStart - 100));
	});

	it('formatProsodyRate maps speed multipliers and clamps out-of-range values', () => {
		assert.equal(formatProsodyRate(1.0), '+0%');
		assert.equal(formatProsodyRate(1.2), '+20%');
		assert.equal(formatProsodyRate(0.85), '-15%');
		assert.equal(formatProsodyRate(0.1), '-50%');
		assert.equal(formatProsodyRate(5), '+100%');
		assert.equal(formatProsodyRate(Number.NaN), '+0%');
	});

	it('buildEdgeSsml escapes XML, strips control characters, and derives xml:lang from the voice', () => {
		const ssmlZh = buildEdgeSsml(
			'你好 & <world> "quoted" \'single\' \u0000\u0007\u000B\u000C\u001F',
			'zh-CN-XiaoxiaoNeural',
			1.2,
		);
		assert.match(ssmlZh, /xml:lang='zh-CN'/);
		assert.match(ssmlZh, /<voice name='zh-CN-XiaoxiaoNeural'>/);
		assert.match(ssmlZh, /rate='\+20%'/);
		assert.ok(
			ssmlZh.includes('你好 &amp; &lt;world&gt; &quot;quoted&quot; &apos;single&apos;'),
			'special XML characters must be escaped',
		);
		assert.equal(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(ssmlZh), false);
		const ssmlEn = buildEdgeSsml('Hello', 'en-US-EmmaMultilingualNeural', 1.0);
		assert.match(ssmlEn, /xml:lang='en-US'/);
		assert.match(ssmlEn, /<voice name='en-US-EmmaMultilingualNeural'>/);
	});

	it('splitEdgeText splits on sentence boundaries within the UTF-8 byte budget without losing content', () => {
		const text = '第一句内容比较长一些。第二句内容也不短呀！第三句结束了。';
		const chunks = splitEdgeText(text, 33);
		assert.ok(chunks.length >= 2);
		for (const chunk of chunks) {
			assert.ok(Buffer.byteLength(chunk, 'utf8') <= 33, `chunk exceeds byte budget: ${chunk}`);
			assert.match(chunk, /[。！？.!?]$/);
		}
		assert.equal(chunks.join(''), text);
		const emoji = '😀'.repeat(20);
		const emojiChunks = splitEdgeText(emoji, 13);
		for (const chunk of emojiChunks) {
			assert.ok(Buffer.byteLength(chunk, 'utf8') <= 13);
		}
		assert.equal(emojiChunks.join(''), emoji);
		assert.equal(emojiChunks.join('').includes('\uFFFD'), false);
	});

	it('synthesizeEdgeSpeech sends a signed upgrade URL and assembles Path:audio frames until Path:turn.end', async () => {
		const audioBytes = Buffer.from('ID3-edge-fake-mp3-bytes');
		const { transport, connectCalls, connections } = createMockEdgeTransport({
			audioChunks: [Buffer.from('ID3-'), Buffer.from('edge-fake-mp3-bytes')],
		});
		const result = await synthesizeEdgeSpeech({
			text: '你好，Edge 测试。',
			voice: 'zh-CN-XiaoxiaoNeural',
			speed: 1.0,
			transport,
		});
		assert.deepEqual(result, audioBytes);
		assert.equal(connectCalls.length, 1);
		const url = new URL(connectCalls[0].url);
		assert.equal(url.protocol, 'wss:');
		assert.equal(url.hostname, 'speech.platform.bing.com');
		assert.equal(url.pathname, '/consumer/speech/synthesize/readaloud/edge/v1');
		assert.equal(url.searchParams.get('TrustedClientToken'), EDGE_TRUSTED_CLIENT_TOKEN);
		assert.match(url.searchParams.get('ConnectionId'), /^[0-9a-f]{32}$/);
		assert.match(url.searchParams.get('Sec-MS-GEC'), /^[0-9A-F]{16}-[0-9A-F]{64}$/);
		assert.equal(url.searchParams.get('Sec-MS-GEC-Version'), EDGE_SEC_MS_GEC_VERSION);
		assert.ok(url.searchParams.get('Sec-MS-GEC-Version').startsWith('2-'));
		const sent = connections[0].sent;
		assert.equal(sent.length, 2);
		assert.match(sent[0], /Path:speech\.config/);
		assert.match(sent[1], /Path:ssml/);
		assert.ok(sent[1].includes('<speak'));
		assert.equal(connections[0].closed, true);
	});

	it('synthesizeEdgeSpeech retries with adjusted clock skew after a 403 with Date header', async () => {
		const nowSeconds = Math.floor(Date.now() / 1000);
		const currentWindowStart = Math.floor(nowSeconds / 300) * 300;
		const serverSeconds = currentWindowStart - 750;
		const serverDate = new Date(serverSeconds * 1000).toUTCString();
		const audioBytes = Buffer.from('ID3-edge-retry-mp3');
		const { transport, connectCalls } = createMockEdgeTransport({
			failFirstWith: new EdgeHandshakeError(403, serverDate),
			audioChunks: [audioBytes],
		});
		const result = await synthesizeEdgeSpeech({
			text: '重试测试。',
			voice: 'zh-CN-XiaoxiaoNeural',
			speed: 1.0,
			transport,
		});
		assert.deepEqual(result, audioBytes);
		assert.equal(connectCalls.length, 2);
		const firstUrl = new URL(connectCalls[0].url);
		const secondUrl = new URL(connectCalls[1].url);
		assert.match(firstUrl.searchParams.get('Sec-MS-GEC'), /^[0-9A-F]{16}-[0-9A-F]{64}$/);
		assert.equal(secondUrl.searchParams.get('Sec-MS-GEC'), generateSecMsGecV2(serverSeconds));
		assert.notEqual(
			firstUrl.searchParams.get('Sec-MS-GEC'),
			secondUrl.searchParams.get('Sec-MS-GEC'),
		);
	});
});

describe('Radio TTS engine', () => {
	it('synthesizes speech through OpenAI-compatible TTS with llmApiKey fallback and writes a temp mp3', async () => {
		const cacheDir = makeTempDir('ai-radio-tts-');
		const audioBytes = Buffer.from('ID3-fake-mp3-payload');
		const { calls } = useFetch((record) => {
			if (record.url === 'https://tts.example.com/v1/audio/speech') {
				return {
					ok: true,
					status: 200,
					arrayBuffer: async () => audioBytes,
				};
			}
			return errorResponse(404);
		});
		const config = makeRadioConfig({
			ttsProvider: 'openai',
			ttsBaseUrl: 'https://tts.example.com/v1',
			ttsApiKey: '',
			llmApiKey: 'sk-llm-fallback',
			ttsModel: 'tts-1',
			ttsVoice: 'nova',
			ttsSpeed: 1.1,
		});
		const engine = new RadioVoiceEngine({
			windowsAudioScriptPath: path.join(ROOT, 'bridge', 'windows-radio-audio.ps1'),
			cacheDir,
		});
		try {
			const clip = await engine.synthesize('早上好，欢迎收听。', config, new AbortController().signal);
			assert.equal(calls.length, 1);
			assert.equal(calls[0].method, 'POST');
			assert.equal(headerOf(calls[0], 'authorization'), 'Bearer sk-llm-fallback');
			assert.equal(headerOf(calls[0], 'content-type'), 'application/json');
			assert.deepEqual(JSON.parse(calls[0].body), {
				model: 'tts-1',
				input: '早上好，欢迎收听。',
				voice: 'nova',
				speed: 1.1,
				response_format: 'mp3',
			});
			assert.equal(clip.temporary, true);
			assert.equal(clip.textOnly, undefined);
			assert.equal(clip.text, '早上好，欢迎收听。');
			assert.equal(clip.engineLabel, 'OpenAI TTS · tts-1/nova');
			assert.ok(clip.path);
			assert.ok(clip.path.endsWith('.mp3'));
			const tempRoot = path.join(path.resolve(cacheDir), 'radio-tmp') + path.sep;
			assert.ok(path.resolve(clip.path).startsWith(tempRoot));
			assert.ok(fs.existsSync(clip.path));
			assert.deepEqual(fs.readFileSync(clip.path), audioBytes);
			await engine.cleanupClip(clip);
			assert.equal(fs.existsSync(clip.path), false);
		} finally {
			engine.dispose();
		}
	});

	it('falls back to the system voice when cloud TTS fails with HTTP 500', async () => {
		const cacheDir = makeTempDir('ai-radio-tts-fallback-');
		const missingHelper = path.join(cacheDir, 'missing-radio-audio.ps1');
		const { calls } = useFetch(() => errorResponse(500));
		const config = makeRadioConfig({
			ttsProvider: 'openai',
			ttsBaseUrl: 'https://tts.example.com/v1',
			ttsApiKey: 'sk-tts',
			ttsModel: 'tts-1',
			ttsVoice: 'alloy',
		});
		const engine = new RadioVoiceEngine({
			windowsAudioScriptPath: missingHelper,
			cacheDir,
		});
		try {
			const clip = await engine.synthesize('这是一段测试旁白。', config, new AbortController().signal);
			assert.equal(calls.length, 1);
			assert.ok(calls[0].url.endsWith('/audio/speech'));
			assert.equal(headerOf(calls[0], 'authorization'), 'Bearer sk-tts');
			assert.equal(clip.textOnly, true);
			assert.equal(clip.temporary, false);
			assert.equal(clip.path, undefined);
			assert.equal(clip.engineLabel, '系统文字播报');
			assert.equal(clip.text, '这是一段测试旁白。');
		} finally {
			engine.dispose();
		}
	});

	it('synthesizes speech through Edge TTS and labels the clip as Edge 晓晓', async () => {
		const cacheDir = makeTempDir('ai-radio-edge-engine-');
		const audioBytes = Buffer.from('ID3-edge-engine-mp3');
		const { transport, connectCalls } = createMockEdgeTransport({ audioChunks: [audioBytes] });
		const engine = new RadioVoiceEngine({
			windowsAudioScriptPath: path.join(cacheDir, 'missing-radio-audio.ps1'),
			cacheDir,
			edgeTransport: transport,
		});
		const config = makeRadioConfig({ ttsProvider: 'edge', ttsVoice: '', ttsSpeed: 1.0 });
		try {
			const clip = await engine.synthesize('你好，这里是 Edge 电台。', config, new AbortController().signal);
			assert.equal(connectCalls.length, 1);
			assert.equal(clip.text, '你好，这里是 Edge 电台。');
			assert.equal(clip.engineLabel, 'Edge 晓晓');
			assert.equal(clip.temporary, true);
			assert.equal(clip.textOnly, undefined);
			assert.ok(clip.path);
			assert.ok(clip.path.endsWith('.mp3'));
			assert.ok(fs.existsSync(clip.path));
			assert.deepEqual(fs.readFileSync(clip.path), audioBytes);
			await engine.cleanupClip(clip);
			assert.equal(fs.existsSync(clip.path), false);
		} finally {
			engine.dispose();
		}
	});

	it('falls back to the system voice when the Edge transport fails', async () => {
		const cacheDir = makeTempDir('ai-radio-edge-fallback-');
		const transport = {
			async connect() {
				throw new Error('edge transport offline');
			},
		};
		const engine = new RadioVoiceEngine({
			windowsAudioScriptPath: path.join(cacheDir, 'missing-radio-audio.ps1'),
			cacheDir,
			edgeTransport: transport,
		});
		const config = makeRadioConfig({ ttsProvider: 'edge', ttsVoice: '' });
		try {
			const clip = await engine.synthesize('Edge 失败时的系统语音兜底。', config, new AbortController().signal);
			assert.equal(clip.textOnly, true);
			assert.equal(clip.temporary, false);
			assert.equal(clip.path, undefined);
			assert.equal(clip.engineLabel, '系统文字播报');
			assert.equal(clip.text, 'Edge 失败时的系统语音兜底。');
		} finally {
			engine.dispose();
		}
	});

	it('synthesizes Azure TTS with subscription headers and style, retrying without style on HTTP 400', async () => {
		const cacheDir = makeTempDir('ai-radio-azure-');
		const audioBytes = Buffer.from('ID3-azure-mp3');
		const { calls } = useFetch((record, index) => {
			if (index === 0) {
				return textResponse(400, '<error>style not supported</error>');
			}
			return audioResponse(200, audioBytes);
		});
		const config = makeRadioConfig({
			ttsProvider: 'azure',
			ttsRegion: 'japaneast',
			ttsStyle: 'chat',
			ttsApiKey: 'azure-sub-key',
			llmApiKey: 'sk-llm-should-not-leak',
			ttsVoice: 'zh-CN-XiaoxiaoNeural',
			ttsSpeed: 1.2,
		});
		const engine = new RadioVoiceEngine({
			windowsAudioScriptPath: path.join(cacheDir, 'missing-radio-audio.ps1'),
			cacheDir,
		});
		try {
			const clip = await engine.synthesize('欢迎收听 Azure 电台。', config, new AbortController().signal);
			assert.equal(calls.length, 2);
			assert.equal(calls[0].method, 'POST');
			assert.equal(calls[0].url, 'https://japaneast.tts.speech.microsoft.com/cognitiveservices/v1');
			assert.equal(headerOf(calls[0], 'ocp-apim-subscription-key'), 'azure-sub-key');
			assert.equal(headerOf(calls[0], 'content-type'), 'application/ssml+xml');
			assert.equal(headerOf(calls[0], 'x-microsoft-outputformat'), 'audio-24khz-96kbitrate-mono-mp3');
			assert.match(calls[0].body, /xml:lang="zh-CN"/);
			assert.match(calls[0].body, /<mstts:express-as style="chat">/);
			assert.match(calls[0].body, /<prosody rate="\+20%">/);
			assert.doesNotMatch(calls[1].body, /<mstts:express-as/);
			assert.equal(calls[1].url, calls[0].url);
			assert.equal(headerOf(calls[1], 'ocp-apim-subscription-key'), 'azure-sub-key');
			assert.equal(clip.engineLabel, 'Azure 晓晓');
			assert.equal(clip.temporary, true);
			assert.ok(clip.path && clip.path.endsWith('.mp3'));
			assert.deepEqual(fs.readFileSync(clip.path), audioBytes);
		} finally {
			engine.dispose();
		}
	});

	it('supports a custom Azure ttsBaseUrl endpoint override', async () => {
		const cacheDir = makeTempDir('ai-radio-azure-custom-');
		const audioBytes = Buffer.from('ID3-azure-custom-mp3');
		const { calls } = useFetch(() => audioResponse(200, audioBytes));
		const config = makeRadioConfig({
			ttsProvider: 'azure',
			ttsBaseUrl: 'https://custom-azure.example.com',
			ttsApiKey: 'azure-custom-key',
			ttsStyle: '',
			ttsVoice: '',
		});
		const engine = new RadioVoiceEngine({
			windowsAudioScriptPath: path.join(cacheDir, 'missing-radio-audio.ps1'),
			cacheDir,
		});
		try {
			const clip = await engine.synthesize('自定义 Azure 端点。', config, new AbortController().signal);
			assert.equal(calls.length, 1);
			assert.equal(calls[0].url, 'https://custom-azure.example.com/cognitiveservices/v1');
			assert.equal(headerOf(calls[0], 'ocp-apim-subscription-key'), 'azure-custom-key');
			assert.equal(headerOf(calls[0], 'content-type'), 'application/ssml+xml');
			assert.doesNotMatch(calls[0].body, /<mstts:express-as/);
			assert.equal(clip.engineLabel, 'Azure 晓晓');
			assert.deepEqual(fs.readFileSync(clip.path), audioBytes);
		} finally {
			engine.dispose();
		}
	});

	it('does not leak llmApiKey into Azure and falls back when ttsApiKey is blank', async () => {
		const cacheDir = makeTempDir('ai-radio-azure-nokey-');
		const { calls } = useFetch(() => audioResponse(200, Buffer.from('never')));
		const config = makeRadioConfig({
			ttsProvider: 'azure',
			ttsRegion: 'eastasia',
			ttsApiKey: '',
			llmApiKey: 'sk-llm-secret-must-not-leak',
		});
		const engine = new RadioVoiceEngine({
			windowsAudioScriptPath: path.join(cacheDir, 'missing-radio-audio.ps1'),
			cacheDir,
		});
		try {
			const clip = await engine.synthesize('没有 Azure Key。', config, new AbortController().signal);
			assert.equal(calls.length, 0);
			assert.equal(clip.textOnly, true);
			assert.equal(clip.temporary, false);
			assert.equal(clip.path, undefined);
			assert.equal(clip.engineLabel, '系统文字播报');
		} finally {
			engine.dispose();
		}
	});

	it('synthesizes Google Cloud TTS, decodes base64 MP3, and derives languageCode from the voice', async () => {
		const cacheDir = makeTempDir('ai-radio-google-');
		const audioBytes = Buffer.from('ID3-google-mp3');
		const { calls } = useFetch(() =>
			textResponse(200, JSON.stringify({ audioContent: audioBytes.toString('base64') })),
		);
		const engine = new RadioVoiceEngine({
			windowsAudioScriptPath: path.join(cacheDir, 'missing-radio-audio.ps1'),
			cacheDir,
		});
		try {
			const cnConfig = makeRadioConfig({
				ttsProvider: 'google',
				ttsApiKey: 'gcp-api-key',
				ttsVoice: 'cmn-CN-Wavenet-A',
				ttsSpeed: 1.0,
			});
			const cnClip = await engine.synthesize('谷歌普通话测试。', cnConfig, new AbortController().signal);
			assert.equal(calls.length, 1);
			assert.equal(calls[0].url, 'https://texttospeech.googleapis.com/v1/text:synthesize?key=gcp-api-key');
			assert.equal(headerOf(calls[0], 'authorization'), undefined);
			const cnBody = JSON.parse(calls[0].body);
			assert.equal(cnBody.input.text, '谷歌普通话测试。');
			assert.equal(cnBody.voice.languageCode, 'cmn-CN');
			assert.equal(cnBody.voice.name, 'cmn-CN-Wavenet-A');
			assert.equal(cnBody.audioConfig.audioEncoding, 'MP3');
			assert.equal(cnClip.engineLabel, 'Google cmn-CN-Wavenet-A');
			assert.equal(cnClip.temporary, true);
			assert.ok(cnClip.path && cnClip.path.endsWith('.mp3'));
			assert.deepEqual(fs.readFileSync(cnClip.path), audioBytes);

			const twConfig = makeRadioConfig({
				ttsProvider: 'google',
				ttsApiKey: 'gcp-api-key',
				ttsVoice: 'cmn-TW-Wavenet-A',
				ttsSpeed: 1.0,
			});
			const twClip = await engine.synthesize('谷歌台湾测试。', twConfig, new AbortController().signal);
			assert.equal(calls.length, 2);
			const twBody = JSON.parse(calls[1].body);
			assert.equal(twBody.voice.languageCode, 'cmn-TW');
			assert.equal(twBody.voice.name, 'cmn-TW-Wavenet-A');
			assert.equal(twClip.engineLabel, 'Google cmn-TW-Wavenet-A');
			await engine.cleanupClip(cnClip);
			await engine.cleanupClip(twClip);
		} finally {
			engine.dispose();
		}
	});

	it('uses Authorization Bearer for Google TTS when ttsApiKey starts with ya29.', async () => {
		const cacheDir = makeTempDir('ai-radio-google-bearer-');
		const audioBytes = Buffer.from('ID3-google-bearer-mp3');
		const { calls } = useFetch(() =>
			textResponse(200, JSON.stringify({ audioContent: audioBytes.toString('base64') })),
		);
		const config = makeRadioConfig({
			ttsProvider: 'google',
			ttsApiKey: 'ya29.a0AfH6SMB-example-token',
			ttsVoice: 'cmn-CN-Wavenet-A',
		});
		const engine = new RadioVoiceEngine({
			windowsAudioScriptPath: path.join(cacheDir, 'missing-radio-audio.ps1'),
			cacheDir,
		});
		try {
			const clip = await engine.synthesize('Bearer 测试。', config, new AbortController().signal);
			assert.equal(calls.length, 1);
			assert.equal(calls[0].url, 'https://texttospeech.googleapis.com/v1/text:synthesize');
			assert.equal(headerOf(calls[0], 'authorization'), 'Bearer ya29.a0AfH6SMB-example-token');
			assert.equal(headerOf(calls[0], 'content-type'), 'application/json');
			assert.equal(clip.engineLabel, 'Google cmn-CN-Wavenet-A');
			assert.deepEqual(fs.readFileSync(clip.path), audioBytes);
		} finally {
			engine.dispose();
		}
	});

	it('supports a custom Google proxy ttsBaseUrl', async () => {
		const cacheDir = makeTempDir('ai-radio-google-proxy-');
		const audioBytes = Buffer.from('ID3-google-proxy-mp3');
		const { calls } = useFetch(() =>
			textResponse(200, JSON.stringify({ audioContent: audioBytes.toString('base64') })),
		);
		const config = makeRadioConfig({
			ttsProvider: 'google',
			ttsBaseUrl: 'https://proxy.example.com',
			ttsApiKey: 'gcp-proxy-key',
			ttsVoice: 'cmn-CN-Wavenet-A',
		});
		const engine = new RadioVoiceEngine({
			windowsAudioScriptPath: path.join(cacheDir, 'missing-radio-audio.ps1'),
			cacheDir,
		});
		try {
			const clip = await engine.synthesize('代理测试。', config, new AbortController().signal);
			assert.equal(calls.length, 1);
			assert.equal(calls[0].url, 'https://proxy.example.com/v1/text:synthesize?key=gcp-proxy-key');
			assert.equal(headerOf(calls[0], 'authorization'), undefined);
			assert.equal(clip.engineLabel, 'Google cmn-CN-Wavenet-A');
			assert.deepEqual(fs.readFileSync(clip.path), audioBytes);
		} finally {
			engine.dispose();
		}
	});

	it('retries Google TTS without speakingRate on HTTP 400 when ttsSpeed is not 1', async () => {
		const cacheDir = makeTempDir('ai-radio-google-retry-');
		const audioBytes = Buffer.from('ID3-google-retry-mp3');
		const { calls } = useFetch((record, index) => {
			if (index === 0) {
				return textResponse(400, '<error>invalid speakingRate</error>');
			}
			return textResponse(200, JSON.stringify({ audioContent: audioBytes.toString('base64') }));
		});
		const config = makeRadioConfig({
			ttsProvider: 'google',
			ttsApiKey: 'gcp-retry-key',
			ttsVoice: 'cmn-CN-Wavenet-A',
			ttsSpeed: 1.25,
		});
		const engine = new RadioVoiceEngine({
			windowsAudioScriptPath: path.join(cacheDir, 'missing-radio-audio.ps1'),
			cacheDir,
		});
		try {
			const clip = await engine.synthesize('语速重试测试。', config, new AbortController().signal);
			assert.equal(calls.length, 2);
			const firstBody = JSON.parse(calls[0].body);
			const secondBody = JSON.parse(calls[1].body);
			assert.equal(firstBody.audioConfig.speakingRate, 1.25);
			assert.equal('speakingRate' in secondBody.audioConfig, false);
			assert.equal(secondBody.audioConfig.audioEncoding, 'MP3');
			assert.equal(clip.engineLabel, 'Google cmn-CN-Wavenet-A');
			assert.deepEqual(fs.readFileSync(clip.path), audioBytes);
		} finally {
			engine.dispose();
		}
	});

	it('does not use llmApiKey for Google TTS and falls back when ttsApiKey is missing', async () => {
		const cacheDir = makeTempDir('ai-radio-google-nokey-');
		const { calls } = useFetch(() => textResponse(200, '{}'));
		const config = makeRadioConfig({
			ttsProvider: 'google',
			ttsApiKey: '',
			llmApiKey: 'sk-llm-must-not-be-used',
		});
		const engine = new RadioVoiceEngine({
			windowsAudioScriptPath: path.join(cacheDir, 'missing-radio-audio.ps1'),
			cacheDir,
		});
		try {
			const clip = await engine.synthesize('没有 Google Key。', config, new AbortController().signal);
			assert.equal(calls.length, 0);
			assert.equal(clip.textOnly, true);
			assert.equal(clip.temporary, false);
			assert.equal(clip.engineLabel, '系统文字播报');
		} finally {
			engine.dispose();
		}
	});

	it('falls back to the system voice when Google TTS returns HTTP 500 without sending llmApiKey', async () => {
		const cacheDir = makeTempDir('ai-radio-google-fallback-');
		const { calls } = useFetch(() => errorResponse(500));
		const config = makeRadioConfig({
			ttsProvider: 'google',
			ttsApiKey: 'gcp-key-only',
			llmApiKey: 'sk-llm-must-not-be-used',
			ttsVoice: 'cmn-CN-Wavenet-A',
		});
		const engine = new RadioVoiceEngine({
			windowsAudioScriptPath: path.join(cacheDir, 'missing-radio-audio.ps1'),
			cacheDir,
		});
		try {
			const clip = await engine.synthesize('Google 500 兜底。', config, new AbortController().signal);
			assert.equal(calls.length, 1);
			assert.ok(calls[0].url.includes('key=gcp-key-only'));
			assert.equal(calls[0].url.includes('sk-llm-must-not-be-used'), false);
			assert.equal(headerOf(calls[0], 'authorization'), undefined);
			assert.equal(clip.textOnly, true);
			assert.equal(clip.temporary, false);
			assert.equal(clip.engineLabel, '系统文字播报');
			assert.equal(clip.text, 'Google 500 兜底。');
		} finally {
			engine.dispose();
		}
	});
});

describe('RadioController orchestration', () => {
	it('disabled mode starts music directly with no volume fades or TTS', async () => {
		const backend = createBackend();
		const voice = createVoiceEngine();
		const { controller } = createController({
			config: makeRadioConfig({ enabled: false }),
			backend,
			voice,
		});
		let startMusicCalls = 0;
		try {
			await controller.transitionToTrack({
				track: makeTrack('t-disabled', '简单爱'),
				context: makeContext({ isNewContext: true }),
				startMusic: async () => {
					startMusicCalls += 1;
				},
				wasPlaying: true,
			});
			assert.equal(startMusicCalls, 1);
			assert.equal(voice.state.synthesizeCalls, 0);
			assert.equal(voice.state.playCalls, 0);
			assert.equal(backend.state.pauseCalls, 0);
			assert.equal(backend.state.setVolumeCalls, 0);
			assert.equal(controller.getStatus().phase, 'idle');
		} finally {
			controller.dispose();
		}
	});

	it('serial mode fades down, pauses, speaks, starts music and fades back to the saved volume', async () => {
		const events = [];
		const backend = createBackend({
			initialVolume: 0.9,
			onVolume: (value) => events.push(['volume', value]),
			onPause: () => events.push(['pause']),
		});
		const voice = createVoiceEngine({
			onPlay: () => events.push(['speak']),
		});
		const { controller, statuses } = createController({
			config: makeRadioConfig({ transitionStyle: 'serial' }),
			backend,
			voice,
		});
		let startMusicCalls = 0;
		try {
			await controller.transitionToTrack({
				track: makeTrack('t-serial', '晴天'),
				context: makeContext(),
				startMusic: async () => {
					startMusicCalls += 1;
					events.push(['startMusic']);
				},
				wasPlaying: true,
			});
			assert.equal(startMusicCalls, 1);
			assert.equal(backend.state.pauseCalls, 1);
			assert.equal(voice.state.synthesizeCalls, 1);
			assert.equal(voice.state.playCalls, 1);
			assert.equal(voice.state.playVolumes[0], 0.95);

			const pauseIdx = events.findIndex((event) => event[0] === 'pause');
			const speakIdx = events.findIndex((event) => event[0] === 'speak');
			const startIdx = events.findIndex((event) => event[0] === 'startMusic');
			assert.ok(pauseIdx > 0);
			assert.ok(speakIdx > pauseIdx);
			assert.ok(startIdx > speakIdx);

			const volumesBeforePause = events
				.slice(0, pauseIdx)
				.filter((event) => event[0] === 'volume')
				.map((event) => event[1]);
			assert.ok(volumesBeforePause.some((value) => value <= 0.03));
			const lowStartIdx = events.findIndex(
				(event, index) => event[0] === 'volume' && event[1] === 0.04 && index < startIdx,
			);
			assert.ok(lowStartIdx > pauseIdx);
			assert.ok(events.slice(speakIdx, startIdx).some((event) => event[0] === 'volume' && event[1] === 0.04));
			assert.equal(backend.state.volume, 0.9);
			assert.ok(statuses.some((status) => status.phase === 'speaking' && status.canSkip === true));
			assert.equal(statuses.at(-1).phase, 'idle');
		} finally {
			controller.dispose();
		}
	});

	it('ducking mode starts music low, speaks over it and ramps up to the saved volume', async () => {
		const events = [];
		const backend = createBackend({
			initialVolume: 0.9,
			onVolume: (value) => events.push(['volume', value]),
			onPause: () => events.push(['pause']),
		});
		const voice = createVoiceEngine({
			getBackendVolume: () => backend.state.volume,
			onPlay: () => events.push(['speak']),
		});
		const { controller, statuses } = createController({
			config: makeRadioConfig({ transitionStyle: 'ducking' }),
			backend,
			voice,
		});
		let startMusicCalls = 0;
		try {
			await controller.transitionToTrack({
				track: makeTrack('t-duck', '稻香'),
				context: makeContext(),
				startMusic: async () => {
					startMusicCalls += 1;
					events.push(['startMusic']);
				},
				wasPlaying: true,
			});
			assert.equal(startMusicCalls, 1);
			assert.equal(backend.state.pauseCalls, 1);
			assert.equal(voice.state.playCalls, 1);

			const speakIdx = events.findIndex((event) => event[0] === 'speak');
			const startIdx = events.findIndex((event) => event[0] === 'startMusic');
			assert.ok(startIdx >= 0 && startIdx < speakIdx, 'music must start before speech in ducking mode');
			const playEvent = voice.state.playEvents[0];
			assert.ok(
				playEvent.backendVolume > 0.15 && playEvent.backendVolume < 0.25,
				`expected ~20% duck volume, got ${playEvent.backendVolume}`,
			);
			assert.ok(Math.abs(playEvent.backendVolume - 0.198) < 0.001);
			assert.equal(backend.state.volume, 0.9);
			assert.equal(statuses.at(-1).phase, 'idle');
		} finally {
			controller.dispose();
		}
	});

	it('skipSpeech aborts speech and finishes starting music at the exact saved volume', async () => {
		const backend = createBackend({ initialVolume: 0.9 });
		const voice = createVoiceEngine({ playDelayMs: 5000 });
		const { controller, statuses } = createController({
			config: makeRadioConfig({ transitionStyle: 'serial' }),
			backend,
			voice,
		});
		let startMusicCalls = 0;
		try {
			const transition = controller.transitionToTrack({
				track: makeTrack('t-skip-serial', '青花瓷'),
				context: makeContext(),
				startMusic: async () => {
					startMusicCalls += 1;
				},
				wasPlaying: false,
			});
			await voice.playStarted;
			assert.ok(statuses.some((status) => status.phase === 'speaking'));
			assert.equal(controller.getStatus().canSkip, true);
			controller.skipSpeech();
			await transition;
			assert.equal(startMusicCalls, 1);
			assert.ok(voice.state.stopCalls >= 1);
			assert.equal(backend.state.volume, 0.9);
			assert.equal(controller.getStatus().phase, 'idle');
		} finally {
			controller.dispose();
		}
	});

	it('skipSpeech in ducking mode un-ducks music to the exact saved volume', async () => {
		const backend = createBackend({ initialVolume: 0.9 });
		const voice = createVoiceEngine({
			playDelayMs: 5000,
			getBackendVolume: () => backend.state.volume,
		});
		const { controller } = createController({
			config: makeRadioConfig({ transitionStyle: 'ducking' }),
			backend,
			voice,
		});
		let startMusicCalls = 0;
		try {
			const transition = controller.transitionToTrack({
				track: makeTrack('t-skip-duck', '七里香'),
				context: makeContext(),
				startMusic: async () => {
					startMusicCalls += 1;
				},
				wasPlaying: false,
			});
			await voice.playStarted;
			assert.ok(backend.state.volume <= 0.22);
			controller.skipSpeech();
			await transition;
			assert.equal(startMusicCalls, 1);
			assert.equal(backend.state.volume, 0.9);
			assert.equal(controller.getStatus().phase, 'idle');
		} finally {
			controller.dispose();
		}
	});

	it('cancelCurrent(true) restores the exact saved volume when cancelled mid-speech in ducking mode', async () => {
		const backend = createBackend({ initialVolume: 0.9 });
		const voice = createVoiceEngine({ playDelayMs: 5000 });
		const { controller } = createController({
			config: makeRadioConfig({ transitionStyle: 'ducking' }),
			backend,
			voice,
		});
		try {
			const transition = controller.transitionToTrack({
				track: makeTrack('t-cancel-duck', '夜曲'),
				context: makeContext(),
				startMusic: async () => {},
				wasPlaying: false,
			});
			await voice.playStarted;
			assert.ok(backend.state.volume <= 0.22, 'music should be ducked while speaking');
			await controller.cancelCurrent(true);
			await transition;
			assert.equal(backend.state.volume, 0.9);
			assert.equal(controller.getStatus().phase, 'idle');
			assert.equal(controller.getStatus().canSkip, false);
		} finally {
			controller.dispose();
		}
	});

	it('cancelCurrent(true) restores the exact saved volume when cancelled mid-fade', async () => {
		let cancelPromise;
		let triggered = false;
		let controller;
		const backend = createBackend({
			initialVolume: 0.9,
			onVolume: (value) => {
				if (!triggered && value <= 0.5) {
					triggered = true;
					cancelPromise = controller.cancelCurrent(true);
				}
			},
		});
		const voice = createVoiceEngine();
		const harness = createController({
			config: makeRadioConfig({ transitionStyle: 'serial' }),
			backend,
			voice,
		});
		controller = harness.controller;
		let startMusicCalls = 0;
		try {
			const transition = controller.transitionToTrack({
				track: makeTrack('t-cancel-fade', '搁浅'),
				context: makeContext(),
				startMusic: async () => {
					startMusicCalls += 1;
				},
				wasPlaying: true,
			});
			await transition;
			if (cancelPromise) {
				await cancelPromise;
			}
			assert.equal(triggered, true);
			assert.equal(startMusicCalls, 0);
			assert.equal(voice.state.playCalls, 0);
			assert.equal(backend.state.volume, 0.9);
			assert.equal(controller.getStatus().phase, 'idle');
		} finally {
			controller.dispose();
		}
	});

	it('notifyUserVolume during ducking ramps up to the new user volume instead of the stale one', async () => {
		const backend = createBackend({ initialVolume: 0.9 });
		let controller;
		const voice = createVoiceEngine({
			onPlay: () => {
				controller.notifyUserVolume(0.6);
			},
		});
		const harness = createController({
			config: makeRadioConfig({ transitionStyle: 'ducking' }),
			backend,
			voice,
		});
		controller = harness.controller;
		try {
			await controller.transitionToTrack({
				track: makeTrack('t-volume', '彩虹'),
				context: makeContext(),
				startMusic: async () => {},
				wasPlaying: false,
			});
			assert.equal(backend.state.volume, 0.6);
			assert.notEqual(backend.state.volume, 0.9);
			assert.equal(harness.statuses.at(-1).phase, 'idle');
		} finally {
			controller.dispose();
		}
	});

	it('isRepeatOne skips re-introducing the same song', async () => {
		const backend = createBackend();
		const voice = createVoiceEngine();
		const { controller } = createController({
			config: makeRadioConfig(),
			backend,
			voice,
		});
		let startMusicCalls = 0;
		try {
			await controller.transitionToTrack({
				track: makeTrack('t-repeat', '安静'),
				context: makeContext({ isNewContext: true }),
				startMusic: async () => {
					startMusicCalls += 1;
				},
				wasPlaying: true,
				isRepeatOne: true,
			});
			assert.equal(startMusicCalls, 1);
			assert.equal(voice.state.synthesizeCalls, 0);
			assert.equal(voice.state.playCalls, 0);
			assert.equal(backend.state.pauseCalls, 0);
			assert.equal(backend.state.setVolumeCalls, 0);
			assert.equal(controller.getStatus().phase, 'idle');
		} finally {
			controller.dispose();
		}
	});

	it('reuses a prefetched script and clip without regenerating it', async () => {
		const backend = createBackend();
		const voice = createVoiceEngine();
		const generated = [];
		const { controller, statuses } = createController({
			config: makeRadioConfig(),
			backend,
			voice,
			daily: createDailyStore({ needSlotGreeting: false, needDailyBrief: false }),
			generateScriptFn: async ({ track, greeting, context }) => {
				generated.push({
					trackId: track.id,
					greeting: { ...greeting },
					context: { ...context },
				});
				return {
					script: `prefetch-script-${track.id}-${generated.length}`,
					usedLlm: false,
					segmentKind: 'track-intro',
				};
			},
		});
		try {
			const track1 = makeTrack('t1', '晴天');
			const track2 = makeTrack('t2', '稻香');
			const state = {
				trackId: track1.id,
				title: track1.title,
				artist: track1.artist,
				album: track1.album,
				positionMs: 0,
				durationMs: 5000,
				paused: false,
				loading: false,
				volume: 0.9,
				index: 0,
				queueLength: 2,
			};
			controller.syncPlaybackState(state, [track1, track2], 0, 'off', true);
			const firstClip = await voice.firstSynth;
			await new Promise((resolve) => setTimeout(resolve, 10));
			assert.equal(generated.length, 1);
			assert.equal(generated[0].trackId, 't2');
			assert.equal(voice.state.synthesizeCalls, 1);

			await controller.transitionToTrack({
				track: track2,
				previousTrack: track1,
				context: makeContext({ isNewContext: false }),
				startMusic: async () => {},
				wasPlaying: false,
			});
			assert.equal(generated.length, 1, 'track script must not be regenerated on a cache hit');
			assert.equal(voice.state.synthesizeCalls, 1, 'track clip must not be resynthesized on a cache hit');
			assert.equal(voice.state.playCalls, 1);
			assert.equal(voice.state.playEvents[0].clipPath, firstClip.path);
			const speakingStatus = [...statuses].reverse().find((status) => status.phase === 'speaking');
			assert.ok(speakingStatus);
			assert.equal(speakingStatus.script, 'prefetch-script-t2-1');
		} finally {
			controller.dispose();
		}
	});
});

describe('Cross-provider voice normalization and TTS settings contract', () => {
	it('resolveVoiceForProvider maps provider defaults and preserves valid provider voices', () => {
		assert.equal(resolveVoiceForProvider('edge', 'alloy'), 'zh-CN-XiaoxiaoNeural');
		assert.equal(resolveVoiceForProvider('azure', 'alloy'), 'zh-CN-XiaoxiaoNeural');
		assert.equal(resolveVoiceForProvider('edge', undefined), 'zh-CN-XiaoxiaoNeural');
		assert.equal(resolveVoiceForProvider('edge', 'zh-CN-YunxiNeural'), 'zh-CN-YunxiNeural');
		assert.equal(resolveVoiceForProvider('azure', 'zh-CN-XiaoxiaoNeural'), 'zh-CN-XiaoxiaoNeural');
		assert.equal(
			resolveVoiceForProvider('azure', 'Microsoft Server Speech Text to Speech Voice (zh-CN, XiaoxiaoNeural)'),
			'Microsoft Server Speech Text to Speech Voice (zh-CN, XiaoxiaoNeural)',
		);
		assert.equal(resolveVoiceForProvider('google', 'zh-CN-XiaoxiaoNeural'), 'cmn-CN-Wavenet-A');
		assert.equal(resolveVoiceForProvider('google', 'cmn-CN-Wavenet-A'), 'cmn-CN-Wavenet-A');
		assert.equal(resolveVoiceForProvider('google', 'cmn-TW-Wavenet-A'), 'cmn-TW-Wavenet-A');
		assert.equal(resolveVoiceForProvider('google', 'yue-HK-Standard-A'), 'yue-HK-Standard-A');
		assert.equal(resolveVoiceForProvider('openai', 'nova'), 'nova');
		assert.equal(resolveVoiceForProvider('openai', ''), 'alloy');
		assert.equal(resolveVoiceForProvider('system', 'Microsoft Yaoyao'), 'Microsoft Yaoyao');
	});

	it('src/extension.ts reads, exposes, and updates ttsProvider, ttsRegion, and ttsStyle', () => {
		const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.ts'), 'utf8');
		assert.match(source, /config\.get<string>\('radio\.ttsProvider'\)/);
		assert.match(source, /ttsRegion:\s*readString\('ttsRegion'/);
		assert.match(source, /ttsStyle:\s*readString\('ttsStyle'/);
		assert.match(source, /ttsProvider:\s*cfg\.ttsProvider/);
		assert.match(source, /ttsRegion:\s*cfg\.ttsRegion/);
		assert.match(source, /ttsStyle:\s*cfg\.ttsStyle/);
		assert.match(source, /updates\.push\(\['radio\.ttsProvider',\s*patch\.ttsProvider\]\)/);
		assert.match(source, /updates\.push\(\['radio\.ttsRegion',\s*patch\.ttsRegion\]\)/);
		assert.match(source, /updates\.push\(\['radio\.ttsStyle',\s*patch\.ttsStyle\]\)/);

		const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
		const properties = pkg.contributes.configuration.properties;
		assert.deepEqual(properties['music.radio.ttsProvider'].enum, [
			'edge',
			'azure',
			'google',
			'openai',
			'system',
		]);
		assert.ok(properties['music.radio.ttsRegion']);
		assert.ok(properties['music.radio.ttsStyle']);
	});

	it('media/view/main.js parses and exposes TTS provider, region, style controls for all providers', () => {
		const mainJsPath = path.join(ROOT, 'media', 'view', 'main.js');
		const source = fs.readFileSync(mainJsPath, 'utf8');
		const check = spawnSync(process.execPath, ['--check', mainJsPath], { encoding: 'utf8' });
		assert.equal(check.status, 0, check.stderr || check.stdout);
		for (const id of ['radio-cfg-tts-provider', 'radio-cfg-tts-region', 'radio-cfg-tts-style']) {
			assert.ok(source.includes(`'${id}'`), `missing #${id} control in media/view/main.js`);
		}
		assert.match(
			source,
			/RADIO_TTS_PROVIDER_VALUES\s*=\s*\['edge',\s*'azure',\s*'google',\s*'openai',\s*'system'\]/,
		);
		for (const provider of ['edge', 'azure', 'google', 'openai', 'system']) {
			assert.match(
				source,
				new RegExp(`\\{ value: '${provider}', label:`),
				`missing provider option '${provider}' in media/view/main.js`,
			);
		}
		assert.match(source, /ttsProvider:\s*ttsProviderSelect\.value/);
		assert.match(source, /ttsRegion:\s*ttsRegionInput\.value\.trim\(\)/);
		assert.match(source, /ttsStyle:\s*ttsStyleSelect\.value/);
	});
});

describe('Windows PowerShell and webview sanity', () => {
	it('parses bridge/windows-radio-audio.ps1 with Windows PowerShell 5.1 AST with zero errors', (t) => {
		const scriptPath = path.join(ROOT, 'bridge', 'windows-radio-audio.ps1');
		const ps = powershellPath();
		if (process.platform !== 'win32' && !fs.existsSync(ps)) {
			t.skip(`Windows PowerShell not available at ${ps}`);
			return;
		}
		const target = process.platform === 'win32' ? scriptPath : toWindowsPath(scriptPath);
		const escaped = target.replace(/'/g, "''");
		const command =
			`$tokens=$null; $errors=$null; ` +
			`[void][System.Management.Automation.Language.Parser]::ParseFile('${escaped}', [ref]$tokens, [ref]$errors); ` +
			`Write-Output ("PARSE_ERRORS=" + $errors.Count); ` +
			`foreach ($err in $errors) { Write-Output ($err.Message + ' @ line ' + $err.Extent.StartLineNumber) }`;
		const result = spawnSync(
			ps,
			['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
			{ encoding: 'utf8', timeout: 30000 },
		);
		assert.equal(result.error, undefined);
		assert.equal(result.status, 0, result.stderr || result.stdout);
		const lines = String(result.stdout || '')
			.replace(/^\uFEFF/, '')
			.trim()
			.split(/\r?\n/);
		assert.equal(lines[0], 'PARSE_ERRORS=0', lines.join('\n'));
		assert.equal(lines.length, 1, lines.join('\n'));
	});

	it('exposes #radio-toggle and a hidden #radio-banner, and media/view/main.js parses', () => {
		const html = fs.readFileSync(path.join(ROOT, 'media', 'view', 'index.html'), 'utf8');
		const toggleTag = html.match(/<[^>]*\bid=["']radio-toggle["'][^>]*>/);
		assert.ok(toggleTag, 'missing #radio-toggle in webview HTML');
		const bannerTag = html.match(/<[^>]*\bid=["']radio-banner["'][^>]*>/);
		assert.ok(bannerTag, 'missing #radio-banner in webview HTML');
		assert.match(bannerTag[0], /\bhidden\b/, '#radio-banner must start hidden');

		const check = spawnSync(process.execPath, ['--check', path.join(ROOT, 'media', 'view', 'main.js')], {
			encoding: 'utf8',
		});
		assert.equal(check.status, 0, check.stderr || check.stdout);
	});
});
