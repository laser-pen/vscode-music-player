import * as path from 'node:path';
import type { NowPlaying, RepeatMode, Track } from '../core/model';
import { diagnostics } from '../diagnostics';
import type { PlaybackBackend } from '../play/backend';
import {
	fetchNewsBrief,
	fetchWeather,
	formatDateInfo,
	getTimeSlot,
	RadioDailyStateStore,
	type RadioDailyInspect,
} from './briefing';
import { generateRadioScript } from './script';
import { RadioVoiceEngine, type SynthesizedClip } from './tts';
import type {
	RadioConfig,
	RadioContextInfo,
	RadioGreetingContext,
	RadioPhase,
	RadioSegmentKind,
	RadioStatus,
	RadioTimeSlot,
	RadioTtsProvider,
} from './types';

export const VOICE_PREVIEW_TEXT =
	'你好，欢迎收听音乐电台，这是一段当前音色的试听测试，祝你今天有个好心情。';

const FADE_FLOOR_VOLUME = 0.005;

export interface VoicePreviewEvent {
	state: 'preparing' | 'speaking' | 'idle';
	engineLabel?: string;
	requestedProvider?: RadioTtsProvider;
	fallbackUsed?: boolean;
	fallbackReason?: string;
}

export interface RadioVoiceEngineLike {
	synthesize(text: string, config: RadioConfig, signal?: AbortSignal): Promise<SynthesizedClip>;
	play(clip: SynthesizedClip, volume: number, signal?: AbortSignal): Promise<void>;
	stop(): void;
	cleanupClip?(clip: SynthesizedClip | undefined): Promise<void> | void;
	dispose(): void;
}

export interface RadioControllerDeps {
	getConfig: () => RadioConfig;
	getBackend: () => PlaybackBackend | undefined;
	getLastState: () => NowPlaying | undefined;
	sharedCacheDir: string;
	windowsAudioScriptPath: string;
	onAutoAdvance: () => Promise<void>;
	onStatusChange: (status: RadioStatus) => void;
	/** Optional injection overrides for unit testing */
	dailyStore?: RadioDailyStateStore;
	voiceEngine?: RadioVoiceEngineLike;
	fetchWeatherFn?: typeof fetchWeather;
	fetchNewsFn?: typeof fetchNewsBrief;
	generateScriptFn?: typeof generateRadioScript;
	fadeStepMs?: number;
	postSpeechPauseMs?: number;
}

interface PrefetchedBroadcast {
	trackId: string;
	script: string;
	clip: SynthesizedClip;
	segmentKind: RadioSegmentKind;
	usedLlm: boolean;
	slot: RadioTimeSlot;
	hadDailyBrief: boolean;
	createdAt: number;
}

interface PreparedBroadcast {
	script: string;
	clip: SynthesizedClip;
	segmentKind: RadioSegmentKind;
	usedLlm: boolean;
	slot: RadioTimeSlot;
	hadDailyBrief: boolean;
}

function clamp(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) {
		return min;
	}
	return Math.min(max, Math.max(min, value));
}

function isSensibleVolume(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0.15 && value <= 1;
}

export function detectFallbackUsed(provider: RadioTtsProvider, engineLabel: string | undefined): boolean {
	if (provider === 'system') {
		return false;
	}
	if (!engineLabel) {
		return true;
	}
	switch (provider) {
		case 'edge':
			return !/^Edge\b/i.test(engineLabel);
		case 'azure':
			return !/^Azure\b/i.test(engineLabel);
		case 'google':
			return !/^Google\b/i.test(engineLabel);
		case 'dashscope':
			return !/^DashScope\b/i.test(engineLabel);
		case 'openai':
			return !/^OpenAI/i.test(engineLabel);
		default:
			return true;
	}
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === 'AbortError';
}

function createAbortError(): Error {
	const error = new Error('Aborted');
	error.name = 'AbortError';
	return error;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function combineSignals(...signals: AbortSignal[]): AbortSignal {
	const controller = new AbortController();
	const onAbort = () => {
		if (!controller.signal.aborted) {
			controller.abort();
		}
	};
	for (const signal of signals) {
		if (signal.aborted) {
			onAbort();
			break;
		}
		signal.addEventListener('abort', onAbort, { once: true });
	}
	return controller.signal;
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

export class RadioController {
	private readonly dailyStore: RadioDailyStateStore;
	private readonly voiceEngine: RadioVoiceEngineLike;
	private readonly fetchWeatherFn: typeof fetchWeather;
	private readonly fetchNewsFn: typeof fetchNewsBrief;
	private readonly generateScriptFn: typeof generateRadioScript;
	private readonly fadeStepMs: number | undefined;
	private readonly postSpeechPauseMs: number;

	private gen = 0;
	private transitioning = false;
	private fadingVolume = false;
	private phase: RadioPhase = 'idle';
	private segmentKind: RadioSegmentKind | undefined;
	private script: string | undefined;
	private trackTitle: string | undefined;
	private contextLabel: string | undefined;
	private engineLabel: string | undefined;
	private canSkip = false;

	private savedUserVolume = 0.85;
	private hasUserVolume = false;
	private cancelAbortController: AbortController | undefined;
	private speechAbortController: AbortController | undefined;

	private nearEndTimer: ReturnType<typeof setTimeout> | undefined;
	private nearEndToken = 0;
	private nearEndTrackId = '';
	private nearEndTriggered = false;
	private lastPrefetchForTrackId = '';

	private lastContextInfo: RadioContextInfo | undefined;
	private lastContextLabel = '';
	private prefetchCache = new Map<string, PrefetchedBroadcast>();
	private prefetchController: AbortController | undefined;
	private prefetchTrackId: string | undefined;

	constructor(private readonly deps: RadioControllerDeps) {
		this.dailyStore = deps.dailyStore ?? new RadioDailyStateStore(path.join(deps.sharedCacheDir, 'radio-daily.json'));
		this.voiceEngine =
			deps.voiceEngine ??
			new RadioVoiceEngine({
				windowsAudioScriptPath: deps.windowsAudioScriptPath,
				cacheDir: deps.sharedCacheDir,
			});
		this.fetchWeatherFn = deps.fetchWeatherFn ?? fetchWeather;
		this.fetchNewsFn = deps.fetchNewsFn ?? fetchNewsBrief;
		this.generateScriptFn = deps.generateScriptFn ?? generateRadioScript;
		this.fadeStepMs = deps.fadeStepMs !== undefined ? Math.max(0, deps.fadeStepMs) : undefined;
		this.postSpeechPauseMs =
			deps.postSpeechPauseMs !== undefined
				? Math.max(0, deps.postSpeechPauseMs)
				: this.fadeStepMs === 0
					? 0
					: 650;
		try {
			const initialVolume = deps.getLastState()?.volume;
			if (isSensibleVolume(initialVolume)) {
				this.savedUserVolume = clamp(initialVolume, 0.05, 1);
			}
		} catch {
			// Best effort initial volume detection.
		}
	}

	isEnabled(): boolean {
		try {
			return Boolean(this.deps.getConfig()?.enabled);
		} catch {
			return false;
		}
	}

	getStatus(): RadioStatus {
		let config: RadioConfig | undefined;
		try {
			config = this.deps.getConfig();
		} catch {
			config = undefined;
		}
		return {
			enabled: Boolean(config?.enabled),
			phase: this.phase,
			segmentKind: this.segmentKind,
			script: this.script,
			trackTitle: this.trackTitle,
			contextLabel: this.contextLabel,
			anchorName: config?.hostName,
			stationName: config?.stationName,
			engineLabel: this.engineLabel,
			canSkip: this.canSkip,
		};
	}

	notifyUserVolume(volume: number): void {
		if (typeof volume === 'number' && Number.isFinite(volume)) {
			this.savedUserVolume = clamp(volume, 0.05, 1);
			this.hasUserVolume = true;
		}
	}

	async cancelCurrent(restoreVolume = true): Promise<void> {
		this.gen += 1;
		this.clearNearEndTimer();
		const cancelCtrl = this.cancelAbortController;
		this.cancelAbortController = undefined;
		if (cancelCtrl && !cancelCtrl.signal.aborted) {
			try {
				cancelCtrl.abort();
			} catch {
				// ignore
			}
		}
		const speechCtrl = this.speechAbortController;
		this.speechAbortController = undefined;
		if (speechCtrl && !speechCtrl.signal.aborted) {
			try {
				speechCtrl.abort();
			} catch {
				// ignore
			}
		}
		try {
			this.voiceEngine.stop();
		} catch {
			// ignore
		}
		this.transitioning = false;
		this.fadingVolume = false;

		if (restoreVolume) {
			const backend = this.deps.getBackend();
			if (backend) {
				this.fadingVolume = true;
				try {
					await this.safeSetVolume(backend, this.savedUserVolume);
				} finally {
					this.fadingVolume = false;
				}
			}
		}

		this.phase = 'idle';
		this.segmentKind = undefined;
		this.script = undefined;
		this.engineLabel = undefined;
		this.canSkip = false;
		this.notifyStatus();
	}

	skipSpeech(): void {
		const controller = this.speechAbortController;
		if (!controller || controller.signal.aborted) {
			return;
		}
		try {
			controller.abort();
		} catch {
			// ignore
		}
		try {
			this.voiceEngine.stop();
		} catch {
			// ignore
		}
	}

	async transitionToTrack(opts: {
		track: Track;
		previousTrack?: Track;
		context: RadioContextInfo;
		startMusic: () => Promise<void>;
		wasPlaying: boolean;
		isRepeatOne?: boolean;
	}): Promise<void> {
		const cfg = this.deps.getConfig();
		const backend = this.deps.getBackend();

		if (!this.isEnabled() || opts.isRepeatOne) {
			const hadActive =
				this.phase !== 'idle' ||
				this.transitioning ||
				Boolean(this.cancelAbortController) ||
				Boolean(this.speechAbortController);
			if (hadActive) {
				await this.cancelCurrent(true);
			} else {
				this.gen += 1;
				this.clearNearEndTimer();
				try {
					this.voiceEngine.stop();
				} catch {
					// ignore
				}
			}
			await opts.startMusic();
			return;
		}

		this.clearNearEndTimer();
		const previousCancel = this.cancelAbortController;
		this.cancelAbortController = undefined;
		if (previousCancel && !previousCancel.signal.aborted) {
			try {
				previousCancel.abort();
			} catch {
				// ignore
			}
		}
		const previousSpeech = this.speechAbortController;
		this.speechAbortController = undefined;
		if (previousSpeech && !previousSpeech.signal.aborted) {
			try {
				previousSpeech.abort();
			} catch {
				// ignore
			}
		}
		try {
			this.voiceEngine.stop();
		} catch {
			// ignore
		}

		const myGen = ++this.gen;
		const cancelCtrl = new AbortController();
		const speechCtrl = new AbortController();
		this.cancelAbortController = cancelCtrl;
		this.speechAbortController = speechCtrl;
		const combined = combineSignals(cancelCtrl.signal, speechCtrl.signal);
		const style = cfg.transitionStyle === 'ducking' ? 'ducking' : 'serial';
		const savedVol = this.captureSavedVolume();
		const voiceVol = clamp(Number(cfg.voiceVolume ?? 1.0), 0.2, 1.5);
		const isCurrent = () => this.gen === myGen;

		this.transitioning = true;
		this.fadingVolume = true;
		this.lastContextInfo = opts.context;
		this.lastContextLabel = opts.context.label || '';
		this.trackTitle = opts.track.title;
		this.contextLabel = opts.context.label;
		this.segmentKind = undefined;
		this.script = undefined;
		this.engineLabel = undefined;
		this.canSkip = false;
		this.phase = 'preparing';
		this.notifyStatus();

		let clip: SynthesizedClip | undefined;
		let musicStarted = false;

		try {
			if (backend && opts.wasPlaying) {
				if (style === 'serial') {
					await this.fadeVolume(backend, savedVol, FADE_FLOOR_VOLUME, 1200, cancelCtrl.signal);
					if (!isCurrent() || cancelCtrl.signal.aborted) {
						return;
					}
					try {
						await backend.pause();
					} catch (error) {
						diagnostics.warn('radio', `pause failed: ${errorMessage(error)}`);
					}
				} else {
					await this.fadeVolume(backend, savedVol, FADE_FLOOR_VOLUME, 900, cancelCtrl.signal);
					if (!isCurrent() || cancelCtrl.signal.aborted) {
						return;
					}
					try {
						await backend.pause();
					} catch (error) {
						diagnostics.warn('radio', `pause failed: ${errorMessage(error)}`);
					}
				}
			}

			let prepared: PreparedBroadcast | undefined;
			let skippedDuringPrepare = false;
			try {
				prepared = await this.prepareBroadcast(opts.track, opts.previousTrack, opts.context, combined);
			} catch (error) {
				if (!isCurrent() || cancelCtrl.signal.aborted) {
					return;
				}
				if (speechCtrl.signal.aborted) {
					skippedDuringPrepare = true;
				} else {
					throw error;
				}
			}
			if (!isCurrent() || cancelCtrl.signal.aborted) {
				if (prepared?.clip) {
					await this.cleanupClip(prepared.clip);
				}
				return;
			}
			if (prepared) {
				clip = prepared.clip;
			}

			const startMusicAtLowVolume = async () => {
				if (backend) {
					await this.safeSetVolume(backend, FADE_FLOOR_VOLUME);
				}
				await opts.startMusic();
				musicStarted = true;
				if (backend && isCurrent() && !cancelCtrl.signal.aborted) {
					await this.safeSetVolume(backend, FADE_FLOOR_VOLUME);
				}
			};

			if (skippedDuringPrepare || speechCtrl.signal.aborted) {
				await startMusicAtLowVolume();
				if (!isCurrent() || cancelCtrl.signal.aborted) {
					return;
				}
				this.phase = 'fading';
				this.canSkip = false;
				this.notifyStatus();
				if (backend) {
					await this.fadeVolume(
						backend,
						FADE_FLOOR_VOLUME,
						this.savedUserVolume,
						style === 'ducking' ? 1500 : 1800,
						cancelCtrl.signal,
					);
				}
				if (!isCurrent() || cancelCtrl.signal.aborted) {
					return;
				}
				this.emitIdle();
				return;
			}

			if (!prepared) {
				throw new Error('radio broadcast preparation failed');
			}
			const duckVol = Math.min(this.savedUserVolume * 0.14, 0.14);

			if (style === 'serial') {
				await this.beginSpeaking(prepared, opts.track.title, opts.context.label);
				if (!isCurrent() || cancelCtrl.signal.aborted) {
					return;
				}
				try {
					await this.voiceEngine.play(prepared.clip, voiceVol, combined);
				} catch (error) {
					if (!isCurrent() || cancelCtrl.signal.aborted) {
						return;
					}
					if (!speechCtrl.signal.aborted && !isAbortError(error)) {
						diagnostics.warn('radio', `voice playback failed: ${errorMessage(error)}`);
					}
				}
				if (!isCurrent() || cancelCtrl.signal.aborted) {
					return;
				}
				if (!speechCtrl.signal.aborted && !cancelCtrl.signal.aborted && this.postSpeechPauseMs > 0) {
					await sleepResolveOnAbort(this.postSpeechPauseMs, cancelCtrl.signal);
				}
				if (!isCurrent() || cancelCtrl.signal.aborted) {
					return;
				}
				await startMusicAtLowVolume();
				if (!isCurrent() || cancelCtrl.signal.aborted) {
					return;
				}
				this.phase = 'fading';
				this.canSkip = false;
				this.notifyStatus();
				if (backend) {
					await this.fadeVolume(backend, FADE_FLOOR_VOLUME, this.savedUserVolume, 2400, cancelCtrl.signal);
				}
				if (!isCurrent() || cancelCtrl.signal.aborted) {
					return;
				}
				this.emitIdle();
			} else {
				await startMusicAtLowVolume();
				if (!isCurrent() || cancelCtrl.signal.aborted) {
					return;
				}
				if (backend) {
					await this.fadeVolume(backend, FADE_FLOOR_VOLUME, duckVol, 600, cancelCtrl.signal);
				}
				if (!isCurrent() || cancelCtrl.signal.aborted) {
					return;
				}
				if (!speechCtrl.signal.aborted) {
					await this.beginSpeaking(prepared, opts.track.title, opts.context.label);
					if (!isCurrent() || cancelCtrl.signal.aborted) {
						return;
					}
					try {
						await this.voiceEngine.play(prepared.clip, voiceVol, combined);
					} catch (error) {
						if (!isCurrent() || cancelCtrl.signal.aborted) {
							return;
						}
						if (!speechCtrl.signal.aborted && !isAbortError(error)) {
							diagnostics.warn('radio', `voice playback failed: ${errorMessage(error)}`);
						}
					}
					if (!isCurrent() || cancelCtrl.signal.aborted) {
						return;
					}
				}
				if (!speechCtrl.signal.aborted && !cancelCtrl.signal.aborted && this.postSpeechPauseMs > 0) {
					await sleepResolveOnAbort(Math.round(this.postSpeechPauseMs * 0.65), cancelCtrl.signal);
				}
				if (!isCurrent() || cancelCtrl.signal.aborted) {
					return;
				}
				this.phase = 'fading';
				this.canSkip = false;
				this.notifyStatus();
				if (backend) {
					await this.fadeVolume(backend, duckVol, this.savedUserVolume, 2000, cancelCtrl.signal);
				}
				if (!isCurrent() || cancelCtrl.signal.aborted) {
					return;
				}
				this.emitIdle();
			}
		} catch (error) {
			if (!isCurrent() || cancelCtrl.signal.aborted) {
				return;
			}
			diagnostics.warn('radio', `radio transition failed: ${errorMessage(error)}`);
			try {
				if (!musicStarted) {
					if (backend) {
						await this.safeSetVolume(backend, FADE_FLOOR_VOLUME);
					}
					await opts.startMusic();
					musicStarted = true;
				}
			} catch (startError) {
				diagnostics.warn('radio', `recovery startMusic failed: ${errorMessage(startError)}`);
			}
			if (isCurrent()) {
				if (backend) {
					await this.safeSetVolume(backend, this.savedUserVolume);
				}
				this.emitIdle();
			}
		} finally {
			if (clip) {
				await this.cleanupClip(clip);
			}
			if (isCurrent()) {
				this.transitioning = false;
				this.fadingVolume = false;
				if (this.speechAbortController === speechCtrl) {
					this.speechAbortController = undefined;
				}
				if (this.cancelAbortController === cancelCtrl) {
					this.cancelAbortController = undefined;
				}
				if (cancelCtrl.signal.aborted) {
					if (backend) {
						await this.safeSetVolume(backend, this.savedUserVolume);
					}
					this.emitIdle();
				}
			}
		}
	}

	private async beginSpeaking(prepared: PreparedBroadcast, trackTitle: string, contextLabel: string): Promise<void> {
		this.phase = 'speaking';
		this.segmentKind = prepared.segmentKind;
		this.script = prepared.script;
		this.trackTitle = trackTitle;
		this.contextLabel = contextLabel;
		this.engineLabel = prepared.clip.engineLabel;
		this.canSkip = true;
		this.notifyStatus();
		try {
			await this.dailyStore.markGreeted(prepared.slot, prepared.hadDailyBrief);
		} catch (error) {
			diagnostics.warn('radio', `markGreeted failed: ${errorMessage(error)}`);
		}
	}

	private safeInspectDaily(): RadioDailyInspect {
		try {
			return this.dailyStore.inspect();
		} catch {
			const now = new Date();
			const info = formatDateInfo(now);
			return {
				needSlotGreeting: true,
				needDailyBrief: true,
				slot: getTimeSlot(now),
				dateText: info.dateText,
				weekdayText: info.weekdayText,
				timeText: info.timeText,
			};
		}
	}

	private async fetchGreetingExtras(
		config: RadioConfig,
		greeting: RadioGreetingContext,
		signal: AbortSignal,
	): Promise<void> {
		if (!greeting.needDailyBrief) {
			return;
		}
		const tasks: Promise<void>[] = [];
		const city = config.city?.trim() || '';
		tasks.push(
			(async () => {
				try {
					const weather = await this.fetchWeatherFn(city || undefined, signal);
					if (weather) {
						greeting.weather = weather;
					}
				} catch {
					// Weather is best effort.
				}
			})(),
		);
		if (config.includeNews) {
			tasks.push(
				(async () => {
					try {
						const news = await this.fetchNewsFn(config.newsFeeds, 3, signal);
						if (news && news.length > 0) {
							greeting.news = news;
						}
					} catch {
						// News is best effort.
					}
				})(),
			);
		}
		await Promise.all(tasks);
		if (signal.aborted) {
			throw createAbortError();
		}
	}

	private takePrefetched(trackId: string): PrefetchedBroadcast | undefined {
		const hit = this.prefetchCache.get(trackId);
		if (!hit) {
			return undefined;
		}
		this.prefetchCache.delete(trackId);
		return hit;
	}

	private storePrefetched(entry: PrefetchedBroadcast): void {
		const existing = this.prefetchCache.get(entry.trackId);
		if (existing && existing.clip !== entry.clip) {
			void this.cleanupClip(existing.clip);
		}
		this.prefetchCache.set(entry.trackId, entry);
		while (this.prefetchCache.size > 3) {
			const oldestKey = this.prefetchCache.keys().next().value as string | undefined;
			if (!oldestKey) {
				break;
			}
			const old = this.prefetchCache.get(oldestKey);
			this.prefetchCache.delete(oldestKey);
			if (old) {
				void this.cleanupClip(old.clip);
			}
		}
	}

	private async prepareBroadcast(
		track: Track,
		previousTrack: Track | undefined,
		context: RadioContextInfo,
		signal: AbortSignal,
	): Promise<PreparedBroadcast> {
		const config = this.deps.getConfig();
		const daily = this.safeInspectDaily();
		if (signal.aborted) {
			throw createAbortError();
		}

		if (!daily.needSlotGreeting && !context.isNewContext) {
			const hit = this.takePrefetched(track.id);
			if (hit) {
				if (hit.hadDailyBrief && !daily.needDailyBrief) {
					await this.cleanupClip(hit.clip);
				} else {
					return {
						script: hit.script,
						clip: hit.clip,
						segmentKind: hit.segmentKind,
						usedLlm: hit.usedLlm,
						slot: daily.slot,
						hadDailyBrief: hit.hadDailyBrief,
					};
				}
			}
		}

		const greeting: RadioGreetingContext = { ...daily };
		await this.fetchGreetingExtras(config, greeting, signal);
		const { script, usedLlm, segmentKind } = await this.generateScriptFn({
			config,
			track,
			previousTrack,
			context,
			greeting,
			signal,
		});
		if (signal.aborted) {
			throw createAbortError();
		}

		let clip: SynthesizedClip;
		try {
			clip = await this.voiceEngine.synthesize(script, config, signal);
		} catch (error) {
			if (signal.aborted || isAbortError(error)) {
				throw createAbortError();
			}
			diagnostics.warn('radio', `TTS synthesis failed, using text-only fallback: ${errorMessage(error)}`);
			clip = { text: script, engineLabel: '系统文字播报', temporary: false, textOnly: true };
		}
		if (signal.aborted) {
			await this.cleanupClip(clip);
			throw createAbortError();
		}
		return {
			script,
			clip,
			segmentKind,
			usedLlm,
			slot: greeting.slot,
			hadDailyBrief: greeting.needDailyBrief,
		};
	}

	private async prefetch(nextTrack: Track, currentTrack: Track, contextLabel: string): Promise<void> {
		if (!this.isEnabled()) {
			return;
		}
		const previousController = this.prefetchController;
		this.prefetchController = undefined;
		if (previousController && !previousController.signal.aborted) {
			try {
				previousController.abort();
			} catch {
				// ignore
			}
		}
		const controller = new AbortController();
		this.prefetchController = controller;
		this.prefetchTrackId = nextTrack.id;
		const config = this.deps.getConfig();
		let clip: SynthesizedClip | undefined;
		try {
			const daily = this.safeInspectDaily();
			const greeting: RadioGreetingContext = {
				...daily,
				needSlotGreeting: false,
				needDailyBrief: false,
			};
			await this.fetchGreetingExtras(config, greeting, controller.signal);
			if (controller.signal.aborted) {
				return;
			}
			const baseContext = this.lastContextInfo;
			const context: RadioContextInfo = baseContext
				? { ...baseContext, label: contextLabel || baseContext.label, isNewContext: false }
				: {
						label: contextLabel || '当前歌单',
						kind: 'other',
						trackCount: 0,
						sampleArtists: [],
						sampleTitles: [],
						isNewContext: false,
					};
			const { script, usedLlm, segmentKind } = await this.generateScriptFn({
				config,
				track: nextTrack,
				previousTrack: currentTrack,
				context,
				greeting,
				signal: controller.signal,
			});
			if (controller.signal.aborted) {
				return;
			}
			clip = await this.voiceEngine.synthesize(script, config, controller.signal);
			if (controller.signal.aborted) {
				await this.cleanupClip(clip);
				clip = undefined;
				return;
			}
			this.storePrefetched({
				trackId: nextTrack.id,
				script,
				clip,
				segmentKind,
				usedLlm,
				slot: daily.slot,
				hadDailyBrief: daily.needDailyBrief,
				createdAt: Date.now(),
			});
			clip = undefined;
		} catch (error) {
			if (!controller.signal.aborted && !isAbortError(error)) {
				diagnostics.warn('radio', `prefetch failed: ${errorMessage(error)}`);
			}
		} finally {
			if (clip) {
				await this.cleanupClip(clip);
			}
			if (this.prefetchController === controller) {
				this.prefetchController = undefined;
				this.prefetchTrackId = undefined;
			}
		}
	}

	syncPlaybackState(
		state: NowPlaying | undefined,
		queueItems: readonly Track[],
		queueIndex: number,
		repeatMode: RepeatMode,
		isOwner: boolean,
	): void {
		const enabled = this.isEnabled();
		if (
			!enabled ||
			!isOwner ||
			!state?.trackId ||
			state.paused ||
			state.loading ||
			this.transitioning ||
			repeatMode === 'one'
		) {
			this.clearNearEndTimer();
			return;
		}

		const currentId = state.trackId;
		if (this.nearEndTrackId !== currentId) {
			this.clearNearEndTimer();
			this.nearEndTrackId = currentId;
			this.nearEndTriggered = false;
		}

		const nextTrack =
			queueIndex >= 0 ? queueItems[queueIndex + 1] ?? (repeatMode === 'all' ? queueItems[0] : undefined) : undefined;
		if (!nextTrack || nextTrack.id === currentId) {
			this.clearNearEndTimer();
			return;
		}

		if (this.lastPrefetchForTrackId !== currentId) {
			this.lastPrefetchForTrackId = currentId;
			const currentTrack: Track = {
				id: currentId,
				title: state.title,
				artist: state.artist,
				album: state.album,
				durationMs: state.durationMs,
			};
			void this.prefetch(nextTrack, currentTrack, this.lastContextLabel).catch(() => undefined);
		}

		const durationMs = state.durationMs;
		const remainingMs = durationMs - state.positionMs;
		if (durationMs >= 8000 && !this.nearEndTriggered && remainingMs > 0) {
			const fadeLeadMs = Math.min(2600, Math.floor(durationMs * 0.22));
			const delay = Math.max(0, remainingMs - fadeLeadMs);
			this.clearNearEndTimer();
			const token = this.nearEndToken;
			this.nearEndTimer = setTimeout(() => {
				if (token !== this.nearEndToken) {
					return;
				}
				this.nearEndTimer = undefined;
				if (!this.isEnabled() || this.transitioning) {
					return;
				}
				if (this.nearEndTrackId !== currentId) {
					return;
				}
				this.nearEndTriggered = true;
				try {
					void Promise.resolve(this.deps.onAutoAdvance()).catch((error) => {
						diagnostics.warn('radio', `auto advance failed: ${errorMessage(error)}`);
					});
				} catch (error) {
					diagnostics.warn('radio', `auto advance failed: ${errorMessage(error)}`);
				}
			}, delay);
		} else if (durationMs < 8000 || remainingMs <= 0) {
			this.clearNearEndTimer();
		}
	}

	async previewVoice(opts?: {
		text?: string;
		onProgress?: (event: VoicePreviewEvent) => void;
	}): Promise<VoicePreviewEvent> {
		const previousCancel = this.cancelAbortController;
		this.cancelAbortController = undefined;
		if (previousCancel && !previousCancel.signal.aborted) {
			try {
				previousCancel.abort();
			} catch {
				// ignore
			}
		}
		const previousSpeech = this.speechAbortController;
		this.speechAbortController = undefined;
		if (previousSpeech && !previousSpeech.signal.aborted) {
			try {
				previousSpeech.abort();
			} catch {
				// ignore
			}
		}
		try {
			this.voiceEngine.stop();
		} catch {
			// ignore
		}
		this.transitioning = false;
		this.fadingVolume = false;
		if (this.phase !== 'idle') {
			this.emitIdle();
		}

		const myGen = ++this.gen;
		const cancelCtrl = new AbortController();
		const speechCtrl = new AbortController();
		this.cancelAbortController = cancelCtrl;
		this.speechAbortController = speechCtrl;
		const combined = combineSignals(cancelCtrl.signal, speechCtrl.signal);
		const isCurrent = () => this.gen === myGen;

		const config = this.deps.getConfig();
		const requestedProvider: RadioTtsProvider = config.ttsProvider || 'edge';
		const voiceVol = clamp(Number(config.voiceVolume ?? 1.0), 0.2, 1.5);
		const text = (opts?.text || VOICE_PREVIEW_TEXT).trim() || VOICE_PREVIEW_TEXT;

		opts?.onProgress?.({ state: 'preparing', requestedProvider });

		let clip: SynthesizedClip | undefined;
		let fallbackUsed = false;
		try {
			clip = await this.voiceEngine.synthesize(text, config, combined);
			if (!isCurrent() || combined.aborted) {
				return { state: 'idle', requestedProvider };
			}
			fallbackUsed = detectFallbackUsed(requestedProvider, clip.engineLabel);
			opts?.onProgress?.({
				state: 'speaking',
				engineLabel: clip.engineLabel,
				requestedProvider,
				fallbackUsed,
				...(fallbackUsed && clip.fallbackReason ? { fallbackReason: clip.fallbackReason } : {}),
			});
			try {
				await this.voiceEngine.play(clip, voiceVol, combined);
			} catch (error) {
				if (isCurrent() && !combined.aborted && !isAbortError(error)) {
					diagnostics.warn('radio', `voice preview playback failed: ${errorMessage(error)}`);
				}
			}
		} catch (error) {
			if (!isCurrent() || combined.aborted || isAbortError(error)) {
				return { state: 'idle', requestedProvider };
			}
			throw error;
		} finally {
			if (clip) {
				await this.cleanupClip(clip);
			}
			if (isCurrent()) {
				if (this.speechAbortController === speechCtrl) {
					this.speechAbortController = undefined;
				}
				if (this.cancelAbortController === cancelCtrl) {
					this.cancelAbortController = undefined;
				}
				opts?.onProgress?.({
					state: 'idle',
					engineLabel: clip?.engineLabel,
					requestedProvider,
					fallbackUsed,
					...(fallbackUsed && clip?.fallbackReason ? { fallbackReason: clip.fallbackReason } : {}),
				});
			}
		}
		return {
			state: 'idle',
			engineLabel: clip?.engineLabel,
			requestedProvider,
			fallbackUsed,
			...(fallbackUsed && clip?.fallbackReason ? { fallbackReason: clip.fallbackReason } : {}),
		};
	}

	async testBroadcast(): Promise<void> {
		const config = this.deps.getConfig();
		const backend = this.deps.getBackend();
		const state = this.deps.getLastState();
		const musicPlaying = Boolean(backend && state && !state.paused && !state.loading);

		this.clearNearEndTimer();
		const previousCancel = this.cancelAbortController;
		this.cancelAbortController = undefined;
		if (previousCancel && !previousCancel.signal.aborted) {
			try {
				previousCancel.abort();
			} catch {
				// ignore
			}
		}
		const previousSpeech = this.speechAbortController;
		this.speechAbortController = undefined;
		if (previousSpeech && !previousSpeech.signal.aborted) {
			try {
				previousSpeech.abort();
			} catch {
				// ignore
			}
		}
		try {
			this.voiceEngine.stop();
		} catch {
			// ignore
		}

		const myGen = ++this.gen;
		const cancelCtrl = new AbortController();
		const speechCtrl = new AbortController();
		this.cancelAbortController = cancelCtrl;
		this.speechAbortController = speechCtrl;
		const combined = combineSignals(cancelCtrl.signal, speechCtrl.signal);
		const savedVol = this.captureSavedVolume();
		const isCurrent = () => this.gen === myGen;
		const track: Track = state?.trackId
			? {
					id: state.trackId,
					catalogId: state.catalogId,
					title: state.title || '下一首歌',
					artist: state.artist || '未知歌手',
					album: state.album || '',
					durationMs: state.durationMs || 0,
				}
			: {
					id: 'radio-test-track',
					title: '下一首好歌',
					artist: config.hostName?.trim() || '音乐电台',
					album: '',
					durationMs: 0,
				};
		const context: RadioContextInfo = {
			label: '电台试音',
			kind: 'other',
			trackCount: 1,
			sampleArtists: [],
			sampleTitles: [],
			isNewContext: false,
		};
		const now = new Date();
		const info = formatDateInfo(now);
		const greeting: RadioGreetingContext = {
			needSlotGreeting: true,
			needDailyBrief: true,
			slot: getTimeSlot(now),
			dateText: info.dateText,
			weekdayText: info.weekdayText,
			timeText: info.timeText,
		};

		this.transitioning = true;
		this.fadingVolume = true;
		this.trackTitle = track.title;
		this.contextLabel = context.label;
		this.segmentKind = undefined;
		this.script = undefined;
		this.engineLabel = undefined;
		this.canSkip = false;
		this.phase = 'preparing';
		this.notifyStatus();

		let clip: SynthesizedClip | undefined;
		const duckVol = Math.min(this.savedUserVolume * 0.14, 0.14);
		const voiceVol = clamp(Number(config.voiceVolume ?? 1.0), 0.2, 1.5);

		try {
			await this.fetchGreetingExtras(config, greeting, combined);
			if (!isCurrent() || cancelCtrl.signal.aborted) {
				return;
			}
			const { script, usedLlm, segmentKind } = await this.generateScriptFn({
				config,
				track,
				context,
				greeting,
				signal: combined,
			});
			if (!isCurrent() || cancelCtrl.signal.aborted) {
				return;
			}
			clip = await this.voiceEngine.synthesize(script, config, combined);
			if (!isCurrent() || cancelCtrl.signal.aborted) {
				return;
			}

			if (musicPlaying && backend) {
				await this.fadeVolume(backend, savedVol, duckVol, 600, cancelCtrl.signal);
				if (!isCurrent() || cancelCtrl.signal.aborted) {
					return;
				}
			}

			this.phase = 'speaking';
			this.segmentKind = segmentKind;
			this.script = script;
			this.trackTitle = track.title;
			this.contextLabel = context.label;
			this.engineLabel = clip.engineLabel;
			this.canSkip = true;
			this.notifyStatus();
			void usedLlm;

			try {
				await this.voiceEngine.play(clip, voiceVol, combined);
			} catch (error) {
				if (!isCurrent() || cancelCtrl.signal.aborted) {
					return;
				}
				if (!speechCtrl.signal.aborted && !isAbortError(error)) {
					diagnostics.warn('radio', `test voice playback failed: ${errorMessage(error)}`);
				}
			}
			if (!isCurrent() || cancelCtrl.signal.aborted) {
				return;
			}
			if (!speechCtrl.signal.aborted && !cancelCtrl.signal.aborted && this.postSpeechPauseMs > 0) {
				await sleepResolveOnAbort(Math.round(this.postSpeechPauseMs * 0.65), cancelCtrl.signal);
			}
			if (!isCurrent() || cancelCtrl.signal.aborted) {
				return;
			}
			this.phase = 'fading';
			this.canSkip = false;
			this.notifyStatus();
			if (musicPlaying && backend) {
				await this.fadeVolume(backend, duckVol, this.savedUserVolume, 1600, cancelCtrl.signal);
			}
			if (!isCurrent() || cancelCtrl.signal.aborted) {
				return;
			}
			this.emitIdle();
		} catch (error) {
			if (!isCurrent() || cancelCtrl.signal.aborted) {
				return;
			}
			if (!isAbortError(error)) {
				diagnostics.warn('radio', `test broadcast failed: ${errorMessage(error)}`);
			}
			if (musicPlaying && backend) {
				await this.safeSetVolume(backend, this.savedUserVolume);
			}
			if (isCurrent()) {
				this.emitIdle();
			}
		} finally {
			if (clip) {
				await this.cleanupClip(clip);
			}
			if (isCurrent()) {
				this.transitioning = false;
				this.fadingVolume = false;
				if (this.speechAbortController === speechCtrl) {
					this.speechAbortController = undefined;
				}
				if (this.cancelAbortController === cancelCtrl) {
					this.cancelAbortController = undefined;
				}
				if (cancelCtrl.signal.aborted) {
					if (musicPlaying && backend) {
						await this.safeSetVolume(backend, this.savedUserVolume);
					}
					this.emitIdle();
				}
			}
		}
	}

	dispose(): void {
		this.gen += 1;
		this.clearNearEndTimer();
		const cancelCtrl = this.cancelAbortController;
		this.cancelAbortController = undefined;
		if (cancelCtrl && !cancelCtrl.signal.aborted) {
			try {
				cancelCtrl.abort();
			} catch {
				// ignore
			}
		}
		const speechCtrl = this.speechAbortController;
		this.speechAbortController = undefined;
		if (speechCtrl && !speechCtrl.signal.aborted) {
			try {
				speechCtrl.abort();
			} catch {
				// ignore
			}
		}
		const prefetchCtrl = this.prefetchController;
		this.prefetchController = undefined;
		if (prefetchCtrl && !prefetchCtrl.signal.aborted) {
			try {
				prefetchCtrl.abort();
			} catch {
				// ignore
			}
		}
		try {
			this.voiceEngine.stop();
		} catch {
			// ignore
		}
		for (const entry of this.prefetchCache.values()) {
			void this.cleanupClip(entry.clip);
		}
		this.prefetchCache.clear();
		try {
			this.voiceEngine.dispose();
		} catch {
			// ignore
		}
		this.transitioning = false;
		this.fadingVolume = false;
		this.phase = 'idle';
	}

	private captureSavedVolume(): number {
		const live = this.deps.getLastState()?.volume;
		const base = this.hasUserVolume || !isSensibleVolume(live) ? this.savedUserVolume : live;
		const clamped = clamp(base, 0.05, 1);
		this.savedUserVolume = clamped;
		return clamped;
	}

	private async safeSetVolume(backend: PlaybackBackend, volume: number): Promise<void> {
		if (!backend) {
			return;
		}
		try {
			await backend.setVolume(clamp(volume, 0, 1));
		} catch (error) {
			diagnostics.warn('radio', `setVolume failed: ${errorMessage(error)}`);
		}
	}

	private async fadeVolume(
		backend: PlaybackBackend | undefined,
		from: number,
		to: number,
		durationMs: number,
		signal?: AbortSignal,
	): Promise<void> {
		if (!backend || signal?.aborted) {
			return;
		}
		const steps = Math.max(4, Math.min(20, Math.round(durationMs / 120)));
		const delay = this.fadeStepMs !== undefined ? this.fadeStepMs : durationMs / steps;
		for (let i = 0; i <= steps; i += 1) {
			if (signal?.aborted) {
				return;
			}
			const progress = i / steps;
			const eased =
				to >= from ? Math.pow(progress, 2.4) : 1 - Math.pow(1 - progress, 2.2);
			// Pin the final step exactly to the target so floating-point drift cannot
			// leave the user volume at e.g. 0.8999999999999999 instead of 0.9.
			const volume = i === steps ? to : from + (to - from) * eased;
			await this.safeSetVolume(backend, volume);
			if (i < steps) {
				if (delay > 0) {
					await sleepResolveOnAbort(delay, signal);
				} else {
					await Promise.resolve();
				}
			}
		}
	}

	private async cleanupClip(clip: SynthesizedClip | undefined): Promise<void> {
		if (!clip) {
			return;
		}
		try {
			await this.voiceEngine.cleanupClip?.(clip);
		} catch {
			// ignore
		}
	}

	private emitIdle(): void {
		this.phase = 'idle';
		this.segmentKind = undefined;
		this.script = undefined;
		this.engineLabel = undefined;
		this.canSkip = false;
		this.notifyStatus();
	}

	private clearNearEndTimer(): void {
		this.nearEndToken += 1;
		if (this.nearEndTimer) {
			clearTimeout(this.nearEndTimer);
			this.nearEndTimer = undefined;
		}
	}

	private notifyStatus(): void {
		try {
			this.deps.onStatusChange(this.getStatus());
		} catch {
			// Status listeners must not break radio playback.
		}
	}
}
