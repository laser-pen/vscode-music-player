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
const {
	buildFallbackClosing,
	buildFallbackPlaylistPlan,
	buildFallbackScript,
	generatePlaylistRadioPlan,
	generateRadioScript,
	inferLlmProviderName,
	inferTtsProviderName,
	mergeLlmProvidersPatch,
	mergeTtsProvidersPatch,
	normalizeLlmProviders,
	normalizeTtsProviders,
	testLlmConnection,
} = require('../out/radio/script.js');
const { normalizeWavBuffer, normalizeWavFile } = require('../out/radio/audio-gain.js');
const {
	RadioVoiceEngine,
	resolveVoiceForProvider,
	resolveDashScopeVoice,
	normalizeDashScopeSpeechUrls,
} = require('../out/radio/tts.js');
const {
	EDGE_SEC_MS_GEC_VERSION,
	EDGE_TRUSTED_CLIENT_TOKEN,
	EdgeHandshakeError,
	generateSecMsGecV2,
	formatProsodyRate,
	formatProsodyVolume,
	buildEdgeSsml,
	splitEdgeText,
	synthesizeEdgeSpeech,
} = require('../out/radio/tts-edge.js');
const { RadioController, VOICE_PREVIEW_TEXT, detectFallbackUsed } = require('../out/radio/controller.js');
const {
	ELEVENLABS_MODELS,
	ELEVENLABS_VOICES,
	getTtsProviderAdapter,
	isValidTtsProvider,
	listTtsProviderAdapters,
	normalizeElevenLabsBaseUrl,
	registerTtsProviderAdapter,
	resolveElevenLabsVoice,
} = require('../out/radio/tts-providers.js');
const {
	getLlmProtocolAdapter,
	registerLlmProtocolAdapter,
	resolveLlmProtocol,
} = require('../out/radio/llm-providers.js');
const {
	normalizeModelsUrl,
	normalizeVoiceListUrls,
	detectOpenAiVendor,
	vendorFallbackVoices,
	probeRadioService,
} = require('../out/radio/probe.js');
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
		playCalls: 0,
		pauseCalls: 0,
		setVolumeCalls: 0,
	};
	return {
		state,
		async play() {
			state.playCalls += 1;
			options.onPlay?.();
		},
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
		generatePlaylistPlanFn: options.generatePlaylistPlanFn,
		fadeStepMs: options.fadeStepMs ?? 0,
		postSpeechPauseMs: options.postSpeechPauseMs,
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

function makeWavBuffer({
	samples,
	audioFormat = 1,
	bitsPerSample = 16,
	sampleRate = 8000,
	channels = 1,
	extraChunks = [],
}) {
	const bytesPerSample = bitsPerSample / 8;
	const data = Buffer.alloc(samples.length * bytesPerSample);
	for (let i = 0; i < samples.length; i += 1) {
		const value = samples[i];
		if (audioFormat === 3) {
			data.writeFloatLE(value, i * 4);
		} else if (bitsPerSample === 16) {
			const intValue = Math.max(-32768, Math.min(32767, Math.round(value * 32768)));
			data.writeInt16LE(intValue, i * 2);
		} else {
			throw new Error(`unsupported test sample format: ${audioFormat}/${bitsPerSample}`);
		}
	}
	const fmt = Buffer.alloc(16);
	fmt.writeUInt16LE(audioFormat, 0);
	fmt.writeUInt16LE(channels, 2);
	fmt.writeUInt32LE(sampleRate, 4);
	fmt.writeUInt32LE(sampleRate * channels * bytesPerSample, 8);
	fmt.writeUInt16LE(channels * bytesPerSample, 12);
	fmt.writeUInt16LE(bitsPerSample, 14);
	const chunks = [
		{ id: 'fmt ', body: fmt },
		...extraChunks.map((chunk) => ({
			id: chunk.id,
			body: Buffer.isBuffer(chunk.data) ? chunk.data : Buffer.from(chunk.data),
		})),
		{ id: 'data', body: data },
	];
	const parts = [];
	for (const chunk of chunks) {
		const header = Buffer.alloc(8);
		header.write(chunk.id, 0, 4, 'ascii');
		header.writeUInt32LE(chunk.body.length, 4);
		parts.push(header, chunk.body);
		if (chunk.body.length % 2 === 1) {
			parts.push(Buffer.alloc(1));
		}
	}
	const payload = Buffer.concat(parts);
	const riff = Buffer.alloc(12);
	riff.write('RIFF', 0, 'ascii');
	riff.writeUInt32LE(payload.length + 4, 4);
	riff.write('WAVE', 8, 'ascii');
	return Buffer.concat([riff, payload]);
}

function readWavData(buffer) {
	let offset = 12;
	let audioFormat = 1;
	let bitsPerSample = 16;
	let dataOffset = -1;
	let dataSize = 0;
	while (offset + 8 <= buffer.length) {
		const id = buffer.toString('ascii', offset, offset + 4);
		const size = buffer.readUInt32LE(offset + 4);
		const bodyOffset = offset + 8;
		if (id === 'fmt ') {
			audioFormat = buffer.readUInt16LE(bodyOffset);
			bitsPerSample = buffer.readUInt16LE(bodyOffset + 14);
		} else if (id === 'data') {
			dataOffset = bodyOffset;
			dataSize = Math.min(size, buffer.length - bodyOffset);
			break;
		}
		offset = bodyOffset + size + (size % 2);
	}
	const bytesPerSample = bitsPerSample / 8;
	const values = [];
	if (dataOffset >= 0) {
		for (let at = dataOffset; at + bytesPerSample <= dataOffset + dataSize; at += bytesPerSample) {
			if (audioFormat === 3) {
				values.push(buffer.readFloatLE(at));
			} else if (bitsPerSample === 16) {
				values.push(buffer.readInt16LE(at) / 32768);
			} else if (bitsPerSample === 24) {
				values.push(buffer.readIntLE(at, 3) / 8388608);
			}
		}
	}
	const sumSq = values.reduce((sum, value) => sum + value * value, 0);
	const rms = values.length ? Math.sqrt(sumSq / values.length) : 0;
	const peak = values.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
	return {
		values,
		rms,
		peak,
		rmsDb: rms > 0 ? 20 * Math.log10(rms) : Number.NEGATIVE_INFINITY,
		audioFormat,
		bitsPerSample,
		dataOffset,
		dataSize,
	};
}

function makeSineSamples(count, amplitude, periods = 10) {
	return Array.from(
		{ length: count },
		(_, index) => amplitude * Math.sin((2 * Math.PI * periods * index) / count),
	);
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
		assert.ok(!script.includes(params.greeting.news[0].title), 'news briefing must be omitted');
		assert.ok(!script.includes('36氪'), 'news source must be omitted');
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

	it('surfaces the API error.message when OpenAI-compatible TTS returns a non-OK HTTP status', async () => {
		const cacheDir = makeTempDir('ai-radio-tts-error-detail-');
		const missingHelper = path.join(cacheDir, 'missing-radio-audio.ps1');
		const { calls } = useFetch(() => jsonResponse(401, { error: { message: 'Incorrect API key provided' } }));
		const config = makeRadioConfig({
			ttsProvider: 'openai',
			ttsBaseUrl: 'https://tts.example.com/v1',
			ttsApiKey: 'sk-bad',
			ttsModel: 'tts-1',
			ttsVoice: 'alloy',
		});
		const engine = new RadioVoiceEngine({
			windowsAudioScriptPath: missingHelper,
			cacheDir,
		});
		try {
			const clip = await engine.synthesize('错误详情测试。', config, new AbortController().signal);
			assert.equal(calls.length, 1);
			assert.equal(calls[0].url, 'https://tts.example.com/v1/audio/speech');
			assert.equal(clip.textOnly, true);
			assert.equal(clip.temporary, false);
			assert.equal(clip.engineLabel, '系统文字播报');
			assert.equal(clip.fallbackReason, 'HTTP 401: Incorrect API key provided');
			assert.equal(clip.text, '错误详情测试。');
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
			assert.match(calls[0].body, /<prosody rate="\+20%" volume="\+30%">/);
			assert.doesNotMatch(calls[1].body, /<mstts:express-as/);
			assert.match(calls[1].body, /<prosody rate="\+20%" volume="\+30%">/);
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
				(event, index) => index > pauseIdx && event[0] === 'volume' && event[1] === 0.005 && index < startIdx,
			);
			assert.ok(lowStartIdx > pauseIdx);
			assert.ok(events.slice(speakIdx, startIdx).some((event) => event[0] === 'volume' && event[1] === 0.005));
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
				playEvent.backendVolume > 0 && playEvent.backendVolume <= 0.14,
				`expected <= 0.14 duck bed volume, got ${playEvent.backendVolume}`,
			);
			assert.ok(Math.abs(playEvent.backendVolume - 0.126) < 0.001);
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
			'dashscope',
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
			/RADIO_TTS_PROVIDER_VALUES\s*=\s*\['edge',\s*'azure',\s*'google',\s*'dashscope',\s*'openai',\s*'system'\]/,
		);
		for (const provider of ['edge', 'azure', 'google', 'dashscope', 'openai', 'system']) {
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

describe('Run 9 settings refactor: atomic test broadcast and grouped settings UI', () => {
	function readSource(...parts) {
		return fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
	}

	function sliceBetween(source, startMarker, endMarker, fromIndex = 0) {
		const start = source.indexOf(startMarker, fromIndex);
		assert.notEqual(start, -1, `missing marker: ${startMarker}`);
		const end = source.indexOf(endMarker, start + startMarker.length);
		assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
		return source.slice(start, end);
	}

	it('src/extension.ts extracts applyRadioConfigPatch and awaits message.patch before testBroadcast()', () => {
		const source = readSource('src', 'extension.ts');
		assert.match(
			source,
			/^async function applyRadioConfigPatch\(patch: RadioConfigPatch\): Promise<void> \{/m,
			'extension.ts must expose a top-level async applyRadioConfigPatch helper',
		);

		const patchFn = sliceBetween(
			source,
			'async function applyRadioConfigPatch(patch: RadioConfigPatch)',
			'\nasync function handleMessage',
		);
		assert.match(
			patchFn,
			/for \(const \[key, value\] of updates\) \{\s*await config\.update\(key, value, vscode\.ConfigurationTarget\.Global\);\s*\}/,
			'applyRadioConfigPatch must await every config.update write',
		);
		assert.match(patchFn, /if \(patch\.enabled === false\) \{\s*await radioController\?\.cancelCurrent\(true\);/);
		assert.match(patchFn, /void pushAuth\(\);\s*postRadioState\(\);/);

		for (const key of [
			'enabled',
			'transitionStyle',
			'stationName',
			'hostName',
			'city',
			'includeNews',
			'llmBaseUrl',
			'llmModel',
			'ttsProvider',
			'ttsRegion',
			'ttsStyle',
			'ttsBaseUrl',
			'ttsModel',
			'ttsVoice',
			'ttsSpeed',
			'voiceVolume',
		]) {
			assert.match(patchFn, new RegExp(`patch\\.${key}\\b`), `applyRadioConfigPatch must read patch.${key}`);
		}
		for (const configKey of [
			'radio.enabled',
			'radio.transitionStyle',
			'radio.stationName',
			'radio.hostName',
			'radio.city',
			'radio.includeNews',
			'radio.llmBaseUrl',
			'radio.llmModel',
			'radio.ttsProvider',
			'radio.ttsRegion',
			'radio.ttsStyle',
			'radio.ttsBaseUrl',
			'radio.ttsModel',
			'radio.ttsVoice',
			'radio.ttsSpeed',
			'radio.voiceVolume',
			'radio.llmApiKey',
			'radio.ttsApiKey',
		]) {
			assert.ok(patchFn.includes(`'${configKey}'`), `applyRadioConfigPatch must update '${configKey}'`);
		}
		assert.match(patchFn, /const llmKeyUpdate = secretUpdate\(\s*'radio\.llmApiKey',/);
		assert.match(patchFn, /const ttsKeyUpdate = secretUpdate\(\s*'radio\.ttsApiKey',/);
		assert.match(patchFn, /if \(clearPatch\.clearLlmApiKey\) \{\s*updates\.push\(\['radio\.llmApiKey', ''\]\);/);
		assert.match(patchFn, /if \(clearPatch\.clearTtsApiKey\) \{\s*updates\.push\(\['radio\.ttsApiKey', ''\]\);/);

		const testCase = sliceBetween(source, "case 'testRadioBroadcast':", "case 'setRadioConfig':");
		assert.match(
			testCase,
			/if \(message\.patch && Object\.keys\(message\.patch\)\.length > 0\) \{\s*await applyRadioConfigPatch\(message\.patch\);\s*\}/,
			'testRadioBroadcast must await applyRadioConfigPatch(message.patch) when a patch is present',
		);
		const savePatchAt = testCase.indexOf('await applyRadioConfigPatch(message.patch);');
		const testBroadcastAt = testCase.indexOf('radioController?.testBroadcast()');
		assert.ok(savePatchAt >= 0, 'testRadioBroadcast must save message.patch');
		assert.ok(testBroadcastAt > savePatchAt, 'testBroadcast() must run only after message.patch is saved');
		assert.match(
			testCase,
			/void radioController\?\.testBroadcast\(\)\.catch\(\(e\) => report\(e\)\);/,
			'testBroadcast() should start after the awaited save with error reporting',
		);
		assert.ok(
			!/testBroadcast\(\)[\s\S]*await applyRadioConfigPatch/.test(testCase),
			'testBroadcast() must not start before applyRadioConfigPatch resolves',
		);

		const setConfigCase = sliceBetween(source, "case 'setRadioConfig':", "case 'toggle':");
		assert.match(setConfigCase, /await applyRadioConfigPatch\(message\.patch \?\? \{\}\);/);
	});

	it('media/view/main.js parses and exposes all six persisted settings tabs with grouped controls', () => {
		const mainJsPath = path.join(ROOT, 'media', 'view', 'main.js');
		const check = spawnSync(process.execPath, ['--check', mainJsPath], { encoding: 'utf8' });
		assert.equal(check.status, 0, check.stderr || check.stdout);

		const source = fs.readFileSync(mainJsPath, 'utf8');
		assert.match(source, /const SETTINGS_TAB_VALUES = \['general', 'appearance', 'radio', 'llm', 'tts', 'advanced'\];/);
		assert.match(
			source,
			/let settingsTab = SETTINGS_TAB_VALUES\.includes\(savedState\.settingsTab\) \? savedState\.settingsTab : 'general';/,
		);
		assert.match(source, /let radioDirty = false;/);

		const navGroupsBlock = sliceBetween(source, 'const navGroups = [', 'const shell =');
		for (const id of ['general', 'appearance', 'radio', 'llm', 'tts', 'advanced']) {
			assert.match(navGroupsBlock, new RegExp(`\\{ id: '${id}', label: '[^']+' \\}`), `missing settings tab ${id}`);
		}
		assert.match(source, /tabBar\.className = 'settings-tabs settings-sidebar';/);
		assert.match(source, /btn\.className = 'settings-tab';/);
		assert.match(source, /btn\.dataset\.settingsTab = def\.id;/);
		assert.match(source, /btn\.setAttribute\('role', 'tab'\);/);

		const switchTabFn = sliceBetween(source, 'const switchSettingsTab = (nextTab) => {', 'const navGroups = [');
		const setTabAt = switchTabFn.indexOf('settingsTab = nextTab;');
		const resetDirtyAt = switchTabFn.indexOf('radioDirty = false;');
		const saveTabAt = switchTabFn.indexOf('saveUiState(true);');
		const rerenderAt = switchTabFn.indexOf('renderSettings();');
		assert.ok(setTabAt >= 0 && resetDirtyAt >= 0 && saveTabAt >= 0 && rerenderAt >= 0);
		assert.ok(setTabAt < saveTabAt && saveTabAt < rerenderAt, 'tab state must persist before rerendering');
		assert.ok(resetDirtyAt < saveTabAt, 'switching tabs must clear pending radio dirty state');

		const collectState = sliceBetween(source, 'function collectViewState()', 'function saveUiState');
		assert.match(
			collectState,
			/settingsTab: SETTINGS_TAB_VALUES\.includes\(settingsTab\) \? settingsTab : 'general',/,
			'collectViewState must persist the active settings tab',
		);
		assert.match(
			source,
			/if \(SETTINGS_TAB_VALUES\.includes\(s\.settingsTab\)\) \{\s*settingsTab = s\.settingsTab;\s*\}/,
			'restored webview state must restore settingsTab',
		);
		assert.match(source, /wrapper\.className = 'settings-page';/);
		assert.match(source, /shell\.className = 'settings-shell';/);
		assert.match(source, /wrapper\.dataset\.settingsTab = settingsTab;/);
		assert.match(source, /card\.className = 'settings-card';/);
		assert.match(source, /panel\.dataset\.settingsPanel = settingsTab;/);
		assert.match(
			source,
			/if \(settingsTab === 'appearance'\) \{\s*renderAppearanceTab\(panel\);\s*\} else if \(settingsTab === 'radio'\) \{\s*renderRadioTab\(panel\);\s*\} else if \(settingsTab === 'llm'\) \{\s*renderLlmTab\(panel\);\s*\} else if \(settingsTab === 'tts'\) \{\s*renderTtsTab\(panel\);\s*\} else if \(settingsTab === 'advanced'\) \{\s*renderAdvancedTab\(panel\);\s*\} else \{\s*renderGeneralTab\(panel\);\s*\}/,
		);
		for (const renderer of [
			'renderGeneralTab',
			'renderAppearanceTab',
			'renderRadioTab',
			'renderLlmTab',
			'renderTtsTab',
			'renderAdvancedTab',
		]) {
			assert.match(source, new RegExp(`const ${renderer} = \\(host\\) => \\{`), `missing ${renderer}`);
		}

		const switchFactory = sliceBetween(source, 'const makeSwitch =', 'const makeSelect =');
		assert.match(switchFactory, /btn\.className = 'am-switch';/);
		assert.match(switchFactory, /btn\.setAttribute\('role', 'switch'\);/);
		assert.match(switchFactory, /btn\.setAttribute\('aria-checked', checked \? 'true' : 'false'\);/);
		assert.match(switchFactory, /btn\.classList\.toggle\('is-on', next\);/);
		const switchCalls = source.match(/makeSwitch\(/g) || [];
		assert.ok(switchCalls.length >= 2, 'settings page should render switch toggles via makeSwitch');
		for (const id of ['radio-cfg-enabled', 'settings-statusbar-switch']) {
			assert.ok(source.includes(`'${id}'`), `missing switch #${id}`);
		}

		const stylePickerFactory = sliceBetween(source, 'const makeStylePicker =', 'const makeRadioInput =');
		assert.match(stylePickerFactory, /picker\.className = 'style-picker';/);
		assert.match(stylePickerFactory, /card\.className = 'style-card';/);
		assert.match(stylePickerFactory, /card\.dataset\.styleValue = opt\.value;/);
		assert.match(stylePickerFactory, /card\.classList\.toggle\('is-active', active\);/);
		assert.match(stylePickerFactory, /card\.setAttribute\('aria-pressed', active \? 'true' : 'false'\);/);
		assert.match(stylePickerFactory, /preview\.innerHTML = opt\.svg;/);
		assert.match(stylePickerFactory, /onPick\(opt\.value\);/);
		assert.match(source, /const nowPicker = makeStylePicker\(/);
		for (const style of ['cover', 'cd', 'tape']) {
			assert.match(source, new RegExp(`\\{ value: '${style}', title: '[^']+', caption: '[^']+', svg: SVG\\.${style} \\}`));
		}
	});

	it('media/view/main.js instant-saves switches, dropdowns, and sliders', () => {
		const source = readSource('media', 'view', 'main.js');

		const enabledBlock = sliceBetween(
			source,
			"const enabledSwitch = makeSwitch('radio-cfg-enabled'",
			'heroActions.append(testBtn, enabledSwitch);',
		);
		assert.match(enabledBlock, /send\(\{ type: 'setRadioConfig', patch: \{ enabled \} \}\);/);

		const transitionBlock = sliceBetween(source, 'const transitionSelect = makeSelect(', 'programGroup.card.appendChild(');
		assert.match(transitionBlock, /send\(\{ type: 'setRadioConfig', patch: \{ transitionStyle: style \} \}\);/);
		assert.ok(!source.includes("makeSwitch(\n\t\t\t'radio-cfg-news'"), 'news toggle should be removed from settings UI');

		const providerChange = sliceBetween(
			source,
			"ttsProviderSelect.addEventListener('change'",
			"ttsStyleSelect.addEventListener('change'",
		);
		assert.match(providerChange, /applyProviderUi\(ttsProviderSelect\.value, true\);/);
		assert.match(providerChange, /syncSelectedTtsFromInputs\(\);/);

		const voiceComboBlock = sliceBetween(
			source,
			'const ttsVoiceCombo = makeComboInput(',
			'const ttsBaseUrlInput =',
		);
		assert.match(voiceComboBlock, /makeComboInput\(\s*'radio-cfg-tts-voice',\s*'留空自动'/);
		assert.match(voiceComboBlock, /onSelect: \(opt\) => handleVoiceSelect\(opt\)/);
		const voiceSelectBlock = sliceBetween(source, 'function handleVoiceSelect(opt) {', 'const applyFieldLayout');
		assert.match(voiceSelectBlock, /saveTtsChanges\('音色已更新'\);/);
		assert.match(voiceSelectBlock, /applyStyleHints\(opt\.styles\);/);

		const styleChange = sliceBetween(
			source,
			"ttsStyleSelect.addEventListener('change'",
			"ttsProbeBtn.addEventListener('click'",
		);
		assert.match(styleChange, /saveTtsChanges\('情感风格已更新'\);/);

		const speedBlock = sliceBetween(
			source,
			"speedInput.addEventListener('input'",
			'speedWrap.append(speedInput, speedValue);',
		);
		assert.match(speedBlock, /speedInput\.addEventListener\('change', \(\) => \{/);
		assert.match(speedBlock, /const value = Number\(speedInput\.value\) \|\| 1;/);
		assert.match(speedBlock, /send\(\{ type: 'setRadioConfig', patch: \{ ttsSpeed: value \} \}\);/);

		const volumeBlock = sliceBetween(
			source,
			"voiceVolumeInput.addEventListener('input'",
			'volumeWrap.append(voiceVolumeInput, voiceVolumeValue);',
		);
		assert.match(volumeBlock, /voiceVolumeInput\.addEventListener\('change', \(\) => \{/);
		assert.match(volumeBlock, /send\(\{ type: 'setRadioConfig', patch: \{ voiceVolume: value \} \}\);/);

		const statusBlock = sliceBetween(source, 'const statusSwitch = makeSwitch(', 'integrationGroup.card.appendChild(');
		assert.match(statusBlock, /send\(\{ type: 'setStatusBar', value: next \}\);/);
	});

	it('media/view/main.js tracks radioDirty, floating dirty bar, and sends patch with testRadioBroadcast only when dirty', () => {
		const source = readSource('media', 'view', 'main.js');

		assert.match(source, /function updateDirtyBar\(\) \{\s*if \(!dirtyBar\) \{\s*return;\s*\}\s*dirtyBar\.hidden = !radioDirty;\s*dirtyBar\.classList\.toggle\('is-visible', !!radioDirty\);\s*\}/);
		assert.match(source, /function markDirty\(\) \{\s*radioDirty = true;\s*updateDirtyBar\(\);\s*\}/);
		assert.match(source, /if \(page !== 'settings'\) \{\s*radioDirty = false;\s*\}/);
		assert.match(
			source,
			/const radioSettingsProtected =\s*page === 'settings' &&\s*!detail &&\s*\(settingsTab === 'radio' \|\| settingsTab === 'llm' \|\| settingsTab === 'tts'\) &&\s*\(radioDirty \|\| isEditingRadioSettings\(\)\);/,
		);

		const bindDirty = sliceBetween(source, 'const bindDirtyInput = (input) => {', '// Hero card controls');
		assert.match(bindDirty, /input\.addEventListener\('input', markDirty\);/);
		assert.match(bindDirty, /input\.addEventListener\('keydown', \(event\) => \{\s*if \(event\.key === 'Enter'\) \{\s*event\.preventDefault\(\);\s*saveProgramChanges\(\);/);

		const programPatch = sliceBetween(source, 'function collectProgramPatch()', 'function applyLocalProgramPatch');
		for (const field of [
			'stationName: stationInput.value.trim()',
			'hostName: hostInput.value.trim()',
			'city: cityInput.value.trim()',
		]) {
			assert.ok(programPatch.includes(field), `collectProgramPatch missing ${field}`);
		}

		const saveBlock = sliceBetween(source, 'function saveProgramChanges()', 'const bindDirtyInput');
		assert.match(saveBlock, /send\(\{ type: 'setRadioConfig', patch \}\);/);
		assert.match(saveBlock, /radioDirty = false;\s*updateDirtyBar\(\);/);

		const dirtyBarBlock = sliceBetween(source, "dirtyBar = document.createElement('div');", 'host.appendChild(dirtyBar);');
		assert.match(dirtyBarBlock, /dirtyBar\.className = 'settings-dirty-bar';/);
		assert.match(dirtyBarBlock, /dirtyBar\.hidden = !radioDirty;/);
		assert.match(dirtyBarBlock, /saveBtn\.id = 'radio-save-btn';/);

		const testBlock = sliceBetween(source, "testBtn.addEventListener('click'", "dirtyBar = document.createElement('div');");
		assert.match(testBlock, /testBtn\.blur\(\);/);
		assert.match(testBlock, /const patch = collectProgramPatch\(\);/);
		assert.match(
			testBlock,
			/if \(radioDirty\) \{\s*radioDirty = false;\s*updateDirtyBar\(\);\s*applyLocalProgramPatch\(patch\);\s*send\(\{ type: 'testRadioBroadcast', patch \}\);\s*showToast\('已保存并开始试听主播播报'\);\s*\} else \{\s*send\(\{ type: 'testRadioBroadcast' \}\);\s*\}/,
		);
		assert.ok(
			!testBlock.includes("type: 'setRadioConfig'"),
			'test broadcast must save the pending patch atomically through testRadioBroadcast, not setRadioConfig',
		);
	});

	it('media/view/main.js preserves TTS provider, region, style IDs, presets, and provider notes', () => {
		const source = readSource('media', 'view', 'main.js');

		assert.match(
			source,
			/const RADIO_TTS_PROVIDER_VALUES = \['edge', 'azure', 'google', 'dashscope', 'elevenlabs', 'openai', 'system'\];/,
		);
		for (const id of [
			'radio-cfg-tts-provider',
			'radio-cfg-tts-voice',
			'radio-cfg-tts-base-url',
			'radio-cfg-tts-model',
			'radio-cfg-tts-region',
			'radio-cfg-tts-style',
			'radio-cfg-tts-key',
			'radio-cfg-tts-speed',
			'radio-cfg-voice-volume',
		]) {
			assert.ok(source.includes(`'${id}'`), `missing TTS control #${id}`);
		}

		const ttsComboBlock = sliceBetween(source, 'const ttsVoiceCombo = makeComboInput(', 'const ttsBaseUrlInput =');
		assert.match(ttsComboBlock, /makeComboInput\(\s*'radio-cfg-tts-voice',\s*'留空自动'/);
		assert.match(ttsComboBlock, /onSelect: \(opt\) => handleVoiceSelect\(opt\)/);
		const ttsModelBlock = sliceBetween(source, 'const ttsModelCombo = makeComboInput(', 'const ttsModelField');
		assert.match(ttsModelBlock, /makeComboInput\(\s*'radio-cfg-tts-model',\s*'tts-1'/);
		assert.match(source, /makeField\('音色 \(Voice ID\)', ttsVoiceCombo\.wrap\);/);

		const notesBlock = sliceBetween(source, 'const RADIO_TTS_PROVIDER_NOTES = {', '\n};');
		for (const provider of ['edge', 'azure', 'google', 'dashscope', 'openai', 'system']) {
			assert.match(
				notesBlock,
				new RegExp(`\\t${provider}:\\s*'[^']+'`),
				`missing provider note for ${provider}`,
			);
		}

		assert.match(
			source,
			/makeRadioInput\(\s*'radio-cfg-tts-region',\s*'eastasia \/ eastus \/ japaneast',/,
		);
		assert.match(source, /makeField\('Azure 区域 \(Region\)', ttsRegionInput\)/);

		const styleBlock = sliceBetween(source, 'const ttsStyleSelect = makeSelect(', 'const ttsStyleField');
		for (const style of ['', 'chat', 'newscast', 'cheerful', 'gentle', 'calm', 'affectionate']) {
			assert.match(
				styleBlock,
				new RegExp(`\\{ value: '${style}', label: '[^']+' \\}`),
				`missing TTS style option ${style || '(default)'}`,
			);
		}

		const providerSelectBlock = sliceBetween(source, 'const ttsProviderSelect = makeSelect(', 'const ttsProviderNote');
		for (const provider of ['edge', 'azure', 'google', 'dashscope', 'openai', 'system']) {
			assert.match(
				providerSelectBlock,
				new RegExp(`\\{ value: '${provider}', label: '[^']+' \\}`),
				`missing TTS provider option ${provider}`,
			);
		}

		const specsBlock = sliceBetween(source, 'const RADIO_TTS_PROVIDER_SPECS = {', 'function getRadioTtsSpec');
		assert.match(specsBlock, /edge:[\s\S]*?visible: \{ baseUrl: false, model: false, region: false, style: false, key: false \}/);
		assert.match(specsBlock, /elevenlabs:[\s\S]*?visible: \{ baseUrl: true, model: true, region: false, style: false, key: true \}/);
		assert.match(specsBlock, /azure:[\s\S]*?visible: \{ baseUrl: true, model: false, region: true, style: true, key: true \}/);
		assert.match(specsBlock, /google:[\s\S]*?visible: \{ baseUrl: true, model: false, region: false, style: false, key: true \}/);
		assert.match(specsBlock, /dashscope:[\s\S]*?visible: \{ baseUrl: true, model: true, region: false, style: false, key: true \}/);
		assert.match(specsBlock, /openai:[\s\S]*?visible: \{ baseUrl: true, model: true, region: false, style: false, key: true \}/);
		assert.match(specsBlock, /system:[\s\S]*?visible: \{ baseUrl: false, model: false, region: false, style: false, key: false \}/);

		const microsoftPresets = sliceBetween(
			source,
			'const RADIO_MICROSOFT_VOICE_PRESETS = [',
			'\n];',
		);
		for (const voice of [
			'zh-CN-XiaoxiaoNeural',
			'zh-CN-YunxiNeural',
			'zh-CN-YunyangNeural',
			'zh-CN-XiaoyiNeural',
			'zh-CN-YunjianNeural',
			'zh-CN-liaoning-XiaobeiNeural',
			'zh-TW-HsiaoChenNeural',
			'zh-HK-HiuGaaiNeural',
			'en-US-EmmaMultilingualNeural',
			'__custom__',
		]) {
			assert.ok(microsoftPresets.includes(`'${voice}'`), `missing Microsoft voice preset ${voice}`);
		}

		const voicePresets = sliceBetween(source, 'const RADIO_VOICE_PRESETS = {', '\n};');
		assert.match(voicePresets, /\tedge: RADIO_MICROSOFT_VOICE_PRESETS,/);
		assert.match(voicePresets, /\tazure: RADIO_MICROSOFT_VOICE_PRESETS,/);
		for (const provider of ['google', 'openai', 'system']) {
			assert.match(voicePresets, new RegExp(`\\t${provider}: \\[`), `missing ${provider} voice presets`);
		}
		assert.match(voicePresets, /\tdashscope: dashscopeVoicesForModelUi\('qwen-audio-3\.1-tts-flash'\),/);
		for (const voice of [
			'cmn-CN-Wavenet-A',
			'cmn-CN-Wavenet-B',
			'cmn-CN-Wavenet-C',
			'cmn-CN-Wavenet-D',
			'cmn-CN-Standard-A',
			'cmn-TW-Wavenet-A',
			'yue-HK-Standard-A',
			'cmn-CN-Chirp3-HD-Aoede',
			'alloy',
			'nova',
			'shimmer',
			'echo',
			'onyx',
			'Microsoft Yaoyao',
			'Microsoft Kangkang',
			'Microsoft Huihui',
			'Tingting',
			'__custom__',
		]) {
			assert.ok(voicePresets.includes(`'${voice}'`), `missing voice preset ${voice}`);
		}
	});

	it('media/view/style.css has balanced braces, defines refactored settings selectors, and light-theme rules', () => {
		const css = readSource('media', 'view', 'style.css');

		let cleaned = '';
		let quote = null;
		for (let i = 0; i < css.length; i += 1) {
			const ch = css[i];
			if (quote) {
				if (ch === '\\') {
					i += 1;
				} else if (ch === quote) {
					quote = null;
				}
				continue;
			}
			if (ch === '/' && css[i + 1] === '*') {
				const end = css.indexOf('*/', i + 2);
				i = end === -1 ? css.length : end + 1;
				continue;
			}
			if (ch === '"' || ch === "'") {
				quote = ch;
				continue;
			}
			cleaned += ch;
		}

		let depth = 0;
		for (const ch of cleaned) {
			if (ch === '{') {
				depth += 1;
			} else if (ch === '}') {
				depth -= 1;
				assert.ok(depth >= 0, 'style.css has an unmatched closing brace');
			}
		}
		assert.equal(depth, 0, 'style.css braces must be balanced');
		assert.ok(cleaned.includes('{') && cleaned.includes('}'), 'style.css should contain rule blocks');

		for (const selector of [
			'.settings-shell',
			'.settings-tabs',
			'.settings-tab',
			'.settings-tab.is-active',
			'.settings-card',
			'.am-switch',
			'.am-switch.is-on',
			'.style-picker',
			'.style-card',
			'.style-card.is-active',
			'.radio-hero-card',
			'.settings-dirty-bar',
		]) {
			const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			assert.match(css, new RegExp(`${escaped}\\s*\\{`), `missing CSS rule for ${selector}`);
		}

		for (const selector of [
			'.settings-tabs',
			'.settings-card',
			'.radio-hero-card',
			'.am-switch.is-on',
			'.settings-dirty-bar',
		]) {
			const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			assert.match(
				css,
				new RegExp(`body\\.vscode-light\\s+${escaped}\\s*[,{]`),
				`missing light-theme CSS rule for ${selector}`,
			);
		}
		assert.match(css, /body\.vscode-light \.settings-pill\.is-ok/);
		assert.match(css, /body\.vscode-light \.settings-pill\.is-danger/);
	});
});

describe('Run 12 instant voice audition (previewVoice)', () => {
	function readSource(...parts) {
		return fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
	}

	function sliceBetween(source, startMarker, endMarker, fromIndex = 0) {
		const start = source.indexOf(startMarker, fromIndex);
		assert.notEqual(start, -1, `missing marker: ${startMarker}`);
		const end = source.indexOf(endMarker, start + startMarker.length);
		assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
		return source.slice(start, end);
	}

	function makeAbortError() {
		const error = new Error('Aborted');
		error.name = 'AbortError';
		return error;
	}

	function waitForAbort(signal) {
		return new Promise((resolve) => {
			if (signal.aborted) {
				resolve();
				return;
			}
			signal.addEventListener('abort', () => resolve(), { once: true });
		});
	}

	function createPreviewVoiceEngine(options = {}) {
		const state = {
			synthCalls: [],
			playCalls: [],
			stopCalls: 0,
			cleanupPaths: [],
			disposed: false,
		};
		const labels = Array.isArray(options.labels) ? options.labels : [options.engineLabel ?? 'Edge 晓晓'];
		return {
			state,
			async synthesize(text, config, signal) {
				if (signal?.aborted) {
					throw makeAbortError();
				}
				const index = state.synthCalls.length;
				state.synthCalls.push({ text, config, signal });
				if (options.onSynthesize) {
					await options.onSynthesize({ text, config, signal, index });
				}
				if (signal?.aborted) {
					throw makeAbortError();
				}
				const engineLabel = labels[Math.min(index, labels.length - 1)];
				return {
					text,
					engineLabel,
					temporary: true,
					path: `/tmp/radio-preview-${index + 1}.mp3`,
					...(options.fallbackReason ? { fallbackReason: options.fallbackReason } : {}),
				};
			},
			async play(clip, volume, signal) {
				const index = state.playCalls.length;
				state.playCalls.push({ clip, volume, signal });
				if (options.onPlay) {
					await options.onPlay({ clip, volume, signal, index });
				}
				if (signal?.aborted) {
					throw makeAbortError();
				}
			},
			stop() {
				state.stopCalls += 1;
			},
			async cleanupClip(clip) {
				state.cleanupPaths.push(clip?.path);
			},
			dispose() {
				state.disposed = true;
			},
		};
	}

	it('previewVoice plays VOICE_PREVIEW_TEXT with zero LLM/backend calls and emits preparing -> speaking -> idle', async () => {
		const backend = createBackend();
		const voice = createPreviewVoiceEngine({ engineLabel: 'Edge 晓晓' });
		let llmCalls = 0;
		const { controller } = createController({
			config: makeRadioConfig({ ttsProvider: 'edge', voiceVolume: 0.95 }),
			backend,
			voice,
			generateScriptFn: async () => {
				llmCalls += 1;
				throw new Error('previewVoice must not generate a radio script');
			},
		});
		const events = [];
		try {
			const result = await controller.previewVoice({
				onProgress: (event) => events.push({ ...event }),
			});
			assert.equal(llmCalls, 0);
			assert.equal(voice.state.synthCalls.length, 1);
			assert.equal(voice.state.synthCalls[0].text, VOICE_PREVIEW_TEXT);
			assert.equal(voice.state.synthCalls[0].config.ttsProvider, 'edge');
			assert.ok(voice.state.synthCalls[0].signal instanceof AbortSignal);
			assert.equal(voice.state.playCalls.length, 1);
			assert.equal(voice.state.playCalls[0].clip.path, '/tmp/radio-preview-1.mp3');
			assert.equal(voice.state.playCalls[0].volume, 0.95);
			assert.equal(backend.state.playCalls, 0);
			assert.equal(backend.state.pauseCalls, 0);
			assert.equal(backend.state.setVolumeCalls, 0);
			const expectedIdle = {
				state: 'idle',
				engineLabel: 'Edge 晓晓',
				requestedProvider: 'edge',
				fallbackUsed: false,
			};
			assert.deepEqual(events, [
				{ state: 'preparing', requestedProvider: 'edge' },
				{
					state: 'speaking',
					engineLabel: 'Edge 晓晓',
					requestedProvider: 'edge',
					fallbackUsed: false,
				},
				expectedIdle,
			]);
			assert.deepEqual(result, expectedIdle);
			assert.deepEqual(voice.state.cleanupPaths, ['/tmp/radio-preview-1.mp3']);
		} finally {
			controller.dispose();
		}
	});

	it('previewVoice detects fallbackUsed when azure falls back to system voice Microsoft Yaoyao', async () => {
		const backend = createBackend();
		const voice = createPreviewVoiceEngine({ engineLabel: 'Microsoft Yaoyao' });
		const { controller } = createController({
			config: makeRadioConfig({ ttsProvider: 'azure', voiceVolume: 0.8 }),
			backend,
			voice,
		});
		const events = [];
		try {
			assert.equal(detectFallbackUsed('edge', 'Edge 晓晓'), false);
			assert.equal(detectFallbackUsed('azure', 'Azure 晓晓'), false);
			assert.equal(detectFallbackUsed('azure', 'Microsoft Yaoyao'), true);
			assert.equal(detectFallbackUsed('system', 'Microsoft Yaoyao'), false);

			const result = await controller.previewVoice({
				onProgress: (event) => events.push({ ...event }),
			});
			assert.equal(result.state, 'idle');
			assert.equal(result.requestedProvider, 'azure');
			assert.equal(result.engineLabel, 'Microsoft Yaoyao');
			assert.equal(result.fallbackUsed, true);
			assert.equal(voice.state.playCalls[0].volume, 0.8);
			assert.deepEqual(
				events.find((event) => event.state === 'speaking'),
				{
					state: 'speaking',
					engineLabel: 'Microsoft Yaoyao',
					requestedProvider: 'azure',
					fallbackUsed: true,
				},
			);
			assert.equal(events.find((event) => event.state === 'idle').fallbackUsed, true);
			assert.equal(backend.state.playCalls, 0);
			assert.equal(backend.state.pauseCalls, 0);
			assert.equal(backend.state.setVolumeCalls, 0);
		} finally {
			controller.dispose();
		}
	});

	it('previewVoice forwards clip.fallbackReason through speaking/idle events and its result when cloud falls back', async () => {
		const backend = createBackend();
		const voice = createPreviewVoiceEngine({
			engineLabel: 'Microsoft Yaoyao',
			fallbackReason: 'HTTP 401: Incorrect API key provided',
		});
		const { controller } = createController({
			config: makeRadioConfig({ ttsProvider: 'azure', voiceVolume: 0.7 }),
			backend,
			voice,
		});
		const events = [];
		try {
			const result = await controller.previewVoice({
				onProgress: (event) => events.push({ ...event }),
			});
			assert.equal(result.state, 'idle');
			assert.equal(result.requestedProvider, 'azure');
			assert.equal(result.fallbackUsed, true);
			assert.equal(result.fallbackReason, 'HTTP 401: Incorrect API key provided');
			const speaking = events.find((event) => event.state === 'speaking');
			assert.deepEqual(speaking, {
				state: 'speaking',
				engineLabel: 'Microsoft Yaoyao',
				requestedProvider: 'azure',
				fallbackUsed: true,
				fallbackReason: 'HTTP 401: Incorrect API key provided',
			});
			const idle = events.find((event) => event.state === 'idle');
			assert.equal(idle.fallbackReason, 'HTTP 401: Incorrect API key provided');
			assert.equal(backend.state.playCalls, 0);
			assert.equal(backend.state.pauseCalls, 0);
		} finally {
			controller.dispose();
		}
	});

	it('a second previewVoice cancels the in-flight preview via AbortSignal and voiceEngine.stop and cleans temp clips', async () => {
		const backend = createBackend();
		let resolveFirstPlayStarted;
		const firstPlayStarted = new Promise((resolve) => {
			resolveFirstPlayStarted = resolve;
		});
		const voice = createPreviewVoiceEngine({
			labels: ['Edge 晓晓', 'Edge 云希'],
			onPlay: async ({ index, signal }) => {
				if (index !== 0) {
					return;
				}
				resolveFirstPlayStarted();
				await waitForAbort(signal);
			},
		});
		const { controller } = createController({
			config: makeRadioConfig({ ttsProvider: 'edge' }),
			backend,
			voice,
		});
		const firstEvents = [];
		const secondEvents = [];
		try {
			const firstPromise = controller.previewVoice({
				onProgress: (event) => firstEvents.push({ ...event }),
			});
			await firstPlayStarted;
			assert.deepEqual(
				firstEvents.map((event) => event.state),
				['preparing', 'speaking'],
			);
			assert.equal(voice.state.synthCalls.length, 1);
			assert.equal(voice.state.playCalls.length, 1);

			const secondPromise = controller.previewVoice({
				onProgress: (event) => secondEvents.push({ ...event }),
			});
			const [firstResult, secondResult] = await Promise.all([firstPromise, secondPromise]);

			assert.equal(voice.state.synthCalls[0].signal.aborted, true);
			assert.equal(voice.state.playCalls[0].signal.aborted, true);
			assert.equal(voice.state.synthCalls[1].signal.aborted, false);
			assert.ok(voice.state.stopCalls >= 2, 'each preview start should stop the active engine audio');
			assert.equal(firstResult.state, 'idle');
			assert.equal(secondResult.state, 'idle');
			assert.equal(secondResult.engineLabel, 'Edge 云希');
			assert.equal(secondResult.fallbackUsed, false);
			assert.deepEqual(
				firstEvents.map((event) => event.state),
				['preparing', 'speaking'],
			);
			assert.deepEqual(
				secondEvents.map((event) => event.state),
				['preparing', 'speaking', 'idle'],
			);
			assert.deepEqual(
				[...voice.state.cleanupPaths].sort(),
				['/tmp/radio-preview-1.mp3', '/tmp/radio-preview-2.mp3'],
			);
			assert.equal(backend.state.playCalls, 0);
			assert.equal(backend.state.pauseCalls, 0);
			assert.equal(backend.state.setVolumeCalls, 0);
		} finally {
			controller.dispose();
		}
	});

	it('a second previewVoice while the first is synthesizing aborts the first synthesize signal', async () => {
		const voice = createPreviewVoiceEngine({
			labels: ['Edge 晓晓', 'Edge 云希'],
			onSynthesize: async ({ index, signal }) => {
				if (index === 0) {
					await waitForAbort(signal);
				}
			},
		});
		const { controller } = createController({
			config: makeRadioConfig({ ttsProvider: 'edge' }),
			voice,
		});
		const firstEvents = [];
		const secondEvents = [];
		try {
			const firstPromise = controller.previewVoice({
				onProgress: (event) => firstEvents.push({ ...event }),
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
			assert.equal(voice.state.synthCalls.length, 1);

			const secondPromise = controller.previewVoice({
				onProgress: (event) => secondEvents.push({ ...event }),
			});
			const [firstResult, secondResult] = await Promise.all([firstPromise, secondPromise]);

			assert.equal(voice.state.synthCalls[0].signal.aborted, true);
			assert.equal(voice.state.synthCalls[1].signal.aborted, false);
			assert.ok(voice.state.stopCalls >= 2);
			assert.equal(firstResult.state, 'idle');
			assert.equal(secondResult.state, 'idle');
			assert.deepEqual(
				firstEvents.map((event) => event.state),
				['preparing'],
			);
			assert.deepEqual(
				secondEvents.map((event) => event.state),
				['preparing', 'speaking', 'idle'],
			);
			assert.deepEqual(voice.state.cleanupPaths, ['/tmp/radio-preview-2.mp3']);
		} finally {
			controller.dispose();
		}
	});

	it('cancelCurrent(false) aborts an in-flight preview, stops the engine, cleans temp clips, and leaves backend untouched', async () => {
		const backend = createBackend();
		let resolvePlayStarted;
		const playStarted = new Promise((resolve) => {
			resolvePlayStarted = resolve;
		});
		const voice = createPreviewVoiceEngine({
			onPlay: async ({ signal }) => {
				resolvePlayStarted();
				await waitForAbort(signal);
			},
		});
		const { controller, statuses } = createController({
			config: makeRadioConfig({ ttsProvider: 'edge' }),
			backend,
			voice,
		});
		const events = [];
		try {
			const preview = controller.previewVoice({
				onProgress: (event) => events.push({ ...event }),
			});
			await playStarted;
			await controller.cancelCurrent(false);
			const result = await preview;

			assert.equal(voice.state.synthCalls[0].signal.aborted, true);
			assert.equal(voice.state.playCalls[0].signal.aborted, true);
			assert.ok(voice.state.stopCalls >= 2);
			assert.equal(result.state, 'idle');
			assert.deepEqual(
				events.map((event) => event.state),
				['preparing', 'speaking'],
			);
			assert.deepEqual(voice.state.cleanupPaths, ['/tmp/radio-preview-1.mp3']);
			assert.equal(backend.state.playCalls, 0);
			assert.equal(backend.state.pauseCalls, 0);
			assert.equal(backend.state.setVolumeCalls, 0);
			assert.equal(backend.state.volume, 0.9);
			assert.equal(controller.getStatus().phase, 'idle');
			assert.equal(statuses.at(-1).phase, 'idle');
		} finally {
			controller.dispose();
		}
	});

	it('src/extension.ts awaits applyRadioConfigPatch before previewVoice and forwards radioVoicePreview events', () => {
		const source = readSource('src', 'extension.ts');
		assert.match(source, /\| \{ type: 'previewRadioVoice'; patch\?: RadioConfigPatch \}/);
		assert.match(source, /\| \{ type: 'stopRadioVoicePreview' \}/);

		const previewCase = sliceBetween(source, "case 'previewRadioVoice':", "case 'stopRadioVoicePreview':");
		assert.match(
			previewCase,
			/if \(message\.patch && Object\.keys\(message\.patch\)\.length > 0\) \{\s*await applyRadioConfigPatch\(message\.patch\);\s*\}/,
			'previewRadioVoice must await applyRadioConfigPatch(message.patch) when a patch is present',
		);
		const savePatchAt = previewCase.indexOf('await applyRadioConfigPatch(message.patch);');
		const previewAt = previewCase.indexOf('?.previewVoice({');
		assert.ok(savePatchAt >= 0, 'previewRadioVoice must save message.patch');
		assert.ok(previewAt > savePatchAt, 'previewVoice must run only after message.patch is saved');
		assert.match(
			previewCase,
			/void panel\?\.webview\.postMessage\(\{ type: 'radioVoicePreview', \.\.\.event \}\);/,
			'previewVoice progress events must be forwarded to the webview',
		);
		assert.match(
			previewCase,
			/void panel\?\.webview\.postMessage\(\{ type: 'radioVoicePreview', state: 'idle' \}\);/,
			'previewRadioVoice failure must reset the webview preview state',
		);
		assert.match(previewCase, /report\(e\);/);

		const stopCase = sliceBetween(source, "case 'stopRadioVoicePreview':", "case 'toggle':");
		assert.match(stopCase, /await radioController\?\.cancelCurrent\(false\);/);
		assert.match(stopCase, /void panel\?\.webview\.postMessage\(\{ type: 'radioVoicePreview', state: 'idle' \}\);/);
	});

	it('media/view/main.js parses and wires instant voice preview button, badge, and message protocol', () => {
		const mainJsPath = path.join(ROOT, 'media', 'view', 'main.js');
		const check = spawnSync(process.execPath, ['--check', mainJsPath], { encoding: 'utf8' });
		assert.equal(check.status, 0, check.stderr || check.stdout);

		const source = readSource('media', 'view', 'main.js');
		assert.match(source, /let radioVoicePreview = \{ state: 'idle', engineLabel: '', fallbackUsed: false \};/);
		assert.match(source, /previewBtn\.id = 'radio-voice-preview-btn';/);
		assert.match(source, /previewBadge\.id = 'radio-voice-preview-badge';/);
		assert.match(source, /previewBar\.className = 'radio-voice-preview-bar';/);

		const messageBlock = sliceBetween(
			source,
			"if (message.type === 'radioVoicePreview') {",
			"if (message.type === 'viewState') {",
		);
		assert.match(messageBlock, /state: message\.state \|\| 'idle'/);
		assert.match(messageBlock, /engineLabel: message\.engineLabel \|\| ''/);
		assert.match(messageBlock, /fallbackUsed: !!message\.fallbackUsed/);
		assert.match(messageBlock, /syncVoicePreviewUi\(\);/);
		assert.match(
			messageBlock,
			/prevState !== 'speaking' &&\s*radioVoicePreview\.state === 'speaking' &&\s*radioVoicePreview\.fallbackUsed/,
		);
		assert.match(
			messageBlock,
			/showToast\(`当前引擎不可用，已降级为 \$\{radioVoicePreview\.engineLabel \|\| '系统语音'\} 试听`\);/,
		);

		const syncBlock = sliceBetween(source, 'function syncVoicePreviewUi()', 'function renderSettings()');
		assert.match(syncBlock, /const btn = document\.getElementById\('radio-voice-preview-btn'\);/);
		assert.match(syncBlock, /const badge = document\.getElementById\('radio-voice-preview-badge'\);/);
		assert.match(syncBlock, /btn\.classList\.toggle\('is-busy', state === 'preparing'\);/);
		assert.match(syncBlock, /btn\.classList\.toggle\('is-playing', state === 'speaking'\);/);
		assert.match(syncBlock, /btn\.setAttribute\('aria-pressed', state === 'speaking' \? 'true' : 'false'\);/);
		assert.match(
			syncBlock,
			/badge\.className =\s*'settings-pill radio-voice-preview-badge' \+\s*\(state === 'preparing' \? '' : warn \? ' is-warn' : ' is-ok'\);/,
		);

		const clickBlock = sliceBetween(
			source,
			"previewBtn.addEventListener('click', () => {",
			'ttsGroup.card.appendChild(previewBar);',
		);
		assert.match(
			clickBlock,
			/if \(radioVoicePreview\.state === 'preparing' \|\| radioVoicePreview\.state === 'speaking'\) \{/,
		);
		assert.match(clickBlock, /send\(\{ type: 'stopRadioVoicePreview' \}\);/);
		assert.match(
			clickBlock,
			/radioVoicePreview = \{ state: 'preparing', engineLabel: '', fallbackUsed: false \};/,
		);
		assert.match(
			clickBlock,
			/if \(radioDirty\) \{\s*const patch = collectDirtyTextPatch\(\);\s*radioDirty = false;\s*updateDirtyBar\(\);\s*applyLocalRadioPatch\(patch\);\s*send\(\{ type: 'previewRadioVoice', patch \}\);\s*\} else \{\s*send\(\{ type: 'previewRadioVoice' \}\);\s*\}/,
		);
	});

	it('media/view/style.css has balanced braces and defines instant voice preview selectors', () => {
		const css = readSource('media', 'view', 'style.css');
		let cleaned = '';
		let quote = null;
		for (let i = 0; i < css.length; i += 1) {
			const ch = css[i];
			if (quote) {
				if (ch === '\\') {
					i += 1;
				} else if (ch === quote) {
					quote = null;
				}
				continue;
			}
			if (ch === '/' && css[i + 1] === '*') {
				const end = css.indexOf('*/', i + 2);
				i = end === -1 ? css.length : end + 1;
				continue;
			}
			if (ch === '"' || ch === "'") {
				quote = ch;
				continue;
			}
			cleaned += ch;
		}

		let depth = 0;
		for (const ch of cleaned) {
			if (ch === '{') {
				depth += 1;
			} else if (ch === '}') {
				depth -= 1;
				assert.ok(depth >= 0, 'style.css has an unmatched closing brace');
			}
		}
		assert.equal(depth, 0, 'style.css braces must be balanced');

		for (const selector of [
			'.radio-voice-preview-bar',
			'.radio-voice-preview-actions',
			'.radio-voice-preview-btn',
			'.radio-voice-preview-btn.is-playing',
			'.radio-voice-preview-badge[hidden]',
		]) {
			const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			assert.match(css, new RegExp(`${escaped}\\s*\\{`), `missing CSS rule for ${selector}`);
		}
		for (const selector of ['.radio-voice-preview-btn', '.radio-voice-preview-badge.is-warn']) {
			const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			assert.match(
				css,
				new RegExp(`body\\.vscode-light\\s+${escaped}\\s*[,{]`),
				`missing light-theme CSS rule for ${selector}`,
			);
		}
	});
});

describe('Run 13 provider-aware probe service', () => {
	function makeProbeFetch(handler) {
		const calls = [];
		const fetchImpl = async (input, init = {}) => {
			const record = {
				url: typeof input === 'string' ? input : String(input),
				method: String(init.method || 'GET').toUpperCase(),
				headers: headersToObject(init.headers),
			};
			calls.push(record);
			const response = await handler(record, calls.length - 1);
			if (!response) {
				throw new Error(`Unhandled probe fetch for ${record.method} ${record.url}`);
			}
			return response;
		};
		return { calls, fetchImpl };
	}

	it('normalizes models and voice-list URLs from base URLs, action URLs, and trailing slashes', () => {
		assert.equal(normalizeModelsUrl('https://api.example.com/v1'), 'https://api.example.com/v1/models');
		assert.equal(normalizeModelsUrl('https://api.example.com/v1/'), 'https://api.example.com/v1/models');
		assert.equal(normalizeModelsUrl('https://api.example.com/v1/audio/speech'), 'https://api.example.com/v1/models');
		assert.equal(normalizeModelsUrl('https://api.example.com/v1/chat/completions'), 'https://api.example.com/v1/models');
		assert.equal(normalizeModelsUrl('https://api.example.com/v1/models'), 'https://api.example.com/v1/models');
		assert.equal(normalizeModelsUrl('  '), '');
		assert.equal(normalizeModelsUrl(''), '');

		assert.deepEqual(normalizeVoiceListUrls('https://api.example.com/v1/'), [
			'https://api.example.com/v1/audio/voices',
			'https://api.example.com/v1/audio/voice/list',
		]);
		assert.deepEqual(normalizeVoiceListUrls('https://api.example.com/v1/audio/speech'), [
			'https://api.example.com/v1/audio/voices',
			'https://api.example.com/v1/audio/voice/list',
		]);
		assert.deepEqual(normalizeVoiceListUrls('https://api.example.com/v1/chat/completions'), [
			'https://api.example.com/v1/audio/voices',
			'https://api.example.com/v1/audio/voice/list',
		]);
		assert.deepEqual(normalizeVoiceListUrls('https://api.example.com/v1/models'), [
			'https://api.example.com/v1/audio/voices',
			'https://api.example.com/v1/audio/voice/list',
		]);
		assert.deepEqual(normalizeVoiceListUrls('   '), []);
	});

	it('detects OpenAI-compatible vendors and returns the matching fallback voice presets', () => {
		assert.equal(detectOpenAiVendor('https://api.qianwenaiapi.com/v1'), 'qwen');
		assert.equal(detectOpenAiVendor('https://dashscope.aliyuncs.com/compatible-mode/v1'), 'qwen');
		assert.equal(detectOpenAiVendor('https://foo.aliyuncs.com/v1'), 'qwen');
		assert.equal(detectOpenAiVendor('https://api.siliconflow.cn/v1'), 'siliconflow');
		assert.equal(detectOpenAiVendor('https://api.example.com/v1', 'qwen-tts-latest'), 'qwen');
		assert.equal(detectOpenAiVendor('https://api.example.com/v1', 'cosyvoice-2'), 'qwen');
		assert.equal(
			detectOpenAiVendor('https://api.example.com/v1', 'tts-1', [{ value: 'qwen-tts', label: 'qwen-tts' }]),
			'qwen',
		);
		assert.equal(detectOpenAiVendor('https://api.example.com/v1', 'tts-1'), 'openai');

		const qwen = vendorFallbackVoices('qwen');
		assert.equal(qwen.vendorHint, '千问 / Qwen TTS');
		assert.ok(qwen.voices.some((voice) => voice.value === 'Cherry'));
		assert.ok(qwen.voices.some((voice) => voice.value === 'Serena'));
		assert.ok(qwen.voices.some((voice) => voice.value === 'longmiao'));
		assert.ok(qwen.voices.every((voice) => voice.group === '千问 / Qwen 推荐音色'));

		const siliconflow = vendorFallbackVoices('siliconflow');
		assert.equal(siliconflow.vendorHint, 'SiliconFlow');
		assert.ok(siliconflow.voices.some((voice) => voice.value === 'FunAudioLLM/CosyVoice2-0.5B:alex'));
		assert.ok(siliconflow.voices.every((voice) => voice.group === 'SiliconFlow CosyVoice2 推荐音色'));

		const openai = vendorFallbackVoices('openai');
		assert.equal(openai.vendorHint, 'OpenAI');
		assert.ok(openai.voices.some((voice) => voice.value === 'alloy'));
		assert.ok(openai.voices.some((voice) => voice.value === 'nova'));
		assert.ok(openai.voices.every((voice) => voice.group === 'OpenAI 标准音色'));
	});

	it('probes OpenAI-compatible TTS models and live voices from /audio/voices', async () => {
		const { calls, fetchImpl } = makeProbeFetch(({ url }) => {
			if (url === 'https://api.example.com/v1/models') {
				return jsonResponse(200, {
					data: [{ id: 'qwen-tts' }, { id: 'qwen-tts-plus' }, { id: 'whisper-1' }, { id: 'gpt-4o' }],
				});
			}
			if (url === 'https://api.example.com/v1/audio/voices') {
				return jsonResponse(200, {
					voices: [
						{ id: 'Cherry', label: 'Cherry · 阳光亲切女声' },
						{ voice: 'Ethan' },
						'Cherry',
					],
				});
			}
			return errorResponse(404);
		});
		const result = await probeRadioService(
			{
				target: 'tts',
				provider: 'openai',
				baseUrl: 'https://api.example.com/v1/audio/speech',
				apiKey: 'sk-probe',
				model: 'tts-1',
			},
			makeRadioConfig(),
			{ fetchImpl },
		);
		assert.equal(result.ok, true);
		assert.equal(result.target, 'tts');
		assert.equal(result.provider, 'openai');
		assert.equal(result.modelsSource, 'api');
		assert.equal(result.voicesSource, 'api');
		assert.equal(result.vendorHint, '千问 / Qwen TTS');
		assert.deepEqual(
			result.models.map((model) => model.value),
			['qwen-tts', 'qwen-tts-plus', 'whisper-1', 'gpt-4o'],
		);
		assert.deepEqual(
			result.recommendedModels.map((model) => model.value),
			['qwen-tts', 'qwen-tts-plus'],
		);
		assert.equal(result.recommendedModels[0].group, '推荐语音模型');
		assert.equal(result.models[0].group, '全部模型');
		assert.deepEqual(result.voices, [
			{ value: 'Cherry', label: 'Cherry · 阳光亲切女声', group: '服务端已探测音色' },
			{ value: 'Ethan', label: 'Ethan', group: '服务端已探测音色' },
		]);
		assert.match(result.summary, /已探测到 4 个模型（2 个语音模型）· 2 个服务端音色/);
		assert.deepEqual(
			calls.map((call) => call.url),
			['https://api.example.com/v1/models', 'https://api.example.com/v1/audio/voices'],
		);
		assert.equal(headerOf(calls[0], 'authorization'), 'Bearer sk-probe');
	});

	it('falls back to /audio/voice/list when /audio/voices is unavailable and reuses llmApiKey', async () => {
		const { calls, fetchImpl } = makeProbeFetch(({ url }) => {
			if (url === 'https://api.example.com/v1/models') {
				return jsonResponse(200, { data: [{ id: 'tts-1' }] });
			}
			if (url === 'https://api.example.com/v1/audio/voices') {
				return errorResponse(404);
			}
			if (url === 'https://api.example.com/v1/audio/voice/list') {
				return jsonResponse(200, { data: [{ voice_id: 'alloy', name: 'Alloy' }] });
			}
			return errorResponse(404);
		});
		const result = await probeRadioService(
			{ target: 'tts', provider: 'openai', baseUrl: 'https://api.example.com/v1' },
			makeRadioConfig({ llmApiKey: 'sk-llm-probe-fallback' }),
			{ fetchImpl },
		);
		assert.equal(result.ok, true);
		assert.equal(result.vendorHint, 'OpenAI');
		assert.equal(result.modelsSource, 'api');
		assert.equal(result.voicesSource, 'api');
		assert.deepEqual(result.recommendedModels.map((model) => model.value), ['tts-1']);
		assert.deepEqual(result.voices, [
			{ value: 'alloy', label: 'Alloy', group: '服务端已探测音色' },
		]);
		assert.deepEqual(
			calls.map((call) => call.url),
			[
				'https://api.example.com/v1/models',
				'https://api.example.com/v1/audio/voices',
				'https://api.example.com/v1/audio/voice/list',
			],
		);
		assert.equal(headerOf(calls[0], 'authorization'), 'Bearer sk-llm-probe-fallback');
		assert.match(result.summary, /已探测到 1 个模型（1 个语音模型）· 1 个服务端音色/);
	});

	it('falls back to Qwen preset voices when the voice-list endpoints return 404', async () => {
		const { calls, fetchImpl } = makeProbeFetch(({ url }) => {
			if (url === 'https://dashscope.aliyuncs.com/compatible-mode/v1/models') {
				return jsonResponse(200, { data: [{ id: 'qwen-tts' }] });
			}
			return errorResponse(404);
		});
		const result = await probeRadioService(
			{
				target: 'tts',
				provider: 'openai',
				baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
			},
			makeRadioConfig(),
			{ fetchImpl },
		);
		assert.equal(result.ok, true);
		assert.equal(result.modelsSource, 'api');
		assert.equal(result.voicesSource, 'vendor-preset');
		assert.equal(result.vendorHint, '千问 / Qwen TTS');
		assert.ok(result.voices.some((voice) => voice.value === 'Cherry'));
		assert.ok(result.voices.every((voice) => voice.group === '千问 / Qwen 推荐音色'));
		assert.match(result.summary, /接口未提供音色列表，已按 千问 \/ Qwen TTS 加载推荐音色/);
		assert.deepEqual(
			calls.map((call) => call.url),
			[
				'https://dashscope.aliyuncs.com/compatible-mode/v1/models',
				'https://dashscope.aliyuncs.com/compatible-mode/v1/audio/voices',
				'https://dashscope.aliyuncs.com/compatible-mode/v1/audio/voice/list',
			],
		);
	});

	it('reports auth errors from OpenAI-compatible TTS probing with the API error detail', async () => {
		const { fetchImpl } = makeProbeFetch(() =>
			jsonResponse(401, { error: { message: 'Invalid API key' } }),
		);
		const result = await probeRadioService(
			{
				target: 'tts',
				provider: 'openai',
				baseUrl: 'https://api.openai.com/v1',
				apiKey: 'sk-invalid',
			},
			makeRadioConfig(),
			{ fetchImpl },
		);
		assert.equal(result.ok, false);
		assert.equal(result.modelsSource, 'none');
		assert.equal(result.voicesSource, 'vendor-preset');
		assert.equal(result.vendorHint, 'OpenAI');
		assert.equal(result.error, '鉴权失败 (HTTP 401)：Invalid API key');
		assert.equal(result.summary, '探测失败：鉴权失败 (HTTP 401)：Invalid API key');
		assert.ok(result.voices.some((voice) => voice.value === 'alloy'));
	});

	it('requires a base URL before probing OpenAI-compatible TTS', async () => {
		let fetchCalls = 0;
		const result = await probeRadioService(
			{ target: 'tts', provider: 'openai' },
			makeRadioConfig({ ttsBaseUrl: '', llmApiKey: 'sk-llm' }),
			{
				fetchImpl: async () => {
					fetchCalls += 1;
					return errorResponse(500);
				},
			},
		);
		assert.equal(fetchCalls, 0);
		assert.equal(result.ok, false);
		assert.equal(result.error, '缺少 Base URL');
		assert.equal(result.summary, '请先填写 Base URL');
		assert.deepEqual(result.models, []);
		assert.deepEqual(result.voices, []);
		assert.equal(result.modelsSource, 'none');
		assert.equal(result.voicesSource, 'none');
	});

	it('probes Edge online voices, prioritizes Chinese locales, and deduplicates voices', async () => {
		const { calls, fetchImpl } = makeProbeFetch(({ url }) => {
			assert.match(url, /^https:\/\/speech\.platform\.bing\.com\/consumer\/speech\/synthesize\/readaloud\/voices\/list\?trustedclienttoken=/);
			return jsonResponse(200, [
				{
					ShortName: 'en-US-EmmaMultilingualNeural',
					Locale: 'en-US',
					Gender: 'Female',
					FriendlyName: 'Microsoft EmmaMultilingual Online (Natural) - English (United States)',
				},
				{ ShortName: 'ja-JP-NanamiNeural', Locale: 'ja-JP', Gender: 'Female' },
				{ ShortName: 'zh-TW-HsiaoChenNeural', Locale: 'zh-TW', Gender: 'Female' },
				{ ShortName: 'zh-CN-XiaoxiaoNeural', Locale: 'zh-CN', Gender: 'Female' },
				{ ShortName: 'zh-CN-XiaoxiaoNeural', Locale: 'zh-CN', Gender: 'Female' },
				{ ShortName: 'zh-CN-YunxiNeural', Locale: 'zh-CN', Gender: 'Male' },
			]);
		});
		const result = await probeRadioService({ target: 'tts', provider: 'edge' }, makeRadioConfig(), {
			fetchImpl,
		});
		assert.equal(calls.length, 1);
		assert.equal(result.ok, true);
		assert.equal(result.provider, 'edge');
		assert.equal(result.voicesSource, 'api');
		assert.equal(result.modelsSource, 'none');
		assert.equal(result.voices.length, 5);
		assert.deepEqual(
			result.voices.map((voice) => voice.value),
			[
				'zh-CN-XiaoxiaoNeural',
				'zh-CN-YunxiNeural',
				'zh-TW-HsiaoChenNeural',
				'en-US-EmmaMultilingualNeural',
				'ja-JP-NanamiNeural',
			],
		);
		assert.equal(result.voices[0].label, '晓晓 · 女声 (zh-CN)');
		assert.equal(result.voices[0].group, '中文（普通话）');
		assert.equal(result.voices[1].label, '云希 · 男声 (zh-CN)');
		assert.equal(result.voices[2].group, '中文（台湾/粤语）');
		assert.equal(result.voices[3].group, '英文 / 多语种');
		assert.equal(result.voices[3].label, 'EmmaMultilingual · 女声 (en-US)');
		assert.equal(result.voices[4].group, '其他语种');
		assert.equal(result.summary, '已获取 5 个 Edge 在线音色');
	});

	it('probes Azure voices with subscription-key headers and preserves StyleList', async () => {
		const { calls, fetchImpl } = makeProbeFetch(({ url }) => {
			assert.equal(url, 'https://japaneast.tts.speech.microsoft.com/cognitiveservices/voices/list');
			return jsonResponse(200, [
				{
					ShortName: 'en-US-JennyNeural',
					Locale: 'en-US',
					Gender: 'Female',
					LocalName: 'Jenny',
					StyleList: ['chat'],
				},
				{
					ShortName: 'zh-CN-XiaoxiaoNeural',
					Locale: 'zh-CN',
					Gender: 'Female',
					LocalName: 'Xiaoxiao',
					StyleList: ['chat', 'cheerful', 'sad'],
				},
				{
					ShortName: 'zh-CN-YunxiNeural',
					Locale: 'zh-CN',
					Gender: 'Male',
					LocalName: 'Yunxi',
					StyleList: ['cheerful'],
				},
				{
					ShortName: 'zh-CN-XiaoxiaoNeural',
					Locale: 'zh-CN',
					Gender: 'Female',
					LocalName: 'Xiaoxiao',
				},
			]);
		});
		const result = await probeRadioService(
			{ target: 'tts', provider: 'azure', apiKey: 'az-key', region: 'japaneast' },
			makeRadioConfig(),
			{ fetchImpl },
		);
		assert.equal(calls.length, 1);
		assert.equal(headerOf(calls[0], 'ocp-apim-subscription-key'), 'az-key');
		assert.equal(result.ok, true);
		assert.equal(result.provider, 'azure');
		assert.equal(result.voicesSource, 'api');
		assert.deepEqual(
			result.voices.map((voice) => voice.value),
			['zh-CN-XiaoxiaoNeural', 'zh-CN-YunxiNeural', 'en-US-JennyNeural'],
		);
		assert.deepEqual(result.voices[0].styles, ['chat', 'cheerful', 'sad']);
		assert.deepEqual(result.voices[1].styles, ['cheerful']);
		assert.deepEqual(result.voices[2].styles, ['chat']);
		assert.equal(result.voices[0].label, '晓晓 · 女声 (zh-CN)');
		assert.equal(result.voices[0].group, '中文（普通话）');
		assert.equal(result.summary, '已获取 3 个 Azure (japaneast) 音色');
	});

	it('requires an Azure subscription key before probing voices', async () => {
		let fetchCalls = 0;
		const result = await probeRadioService(
			{ target: 'tts', provider: 'azure' },
			makeRadioConfig({ ttsApiKey: '', llmApiKey: 'sk-llm-must-not-leak' }),
			{
				fetchImpl: async () => {
					fetchCalls += 1;
					return errorResponse(500);
				},
			},
		);
		assert.equal(fetchCalls, 0);
		assert.equal(result.ok, false);
		assert.equal(result.error, '缺少 Azure Subscription Key');
		assert.equal(result.summary, '请先填写 Azure Subscription Key');
	});

	it('probes Google voices with an API key query parameter and prioritizes Chinese locales', async () => {
		const { calls, fetchImpl } = makeProbeFetch(({ url }) => {
			assert.equal(url, 'https://texttospeech.googleapis.com/v1/voices?key=AIza-test-key');
			return jsonResponse(200, {
				voices: [
					{ name: 'en-US-Neural2-F', languageCodes: ['en-US'], ssmlGender: 'FEMALE' },
					{ name: 'cmn-TW-Wavenet-A', languageCodes: ['cmn-TW'], ssmlGender: 'FEMALE' },
					{ name: 'cmn-CN-Wavenet-A', languageCodes: ['cmn-CN'], ssmlGender: 'FEMALE' },
					{ name: 'yue-HK-Standard-A', languageCodes: ['yue-HK'], ssmlGender: 'FEMALE' },
				],
			});
		});
		const result = await probeRadioService(
			{ target: 'tts', provider: 'google', apiKey: 'AIza-test-key' },
			makeRadioConfig(),
			{ fetchImpl },
		);
		assert.equal(calls.length, 1);
		assert.equal(headerOf(calls[0], 'authorization'), undefined);
		assert.equal(result.ok, true);
		assert.equal(result.provider, 'google');
		assert.equal(result.voicesSource, 'api');
		assert.deepEqual(
			result.voices.map((voice) => voice.value),
			['cmn-CN-Wavenet-A', 'cmn-TW-Wavenet-A', 'yue-HK-Standard-A', 'en-US-Neural2-F'],
		);
		assert.equal(result.voices[0].label, 'cmn-CN-Wavenet-A · 女声 (cmn-CN)');
		assert.equal(result.voices[0].group, '中文（普通话）');
		assert.equal(result.voices[1].group, '中文（台湾/粤语）');
		assert.equal(result.voices[2].group, '中文（台湾/粤语）');
		assert.equal(result.voices[3].group, '英文 / 多语种');
		assert.equal(result.summary, '已获取 4 个 Google Cloud 音色');
	});

	it('uses a Bearer token for Google OAuth ya29 credentials instead of a key query parameter', async () => {
		const { calls, fetchImpl } = makeProbeFetch(({ url }) => {
			assert.equal(url, 'https://texttospeech.googleapis.com/v1/voices');
			return jsonResponse(200, {
				voices: [{ name: 'cmn-CN-Wavenet-A', languageCodes: ['cmn-CN'], ssmlGender: 'FEMALE' }],
			});
		});
		const result = await probeRadioService(
			{ target: 'tts', provider: 'google', apiKey: 'ya29.token-value' },
			makeRadioConfig(),
			{ fetchImpl },
		);
		assert.equal(calls.length, 1);
		assert.equal(headerOf(calls[0], 'authorization'), 'Bearer ya29.token-value');
		assert.equal(result.ok, true);
		assert.equal(result.voicesSource, 'api');
		assert.equal(result.voices.length, 1);
	});

	it('requires a Google Cloud API key before probing voices', async () => {
		let fetchCalls = 0;
		const result = await probeRadioService(
			{ target: 'tts', provider: 'google' },
			makeRadioConfig({ ttsApiKey: '' }),
			{
				fetchImpl: async () => {
					fetchCalls += 1;
					return errorResponse(500);
				},
			},
		);
		assert.equal(fetchCalls, 0);
		assert.equal(result.ok, false);
		assert.equal(result.error, '缺少 Google Cloud API Key');
		assert.equal(result.summary, '请先填写 Google Cloud API Key');
	});

	it('returns builtin system voices without any network request', async () => {
		let fetchCalls = 0;
		const result = await probeRadioService(
			{ target: 'tts', provider: 'system' },
			makeRadioConfig(),
			{
				fetchImpl: async () => {
					fetchCalls += 1;
					return errorResponse(500);
				},
			},
		);
		assert.equal(fetchCalls, 0);
		assert.equal(result.ok, true);
		assert.equal(result.provider, 'system');
		assert.equal(result.modelsSource, 'none');
		assert.equal(result.voicesSource, 'builtin');
		assert.deepEqual(result.models, []);
		assert.equal(result.voices.length, 6);
		assert.ok(result.voices.some((voice) => voice.value === 'Microsoft Yaoyao'));
		assert.ok(result.voices.some((voice) => voice.value === 'Tingting'));
		assert.ok(result.voices.every((voice) => voice.group === '系统内置推荐音色'));
		assert.equal(result.summary, '系统本地语音无需网络探测，已加载内置推荐音色');
	});

	it('probes LLM /models and separates chat models from non-chat models', async () => {
		const { calls, fetchImpl } = makeProbeFetch(({ url }) => {
			assert.equal(url, 'https://api.deepseek.com/v1/models');
			return jsonResponse(200, {
				data: [
					{ id: 'deepseek-chat' },
					{ id: 'deepseek-reasoner' },
					{ id: 'text-embedding-3-small' },
					{ id: 'whisper-1' },
					{ id: 'dall-e-3' },
					{ id: 'qwen-tts' },
					{ id: 'gpt-4o-mini' },
				],
			});
		});
		const result = await probeRadioService(
			{
				target: 'llm',
				baseUrl: 'https://api.deepseek.com/v1/chat/completions',
				apiKey: 'sk-llm',
			},
			makeRadioConfig(),
			{ fetchImpl },
		);
		assert.equal(calls.length, 1);
		assert.equal(headerOf(calls[0], 'authorization'), 'Bearer sk-llm');
		assert.equal(result.ok, true);
		assert.equal(result.target, 'llm');
		assert.equal(result.modelsSource, 'api');
		assert.equal(result.voicesSource, 'none');
		assert.equal(result.models.length, 7);
		assert.deepEqual(
			result.recommendedModels.map((model) => model.value),
			['deepseek-chat', 'deepseek-reasoner', 'gpt-4o-mini'],
		);
		assert.deepEqual(
			result.models.map((model) => model.value),
			[
				'deepseek-chat',
				'deepseek-reasoner',
				'text-embedding-3-small',
				'whisper-1',
				'dall-e-3',
				'qwen-tts',
				'gpt-4o-mini',
			],
		);
		assert.equal(result.recommendedModels[0].group, '推荐对话模型');
		assert.equal(result.models[0].group, '推荐对话模型');
		assert.equal(result.models[2].group, '全部模型');
		assert.equal(result.summary, '已探测到 7 个模型（推荐 3 个对话模型）');
	});

	it('reports LLM probe HTTP errors and missing base URLs', async () => {
		const { fetchImpl } = makeProbeFetch(() =>
			jsonResponse(500, { error: { message: 'upstream down' } }),
		);
		const httpError = await probeRadioService(
			{ target: 'llm', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-llm' },
			makeRadioConfig(),
			{ fetchImpl },
		);
		assert.equal(httpError.ok, false);
		assert.equal(httpError.modelsSource, 'none');
		assert.equal(httpError.error, 'HTTP 500: upstream down');
		assert.equal(httpError.summary, '探测失败：HTTP 500: upstream down');

		let missingCalls = 0;
		const missing = await probeRadioService(
			{ target: 'llm' },
			makeRadioConfig({ llmBaseUrl: '' }),
			{
				fetchImpl: async () => {
					missingCalls += 1;
					return errorResponse(500);
				},
			},
		);
		assert.equal(missingCalls, 0);
		assert.equal(missing.ok, false);
		assert.equal(missing.error, '缺少 Base URL');
		assert.equal(missing.summary, '请先填写大模型 Base URL');

		const network = await probeRadioService(
			{ target: 'llm', baseUrl: 'https://api.deepseek.com/v1' },
			makeRadioConfig(),
			{
				fetchImpl: async () => {
					throw new Error('connect ECONNREFUSED');
				},
			},
		);
		assert.equal(network.ok, false);
		assert.equal(network.error, 'connect ECONNREFUSED');
		assert.equal(network.summary, '探测失败：connect ECONNREFUSED');
	});
});

describe('Run 13 probe UI, settings layout, and extension wiring', () => {
	function readSource(...parts) {
		return fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
	}

	function sliceBetween(source, startMarker, endMarker, fromIndex = 0) {
		const start = source.indexOf(startMarker, fromIndex);
		assert.notEqual(start, -1, `missing marker: ${startMarker}`);
		const end = source.indexOf(endMarker, start + startMarker.length);
		assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
		return source.slice(start, end);
	}

	it('src/extension.ts handles probeRadioService messages and posts radioProbeResult', () => {
		const source = readSource('src', 'extension.ts');
		assert.match(source, /import \{ probeRadioService, type RadioProbeRequest \} from '\.\/radio\/probe';/);
		assert.match(source, /\| \{ type: 'probeRadioService'; request: RadioProbeRequest \}/);

		const probeCase = sliceBetween(source, "case 'probeRadioService':", "case 'stopRadioVoicePreview':");
		assert.match(probeCase, /void probeRadioService\(message\.request, readRadioConfig\(\)\)/);
		assert.match(
			probeCase,
			/void panel\?\.webview\.postMessage\(\{ type: 'radioProbeResult', result \}\);/,
		);
		assert.match(probeCase, /\.catch\(\(error\) => \{/);
		assert.match(probeCase, /const msg = error instanceof Error \? error\.message : String\(error\);/);
		assert.match(
			probeCase,
			/type: 'radioProbeResult',\s*result: \{\s*target: message\.request\?\.target === 'llm' \? 'llm' : 'tts',/,
		);
		assert.match(probeCase, /summary: `探测失败：\$\{msg\}`/);
		assert.match(probeCase, /error: msg,/);
	});

	it('media/view/main.js wires unified comboboxes, probe buttons, and radioProbeResult handling', () => {
		const mainJsPath = path.join(ROOT, 'media', 'view', 'main.js');
		const check = spawnSync(process.execPath, ['--check', mainJsPath], { encoding: 'utf8' });
		assert.equal(check.status, 0, check.stderr || check.stdout);

		const source = readSource('media', 'view', 'main.js');
		assert.match(source, /const makeComboInput = \(id, placeholder, value, opts = \{\}\) => \{/);
		assert.match(source, /const input = makeRadioInput\(id, placeholder, value\);/);
		assert.match(source, /const ttsVoiceCombo = makeComboInput\(\s*'radio-cfg-tts-voice',\s*'留空自动'/);
		assert.match(source, /const ttsModelCombo = makeComboInput\(\s*'radio-cfg-tts-model',\s*'tts-1'/);
		assert.match(source, /const llmModelCombo = makeComboInput\(\s*'radio-cfg-llm-model',\s*'deepseek-chat'/);
		assert.match(source, /makeField\('音色 \(Voice ID\)', ttsVoiceCombo\.wrap\)/);
		assert.match(source, /ttsProbeBtn\.id = 'radio-tts-probe-btn';/);
		assert.match(source, /llmProbeBtn\.id = 'radio-llm-probe-btn';/);
		assert.match(source, /ttsProbeBtn\.className = 'radio-probe-btn';/);
		assert.match(source, /llmProbeBtn\.className = 'radio-probe-btn';/);

		const messageBlock = sliceBetween(
			source,
			"if (message.type === 'radioProbeResult') {",
			"if (message.type === 'viewState') {",
		);
		assert.match(messageBlock, /const result = message\.result \|\| \{\};/);
		assert.match(messageBlock, /const target = result\.target === 'llm' \? 'llm' : 'tts';/);
		assert.match(
			messageBlock,
			/radioProbeState\.tts = \{\s*busy: false,\s*provider: result\.provider \|\| radioProbeState\.tts\.provider,\s*baseUrl: radioProbeState\.tts\.baseUrl,\s*result,\s*\};/,
		);
		assert.match(
			messageBlock,
			/radioProbeState\.llm = \{\s*busy: false,\s*baseUrl: radioProbeState\.llm\.baseUrl,\s*result,\s*\};/,
		);
		assert.match(messageBlock, /radioLiveUi\.applyProbeResult\(target, result, true\)/);
		assert.match(messageBlock, /syncRadioProbeUi\(\);/);
		assert.match(messageBlock, /showToast\(result\.summary\)/);
		assert.match(messageBlock, /showToast\(result\.error\)/);

		const ttsProbeBlock = sliceBetween(
			source,
			"ttsProbeBtn.addEventListener('click'",
			"previewBtn.addEventListener('click'",
		);
		assert.match(
			ttsProbeBlock,
			/radioProbeState\.tts = \{\s*busy: true,\s*provider,\s*baseUrl,\s*result: radioProbeState\.tts\.result,\s*\};/,
		);
		assert.match(
			ttsProbeBlock,
			/send\(\{\s*type: 'probeRadioService',\s*request: \{\s*target: 'tts',\s*providerId: selectedTtsProviderId \|\| undefined,\s*provider,\s*baseUrl,\s*apiKey: ttsKeyInput\.value\.trim\(\),\s*region: ttsRegionInput\.value\.trim\(\),\s*model: ttsModelInput\.value\.trim\(\),\s*\},\s*\}\);/,
		);

		const llmProbeBlock = sliceBetween(
			source,
			"llmProbeBtn.addEventListener('click'",
			"const llmGrid = document.createElement('div');",
		);
		assert.match(
			llmProbeBlock,
			/radioProbeState\.llm = \{\s*busy: true,\s*baseUrl,\s*result: radioProbeState\.llm\.result,\s*\};/,
		);
		assert.match(
			llmProbeBlock,
			/send\(\{\s*type: 'probeRadioService',\s*request: \{\s*target: 'llm',\s*providerId: selectedLlmProviderId \|\| undefined,\s*provider: 'openai',\s*baseUrl,\s*apiKey: llmKeyInput\.value\.trim\(\),\s*model: llmModelInput\.value\.trim\(\),\s*\},\s*\}\);/,
		);

		const ttsTabSrc = sliceBetween(source, 'const renderTtsTab = (host) => {', 'const renderAdvancedTab = (host) => {');
		assert.match(ttsTabSrc, /ttsModelCombo\.setOptions\(models\);/);
		assert.match(ttsTabSrc, /ttsVoiceCombo\.setOptions\(voices\);/);
		assert.match(ttsTabSrc, /applyStyleHints\(selected\.styles\);/);
		const llmTabSrc = sliceBetween(source, 'const renderLlmTab = (host) => {', 'const renderTtsTab = (host) => {');
		assert.match(llmTabSrc, /llmModelCombo\.setOptions\(list\);/);
	});

	it('media/view/main.js and media/view/style.css implement the 2-column form grid and inline field-head actions', () => {
		const source = readSource('media', 'view', 'main.js');
		const css = readSource('media', 'view', 'style.css');

		assert.match(source, /ttsGrid\.className = 'radio-form-grid';/);
		assert.match(source, /llmGrid\.className = 'radio-form-grid';/);
		assert.match(source, /const ttsKeyField = makeField\('API Key', ttsKeyInput, '', clearTtsBtn\);/);
		assert.match(source, /makeField\('API Key', llmKeyInput, '', clearLlmBtn\)/);
		assert.match(source, /clearTtsBtn\.classList\.add\('settings-inline-btn', 'radio-field-action'\);/);
		assert.match(source, /clearLlmBtn\.classList\.add\('settings-inline-btn', 'radio-field-action'\);/);

		const makeFieldBlock = sliceBetween(
			source,
			'const makeField = (labelText, control',
			'const bindDirtyInput',
		);
		assert.match(makeFieldBlock, /wrap\.className = 'radio-field' \+ \(extraClass \? ` \$\{extraClass\}` : ''\);/);
		assert.match(makeFieldBlock, /head\.className = 'radio-field-head';/);
		assert.match(makeFieldBlock, /if \(headerAction\) \{\s*head\.appendChild\(headerAction\);\s*\}/);

		const gridRule = sliceBetween(css, '.radio-form-grid {', '}');
		assert.match(gridRule, /display: grid;/);
		assert.match(gridRule, /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
		assert.match(gridRule, /gap: 14px 16px;/);
		assert.match(gridRule, /align-items: start;/);

		const fieldHeadRule = sliceBetween(css, '.radio-field-head {', '}');
		assert.match(fieldHeadRule, /display: flex;/);
		assert.match(fieldHeadRule, /align-items: center;/);
		assert.match(fieldHeadRule, /justify-content: space-between;/);

		const inlineRule = sliceBetween(css, '.radio-field-head .settings-inline-btn {', '}');
		assert.match(inlineRule, /align-self: center;/);
		assert.match(inlineRule, /flex: none;/);

		const fieldRule = sliceBetween(css, '.radio-field {', '}');
		assert.match(fieldRule, /min-width: 0;/);
		assert.match(css, /\.radio-field\.is-full\s*\{\s*grid-column: 1 \/ -1;\s*\}/);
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

describe('Run 14 DashScope native TTS provider', () => {
	function makeProbeFetch(handler) {
		const calls = [];
		const fetchImpl = async (input, init = {}) => {
			const record = {
				url: typeof input === 'string' ? input : String(input),
				method: String(init.method || 'GET').toUpperCase(),
				headers: headersToObject(init.headers),
			};
			calls.push(record);
			const response = await handler(record, calls.length - 1);
			if (!response) {
				throw new Error(`Unhandled probe fetch for ${record.method} ${record.url}`);
			}
			return response;
		};
		return { calls, fetchImpl };
	}

	function downloadResponse(status, bytes, contentType) {
		return {
			ok: status >= 200 && status < 300,
			status,
			headers: {
				get: (name) => (String(name).toLowerCase() === 'content-type' ? contentType ?? null : null),
			},
			arrayBuffer: async () => bytes,
			text: async () => bytes.toString('utf8'),
		};
	}

	function makeDashScopeEngine(cacheDir) {
		return new RadioVoiceEngine({
			windowsAudioScriptPath: path.join(cacheDir, 'missing-radio-audio.ps1'),
			cacheDir,
		});
	}

	it('normalizeDashScopeSpeechUrls preserves exact service URLs and routes models to primary/fallback endpoints', () => {
		const exactSpeech = 'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer';
		assert.deepEqual(normalizeDashScopeSpeechUrls(exactSpeech, 'qwen-audio-3.1-tts-flash'), [exactSpeech]);
		const exactMultimodal = 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';
		assert.deepEqual(normalizeDashScopeSpeechUrls(`${exactMultimodal}/`, 'qwen3-tts-flash'), [exactMultimodal]);

		const audioPrimary = [
			'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer',
			'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
		];
		const qwen3Primary = [
			'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
			'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer',
		];

		assert.deepEqual(
			normalizeDashScopeSpeechUrls('https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen-audio-3.1-tts-flash'),
			audioPrimary,
		);
		assert.deepEqual(
			normalizeDashScopeSpeechUrls('https://dashscope.aliyuncs.com/compatible-mode/v1/', 'qwen3-tts-flash'),
			qwen3Primary,
		);
		assert.deepEqual(normalizeDashScopeSpeechUrls('', 'qwen-audio-3.1-tts-flash'), audioPrimary);
		assert.deepEqual(normalizeDashScopeSpeechUrls('   ', 'qwen3-tts-flash'), qwen3Primary);
		assert.deepEqual(normalizeDashScopeSpeechUrls('https://dashscope.aliyuncs.com/api/v1', 'cosyvoice-v2'), audioPrimary);
	});

	it('resolveDashScopeVoice and resolveVoiceForProvider pick model defaults and reject foreign voice IDs', () => {
		assert.equal(resolveDashScopeVoice(undefined, undefined), 'longanhuan_v3.1');
		assert.equal(resolveDashScopeVoice('qwen-audio-3.1-tts-flash', ''), 'longanhuan_v3.1');
		assert.equal(resolveDashScopeVoice('qwen3-tts-flash', '   '), 'Cherry');
		assert.equal(resolveDashScopeVoice('cosyvoice-v2', undefined), 'longmiao');
		assert.equal(resolveDashScopeVoice('qwen-audio-3.1-tts-flash', 'zh-CN-XiaoxiaoNeural'), 'longanhuan_v3.1');
		assert.equal(resolveDashScopeVoice('qwen3-tts-flash', 'zh-CN-YunxiNeural'), 'Cherry');
		assert.equal(resolveDashScopeVoice('cosyvoice-v2', 'cmn-CN-Wavenet-A'), 'longmiao');
		assert.equal(
			resolveDashScopeVoice(
				'qwen-audio-3.1-tts-flash',
				'Microsoft Server Speech Text to Speech Voice (zh-CN, XiaoxiaoNeural)',
			),
			'longanhuan_v3.1',
		);
		assert.equal(resolveDashScopeVoice('qwen-audio-3.1-tts-flash', 'longxiaochun_v3.1'), 'longxiaochun_v3.1');
		assert.equal(resolveDashScopeVoice('qwen3-tts-flash', 'Cherry'), 'Cherry');
		assert.equal(resolveDashScopeVoice('qwen-audio-3.1-tts-flash', 'my-custom-voice-id'), 'my-custom-voice-id');

		assert.equal(resolveVoiceForProvider('dashscope', ''), 'longanhuan_v3.1');
		assert.equal(resolveVoiceForProvider('dashscope', 'zh-CN-XiaoxiaoNeural'), 'longanhuan_v3.1');
		assert.equal(resolveVoiceForProvider('dashscope', 'cmn-CN-Wavenet-A'), 'longanhuan_v3.1');
		assert.equal(resolveVoiceForProvider('dashscope', 'Cherry'), 'Cherry');
		assert.equal(resolveVoiceForProvider('dashscope', 'custom-private-voice'), 'custom-private-voice');
	});

	it('synthesizes DashScope speech from output.audio.url and downloads .wav audio with bearer auth', async () => {
		const cacheDir = makeTempDir('ai-radio-dashscope-url-');
		const audioBytes = Buffer.from('RIFF-dashscope-wav-payload');
		const { calls } = useFetch((record) => {
			if (record.method === 'POST') {
				return jsonResponse(200, {
					output: { audio: { url: 'https://cdn.example.com/dashscope/clip.wav' } },
				});
			}
			if (record.method === 'GET' && record.url === 'https://cdn.example.com/dashscope/clip.wav') {
				return downloadResponse(200, audioBytes, '');
			}
			return errorResponse(404);
		});
		const config = makeRadioConfig({
			ttsProvider: 'dashscope',
			ttsApiKey: 'sk-dash-key',
			llmApiKey: 'sk-llm-must-not-leak',
			ttsBaseUrl: '',
			ttsModel: 'qwen-audio-3.1-tts-flash',
			ttsVoice: '',
		});
		const engine = makeDashScopeEngine(cacheDir);
		try {
			const clip = await engine.synthesize('欢迎收听 DashScope 电台。', config, new AbortController().signal);
			assert.equal(calls.length, 2);
			assert.equal(calls[0].method, 'POST');
			assert.equal(calls[0].url, 'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer');
			assert.equal(headerOf(calls[0], 'authorization'), 'Bearer sk-dash-key');
			assert.equal(headerOf(calls[0], 'content-type'), 'application/json');
			assert.deepEqual(JSON.parse(calls[0].body), {
				model: 'qwen-audio-3.1-tts-flash',
				input: {
					text: '欢迎收听 DashScope 电台。',
					voice: 'longanhuan_v3.1',
					format: 'wav',
					sample_rate: 24000,
				},
			});
			assert.equal(calls[1].method, 'GET');
			assert.equal(calls[1].url, 'https://cdn.example.com/dashscope/clip.wav');
			assert.equal(clip.engineLabel, 'DashScope · qwen-audio-3.1-tts-flash/longanhuan_v3.1');
			assert.ok(clip.engineLabel.startsWith('DashScope'));
			assert.equal(clip.temporary, true);
			assert.ok(clip.path && clip.path.endsWith('.wav'));
			assert.deepEqual(fs.readFileSync(clip.path), audioBytes);
		} finally {
			engine.dispose();
		}
	});

	it('detects DashScope downloaded .mp3 from Content-Type and .wav from RIFF bytes', async () => {
		const cacheDir = makeTempDir('ai-radio-dashscope-ext-');
		const mp3Bytes = Buffer.from('ID3-dashscope-mp3-payload');
		const mp3Config = makeRadioConfig({
			ttsProvider: 'dashscope',
			ttsApiKey: 'sk-dash-ext',
			ttsBaseUrl: '',
			ttsModel: 'qwen-audio-3.1-tts-flash',
			ttsVoice: 'Cherry',
		});

		useFetch((record) => {
			if (record.method === 'POST') {
				return jsonResponse(200, { output: { audio: { url: 'https://cdn.example.com/dashscope/audio?id=42' } } });
			}
			return downloadResponse(200, mp3Bytes, 'audio/mpeg');
		});
		const engine = makeDashScopeEngine(cacheDir);
		try {
			const mp3Clip = await engine.synthesize('Content-Type 检测。', mp3Config, new AbortController().signal);
			assert.ok(mp3Clip.path && mp3Clip.path.endsWith('.mp3'));
			assert.deepEqual(fs.readFileSync(mp3Clip.path), mp3Bytes);
		} finally {
			engine.dispose();
		}

		const wavBytes = Buffer.from('RIFF-dashscope-riff-payload');
		useFetch((record) => {
			if (record.method === 'POST') {
				return jsonResponse(200, { output: { audio: { url: 'https://cdn.example.com/dashscope/audio?id=43' } } });
			}
			return downloadResponse(200, wavBytes, 'application/octet-stream');
		});
		const riffEngine = makeDashScopeEngine(cacheDir);
		try {
			const wavClip = await riffEngine.synthesize('RIFF 检测。', mp3Config, new AbortController().signal);
			assert.ok(wavClip.path && wavClip.path.endsWith('.wav'));
			assert.deepEqual(fs.readFileSync(wavClip.path), wavBytes);
		} finally {
			riffEngine.dispose();
		}
	});

	it('synthesizes DashScope speech from inline output.audio.data base64', async () => {
		const cacheDir = makeTempDir('ai-radio-dashscope-inline-');
		const audioBytes = Buffer.from('ID3-dashscope-inline-mp3');
		const { calls } = useFetch((record) => {
			if (record.method === 'POST') {
				return jsonResponse(200, { output: { audio: { data: audioBytes.toString('base64') } } });
			}
			return errorResponse(404);
		});
		const config = makeRadioConfig({
			ttsProvider: 'dashscope',
			ttsApiKey: 'sk-dash-inline',
			ttsBaseUrl: '',
			ttsModel: 'qwen-audio-3.1-tts-flash',
			ttsVoice: 'longxiaochun_v3.1',
		});
		const engine = makeDashScopeEngine(cacheDir);
		try {
			const clip = await engine.synthesize('内联音频测试。', config, new AbortController().signal);
			assert.equal(calls.length, 1);
			assert.equal(calls[0].url, 'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer');
			assert.equal(headerOf(calls[0], 'authorization'), 'Bearer sk-dash-inline');
			assert.deepEqual(JSON.parse(calls[0].body), {
				model: 'qwen-audio-3.1-tts-flash',
				input: {
					text: '内联音频测试。',
					voice: 'longxiaochun_v3.1',
					format: 'wav',
					sample_rate: 24000,
				},
			});
			assert.equal(clip.engineLabel, 'DashScope · qwen-audio-3.1-tts-flash/longxiaochun_v3.1');
			assert.ok(clip.path && clip.path.endsWith('.mp3'));
			assert.deepEqual(fs.readFileSync(clip.path), audioBytes);
		} finally {
			engine.dispose();
		}
	});

	it('falls back to the second DashScope path when the primary returns HTTP 404', async () => {
		const cacheDir = makeTempDir('ai-radio-dashscope-404-');
		const audioBytes = Buffer.from('ID3-dashscope-fallback-mp3');
		const { calls } = useFetch((record, index) => {
			if (index === 0) {
				return errorResponse(404);
			}
			if (index === 1) {
				return jsonResponse(200, { output: { audio: { data: audioBytes.toString('base64') } } });
			}
			return errorResponse(404);
		});
		const config = makeRadioConfig({
			ttsProvider: 'dashscope',
			ttsApiKey: 'sk-dash-fallback',
			ttsBaseUrl: '',
			ttsModel: 'qwen3-tts-flash',
			ttsVoice: 'Cherry',
		});
		const engine = makeDashScopeEngine(cacheDir);
		try {
			const clip = await engine.synthesize('404 路径回退测试。', config, new AbortController().signal);
			assert.equal(calls.length, 2);
			assert.equal(
				calls[0].url,
				'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
			);
			assert.equal(
				calls[1].url,
				'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer',
			);
			assert.deepEqual(JSON.parse(calls[0].body), {
				model: 'qwen3-tts-flash',
				input: { text: '404 路径回退测试。', voice: 'Cherry', language_type: 'Chinese' },
			});
			assert.deepEqual(JSON.parse(calls[1].body), {
				model: 'qwen3-tts-flash',
				input: { text: '404 路径回退测试。', voice: 'Cherry', format: 'wav', sample_rate: 24000 },
			});
			assert.equal(clip.engineLabel, 'DashScope · qwen3-tts-flash/Cherry');
			assert.ok(clip.path && clip.path.endsWith('.mp3'));
			assert.deepEqual(fs.readFileSync(clip.path), audioBytes);
		} finally {
			engine.dispose();
		}
	});

	it('retries DashScope with a minimal body when HTTP 400 rejects the primary payload', async () => {
		const cacheDir = makeTempDir('ai-radio-dashscope-400-');
		const audioBytes = Buffer.from('ID3-dashscope-retry-mp3');
		const { calls } = useFetch((record, index) => {
			if (index === 0) {
				return jsonResponse(400, { code: 'InvalidParameter', message: 'format unsupported' });
			}
			if (index === 1) {
				return jsonResponse(200, { output: { audio: { data: audioBytes.toString('base64') } } });
			}
			return errorResponse(404);
		});
		const config = makeRadioConfig({
			ttsProvider: 'dashscope',
			ttsApiKey: 'sk-dash-retry',
			ttsBaseUrl: '',
			ttsModel: 'qwen-audio-3.1-tts-flash',
			ttsVoice: 'longxiaochun_v3.1',
		});
		const engine = makeDashScopeEngine(cacheDir);
		try {
			const clip = await engine.synthesize('400 精简重试测试。', config, new AbortController().signal);
			assert.equal(calls.length, 2);
			assert.equal(calls[0].url, calls[1].url);
			assert.deepEqual(JSON.parse(calls[0].body), {
				model: 'qwen-audio-3.1-tts-flash',
				input: {
					text: '400 精简重试测试。',
					voice: 'longxiaochun_v3.1',
					format: 'wav',
					sample_rate: 24000,
				},
			});
			assert.deepEqual(JSON.parse(calls[1].body), {
				model: 'qwen-audio-3.1-tts-flash',
				input: { text: '400 精简重试测试。', voice: 'longxiaochun_v3.1' },
			});
			assert.equal(clip.engineLabel, 'DashScope · qwen-audio-3.1-tts-flash/longxiaochun_v3.1');
			assert.deepEqual(fs.readFileSync(clip.path), audioBytes);
		} finally {
			engine.dispose();
		}
	});

	it('does not leak llmApiKey into DashScope TTS and falls back with a clear reason', async () => {
		const cacheDir = makeTempDir('ai-radio-dashscope-key-');
		const { calls } = useFetch(() => errorResponse(500));
		const config = makeRadioConfig({
			ttsProvider: 'dashscope',
			ttsApiKey: '',
			llmApiKey: 'sk-llm-must-not-leak',
			ttsBaseUrl: '',
			ttsModel: 'qwen-audio-3.1-tts-flash',
			ttsVoice: '',
		});
		const engine = makeDashScopeEngine(cacheDir);
		try {
			const clip = await engine.synthesize('密钥隔离测试。', config, new AbortController().signal);
			assert.equal(calls.length, 0);
			assert.equal(clip.textOnly, true);
			assert.equal(clip.temporary, false);
			assert.equal(clip.engineLabel, '系统文字播报');
			assert.equal(clip.fallbackReason, 'DashScope TTS requires music.radio.ttsApiKey');
		} finally {
			engine.dispose();
		}
	});

	it('surfaces DashScope JSON message and code details on failures', async () => {
		const cacheDir = makeTempDir('ai-radio-dashscope-errors-');
		const baseConfig = makeRadioConfig({
			ttsProvider: 'dashscope',
			ttsApiKey: 'sk-dash-errors',
			ttsBaseUrl: '',
			ttsModel: 'qwen-audio-3.1-tts-flash',
			ttsVoice: '',
		});

		useFetch(() => jsonResponse(500, { code: 'Throttling', message: 'DashScope quota exceeded' }));
		const messageEngine = makeDashScopeEngine(cacheDir);
		try {
			const clip = await messageEngine.synthesize('错误消息测试。', baseConfig, new AbortController().signal);
			assert.equal(clip.textOnly, true);
			assert.equal(clip.engineLabel, '系统文字播报');
			assert.equal(clip.fallbackReason, 'DashScope TTS HTTP 500: DashScope quota exceeded');
		} finally {
			messageEngine.dispose();
		}

		const { calls } = useFetch(() => jsonResponse(401, { code: 'InvalidApiKey' }));
		const codeEngine = makeDashScopeEngine(cacheDir);
		try {
			const clip = await codeEngine.synthesize('错误代码测试。', baseConfig, new AbortController().signal);
			assert.equal(calls.length, 1);
			assert.equal(clip.textOnly, true);
			assert.equal(clip.fallbackReason, 'DashScope TTS HTTP 401: InvalidApiKey');
		} finally {
			codeEngine.dispose();
		}
	});

	it('detectFallbackUsed distinguishes DashScope labels from system fallback', () => {
		assert.equal(
			detectFallbackUsed('dashscope', 'DashScope · qwen-audio-3.1-tts-flash/longanhuan_v3.1'),
			false,
		);
		assert.equal(detectFallbackUsed('dashscope', 'dashscope · qwen3-tts-flash/Cherry'), false);
		assert.equal(detectFallbackUsed('dashscope', '系统文字播报'), true);
		assert.equal(detectFallbackUsed('dashscope', 'OpenAI TTS · tts-1/alloy'), true);
		assert.equal(detectFallbackUsed('dashscope', undefined), true);
	});

	it('probes DashScope compatible-mode /models and keeps built-in native voices', async () => {
		const { calls, fetchImpl } = makeProbeFetch(({ url }) => {
			if (url === 'https://dashscope.aliyuncs.com/compatible-mode/v1/models') {
				return jsonResponse(200, {
					data: [
						{ id: 'qwen-audio-3.1-tts-flash' },
						{ id: 'qwen3-tts-flash' },
						{ id: 'qwen-plus' },
					],
				});
			}
			return errorResponse(404);
		});
		const result = await probeRadioService(
			{
				target: 'tts',
				provider: 'dashscope',
				baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
				apiKey: 'sk-dash-probe',
				model: 'qwen-audio-3.1-tts-flash',
			},
			makeRadioConfig(),
			{ fetchImpl },
		);
		assert.equal(result.ok, true);
		assert.equal(result.provider, 'dashscope');
		assert.equal(result.modelsSource, 'api');
		assert.equal(result.voicesSource, 'vendor-preset');
		assert.equal(result.vendorHint, '阿里云百炼 / DashScope');
		assert.deepEqual(
			result.recommendedModels.map((model) => model.value),
			['qwen-audio-3.1-tts-flash', 'qwen3-tts-flash'],
		);
		assert.deepEqual(
			result.voices.slice(0, 2).map((voice) => voice.value),
			['longanhuan_v3.1', 'longanfengyue_v3.1'],
		);
		assert.equal(result.voices[0].group, 'Qwen-Audio-3.1 推荐音色');
		assert.deepEqual(
			calls.map((call) => call.url),
			['https://dashscope.aliyuncs.com/compatible-mode/v1/models'],
		);
		assert.equal(headerOf(calls[0], 'authorization'), 'Bearer sk-dash-probe');
	});

	it('gracefully loads built-in DashScope models and voices when /models returns 404', async () => {
		const { calls, fetchImpl } = makeProbeFetch(() => errorResponse(404));
		const result = await probeRadioService(
			{
				target: 'tts',
				provider: 'dashscope',
				baseUrl: 'https://custom.example.com/compatible-mode/v1',
				apiKey: 'sk-dash-probe',
				model: 'qwen-audio-3.1-tts-flash',
			},
			makeRadioConfig(),
			{ fetchImpl },
		);
		assert.equal(result.ok, true);
		assert.equal(result.modelsSource, 'none');
		assert.equal(result.voicesSource, 'vendor-preset');
		assert.equal(result.vendorHint, '阿里云百炼 / DashScope');
		assert.equal(result.models[0].value, 'qwen-audio-3.1-tts-flash');
		assert.equal(result.models[0].group, '推荐语音模型');
		assert.ok(result.models.some((model) => model.value === 'qwen3-tts-flash'));
		assert.equal(result.voices[0].value, 'longanhuan_v3.1');
		assert.equal(result.voices[0].group, 'Qwen-Audio-3.1 推荐音色');
		assert.match(result.summary, /未开放模型列表接口/);
		assert.deepEqual(
			calls.map((call) => call.url),
			['https://custom.example.com/compatible-mode/v1/models'],
		);
	});

	it('reports DashScope 401 auth errors during probe', async () => {
		const { fetchImpl } = makeProbeFetch(() =>
			jsonResponse(401, { error: { message: 'Invalid API key' } }),
		);
		const result = await probeRadioService(
			{
				target: 'tts',
				provider: 'dashscope',
				baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
				apiKey: 'sk-bad',
				model: 'qwen-audio-3.1-tts-flash',
			},
			makeRadioConfig(),
			{ fetchImpl },
		);
		assert.equal(result.ok, false);
		assert.equal(result.error, '鉴权失败 (HTTP 401)');
		assert.equal(result.summary, '探测失败：鉴权失败 (HTTP 401)');
		assert.equal(result.modelsSource, 'none');
		assert.ok(result.models.length > 0);
	});

	it('orders DashScope voices by model between qwen-audio-3.1-tts-flash and qwen3-tts-flash', async () => {
		const { fetchImpl } = makeProbeFetch(() => errorResponse(404));
		const audioResult = await probeRadioService(
			{
				target: 'tts',
				provider: 'dashscope',
				baseUrl: 'https://dashscope.aliyuncs.com',
				apiKey: 'sk-probe',
				model: 'qwen-audio-3.1-tts-flash',
			},
			makeRadioConfig(),
			{ fetchImpl },
		);
		const qwen3Result = await probeRadioService(
			{
				target: 'tts',
				provider: 'dashscope',
				baseUrl: 'https://dashscope.aliyuncs.com',
				apiKey: 'sk-probe',
				model: 'qwen3-tts-flash',
			},
			makeRadioConfig(),
			{ fetchImpl },
		);
		assert.equal(audioResult.voices[0].value, 'longanhuan_v3.1');
		assert.equal(audioResult.voices[0].group, 'Qwen-Audio-3.1 推荐音色');
		assert.ok(audioResult.voices.findIndex((voice) => voice.value === 'Cherry') > 0);
		assert.equal(qwen3Result.voices[0].value, 'Cherry');
		assert.equal(qwen3Result.voices[0].group, 'Qwen3-TTS 推荐音色');
		assert.ok(qwen3Result.voices.findIndex((voice) => voice.value === 'longanhuan_v3.1') > 0);
	});

	it('wires dashscope into package.json, extension.ts, and main.js with refined OpenAI-compatible copy', () => {
		const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
		const properties = pkg.contributes.configuration.properties;
		assert.deepEqual(properties['music.radio.ttsProvider'].enum, [
			'edge',
			'azure',
			'google',
			'dashscope',
			'openai',
			'system',
		]);
		assert.match(
			properties['music.radio.ttsProvider'].description,
			/dashscope \(Alibaba Cloud DashScope \/ Qwen native TTS\)/,
		);
		assert.match(
			properties['music.radio.ttsProvider'].description,
			/openai \(standard OpenAI-compatible \/audio\/speech endpoints\)/,
		);

		const extension = fs.readFileSync(path.join(ROOT, 'src', 'extension.ts'), 'utf8');
		assert.match(extension, /rawProvider === 'dashscope'/);
		assert.match(extension, /patch\.ttsProvider === 'dashscope'/);

		const mainJsPath = path.join(ROOT, 'media', 'view', 'main.js');
		const mainJs = fs.readFileSync(mainJsPath, 'utf8');
		const check = spawnSync(process.execPath, ['--check', mainJsPath], { encoding: 'utf8' });
		assert.equal(check.status, 0, check.stderr || check.stdout);
		assert.match(
			mainJs,
			/const RADIO_TTS_PROVIDER_VALUES = \['edge', 'azure', 'google', 'dashscope', 'openai', 'system'\];/,
		);
		const dashScopeOption = /\{ value: 'dashscope', label: '([^']+)' \}/.exec(mainJs);
		assert.ok(dashScopeOption, 'missing DashScope TTS provider option');
		assert.match(dashScopeOption[1], /阿里云百炼 \/ 千问 TTS（DashScope 原生）/);
		const openAiOption = /\{ value: 'openai', label: '([^']+)' \}/.exec(mainJs);
		assert.ok(openAiOption, 'missing OpenAI-compatible TTS provider option');
		assert.doesNotMatch(openAiOption[1], /千问|Qwen|DashScope/);
		assert.match(openAiOption[1], /OpenAI 兼容 API/);
		assert.match(openAiOption[1], /SiliconFlow/);
		assert.match(
			mainJs,
			/dashscope: \{ baseUrl: true, model: true, region: false, style: false, key: true \}/,
		);
		assert.match(mainJs, /function dashscopeVoicesForModelUi\(model\)/);
		assert.match(mainJs, /dashscopeVoicesForModelUi\(ttsModelInput\.value\)/);

		const notesBlock = mainJs.slice(
			mainJs.indexOf('const RADIO_TTS_PROVIDER_NOTES = {'),
			mainJs.indexOf('const RADIO_DASHSCOPE_MODELS = ['),
		);
		assert.match(notesBlock, /dashscope:\s*\n?\s*'[^']+'/);
		assert.match(notesBlock, /openai: '支持标准 OpenAI \/v1\/audio\/speech 兼容接口[^']*千问/);
	});
});

describe('Run 15 broadcast audio gain normalizer', () => {
	it('boosts a quiet 16-bit PCM WAV toward broadcast loudness without clipping', () => {
		const input = makeWavBuffer({ samples: makeSineSamples(800, 0.07) });
		const original = Buffer.from(input);
		const before = readWavData(input);
		assert.ok(before.rmsDb < -24, `expected quiet ~-26 dBFS input, got ${before.rmsDb.toFixed(2)} dBFS`);

		const output = normalizeWavBuffer(input, 1.0);
		const after = readWavData(output);

		assert.notEqual(output, input);
		assert.deepEqual(input, original, 'normalizeWavBuffer must not mutate its input buffer');
		assert.ok(after.rmsDb > before.rmsDb + 8, `expected substantial boost: ${before.rmsDb} -> ${after.rmsDb}`);
		assert.ok(
			Math.abs(after.rmsDb + 13.5) < 1.5,
			`expected output near -13.5 dBFS target, got ${after.rmsDb.toFixed(2)} dBFS`,
		);
		assert.ok(after.peak <= 0.97, `expected peak <= 0.97, got ${after.peak}`);
	});

	it('soft-limits boosted peaks at the 0.97 knee instead of hard clipping', () => {
		const samples = new Array(4000).fill(0.0005);
		for (let index = 0; index < samples.length; index += 160) {
			samples[index] = 0.9;
		}
		const input = makeWavBuffer({ samples, audioFormat: 3, bitsPerSample: 32 });
		const original = Buffer.from(input);
		const before = readWavData(input);

		const output = normalizeWavBuffer(input, 1.0);
		const after = readWavData(output);

		assert.deepEqual(input, original);
		assert.ok(after.rms > before.rms, 'expected gain to increase RMS');
		assert.ok(after.peak > 0.9, `expected boosted peaks to reach the knee, got ${after.peak}`);
		assert.ok(after.peak <= 0.970001, `expected soft-knee ceiling 0.97, got ${after.peak}`);
		assert.ok(after.peak < 1.0, 'output must never hard clip at full scale');
		assert.ok(after.values.every((value) => Number.isFinite(value)));
	});

	it('scales output loudness with userVolume (1.4 is louder than 0.6)', () => {
		const input = makeWavBuffer({ samples: makeSineSamples(800, 0.075) });
		const loud = readWavData(normalizeWavBuffer(input, 1.4));
		const soft = readWavData(normalizeWavBuffer(input, 0.6));

		assert.ok(
			loud.rms > soft.rms * 1.8,
			`expected 1.4x userVolume to be much louder than 0.6x, got ${loud.rms} vs ${soft.rms}`,
		);
		assert.ok(
			Math.abs(loud.rms / soft.rms - 1.4 / 0.6) < 0.2,
			`expected volume ratio ~${(1.4 / 0.6).toFixed(2)}, got ${(loud.rms / soft.rms).toFixed(2)}`,
		);
		assert.ok(loud.peak <= 0.97);
	});

	it('parses and normalizes WAV files with JUNK and LIST chunks before data', () => {
		const input = makeWavBuffer({
			samples: makeSineSamples(800, 0.05),
			extraChunks: [
				{ id: 'JUNK', data: Buffer.from([1, 2, 3]) },
				{ id: 'LIST', data: Buffer.from('INFOmetadata', 'ascii') },
			],
		});
		const before = readWavData(input);
		const output = normalizeWavBuffer(input, 1.0);
		const after = readWavData(output);

		assert.equal(output.length, input.length);
		assert.equal(after.dataOffset, before.dataOffset);
		assert.ok(output.includes('JUNK'));
		assert.ok(output.includes('LIST'));
		assert.ok(after.rms > before.rms * 2, `expected boosted RMS, got ${before.rms} -> ${after.rms}`);
		assert.ok(after.peak <= 0.97);
	});

	it('normalizes 32-bit IEEE float WAV buffers', () => {
		const input = makeWavBuffer({
			samples: makeSineSamples(800, 0.05),
			audioFormat: 3,
			bitsPerSample: 32,
		});
		const original = Buffer.from(input);
		const before = readWavData(input);
		const output = normalizeWavBuffer(input, 1.0);
		const after = readWavData(output);

		assert.notEqual(output, input);
		assert.deepEqual(input, original);
		assert.equal(after.audioFormat, 3);
		assert.equal(after.bitsPerSample, 32);
		assert.ok(after.rmsDb > before.rmsDb + 8);
		assert.ok(Math.abs(after.rmsDb + 13.5) < 1.5, `expected ~-13.5 dBFS, got ${after.rmsDb.toFixed(2)}`);
		assert.ok(after.peak <= 0.97);
	});

	it('returns non-WAV and pure-silence buffers unchanged without mutating input', () => {
		const notWav = Buffer.from('definitely not a RIFF/WAVE buffer');
		const notWavCopy = Buffer.from(notWav);
		assert.strictEqual(normalizeWavBuffer(notWav, 1.5), notWav);
		assert.deepEqual(notWav, notWavCopy);

		const silence = makeWavBuffer({ samples: new Array(800).fill(0) });
		const silenceCopy = Buffer.from(silence);
		assert.strictEqual(normalizeWavBuffer(silence, 1.5), silence);
		assert.deepEqual(silence, silenceCopy);
	});

	it('normalizeWavFile normalizes a WAV file in place', async () => {
		const dir = makeTempDir('ai-radio-gain-file-');
		const filePath = path.join(dir, 'quiet.wav');
		const originalBytes = makeWavBuffer({ samples: makeSineSamples(800, 0.06) });
		fs.writeFileSync(filePath, originalBytes);
		const before = readWavData(originalBytes);

		const ok = await normalizeWavFile(filePath, 1.2);
		assert.equal(ok, true);

		const normalizedBytes = fs.readFileSync(filePath);
		const after = readWavData(normalizedBytes);
		assert.notDeepEqual(normalizedBytes, originalBytes);
		assert.ok(after.rmsDb > before.rmsDb + 8, `expected in-place boost: ${before.rmsDb} -> ${after.rmsDb}`);
		assert.ok(after.peak <= 0.97);

		const missing = await normalizeWavFile(path.join(dir, 'missing.wav'), 1.0);
		assert.equal(missing, false);
	});
});

describe('Run 15 TTS prosody volume and normalization', () => {
	it('formatProsodyVolume maps multipliers to boosted and attenuated percentages', () => {
		assert.equal(formatProsodyVolume(1.0), '+35%');
		assert.equal(formatProsodyVolume(1.5), '+80%');
		assert.equal(formatProsodyVolume(1.2), '+53%');
		assert.equal(formatProsodyVolume(0.5), '-10%');
		assert.equal(formatProsodyVolume(0.2), '-37%');
		assert.equal(formatProsodyVolume(Number.NaN), '+35%');
	});

	it('buildEdgeSsml keeps +0% by default and applies formatProsodyVolume when provided', () => {
		const defaultSsml = buildEdgeSsml('Hello', 'en-US-EmmaMultilingualNeural', 1.0);
		assert.match(defaultSsml, /volume='\+0%'/);
		assert.match(
			buildEdgeSsml('Hello', 'en-US-EmmaMultilingualNeural', 1.0, 1.0),
			/volume='\+35%'/,
		);
		assert.match(
			buildEdgeSsml('Hello', 'en-US-EmmaMultilingualNeural', 1.0, 1.5),
			/volume='\+80%'/,
		);
		assert.match(
			buildEdgeSsml('Hello', 'en-US-EmmaMultilingualNeural', 1.0, 0.5),
			/volume='-10%'/,
		);
	});

	it('synthesizeDashScope requests wav and normalizes quiet WAV output with gainApplied', async () => {
		const cacheDir = makeTempDir('ai-radio-dashscope-gain-');
		const quietWav = makeWavBuffer({ samples: makeSineSamples(800, 0.07) });
		const before = readWavData(quietWav);
		const { calls } = useFetch((record) => {
			if (record.method === 'POST') {
				return jsonResponse(200, {
					output: { audio: { data: quietWav.toString('base64') } },
				});
			}
			return errorResponse(404);
		});
		const config = makeRadioConfig({
			ttsProvider: 'dashscope',
			ttsApiKey: 'sk-dash-gain',
			ttsBaseUrl: '',
			ttsModel: 'qwen-audio-3.1-tts-flash',
			ttsVoice: 'longxiaochun_v3.1',
			voiceVolume: 1.0,
		});
		const engine = new RadioVoiceEngine({
			windowsAudioScriptPath: path.join(cacheDir, 'missing-radio-audio.ps1'),
			cacheDir,
		});
		try {
			const clip = await engine.synthesize('响度均衡测试。', config, new AbortController().signal);
			assert.equal(calls.length, 1);
			assert.equal(
				calls[0].url,
				'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer',
			);
			assert.deepEqual(JSON.parse(calls[0].body), {
				model: 'qwen-audio-3.1-tts-flash',
				input: {
					text: '响度均衡测试。',
					voice: 'longxiaochun_v3.1',
					format: 'wav',
					sample_rate: 24000,
				},
			});
			assert.equal(clip.gainApplied, true);
			assert.ok(clip.path && clip.path.endsWith('.wav'));
			const written = fs.readFileSync(clip.path);
			const after = readWavData(written);
			assert.ok(after.rmsDb > before.rmsDb + 8, `expected normalized WAV, got ${before.rmsDb} -> ${after.rmsDb}`);
			assert.ok(after.peak <= 0.97);
		} finally {
			engine.dispose();
		}
	});

	it('Azure SSML includes boosted volume and Google audioConfig includes volumeGainDb', async () => {
		const cacheDir = makeTempDir('ai-radio-cloud-gain-');
		const azureFetch = useFetch(() => audioResponse(200, Buffer.from('ID3-azure-gain-mp3')));
		const azureEngine = new RadioVoiceEngine({
			windowsAudioScriptPath: path.join(cacheDir, 'missing-radio-audio.ps1'),
			cacheDir,
		});
		try {
			const azureConfig = makeRadioConfig({
				ttsProvider: 'azure',
				ttsRegion: 'eastasia',
				ttsApiKey: 'azure-gain-key',
				ttsVoice: 'zh-CN-XiaoxiaoNeural',
				ttsStyle: '',
				ttsSpeed: 1.0,
				voiceVolume: 1.5,
			});
			await azureEngine.synthesize('Azure 响度测试。', azureConfig, new AbortController().signal);
			assert.equal(azureFetch.calls.length, 1);
			assert.match(azureFetch.calls[0].body, /<prosody rate="\+0%" volume="\+80%">/);
		} finally {
			azureEngine.dispose();
		}

		const googleAudio = Buffer.from('ID3-google-gain-mp3');
		const googleFetch = useFetch(() =>
			textResponse(200, JSON.stringify({ audioContent: googleAudio.toString('base64') })),
		);
		const googleEngine = new RadioVoiceEngine({
			windowsAudioScriptPath: path.join(cacheDir, 'missing-radio-audio.ps1'),
			cacheDir,
		});
		try {
			const googleConfig = makeRadioConfig({
				ttsProvider: 'google',
				ttsApiKey: 'google-gain-key',
				ttsVoice: 'cmn-CN-Wavenet-A',
				ttsSpeed: 1.0,
				voiceVolume: 1.5,
			});
			await googleEngine.synthesize('Google 响度测试。', googleConfig, new AbortController().signal);
			assert.equal(googleFetch.calls.length, 1);
			const body = JSON.parse(googleFetch.calls[0].body);
			assert.equal(body.audioConfig.audioEncoding, 'MP3');
			assert.equal(body.audioConfig.speakingRate, 1.0);
			assert.equal(body.audioConfig.volumeGainDb, 9);
			assert.ok(body.audioConfig.volumeGainDb > 5, 'expected boosted volumeGainDb above neutral 5 dB');
		} finally {
			googleEngine.dispose();
		}
	});

	it('play passes 1.0 to the Windows helper when gainApplied is true', async (t) => {
		const ps = powershellPath();
		const isWslHost = process.platform === 'linux' && os.release().toLowerCase().includes('microsoft');
		if (process.platform !== 'win32' && (!isWslHost || !fs.existsSync(ps))) {
			t.skip(`Windows helper playback requires Windows or WSL with ${ps}`);
			return;
		}
		const cacheDir = makeTempDir('ai-radio-gain-play-');
		const logPath = path.join(cacheDir, 'play-volumes.log');
		const helperPath = path.join(cacheDir, 'fake-radio-audio.ps1');
		const winLog = process.platform === 'win32' ? logPath : toWindowsPath(logPath);
		const script = [
			"$ErrorActionPreference = 'Stop'",
			'[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
			'[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
			`$log = '${winLog.replace(/'/g, "''")}'`,
			'while ($true) {',
			'  $line = [Console]::In.ReadLine()',
			'  if ($null -eq $line) { break }',
			'  $msg = $line | ConvertFrom-Json',
			"  if ($msg.op -eq 'quit') { break }",
			"  if ($msg.op -eq 'playFile') {",
			'    Add-Content -Path $log -Value ([string]$msg.volume)',
			'    $payload = @{ id = [int]$msg.id; ok = $true; value = @{ ok = $true } } | ConvertTo-Json -Compress',
			'    [Console]::Out.WriteLine($payload)',
			'    [Console]::Out.Flush()',
			'  }',
			'}',
		].join('\n');
		fs.writeFileSync(helperPath, script, 'utf8');
		const engine = new RadioVoiceEngine({ windowsAudioScriptPath: helperPath, cacheDir });
		try {
			const baseClip = {
				path: path.join(cacheDir, 'normalized.wav'),
				text: 'normalized clip',
				engineLabel: 'Fake',
				temporary: true,
			};
			await engine.play({ ...baseClip, gainApplied: true }, 0.8);
			await engine.play({ ...baseClip, gainApplied: false }, 0.8);
			const volumes = fs
				.readFileSync(logPath, 'utf8')
				.trim()
				.split(/\r?\n/)
				.map((line) => Number(line));
			assert.deepEqual(volumes, [1, 0.8]);
		} finally {
			engine.dispose();
		}
	});
});

describe('Run 15 RadioController pauses, fade-in, ducking and voice volume', () => {
	it('serial mode inserts a post-speech breathing pause before music starts', async () => {
		const backend = createBackend({ initialVolume: 0.9 });
		let speakEndedAt = 0;
		const voice = createVoiceEngine({
			onPlay: async () => {
				await new Promise((resolve) => setTimeout(resolve, 20));
				speakEndedAt = Date.now();
			},
		});
		let musicStartedAt = 0;
		const { controller, statuses } = createController({
			config: makeRadioConfig({ transitionStyle: 'serial' }),
			backend,
			voice,
			postSpeechPauseMs: 120,
		});
		try {
			await controller.transitionToTrack({
				track: makeTrack('t-pause', '晴天'),
				context: makeContext(),
				startMusic: async () => {
					musicStartedAt = Date.now();
				},
				wasPlaying: false,
			});
			const pauseMs = musicStartedAt - speakEndedAt;
			assert.ok(pauseMs >= 100, `expected post-speech pause ~120ms, got ${pauseMs}ms`);
			assert.ok(pauseMs < 1000, `post-speech pause unexpectedly long: ${pauseMs}ms`);
			assert.equal(statuses.at(-1).phase, 'idle');
		} finally {
			controller.dispose();
		}
	});

	it('skipSpeech bypasses the post-speech pause immediately', async () => {
		const backend = createBackend({ initialVolume: 0.9 });
		const voice = createVoiceEngine({ playDelayMs: 5000 });
		const { controller, statuses } = createController({
			config: makeRadioConfig({ transitionStyle: 'serial' }),
			backend,
			voice,
			postSpeechPauseMs: 1000,
		});
		let startMusicCalls = 0;
		try {
			const transition = controller.transitionToTrack({
				track: makeTrack('t-skip-pause', '青花瓷'),
				context: makeContext(),
				startMusic: async () => {
					startMusicCalls += 1;
				},
				wasPlaying: false,
			});
			await voice.playStarted;
			const skippedAt = Date.now();
			controller.skipSpeech();
			await transition;
			const elapsed = Date.now() - skippedAt;
			assert.equal(startMusicCalls, 1);
			assert.ok(elapsed < 500, `expected skip to bypass the 1000ms pause, took ${elapsed}ms`);
			assert.equal(statuses.at(-1).phase, 'idle');
		} finally {
			controller.dispose();
		}
	});

	it('startMusicAtLowVolume pins 0.005 before and after startMusic and fades in perceptually', async () => {
		const events = [];
		const backend = createBackend({
			initialVolume: 0.9,
			onVolume: (value) => events.push(['volume', value]),
		});
		const voice = createVoiceEngine();
		const { controller } = createController({
			config: makeRadioConfig({ transitionStyle: 'serial' }),
			backend,
			voice,
		});
		try {
			await controller.transitionToTrack({
				track: makeTrack('t-fade-in', '稻香'),
				context: makeContext(),
				startMusic: async () => {
					events.push(['startMusic']);
				},
				wasPlaying: false,
			});

			const startIdx = events.findIndex((event) => event[0] === 'startMusic');
			assert.ok(startIdx > 0, 'expected startMusic event');
			assert.deepEqual(events[startIdx - 1], ['volume', 0.005], 'volume must be pinned before startMusic');
			assert.deepEqual(events[startIdx + 1], ['volume', 0.005], 'volume must be pinned after startMusic');

			const fadeVolumes = events
				.slice(startIdx + 1)
				.filter((event) => event[0] === 'volume')
				.map((event) => event[1]);
			const curve = fadeVolumes.slice(1);
			assert.equal(curve.length, 21, 'expected 20-step fade curve');
			const expectedMidpoint = 0.005 + (0.9 - 0.005) * Math.pow(0.5, 2.4);
			assert.ok(
				Math.abs(curve[10] - expectedMidpoint) < 1e-9,
				`expected progress^2.4 midpoint ${expectedMidpoint}, got ${curve[10]}`,
			);
			assert.ok(
				curve[10] < 0.9 * 0.35,
				`expected gentle first half (<35% of target), got ${curve[10] / 0.9}`,
			);
			assert.equal(curve.at(-1), 0.9, 'fade must finish at exact savedUserVolume');
			assert.equal(backend.state.volume, 0.9);
		} finally {
			controller.dispose();
		}
	});

	it('ducking caps bed volume at 0.14 and accepts voiceVolume up to 1.5', async () => {
		const backend = createBackend({ initialVolume: 1 });
		const voice = createVoiceEngine({
			getBackendVolume: () => backend.state.volume,
		});
		const { controller, statuses } = createController({
			config: makeRadioConfig({ transitionStyle: 'ducking', voiceVolume: 1.5 }),
			backend,
			voice,
			lastState: { volume: 1 },
		});
		try {
			await controller.transitionToTrack({
				track: makeTrack('t-duck-cap', '七里香'),
				context: makeContext(),
				startMusic: async () => {},
				wasPlaying: true,
			});
			assert.equal(voice.state.playVolumes[0], 1.5, 'voiceVolume 1.5 must not be capped at 1.0');
			const playEvent = voice.state.playEvents[0];
			assert.ok(
				playEvent.backendVolume <= 0.14 + 1e-9,
				`expected ducked music <= 0.14, got ${playEvent.backendVolume}`,
			);
			assert.ok(Math.abs(playEvent.backendVolume - 0.14) < 1e-9);
			assert.equal(statuses.at(-1).phase, 'idle');
		} finally {
			controller.dispose();
		}
	});
});

describe('Run 15 voice volume UI and schema allow 150%', () => {
	it('main.js voice volume slider allows max 1.5 and package.json schema matches', () => {
		const source = fs.readFileSync(path.join(ROOT, 'media', 'view', 'main.js'), 'utf8');
		const start = source.indexOf("voiceVolumeInput.id = 'radio-cfg-voice-volume';");
		const end = source.indexOf('volumeWrap.append(voiceVolumeInput, voiceVolumeValue);', start);
		assert.ok(start >= 0 && end > start, 'missing #radio-cfg-voice-volume slider block');
		const sliderBlock = source.slice(start, end);
		assert.match(sliderBlock, /voiceVolumeInput\.min = '0\.2';/);
		assert.match(sliderBlock, /voiceVolumeInput\.max = '1\.5';/);
		assert.match(sliderBlock, /voiceVolumeInput\.step = '0\.05';/);
		assert.match(source, /Number\.isFinite\(rawVolume\) \? Math\.min\(1\.5, Math\.max\(0\.2, rawVolume\)\) : 1;/);

		const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
		const voiceVolumeProp = pkg.contributes.configuration.properties['music.radio.voiceVolume'];
		assert.ok(voiceVolumeProp, 'missing music.radio.voiceVolume schema');
		assert.equal(voiceVolumeProp.type, 'number');
		assert.equal(voiceVolumeProp.default, 1.0);
		assert.equal(voiceVolumeProp.minimum, 0.2);
		assert.equal(voiceVolumeProp.maximum, 1.5);
		assert.match(voiceVolumeProp.description, /Broadcast loudness normalization/);
	});
});

describe('Run 16 multi-provider LLM management and model response test', () => {
	it('testLlmConnection() sends a chat completions check using provider saved key and reports latency & reply', async () => {
		const calls = [];
		const fetchImpl = async (url, init) => {
			calls.push({ url, init });
			return {
				ok: true,
				status: 200,
				text: async () =>
					JSON.stringify({
						choices: [{ message: { role: 'assistant', content: '收到' } }],
					}),
			};
		};
		const savedConfig = {
			...DEFAULT_RADIO_CONFIG,
			llmProviders: [
				{
					id: 'p-ds',
					name: 'DeepSeek',
					baseUrl: 'https://api.deepseek.com/v1',
					apiKey: 'sk-deepseek-saved',
					model: 'deepseek-chat',
				},
				{
					id: 'p-qwen',
					name: '阿里云百炼',
					baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
					apiKey: 'sk-qwen-saved',
					model: 'qwen-plus',
				},
			],
			activeLlmProviderId: 'p-ds',
			llmBaseUrl: 'https://api.deepseek.com/v1',
			llmApiKey: 'sk-deepseek-saved',
			llmModel: 'deepseek-chat',
		};

		const result = await testLlmConnection(
			{
				providerId: 'p-qwen',
				baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
				apiKey: '',
				model: 'qwen-max',
			},
			savedConfig,
			{ fetchImpl },
		);

		assert.equal(result.ok, true);
		assert.equal(result.providerId, 'p-qwen');
		assert.equal(result.model, 'qwen-max');
		assert.equal(result.reply, '收到');
		assert.ok(result.latencyMs >= 1);
		assert.match(result.summary, /模型响应正常/);
		assert.equal(calls.length, 1);
		assert.equal(
			calls[0].url,
			'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
		);
		assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-qwen-saved');
		const body = JSON.parse(calls[0].init.body);
		assert.equal(body.model, 'qwen-max');
	});

	it('testLlmConnection() surfaces HTTP error details and reasoning_content fallback', async () => {
		const errRes = await testLlmConnection(
			{ baseUrl: 'https://api.openai.com/v1', apiKey: 'bad-key', model: 'gpt-4o-mini' },
			DEFAULT_RADIO_CONFIG,
			{
				fetchImpl: async () => ({
					ok: false,
					status: 401,
					text: async () =>
						JSON.stringify({ error: { message: 'Incorrect API key', code: 'invalid_api_key' } }),
				}),
			},
		);
		assert.equal(errRes.ok, false);
		assert.match(errRes.error, /HTTP 401: Incorrect API key \(invalid_api_key\)/);

		const reasoningRes = await testLlmConnection(
			{ baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-ok', model: 'deepseek-reasoner' },
			DEFAULT_RADIO_CONFIG,
			{
				fetchImpl: async () => ({
					ok: true,
					status: 200,
					text: async () =>
						JSON.stringify({
							choices: [{ message: { role: 'assistant', content: '', reasoning_content: '收到' } }],
						}),
				}),
			},
		);
		assert.equal(reasoningRes.ok, true);
		assert.equal(reasoningRes.reply, '收到');

		const missingUrl = await testLlmConnection({ baseUrl: '' }, DEFAULT_RADIO_CONFIG);
		assert.equal(missingUrl.ok, false);
		assert.equal(missingUrl.error, '缺少 Base URL');
	});

	it('testLlmConnection() handles OpenRouter keepalive comments, HTTP 200 error payloads, and reasoning_details', async () => {
		const keepaliveRes = await testLlmConnection(
			{
				baseUrl: 'https://openrouter.ai/api/v1',
				apiKey: 'sk-or-test',
				model: 'nvidia/nemotron-3-ultra-550b-a55b:free',
			},
			DEFAULT_RADIO_CONFIG,
			{
				fetchImpl: async (_url, init) => {
					assert.equal(init.headers['X-Title'], 'VS Code Music Player');
					return {
						ok: true,
						status: 200,
						text: async () =>
							': OPENROUTER PROCESSING\n\n: OPENROUTER PROCESSING\n\n' +
							JSON.stringify({
								choices: [
									{
										message: {
											role: 'assistant',
											content: '',
											reasoning_details: [{ text: '收到' }],
										},
									},
								],
							}),
					};
				},
			},
		);
		assert.equal(keepaliveRes.ok, true);
		assert.equal(keepaliveRes.reply, '收到');

		const http200Err = await testLlmConnection(
			{
				baseUrl: 'https://openrouter.ai/api/v1',
				apiKey: 'sk-or-test',
				model: 'nvidia/nemotron-3-ultra-550b-a55b:free',
			},
			DEFAULT_RADIO_CONFIG,
			{
				fetchImpl: async () => ({
					ok: true,
					status: 200,
					text: async () =>
						JSON.stringify({
							error: {
								message: 'Provider returned error',
								code: 429,
								metadata: { raw: 'Upstream rate limit exceeded' },
							},
						}),
				}),
			},
		);
		assert.equal(http200Err.ok, false);
		assert.match(http200Err.summary, /Provider returned error \(429\) - Upstream rate limit exceeded/);
	});

	it('does not leak saved OpenRouter API key when probing or testing a newly added different provider', async () => {
		const savedConfig = {
			...DEFAULT_RADIO_CONFIG,
			llmProviders: [
				{
					id: 'p-or',
					name: 'OpenRouter',
					baseUrl: 'https://openrouter.ai/api/v1',
					apiKey: 'sk-or-secret',
					model: 'openrouter/free',
				},
			],
			activeLlmProviderId: 'p-or',
			llmBaseUrl: 'https://openrouter.ai/api/v1',
			llmApiKey: 'sk-or-secret',
			llmModel: 'openrouter/free',
		};

		let probeAuthHeader;
		await probeRadioService(
			{ target: 'llm', baseUrl: 'https://api.siliconflow.cn/v1', apiKey: '' },
			savedConfig,
			{
				fetchImpl: async (_url, init) => {
					probeAuthHeader = init?.headers?.Authorization;
					return {
						ok: false,
						status: 401,
						text: async () => JSON.stringify({ message: 'Token is invalid' }),
					};
				},
			},
		);
		assert.equal(probeAuthHeader, undefined);

		let testCalled = false;
		const missingKeyRes = await testLlmConnection(
			{
				providerId: 'llm-siliconflow-new',
				baseUrl: 'https://api.siliconflow.cn/v1',
				apiKey: '',
				model: 'Qwen/Qwen2.5-7B-Instruct',
			},
			savedConfig,
			{
				fetchImpl: async () => {
					testCalled = true;
					throw new Error('should not be called');
				},
			},
		);
		assert.equal(testCalled, false);
		assert.equal(missingKeyRes.ok, false);
		assert.equal(missingKeyRes.error, '缺少 API Key');
	});

	it('prioritizes :free models on OpenRouter probes and records failures in diagnostics.recentFailures()', async () => {
		const { diagnostics } = require('../out/diagnostics.js');
		const probeRes = await probeRadioService(
			{ target: 'llm', baseUrl: 'https://openrouter.ai/api/v1' },
			DEFAULT_RADIO_CONFIG,
			{
				fetchImpl: async () => ({
					ok: true,
					status: 200,
					text: async () =>
						JSON.stringify({
							data: [
								{ id: 'openai/gpt-4o' },
								{ id: 'nvidia/nemotron-3.5-super-vl:free' },
								{ id: 'openrouter/free' },
							],
						}),
				}),
			},
		);
		assert.equal(probeRes.ok, true);
		assert.deepEqual(
			probeRes.recommendedModels.map((m) => m.value),
			['nvidia/nemotron-3.5-super-vl:free', 'openrouter/free', 'openai/gpt-4o'],
		);

		await testLlmConnection(
			{ baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-test', model: 'paid/model' },
			DEFAULT_RADIO_CONFIG,
			{
				fetchImpl: async () => ({
					ok: false,
					status: 402,
					text: async () => JSON.stringify({ error: { message: 'Insufficient credits' } }),
				}),
			},
		);
		const failures = diagnostics.recentFailures(10);
		assert.ok(
			failures.some((f) => f.scope === 'radio-llm' && f.message.includes('HTTP 402: Insufficient credits')),
			'expected radio-llm HTTP 402 failure to be recorded in diagnostics.recentFailures()',
		);
	});

	it('mergeLlmProvidersPatch() preserves saved API keys across provider switches and edits', () => {
		const normalized = normalizeLlmProviders([
			{
				id: 'p-1',
				name: 'DeepSeek',
				baseUrl: 'https://api.deepseek.com/v1',
				apiKey: 'sk-1',
				model: 'deepseek-chat',
			},
			{
				id: 'p-2',
				name: 'OpenAI',
				baseUrl: 'https://api.openai.com/v1',
				apiKey: 'sk-2',
				model: 'gpt-4o-mini',
			},
		]);
		assert.equal(normalized.length, 2);
		assert.equal(inferLlmProviderName('https://dashscope.aliyuncs.com/compatible-mode/v1'), '阿里云百炼');

		const switched = mergeLlmProvidersPatch(
			{
				llmProviders: normalized,
				activeLlmProviderId: 'p-1',
				llmBaseUrl: 'https://api.deepseek.com/v1',
				llmApiKey: 'sk-1',
				llmModel: 'deepseek-chat',
			},
			{
				activeLlmProviderId: 'p-2',
				llmProviders: [
					{ id: 'p-1', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
					{ id: 'p-2', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini' },
				],
			},
		);
		assert.equal(switched.activeLlmProviderId, 'p-2');
		assert.equal(switched.llmBaseUrl, 'https://api.openai.com/v1');
		assert.equal(switched.llmApiKey, 'sk-2');
		assert.equal(switched.llmModel, 'gpt-4.1-mini');
		assert.equal(switched.llmProviders[0].apiKey, 'sk-1');
		assert.equal(switched.llmProviders[1].apiKey, 'sk-2');

		const cleared = mergeLlmProvidersPatch(switched, {
			activeLlmProviderId: 'p-2',
			llmProviders: [
				{ id: 'p-1', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
				{
					id: 'p-2',
					name: 'OpenAI',
					baseUrl: 'https://api.openai.com/v1',
					model: 'gpt-4.1-mini',
					clearApiKey: true,
				},
			],
		});
		assert.equal(cleared.llmApiKey, '');
		assert.equal(cleared.llmProviders[0].apiKey, 'sk-1');
		assert.equal(cleared.llmProviders[1].apiKey, '');
	});

	it('wires multi-provider UI, test button, and extension handler cleanly', () => {
		const extSource = fs.readFileSync(path.join(ROOT, 'src/extension.ts'), 'utf8');
		assert.match(extSource, /\| \{ type: 'testRadioLlm'; request: RadioLlmTestRequest \}/);
		assert.match(extSource, /case 'testRadioLlm':/);
		assert.match(extSource, /radio\.llmProviders/);
		assert.match(extSource, /radio\.activeLlmProviderId/);

		const mainSource = fs.readFileSync(path.join(ROOT, 'media/view/main.js'), 'utf8');
		assert.match(mainSource, /llmTestBtn\.id = 'radio-llm-test-btn';/);
		assert.match(mainSource, /type: 'testRadioLlm'/);
		assert.match(mainSource, /message\.type === 'radioLlmTestResult'/);
		assert.match(mainSource, /radio-llm-provider-bar/);
		assert.match(mainSource, /radio-llm-add-provider-btn/);
	});
});

describe('Run 17 proactive radio prefetch and live capsule UI', () => {
	it('joins an in-flight playlist plan & TTS prefetch instead of duplicating generation', async () => {
		const backend = createBackend();
		const voice = createVoiceEngine();
		let releasePlan;
		const planGate = new Promise((resolve) => {
			releasePlan = resolve;
		});
		let planCalls = 0;
		const { controller, statuses } = createController({
			config: makeRadioConfig(),
			backend,
			voice,
			daily: createDailyStore({ needSlotGreeting: false, needDailyBrief: false }),
			generatePlaylistPlanFn: async (params) => {
				planCalls += 1;
				await planGate;
				return {
					key: params.key,
					opening: 'joined-opening',
					transitions: { 't-join-2': 'joined-script-t-join-2' },
					closing: 'joined-closing',
					usedLlm: true,
					createdAt: Date.now(),
				};
			},
		});
		try {
			const t1 = makeTrack('t-join-1', '七里香');
			const t2 = makeTrack('t-join-2', '晴天');
			controller.warmUp({
				queueItems: [t1, t2],
				queueIndex: 0,
				repeatMode: 'off',
				contextLabel: '测试歌单',
				currentTrack: t1,
			});
			await new Promise((resolve) => setTimeout(resolve, 10));
			assert.equal(planCalls, 1, 'warmUp should kick off batch playlist plan immediately');

			const transition = controller.transitionToTrack({
				track: t2,
				previousTrack: t1,
				context: makeContext({ isNewContext: false, label: '测试歌单' }),
				startMusic: async () => {},
				wasPlaying: false,
				queueTracks: [t1, t2],
				trackIndex: 1,
			});
			await new Promise((resolve) => setTimeout(resolve, 10));
			assert.equal(planCalls, 1, 'transitionToTrack must join in-flight playlist plan, not duplicate it');

			releasePlan();
			await transition;
			assert.equal(planCalls, 1);
			const speaking = statuses.find((s) => s.phase === 'speaking');
			assert.equal(speaking?.script, 'joined-script-t-join-2');
			assert.equal(speaking?.usedLlm, true);
		} finally {
			controller.dispose();
		}
	});

	it('warmUp() pre-warms weather and synthesizes 2-track lookahead TTS from the batch playlist plan', async () => {
		const backend = createBackend();
		const voice = createVoiceEngine();
		let weatherCalls = 0;
		let planCalls = 0;
		const { controller } = createController({
			config: makeRadioConfig({ includeNews: false }),
			backend,
			voice,
			daily: createDailyStore({ needSlotGreeting: false, needDailyBrief: true }),
			fetchWeatherFn: async () => {
				weatherCalls += 1;
				return { city: '上海', condition: '晴', tempC: 22 };
			},
			generatePlaylistPlanFn: async (params) => {
				planCalls += 1;
				return {
					key: params.key,
					opening: 'warm-opening',
					transitions: { 't-warm-2': 'warm-t2', 't-warm-3': 'warm-t3' },
					closing: 'warm-closing',
					usedLlm: true,
					createdAt: Date.now(),
				};
			},
		});
		try {
			const t1 = makeTrack('t-warm-1', '歌1');
			const t2 = makeTrack('t-warm-2', '歌2');
			const t3 = makeTrack('t-warm-3', '歌3');
			controller.warmUp({
				queueItems: [t1, t2, t3],
				queueIndex: 0,
				repeatMode: 'off',
				contextLabel: '歌单',
				currentTrack: t1,
			});
			await new Promise((resolve) => setTimeout(resolve, 40));
			assert.ok(weatherCalls >= 1, 'expected weather to be pre-warmed');
			assert.equal(planCalls, 1, 'expected a single batch playlist plan call');
			assert.ok(voice.state.synthesizeCalls >= 2, 'expected TTS prefetch for t2 and t3');
		} finally {
			controller.dispose();
		}
	});

	it('renders compact live DJ capsule with click-to-expand transcript and preparing debounce', () => {
		const html = fs.readFileSync(path.join(ROOT, 'media/view/index.html'), 'utf8');
		assert.match(html, /id="radio-banner-bar"/);
		assert.match(html, /class="radio-dj-orb"/);
		assert.match(html, /class="radio-eq-bars"/);
		assert.match(html, /id="radio-transcript"/);

		const mainJs = fs.readFileSync(path.join(ROOT, 'media/view/main.js'), 'utf8');
		assert.match(mainJs, /let radioTranscriptExpanded = false;/);
		assert.match(mainJs, /let radioPrepareShowTimer = null;/);
		assert.match(mainJs, /banner\.classList\.toggle\('is-expanded', expanded\)/);

		const css = fs.readFileSync(path.join(ROOT, 'media/view/style.css'), 'utf8');
		assert.match(css, /\.radio-dj-orb\s*\{/);
		assert.match(css, /\.radio-eq-bars\s*\{/);
		assert.match(css, /\.radio-banner\.is-expanded\s*\{/);
	});
});

describe('Run 18 batch playlist script planning, closing farewell, and news removal', () => {
	it('generatePlaylistRadioPlan() sends one batch LLM request for opening, ordered transitions, and closing without news', async () => {
		const calls = [];
		globalThis.fetch = async (url, init) => {
			calls.push({ url, init });
			return {
				ok: true,
				status: 200,
				text: async () =>
					JSON.stringify({
						choices: [
							{
								message: {
									role: 'assistant',
									content: JSON.stringify({
										opening: '晚上好，欢迎来到Code FM，先听周杰伦的《晴天》。',
										transitions: [
											'听完晴天，接着换首轻快的《稻香》。',
											'最后一首送上陈奕迅的《十年》。',
										],
										closing: '今天的歌单到这里就全部播完啦，晚安，下次见。',
									}),
								},
							},
						],
					}),
			};
		};

		const tracks = [
			makeTrack('p1', '晴天', '周杰伦'),
			makeTrack('p2', '稻香', '周杰伦'),
			makeTrack('p3', '十年', '陈奕迅'),
		];
		const plan = await generatePlaylistRadioPlan({
			key: 'test-plan-1',
			config: makeRadioConfig({
				llmBaseUrl: 'https://llm.example.com/v1',
				llmApiKey: 'sk-batch-test',
				llmModel: 'deepseek-chat',
			}),
			tracks,
			context: makeContext({ label: '深夜民谣', trackCount: 3, isNewContext: true }),
			greeting: {
				needSlotGreeting: true,
				needDailyBrief: true,
				slot: 'evening',
				dateText: '12月23日',
				weekdayText: '星期三',
				timeText: '21点45分',
				weather: { city: '上海', condition: '多云', tempC: 12 },
				news: [{ title: '不该出现的新闻', source: '36氪' }],
			},
		});

		assert.equal(calls.length, 1, 'must make exactly one LLM request for the whole playlist');
		const sentBody = JSON.parse(calls[0].init.body);
		const userMsg = sentBody.messages[1].content;
		assert.ok(userMsg.includes('1. 周杰伦 - 《晴天》'));
		assert.ok(userMsg.includes('2. 周杰伦 - 《稻香》'));
		assert.ok(userMsg.includes('3. 陈奕迅 - 《十年》'));
		assert.ok(!userMsg.includes('不该出现的新闻'), 'news must not be sent in playlist prompt');

		assert.equal(plan.usedLlm, true);
		assert.equal(plan.opening, '晚上好，欢迎来到Code FM，先听周杰伦的《晴天》。');
		assert.equal(plan.transitions.p2, '听完晴天，接着换首轻快的《稻香》。');
		assert.equal(plan.transitions.p3, '最后一首送上陈奕迅的《十年》。');
		assert.equal(plan.closing, '今天的歌单到这里就全部播完啦，晚安，下次见。');
	});

	it('RadioController uses a single batch playlist plan across all songs and speaks closing farewell at the end', async () => {
		const backend = createBackend({ initialVolume: 0.9 });
		const voice = createVoiceEngine();
		let planCalls = 0;
		let singleScriptCalls = 0;
		const tracks = [
			makeTrack('b1', '第一首', '歌手A'),
			makeTrack('b2', '第二首', '歌手B'),
			makeTrack('b3', '第三首', '歌手C'),
		];
		const { controller, statuses } = createController({
			config: makeRadioConfig({ transitionStyle: 'serial' }),
			backend,
			voice,
			daily: createDailyStore({ needSlotGreeting: true, needDailyBrief: false }),
			generateScriptFn: async () => {
				singleScriptCalls += 1;
				return { script: 'unexpected-single', usedLlm: false, segmentKind: 'track-intro' };
			},
			generatePlaylistPlanFn: async (params) => {
				planCalls += 1;
				return {
					key: params.key,
					opening: '整单开场词：第一首来啦',
					transitions: {
						b2: '衔接词：接下来是第二首',
						b3: '衔接词：最后送上第三首',
					},
					closing: '告别语：歌单播完啦，下次见',
					usedLlm: true,
					createdAt: Date.now(),
				};
			},
		});

		try {
			await controller.transitionToTrack({
				track: tracks[0],
				context: makeContext({ label: '测试专辑', trackCount: 3, isNewContext: true }),
				startMusic: async () => {},
				wasPlaying: false,
				queueTracks: tracks,
				trackIndex: 0,
			});
			await controller.transitionToTrack({
				track: tracks[1],
				previousTrack: tracks[0],
				context: makeContext({ label: '测试专辑', trackCount: 3, isNewContext: false }),
				startMusic: async () => {},
				wasPlaying: true,
				queueTracks: tracks,
				trackIndex: 1,
			});
			await controller.transitionToTrack({
				track: tracks[2],
				previousTrack: tracks[1],
				context: makeContext({ label: '测试专辑', trackCount: 3, isNewContext: false }),
				startMusic: async () => {},
				wasPlaying: true,
				queueTracks: tracks,
				trackIndex: 2,
			});
			await controller.playClosingBroadcast(tracks[2], undefined, '测试专辑');

			assert.equal(planCalls, 1, 'only one batch playlist LLM plan call should be made for the whole playlist');
			assert.equal(singleScriptCalls, 0, 'per-track single LLM calls should not be needed');

			const spokenScripts = statuses
				.filter((s) => s.phase === 'speaking')
				.map((s) => ({ kind: s.segmentKind, script: s.script }));
			assert.deepEqual(spokenScripts, [
				{ kind: 'slot-greeting', script: '整单开场词：第一首来啦' },
				{ kind: 'track-intro', script: '衔接词：接下来是第二首' },
				{ kind: 'track-intro', script: '衔接词：最后送上第三首' },
				{ kind: 'closing', script: '告别语：歌单播完啦，下次见' },
			]);
			assert.equal(backend.state.volume, 0.9);
			assert.equal(controller.getStatus().phase, 'idle');
		} finally {
			controller.dispose();
		}
	});

	it('buildFallbackPlaylistPlan() generates complete opening, transitions, and closing offline', () => {
		const tracks = [makeTrack('f1', '歌A', '艺人A'), makeTrack('f2', '歌B', '艺人B')];
		const plan = buildFallbackPlaylistPlan({
			key: 'fb-1',
			config: makeRadioConfig(),
			tracks,
			context: makeContext({ label: '复古金曲', trackCount: 2, isNewContext: true }),
			greeting: {
				needSlotGreeting: false,
				needDailyBrief: false,
				slot: 'evening',
				dateText: '12月23日',
				weekdayText: '星期三',
				timeText: '22点00分',
			},
		});
		assert.equal(plan.usedLlm, false);
		assert.ok(plan.opening.includes('歌A'));
		assert.ok(plan.transitions.f2.includes('歌B'));
		assert.ok(plan.closing.includes('复古金曲'));
		assert.ok(buildFallbackClosing(makeRadioConfig(), makeContext({ label: '复古金曲' }), tracks[1], 1).includes('歌B'));
	});
});

describe('Run 19 Pi-style settings workspace and multi-provider TTS profiles', () => {
	it('normalizeTtsProviders() & mergeTtsProvidersPatch() preserve keys across switches and sync active backend', () => {
		assert.equal(inferTtsProviderName('edge'), 'Edge 免费语音');
		assert.equal(inferTtsProviderName('dashscope'), '阿里云百炼语音');
		assert.equal(inferTtsProviderName('openai', 'https://api.siliconflow.cn/v1'), '硅基流动语音');

		const normalized = normalizeTtsProviders([
			{
				id: 'tts-edge',
				name: 'Edge 免费语音',
				provider: 'edge',
				baseUrl: '',
				apiKey: '',
				region: '',
				style: '',
				model: '',
				voice: 'zh-CN-XiaoxiaoNeural',
			},
			{
				id: 'tts-dash',
				name: '阿里云百炼',
				provider: 'dashscope',
				baseUrl: '',
				apiKey: 'sk-dash-secret',
				region: '',
				style: '',
				model: 'qwen-audio-3.1-tts-flash',
				voice: 'longanhuan_v3.1',
			},
		]);
		assert.equal(normalized.length, 2);

		const switched = mergeTtsProvidersPatch(
			{
				ttsProviders: normalized,
				activeTtsProviderId: 'tts-edge',
				ttsProvider: 'edge',
				ttsBaseUrl: '',
				ttsApiKey: '',
				ttsRegion: '',
				ttsStyle: '',
				ttsModel: '',
				ttsVoice: 'zh-CN-XiaoxiaoNeural',
			},
			{
				activeTtsProviderId: 'tts-dash',
				ttsProviders: [
					{ id: 'tts-edge', name: 'Edge 免费语音', provider: 'edge', voice: 'zh-CN-XiaoxiaoNeural' },
					{
						id: 'tts-dash',
						name: '阿里云百炼',
						provider: 'dashscope',
						model: 'qwen-audio-3.1-tts-plus',
						voice: 'longxiaochun_v3.1',
					},
				],
			},
		);
		assert.equal(switched.activeTtsProviderId, 'tts-dash');
		assert.equal(switched.ttsProvider, 'dashscope');
		assert.equal(switched.ttsApiKey, 'sk-dash-secret');
		assert.equal(switched.ttsModel, 'qwen-audio-3.1-tts-plus');
		assert.equal(switched.ttsVoice, 'longxiaochun_v3.1');
		assert.equal(switched.ttsProviders[1].apiKey, 'sk-dash-secret');

		const cleared = mergeTtsProvidersPatch(switched, {
			activeTtsProviderId: 'tts-dash',
			ttsProviders: [
				{ id: 'tts-edge', name: 'Edge 免费语音', provider: 'edge', voice: 'zh-CN-XiaoxiaoNeural' },
				{
					id: 'tts-dash',
					name: '阿里云百炼',
					provider: 'dashscope',
					model: 'qwen-audio-3.1-tts-plus',
					voice: 'longxiaochun_v3.1',
					clearApiKey: true,
				},
			],
		});
		assert.equal(cleared.ttsApiKey, '');
		assert.equal(cleared.ttsProviders[1].apiKey, '');
	});

	it('probeRadioService() isolates saved TTS API keys by providerId across profiles', async () => {
		const savedConfig = makeRadioConfig({
			ttsProvider: 'dashscope',
			ttsApiKey: 'sk-dash-saved',
			ttsProviders: [
				{
					id: 'tts-dash-1',
					name: '百炼主账号',
					provider: 'dashscope',
					baseUrl: '',
					apiKey: 'sk-dash-saved',
					region: '',
					style: '',
					model: 'qwen-audio-3.1-tts-flash',
					voice: 'longanhuan_v3.1',
				},
				{
					id: 'tts-dash-2',
					name: '百炼备用空Key',
					provider: 'dashscope',
					baseUrl: '',
					apiKey: '',
					region: '',
					style: '',
					model: 'qwen-audio-3.1-tts-flash',
					voice: 'longanhuan_v3.1',
				},
			],
			activeTtsProviderId: 'tts-dash-1',
		});

		let seenAuth = '';
		const okRes = await probeRadioService(
			{ target: 'tts', providerId: 'tts-dash-1', provider: 'dashscope', baseUrl: '', apiKey: '' },
			savedConfig,
			{
				fetchImpl: async (_url, init) => {
					seenAuth = String(init?.headers?.Authorization || init?.headers?.authorization || '');
					return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ id: 'qwen-audio-3.1-tts-flash' }] }) };
				},
			},
		);
		assert.equal(seenAuth, 'Bearer sk-dash-saved');
		assert.equal(okRes.ok, true);

		const emptyDashRes = await probeRadioService(
			{ target: 'tts', providerId: 'tts-dash-2', provider: 'dashscope', baseUrl: '', apiKey: '' },
			savedConfig,
			{
				fetchImpl: async () => {
					throw new Error('should not send network request when profile has empty key');
				},
			},
		);
		assert.equal(emptyDashRes.modelsSource, 'none');

		const savedAzureConfig = makeRadioConfig({
			ttsProvider: 'azure',
			ttsApiKey: 'az-key-1',
			ttsProviders: [
				{
					id: 'tts-az-1',
					name: 'Azure 主账号',
					provider: 'azure',
					baseUrl: '',
					apiKey: 'az-key-1',
					region: 'eastasia',
					style: '',
					model: '',
					voice: 'zh-CN-XiaoxiaoNeural',
				},
				{
					id: 'tts-az-2',
					name: 'Azure 空Key',
					provider: 'azure',
					baseUrl: '',
					apiKey: '',
					region: 'eastasia',
					style: '',
					model: '',
					voice: 'zh-CN-XiaoxiaoNeural',
				},
			],
			activeTtsProviderId: 'tts-az-1',
		});
		const emptyAzRes = await probeRadioService(
			{ target: 'tts', providerId: 'tts-az-2', provider: 'azure', region: 'eastasia', apiKey: '' },
			savedAzureConfig,
			{
				fetchImpl: async () => {
					throw new Error('should not leak az-key-1 to tts-az-2');
				},
			},
		);
		assert.equal(emptyAzRes.ok, false);
		assert.match(emptyAzRes.error || emptyAzRes.summary, /Key/);
	});

	it('wires Pi-style settings sidebar, LLM & TTS provider studios, and package.json config schema', () => {
		const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
		const props = pkg.contributes.configuration.properties;
		assert.ok(props['music.radio.ttsProviders'], 'package.json must declare music.radio.ttsProviders');
		assert.ok(props['music.radio.activeTtsProviderId'], 'package.json must declare music.radio.activeTtsProviderId');

		const extSource = fs.readFileSync(path.join(ROOT, 'src/extension.ts'), 'utf8');
		assert.match(extSource, /radio\.ttsProviders/);
		assert.match(extSource, /radio\.activeTtsProviderId/);
		assert.match(extSource, /mergeTtsProvidersPatch/);
		assert.match(extSource, /type: 'previewRadioVoice'; patch\?: RadioConfigPatch; providerId\?: string/);

		const mainSource = fs.readFileSync(path.join(ROOT, 'media/view/main.js'), 'utf8');
		assert.match(mainSource, /settings-sidebar/);
		assert.match(mainSource, /provider-studio/);
		assert.match(mainSource, /radio-overview-grid/);
		assert.match(mainSource, /radio-llm-activate-btn/);
		assert.match(mainSource, /radio-tts-provider-bar/);
		assert.match(mainSource, /radio-tts-activate-btn/);
		assert.match(mainSource, /RADIO_TTS_PROVIDER_PRESETS/);

		const cssSource = fs.readFileSync(path.join(ROOT, 'media/view/style.css'), 'utf8');
		assert.match(cssSource, /\.settings-page > \.settings-shell/);
		assert.match(cssSource, /\.provider-studio \{/);
		assert.match(cssSource, /\.provider-list-item\.is-selected/);
		assert.match(cssSource, /\.radio-overview-card/);
	});
});

describe('Run 20 ElevenLabs TTS adapter and extensible provider registries', () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	it('TTS provider registry registers ElevenLabs and all core providers cleanly', () => {
		const ids = listTtsProviderAdapters().map((a) => a.id);
		for (const expected of ['edge', 'azure', 'google', 'dashscope', 'elevenlabs', 'openai', 'system']) {
			assert.ok(ids.includes(expected), `registry missing TTS adapter ${expected}`);
			assert.equal(isValidTtsProvider(expected), true);
		}
		assert.equal(isValidTtsProvider('unknown-engine'), false);
		assert.equal(typeof registerTtsProviderAdapter, 'function');
		assert.equal(normalizeElevenLabsBaseUrl(''), 'https://api.elevenlabs.io');
		assert.equal(normalizeElevenLabsBaseUrl('https://proxy.example.com/v1/text-to-speech/abc'), 'https://proxy.example.com');
		assert.equal(resolveElevenLabsVoice('zh-CN-XiaoxiaoNeural'), '21m00Tcm4TlvDq8ikWAM');
		assert.equal(resolveElevenLabsVoice('myCustomVoiceId123'), 'myCustomVoiceId123');
		assert.ok(ELEVENLABS_MODELS.length >= 3);
		assert.ok(ELEVENLABS_VOICES.length >= 6);
		assert.equal(getTtsProviderAdapter('elevenlabs').displayName, 'ElevenLabs');
	});

	it('RadioVoiceEngine synthesizes via ElevenLabs xi-api-key endpoint and retries without speed on HTTP 422', async () => {
		const calls = [];
		const fakeMp3 = Buffer.from('ID3-elevenlabs-audio-payload');
		globalThis.fetch = async (url, init) => {
			calls.push({ url: String(url), headers: init?.headers, body: JSON.parse(String(init?.body || '{}')) });
			if (calls.length === 1) {
				return {
					ok: false,
					status: 422,
					text: async () => JSON.stringify({ detail: { status: 'invalid_speed', message: 'speed not supported' } }),
				};
			}
			return {
				ok: true,
				status: 200,
				arrayBuffer: async () => fakeMp3.buffer.slice(fakeMp3.byteOffset, fakeMp3.byteOffset + fakeMp3.byteLength),
			};
		};
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'radio-el-'));
		const engine = new RadioVoiceEngine({ windowsAudioScriptPath: '', cacheDir: tmpDir });
		try {
			const clip = await engine.synthesize(
				'欢迎来到深夜电台',
				makeRadioConfig({
					ttsProvider: 'elevenlabs',
					ttsApiKey: 'sk_eleven_secret',
					ttsBaseUrl: 'https://proxy.eleven.test/v1',
					ttsModel: 'eleven_flash_v2_5',
					ttsVoice: 'EXAVITQu4vr4xnSDxMaL',
					ttsSpeed: 1.15,
				}),
			);
			assert.equal(calls.length, 2, 'should retry once without speed on HTTP 422');
			assert.equal(
				calls[0].url,
				'https://proxy.eleven.test/v1/text-to-speech/EXAVITQu4vr4xnSDxMaL?output_format=mp3_44100_128',
			);
			assert.equal(calls[0].headers['xi-api-key'], 'sk_eleven_secret');
			assert.equal(calls[0].body.model_id, 'eleven_flash_v2_5');
			assert.equal(calls[0].body.voice_settings.speed, 1.15);
			assert.equal(calls[1].body.voice_settings.speed, undefined);
			assert.ok(clip.path && fs.existsSync(clip.path));
			assert.match(clip.engineLabel, /ElevenLabs/);
			assert.deepEqual(fs.readFileSync(clip.path), fakeMp3);
		} finally {
			engine.dispose();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('probeRadioService() probes ElevenLabs /v1/voices and /v1/models with xi-api-key and prioritizes cloned voices', async () => {
		const requested = [];
		const res = await probeRadioService(
			{
				target: 'tts',
				provider: 'elevenlabs',
				baseUrl: '',
				apiKey: 'sk_el_probe',
			},
			makeRadioConfig(),
			{
				fetchImpl: async (url, init) => {
					requested.push({ url: String(url), key: init?.headers?.['xi-api-key'] });
					if (String(url).endsWith('/v1/voices')) {
						return {
							ok: true,
							status: 200,
							text: async () =>
								JSON.stringify({
									voices: [
										{ voice_id: 'pre-1', name: 'Rachel', category: 'premade', labels: { gender: 'female' } },
										{ voice_id: 'clone-1', name: 'My DJ Voice', category: 'cloned', labels: { accent: 'chinese' } },
									],
								}),
						};
					}
					return {
						ok: true,
						status: 200,
						text: async () =>
							JSON.stringify([
								{ model_id: 'eleven_multilingual_v2', name: 'Eleven Multilingual v2', can_do_text_to_speech: true },
								{ model_id: 'eleven_sts_only', name: 'STS Only', can_do_text_to_speech: false },
							]),
					};
				},
			},
		);
		assert.equal(res.ok, true);
		assert.equal(res.provider, 'elevenlabs');
		assert.equal(res.voicesSource, 'api');
		assert.equal(res.modelsSource, 'api');
		assert.equal(res.voices[0].value, 'clone-1', 'cloned voices should appear before premade voices');
		assert.equal(res.models.length, 1, 'non-TTS models should be filtered out');
		assert.equal(res.models[0].value, 'eleven_multilingual_v2');
		assert.ok(requested.every((r) => r.key === 'sk_el_probe'));
	});

	it('LLM protocol registry supports OpenAI-compatible and Anthropic native /v1/messages + /v1/models', async () => {
		assert.equal(typeof registerLlmProtocolAdapter, 'function');
		assert.equal(resolveLlmProtocol('https://api.openai.com/v1'), 'openai-compatible');
		assert.equal(resolveLlmProtocol('https://api.anthropic.com'), 'anthropic');

		const anthropic = getLlmProtocolAdapter('https://api.anthropic.com');
		const req = anthropic.buildChatRequest({
			baseUrl: 'https://api.anthropic.com',
			apiKey: 'sk-ant-test',
			model: 'claude-3-5-haiku-latest',
			messages: [
				{ role: 'system', content: '你是电台主播' },
				{ role: 'user', content: '打个招呼' },
			],
			maxTokens: 256,
		});
		assert.equal(req.url, 'https://api.anthropic.com/v1/messages');
		assert.equal(req.headers['x-api-key'], 'sk-ant-test');
		assert.equal(req.headers['anthropic-version'], '2023-06-01');
		const parsedBody = JSON.parse(req.body);
		assert.equal(parsedBody.system, '你是电台主播');
		assert.equal(parsedBody.messages.length, 1);

		const parsedRes = anthropic.parseChatResponse(
			JSON.stringify({
				id: 'msg_1',
				type: 'message',
				content: [{ type: 'text', text: '晚上好，欢迎收听。' }],
			}),
		);
		assert.equal(parsedRes.content, '晚上好，欢迎收听。');

		const testRes = await testLlmConnection(
			{
				baseUrl: 'https://api.anthropic.com',
				apiKey: 'sk-ant-test',
				model: 'claude-3-5-haiku-latest',
			},
			makeRadioConfig(),
			{
				fetchImpl: async (url, init) => {
					assert.equal(String(url), 'https://api.anthropic.com/v1/messages');
					assert.equal(init?.headers?.['x-api-key'], 'sk-ant-test');
					return {
						ok: true,
						status: 200,
						text: async () => JSON.stringify({ content: [{ type: 'text', text: '收到' }] }),
					};
				},
			},
		);
		assert.equal(testRes.ok, true);
		assert.equal(testRes.reply, '收到');
	});

	it('wires ElevenLabs into package.json schema and Webview declarative RADIO_TTS_PROVIDER_SPECS', () => {
		const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
		assert.ok(pkg.contributes.configuration.properties['music.radio.ttsProvider'].enum.includes('elevenlabs'));
		assert.ok(
			pkg.contributes.configuration.properties['music.radio.ttsProviders'].items.properties.provider.enum.includes(
				'elevenlabs',
			),
		);
		const mainSource = fs.readFileSync(path.join(ROOT, 'media/view/main.js'), 'utf8');
		assert.match(mainSource, /const RADIO_TTS_PROVIDER_SPECS = \{/);
		assert.match(mainSource, /RADIO_ELEVENLABS_MODELS/);
		assert.match(mainSource, /RADIO_ELEVENLABS_VOICES/);
		assert.match(mainSource, /key: 'elevenlabs'/);
		assert.match(mainSource, /key: 'anthropic'/);
	});
});

describe('Run 21 playlist switch playback integrity after AI radio intro', () => {
	it('RadioController rethrows startMusic failures instead of swallowing them or double-calling startMusic', async () => {
		const backend = createBackend();
		const voice = createVoiceEngine();
		const { controller } = createController({
			config: makeRadioConfig({ transitionStyle: 'serial' }),
			backend,
			voice,
			daily: createDailyStore({ needSlotGreeting: false, needDailyBrief: false }),
		});
		let startCalls = 0;
		try {
			await assert.rejects(
				controller.transitionToTrack({
					track: makeTrack('new-pl-1', '新歌单第一首'),
					previousTrack: makeTrack('old-1', '之前的歌'),
					context: makeContext({ label: '新歌单', isNewContext: true }),
					wasPlaying: true,
					startMusic: async () => {
						startCalls += 1;
						throw new Error('未在 macOS 资料库中找到曲目');
					},
				}),
				/未在 macOS 资料库中找到曲目/,
			);
			assert.equal(startCalls, 1, 'startMusic must not be retried blindly when it explicitly fails');
			assert.equal(backend.state.volume, 0.9, 'volume should still be restored on startMusic failure');
			assert.equal(controller.getStatus().phase, 'idle');
		} finally {
			controller.dispose();
		}
	});

	it('guards queue index against stale pushes during radio transition and prevents JXA_OPEN_CATALOG_SONG from resuming the old track', () => {
		const extSrc = fs.readFileSync(path.join(ROOT, 'src/extension.ts'), 'utf8');
		assert.match(extSrc, /const radioTransitioning = Boolean\(radioController\?\.isTransitioning\(\)\);/);
		assert.match(extSrc, /if \(state\?\.trackId && !radioTransitioning\)/);
		assert.match(extSrc, /const targetIndex = queue\.currentIndex;/);
		assert.match(extSrc, /const targetTracks = \[\.\.\.queue\.items\];/);
		assert.match(extSrc, /queue\.jump\(targetIndex\);\s*emitOptimisticTrack\(first, targetIndex\);\s*await backend\?\.setQueue\(targetTracks, targetIndex,/);

		const macSrc = fs.readFileSync(path.join(ROOT, 'src/play/macos-music-backend.ts'), 'utf8');
		assert.match(macSrc, /if \(switched && ps !== "playing"\)/, 'must only call app.play() when currentTrack actually switched');
		assert.match(macSrc, /nativeTitle: track\.nativeTitle \|\| ''/);
		assert.match(macSrc, /cls !== "subscriptionPlaylist" && cls !== "userPlaylist"/);

		const swiftSrc = fs.readFileSync(path.join(ROOT, 'bridge/macos-music-helper.swift'), 'utf8');
		assert.match(swiftSrc, /every user playlist/);
		assert.match(swiftSrc, /every subscription playlist/);
		assert.match(swiftSrc, /req\["nativeTitle"\]/);
	});
});

describe('Run 22 Mufaced Transparent Crystal CD Jewel Case 3D Album Flow', () => {
	it('wires crystal albumView across package.json, extension.ts, index.html, and Settings Appearance picker', () => {
		const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
		assert.ok(pkg.contributes.configuration.properties['music.albumView'].enum.includes('crystal'));

		const extSrc = fs.readFileSync(path.join(ROOT, 'src/extension.ts'), 'utf8');
		assert.match(extSrc, /rawAlbumView === 'crystal'/);
		assert.match(extSrc, /value: 'grid' \| 'coverflow' \| 'shelf' \| 'tape' \| 'crystal'/);

		const htmlSrc = fs.readFileSync(path.join(ROOT, 'media/view/index.html'), 'utf8');
		assert.match(htmlSrc, /<symbol id="ic-crystal"/);
		assert.doesNotMatch(htmlSrc, /id="album-view-toggle"/, 'album view switcher should only live in Settings');
		assert.doesNotMatch(htmlSrc, /id="now-style-toggle"/, 'now playing style switcher should only live in Settings');

		const mainSrc = fs.readFileSync(path.join(ROOT, 'media/view/main.js'), 'utf8');
		assert.match(mainSrc, /value: 'crystal', title: '透明 CD 盒'/);
		assert.match(mainSrc, /view === 'crystal'/);
		assert.doesNotMatch(mainSrc, /cf-scrubber/, '3D Flow views must not render a bottom scrubber slider');
	});

	it('replicates Mufaced isometric diagonal staircase geometry, focus pull-out, and opening spread in cfTransform', () => {
		const mainSrc = fs.readFileSync(path.join(ROOT, 'media/view/main.js'), 'utf8');
		const start = mainSrc.indexOf('function smoothstep(');
		const end = mainSrc.indexOf('class CoverFlow {');
		assert.ok(start > 0 && end > start, 'cfTransform source block should exist');
		const snippet = `const CF_HALF = 7;\n${mainSrc.slice(start, end)}\nreturn cfTransform;`;
		const cfTransform = new Function(snippet)();

		const H = 200;
		const center = cfTransform(0, H, 'crystal', 0);
		assert.equal(center.rx, -28);
		assert.equal(center.ry, -41);
		assert.equal(center.perspective, 12000);
		assert.equal(center.scale, 1);
		assert.equal(center.opacity, 1);
		assert.ok(Math.abs(center.x - H * 0.33) < 0.01, 'focused crystal case pulls out +0.33*H in X');
		assert.ok(Math.abs(center.y - H * 0.21) < 0.01, 'focused crystal case pulls out +0.21*H in Y');

		const backOne = cfTransform(1, H, 'crystal', 0);
		assert.ok(Math.abs(backOne.x - H * 0.43) < 0.01, 'k=+1 steps +0.43*H up-right');
		assert.ok(Math.abs(backOne.y - -H * 0.37) < 0.01, 'k=+1 steps -0.37*H up-right');
		assert.equal(backOne.z, -28);

		const openingHero = cfTransform(0, H, 'crystal', 2);
		assert.equal(openingHero.rx, -4);
		assert.equal(openingHero.ry, -6);
		assert.equal(openingHero.perspective, 1600);
		assert.equal(openingHero.scale, 1.06);
		assert.equal(openingHero.z, 72);
		assert.equal(openingHero.opacity, 1);

		const openingNeighbor = cfTransform(1, H, 'crystal', -2);
		assert.ok(openingNeighbor.x > backOne.x + H * 0.55, 'opening spreads top-right neighbors clear');
		assert.ok(openingNeighbor.y < backOne.y - H * 0.4, 'opening spreads top-right neighbors upward');
		assert.equal(openingNeighbor.opacity, 0.26);
	});

	it('wires hollow crystal case layers, 3-stage CD extraction & symmetrical return, and balanced CSS', () => {
		const mainSrc = fs.readFileSync(path.join(ROOT, 'media/view/main.js'), 'utf8');
		assert.match(mainSrc, /cf-crystal-box/);
		assert.match(mainSrc, /cf-crystal-tray/);
		assert.match(mainSrc, /cf-crystal-disc-overlay/);
		assert.match(mainSrc, /cf-crystal-wall-top/);
		assert.match(mainSrc, /cf-crystal-spine-thumb/);
		assert.match(mainSrc, /cf-crystal-rail/);
		assert.match(mainSrc, /cf-crystal-lid-lip-right/);
		assert.match(mainSrc, /cf-crystal-info-title/);
		assert.match(mainSrc, /function getCrystalTextures\(/);
		assert.match(mainSrc, /function buildCrystalDiscHtml\(/);
		assert.match(mainSrc, /function runCrystalCdReturnTransition\(/);
		assert.match(mainSrc, /viewMode === 'crystal' && returnFly\.isCrystalCd/);
		assert.match(mainSrc, /viewMode === 'crystal' \? 'crystal-cd'/);

		const cssSrc = fs.readFileSync(path.join(ROOT, 'media/view/style.css'), 'utf8');
		assert.match(cssSrc, /\.cf-wrap\.is-crystal/);
		assert.match(cssSrc, /rotateY\(-115deg\)/);
		assert.match(cssSrc, /\.cf-crystal-info\s*\{[\s\S]*?rotateX\(-28deg\) rotateY\(-41deg\)/);
		assert.match(cssSrc, /body\.vscode-light \.cf-wrap\.is-crystal/);
		assert.match(cssSrc, /\.hero-crystal-disc\.crystal-cd-fly/);

		let depth = 0;
		for (const ch of cssSrc) {
			if (ch === '{') {
				depth += 1;
			} else if (ch === '}') {
				depth -= 1;
				assert.ok(depth >= 0, 'CSS braces must never underflow');
			}
		}
		assert.equal(depth, 0, 'media/view/style.css must have balanced braces');
	});
});

describe('Run 23 Windows playback parity fixes and 3D Flow macOS performance optimizations', () => {
	it('guards Windows daemon queue sync, optimisticTarget, jump/skip snapshots, PowerShell bridges, and MusicKit jump drift', () => {
		const extSrc = fs.readFileSync(path.join(ROOT, 'src/extension.ts'), 'utf8');
		assert.match(
			extSrc,
			/unsubQueueSync = backend\.onQueueSync\?\.\([\s\S]{0,220}if \(radioController\?\.isTransitioning\(\)\) \{/,
			'Windows daemon onQueueSync must not overwrite newly selected playlist during AI Radio transition',
		);
		assert.match(
			extSrc,
			/runtime\?\.id === 'windows-app' && !radioTransitioning && !!state && !state\.loading/,
			'Windows optimisticTarget must not be cleared by stale SMTC ticks during AI Radio transition',
		);
		assert.match(
			extSrc,
			/queue\.jump\(idx\);\s*emitOptimisticTrack\(activeTrack, idx\);\s*await backend\?\.jump\(idx, targetTracks\);/,
			'skip() must snapshot targetTracks and re-sync queue.jump inside startMusic',
		);
		assert.match(
			extSrc,
			/queue\.jump\(index\);\s*emitOptimisticTrack\(track, index\);\s*await backend\?\.jump\(index, targetTracks\);/,
			'case jump must snapshot targetTracks and re-sync queue.jump inside startMusic',
		);

		const winBridgePs1 = fs.readFileSync(path.join(ROOT, 'bridge/windows-music-bridge.ps1'), 'utf8');
		assert.match(
			winBridgePs1,
			/throw "Apple Music client did not switch to target track: \$title"/,
			'Windows Play-Track must throw instead of calling TryPlayAsync() on the old paused track',
		);
		assert.match(
			winBridgePs1,
			/if \(\$switchedToTarget -and \$state -and \$state\.session -and \$state\.status -eq 'Paused'\)/,
			'Windows Play-Track must only call TryPlayAsync() when the track actually switched',
		);

		const winRadioPs1 = fs.readFileSync(path.join(ROOT, 'bridge/windows-radio-audio.ps1'), 'utf8');
		assert.match(
			winRadioPs1,
			/throw "mci play failed/,
			'Windows radio MCI play must check LastError and throw on failure',
		);

		const mkSrc = fs.readFileSync(path.join(ROOT, 'src/play/musickit-backend.ts'), 'utf8');
		assert.match(mkSrc, /const windowDrifted =/, 'MusicKitBackend.jump must detect drifted queueWindow');

		const swiftSrc = fs.readFileSync(path.join(ROOT, 'bridge/macos-music-helper.swift'), 'utf8');
		assert.doesNotMatch(
			swiftSrc,
			/repeat with up in\b/,
			'AppleScript must never use reserved constant `up` as a loop variable',
		);
		assert.match(swiftSrc, /repeat with usrPl in \(every user playlist\)/);
		assert.match(swiftSrc, /repeat with subPl in \(every subscription playlist\)/);
	});

	it('optimizes 3D Flow GPU layers, ambient blur fill-rate, full-bleed immersive layout, and scroll-time work', () => {
		const mainSrc = fs.readFileSync(path.join(ROOT, 'media/view/main.js'), 'utf8');
		assert.match(mainSrc, /has-lowres-fallback/);
		assert.match(mainSrc, /mzstatic\\\.com/);
		assert.match(mainSrc, /function getCrystalTextures\(/);
		assert.match(mainSrc, /scheduleSettledUpdates\(\)/);
		assert.match(mainSrc, /this\.crystalHalf = Math\.max\(4/);

		const cssSrc = fs.readFileSync(path.join(ROOT, 'media/view/style.css'), 'utf8');
		assert.match(cssSrc, /\.cf-ambient-fallback/);
		assert.match(cssSrc, /\.cf-stage\s*\{\s*position:\s*absolute;\s*inset:\s*0;/);
		assert.match(cssSrc, /\.main\.is-coverflow\s*\{[\s\S]{0,160}padding:\s*0 !important/);
		assert.match(cssSrc, /\.main\.is-coverflow \.head\s*\{[\s\S]{0,160}position:\s*absolute/);
		assert.match(cssSrc, /\.cf-wrap\s*\{[\s\S]{0,160}border-radius:\s*0/);
		assert.doesNotMatch(
			cssSrc,
			/\.hero-crystal-disc\.crystal-cd-fly\s*\{[\s\S]{0,220}filter:\s*drop-shadow/,
			'Flying spinning CD must use GPU box-shadow instead of filter: drop-shadow',
		);
		assert.match(cssSrc, /body\.vscode-light\.is-cf-moving \.bar[\s\S]{0,120}backdrop-filter: none !important/);
		assert.match(cssSrc, /\.cf-wrap\.is-crystal\.is-moving \.cf-crystal-wall-left/);
		assert.match(cssSrc, /\.cf-item\.is-pool-hidden/);
		assert.doesNotMatch(
			cssSrc,
			/\.cf-crystal-disc-sheen[\s\S]{0,600}mix-blend-mode:\s*screen/,
			'Crystal CD disc overlay must not use mix-blend-mode: screen inside preserve-3d',
		);
	});
});

describe('Run 24 Now Playing z-index fix and structured AI Radio album/playlist curation prompts', () => {
	it('keeps full-screen .now overlay strictly above .main.is-coverflow .head', () => {
		const cssSrc = fs.readFileSync(path.join(ROOT, 'media/view/style.css'), 'utf8');
		const headMatch = cssSrc.match(/\.main\.is-coverflow \.head\s*\{[\s\S]*?z-index:\s*(\d+)/);
		const nowMatch = cssSrc.match(/\.now\s*\{\s*position:\s*fixed;[\s\S]*?z-index:\s*(\d+)/);
		assert.ok(headMatch && nowMatch, 'both .main.is-coverflow .head and .now must define numeric z-index');
		assert.ok(
			Number(nowMatch[1]) > Number(headMatch[1]),
			`expected .now z-index (${nowMatch[1]}) > .main.is-coverflow .head z-index (${headMatch[1]})`,
		);
	});

	it('sends album deep-dive prompt for albums and high-level overview + anti-formulaic 3-tier transitions for playlists', async () => {
		const captured = [];
		const originalFetch = globalThis.fetch;
		globalThis.fetch = async (_url, init) => {
			captured.push(JSON.parse(String(init?.body || '{}')));
			return {
				ok: true,
				status: 200,
				json: async () => ({
					choices: [
						{
							message: {
								content: JSON.stringify({
									opening: '欢迎收听专辑导赏开场词',
									transitions: ['重点金曲亮点衔接', '极简呼吸报幕'],
									closing: '温暖收尾告别语',
								}),
							},
						},
					],
				}),
			};
		};
		try {
			const tracks = [
				makeTrack('a1', 'Cruel Summer', 'Taylor Swift', 'Lover'),
				makeTrack('a2', 'Lover', 'Taylor Swift', 'Lover'),
				makeTrack('a3', 'Paper Rings', 'Taylor Swift', 'Lover'),
			];
			const plainGreeting = {
				needSlotGreeting: false,
				needDailyBrief: false,
				slot: 'evening',
				dateText: '12月23日',
				weekdayText: '星期三',
				timeText: '23:00',
			};
			await generatePlaylistRadioPlan({
				key: 'album:lover',
				config: makeRadioConfig({ llmBaseUrl: 'https://api.example.com/v1', llmApiKey: 'sk-test' }),
				tracks,
				context: makeContext({
					kind: 'album',
					label: 'Lover',
					trackCount: 3,
					albumArtist: 'Taylor Swift',
					albumYear: '2019',
				}),
				greeting: plainGreeting,
			});

			await generatePlaylistRadioPlan({
				key: 'playlist:chill',
				config: makeRadioConfig({ llmBaseUrl: 'https://api.example.com/v1', llmApiKey: 'sk-test' }),
				tracks,
				context: makeContext({ kind: 'playlist', label: '深夜放松歌单', trackCount: 3 }),
				greeting: plainGreeting,
			});

			assert.equal(captured.length, 2);
			const albumUserPrompt = captured[0].messages[1].content;
			const playlistUserPrompt = captured[1].messages[1].content;
			const systemPrompt = captured[0].messages[0].content;

			assert.match(systemPrompt, /拒绝公式化|节奏错落/);
			assert.match(albumUserPrompt, /专辑深度导赏开场/);
			assert.match(albumUserPrompt, /专辑艺人：Taylor Swift/);
			assert.match(albumUserPrompt, /发行年份：2019/);
			assert.match(albumUserPrompt, /精选亮点曲目/);
			assert.match(albumUserPrompt, /极简呼吸报幕/);

			assert.match(playlistUserPrompt, /歌单宏观概览开场/);
			assert.match(playlistUserPrompt, /high-level overview/);
			assert.match(playlistUserPrompt, /精选亮点曲目/);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

describe('Run 25 Symmetrical and idempotent album detail open/close animations across all styles', () => {
	it('defines unified ALBUM_MOTION timings and mirrors open/close stages for grid, coverflow, shelf, tape, and crystal', () => {
		const mainSrc = fs.readFileSync(path.join(ROOT, 'media/view/main.js'), 'utf8');
		const cssSrc = fs.readFileSync(path.join(ROOT, 'media/view/style.css'), 'utf8');

		// Unified motion constants
		assert.match(mainSrc, /const ALBUM_MOTION = Object\.freeze\(\{/);
		assert.match(mainSrc, /flyMs:\s*420/);
		assert.match(mainSrc, /shelfFlyMs:\s*380/);
		assert.match(mainSrc, /shelfCaseMs:\s*420/);
		assert.match(mainSrc, /caseLidMs:\s*300/);
		assert.match(mainSrc, /extractLiftMs:\s*260/);
		assert.match(mainSrc, /extractFlyMs:\s*400/);

		// Idempotent cancellation and shelf symmetrical close guard
		assert.match(mainSrc, /function cancelActiveAlbumTransitions\(/);
		assert.match(mainSrc, /function runShelfCloseBeforeNavigate\(/);
		assert.match(mainSrc, /if \(!album \|\| this\._extracting \|\| this\._returning\)/);

		// CSS durations match JS ALBUM_MOTION exactly
		assert.match(cssSrc, /\.fly-cover\s*\{[\s\S]*?transform 420ms cubic-bezier\(0\.22, 1, 0\.36, 1\)/);
		assert.match(cssSrc, /\.hero-disc-wrap\s*\{[\s\S]*?transform 420ms cubic-bezier\(0\.22, 1, 0\.36, 1\)/);
		assert.match(cssSrc, /\.hero-case\.is-closing \.hero-disc-wrap\s*\{[\s\S]*?transform 420ms cubic-bezier\(0\.22, 1, 0\.36, 1\)/);
		assert.match(cssSrc, /\.hero-case\.is-open-flourish \.hero-sleeve\s*\{\s*animation:\s*hero-case-open 420ms/);
		assert.match(cssSrc, /\.hero-case\.is-close-flourish \.hero-sleeve\s*\{\s*animation:\s*hero-case-close 420ms/);
		assert.match(cssSrc, /\.cf-crystal-lid\s*\{[\s\S]*?transition:\s*transform 300ms cubic-bezier\(0\.22, 1, 0\.36, 1\)/);
		assert.match(cssSrc, /\.cf-wrap\.is-crystal \.cf-item\s*\{[\s\S]*?transition:\s*transform 300ms cubic-bezier\(0\.22, 1, 0\.36, 1\)/);
		assert.match(cssSrc, /\.cf-wrap\.is-returning,\s*\.artist-grid\.is-returning,\s*\.grid\.is-returning\s*\{\s*animation:\s*cf-return-in 420ms/);
	});
});
