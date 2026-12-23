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
import {
	buildFallbackClosing,
	generatePlaylistRadioPlan,
	generateRadioScript,
	MAX_PLAYLIST_PLAN_TRACKS,
	type RadioPlaylistPlan,
} from './script';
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
	generatePlaylistPlanFn?: typeof generatePlaylistRadioPlan;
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
	needSlotGreeting: boolean;
	hadDailyBrief: boolean;
	createdAt: number;
}

interface InFlightPrefetch {
	trackId: string;
	needSlotGreeting: boolean;
	needDailyBrief: boolean;
	promise: Promise<PrefetchedBroadcast | undefined>;
}

function raceSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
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
	private readonly generateScriptFn: typeof generateRadioScript;
	private readonly generatePlaylistPlanFn: typeof generatePlaylistRadioPlan;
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
	private usedLlm: boolean | undefined;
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
	private inFlightPrefetch: InFlightPrefetch | undefined;
	private warmUpController: AbortController | undefined;
	private activePlan: RadioPlaylistPlan | undefined;
	private activePlanTrackIds: string[] = [];
	private inFlightPlan:
		| {
				key: string;
				trackIds: string[];
				controller: AbortController;
				promise: Promise<RadioPlaylistPlan | undefined>;
		  }
		| undefined;
	private closingSpokenForKey = '';

	constructor(private readonly deps: RadioControllerDeps) {
		this.dailyStore = deps.dailyStore ?? new RadioDailyStateStore(path.join(deps.sharedCacheDir, 'radio-daily.json'));
		this.voiceEngine =
			deps.voiceEngine ??
			new RadioVoiceEngine({
				windowsAudioScriptPath: deps.windowsAudioScriptPath,
				cacheDir: deps.sharedCacheDir,
			});
		this.fetchWeatherFn = deps.fetchWeatherFn ?? fetchWeather;
		this.generateScriptFn = deps.generateScriptFn ?? generateRadioScript;
		this.generatePlaylistPlanFn = deps.generatePlaylistPlanFn ?? generatePlaylistRadioPlan;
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

	isTransitioning(): boolean {
		return this.transitioning;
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
			usedLlm: this.usedLlm,
			canSkip: this.canSkip,
		};
	}

	invalidatePrefetch(): void {
		const prefetchCtrl = this.prefetchController;
		this.prefetchController = undefined;
		this.prefetchTrackId = undefined;
		this.inFlightPrefetch = undefined;
		this.lastPrefetchForTrackId = '';
		if (prefetchCtrl && !prefetchCtrl.signal.aborted) {
			try {
				prefetchCtrl.abort();
			} catch {
				// ignore
			}
		}
		const planInFlight = this.inFlightPlan;
		this.inFlightPlan = undefined;
		if (planInFlight && !planInFlight.controller.signal.aborted) {
			try {
				planInFlight.controller.abort();
			} catch {
				// ignore
			}
		}
		this.activePlan = undefined;
		this.activePlanTrackIds = [];
		this.closingSpokenForKey = '';
		for (const entry of this.prefetchCache.values()) {
			void this.cleanupClip(entry.clip);
		}
		this.prefetchCache.clear();
	}

	private computePlanWindow(tracks: readonly Track[], startIndex: number): Track[] {
		if (tracks.length <= MAX_PLAYLIST_PLAN_TRACKS) {
			return [...tracks];
		}
		const start = Math.max(0, Math.min(startIndex, tracks.length - 1));
		return tracks.slice(start, start + MAX_PLAYLIST_PLAN_TRACKS);
	}

	private buildPlanKey(windowTracks: readonly Track[], contextLabel: string, config: RadioConfig): string {
		const ids = windowTracks.map((t) => t.id).join(',');
		return [
			contextLabel || '',
			config.hostName || '',
			config.stationName || '',
			config.llmBaseUrl || '',
			config.llmModel || '',
			ids,
		].join('|');
	}

	private async ensurePlaylistPlan(
		queueTracks: readonly Track[],
		trackIndex: number,
		context: RadioContextInfo,
		greeting: RadioGreetingContext,
		signal?: AbortSignal,
	): Promise<RadioPlaylistPlan | undefined> {
		if (!queueTracks.length) {
			return undefined;
		}
		const config = this.deps.getConfig();
		const targetTrack = queueTracks[Math.max(0, Math.min(trackIndex, queueTracks.length - 1))];
		const windowTracks = this.computePlanWindow(queueTracks, trackIndex);
		const key = this.buildPlanKey(windowTracks, context.label, config);

		if (
			this.activePlan &&
			(this.activePlan.key === key ||
				(this.activePlanTrackIds.includes(targetTrack.id) &&
					this.activePlan.key.startsWith(
						`${context.label || ''}|${config.hostName || ''}|${config.stationName || ''}|${config.llmBaseUrl || ''}|${config.llmModel || ''}|`,
					)))
		) {
			return this.activePlan;
		}

		if (
			this.inFlightPlan &&
			(this.inFlightPlan.key === key || this.inFlightPlan.trackIds.includes(targetTrack.id))
		) {
			return signal ? raceSignal(this.inFlightPlan.promise, signal) : this.inFlightPlan.promise;
		}

		const prevInFlight = this.inFlightPlan;
		this.inFlightPlan = undefined;
		if (prevInFlight && !prevInFlight.controller.signal.aborted) {
			try {
				prevInFlight.controller.abort();
			} catch {
				// ignore
			}
		}

		const controller = new AbortController();
		const trackIds = windowTracks.map((t) => t.id);
		const promise = (async (): Promise<RadioPlaylistPlan | undefined> => {
			try {
				const planGreeting: RadioGreetingContext = { ...greeting };
				await this.fetchGreetingExtras(config, planGreeting, controller.signal);
				if (controller.signal.aborted) {
					return undefined;
				}
				const plan = await this.generatePlaylistPlanFn({
					key,
					config,
					tracks: windowTracks,
					context: { ...context, trackCount: queueTracks.length, isNewContext: true },
					greeting: planGreeting,
					signal: controller.signal,
				});
				if (controller.signal.aborted) {
					return undefined;
				}
				this.activePlan = plan;
				this.activePlanTrackIds = trackIds;
				this.closingSpokenForKey = '';
				return plan;
			} catch (error) {
				if (!controller.signal.aborted && !isAbortError(error)) {
					diagnostics.error('radio', `playlist plan failed: ${errorMessage(error)}`);
				}
				return undefined;
			} finally {
				if (this.inFlightPlan?.controller === controller) {
					this.inFlightPlan = undefined;
				}
			}
		})();

		this.inFlightPlan = { key, trackIds, controller, promise };
		return signal ? raceSignal(promise, signal) : promise;
	}

	warmUp(opts?: {
		queueItems?: readonly Track[];
		queueIndex?: number;
		repeatMode?: RepeatMode;
		contextLabel?: string;
		currentTrack?: Track;
	}): void {
		if (!this.isEnabled()) {
			return;
		}
		const config = this.deps.getConfig();
		const daily = this.safeInspectDaily();
		if (daily.needDailyBrief) {
			const prevWarm = this.warmUpController;
			if (!prevWarm || prevWarm.signal.aborted) {
				const ctrl = new AbortController();
				this.warmUpController = ctrl;
				const greeting: RadioGreetingContext = { ...daily };
				void this.fetchGreetingExtras(config, greeting, ctrl.signal)
					.then(() => {
						diagnostics.info('radio', 'daily weather pre-warmed');
					})
					.catch(() => undefined)
					.finally(() => {
						if (this.warmUpController === ctrl) {
							this.warmUpController = undefined;
						}
					});
			}
		}
		const items = opts?.queueItems;
		if (!items || items.length === 0) {
			return;
		}
		const idx = opts.queueIndex ?? -1;
		const repeat = opts.repeatMode ?? 'off';
		if (repeat === 'one') {
			return;
		}
		const label = opts.contextLabel || this.lastContextLabel || '当前歌单';
		const planCtx: RadioContextInfo = this.lastContextInfo
			? { ...this.lastContextInfo, label, trackCount: items.length, isNewContext: true }
			: {
					label,
					kind: 'other',
					trackCount: items.length,
					sampleArtists: [],
					sampleTitles: [],
					isNewContext: true,
				};
		const currentTrack = opts.currentTrack ?? (idx >= 0 ? items[idx] : undefined);
		const nextIdx = idx >= 0 ? idx + 1 : 0;
		const nextTrack = items[nextIdx] ?? (repeat === 'all' && idx >= 0 ? items[0] : undefined);

		void this.ensurePlaylistPlan(items, Math.max(0, idx >= 0 ? idx : 0), planCtx, daily)
			.then(() => {
				if (!this.isEnabled()) {
					return;
				}
				if (!nextTrack || (currentTrack && nextTrack.id === currentTrack.id)) {
					return;
				}
				const followIdx = nextIdx + 1;
				const followUpTrack =
					items[followIdx] ??
					(repeat === 'all' && followIdx >= items.length && items.length > 2 ? items[0] : undefined);
				const prefetchKey = `${currentTrack?.id ?? 'idle'}->${nextTrack.id}`;
				if (
					this.lastPrefetchForTrackId === prefetchKey &&
					(this.prefetchCache.has(nextTrack.id) || this.prefetchTrackId === nextTrack.id)
				) {
					return;
				}
				this.lastPrefetchForTrackId = prefetchKey;
				void this.prefetch(nextTrack, currentTrack, label, {
					includePendingGreeting: true,
					followUpTrack: followUpTrack && followUpTrack.id !== nextTrack.id ? followUpTrack : undefined,
				}).catch(() => undefined);
			})
			.catch(() => undefined);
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
		this.usedLlm = undefined;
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
		queueTracks?: readonly Track[];
		trackIndex?: number;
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
		this.usedLlm = undefined;
		this.canSkip = false;
		this.phase = 'preparing';
		this.notifyStatus();

		let clip: SynthesizedClip | undefined;
		let musicStarted = false;
		let startMusicFailed = false;

		const prepareTask = this.prepareBroadcast(
			opts.track,
			opts.previousTrack,
			opts.context,
			combined,
			opts.queueTracks,
			opts.trackIndex,
		).then(
			(value) => ({ ok: true as const, value }),
			(error) => ({ ok: false as const, error }),
		);
		const cleanupPrepareIfUnused = () => {
			void prepareTask.then((outcome) => {
				if (outcome.ok && outcome.value?.clip && outcome.value.clip !== clip) {
					void this.cleanupClip(outcome.value.clip);
				}
			});
		};

		try {
			if (backend && opts.wasPlaying) {
				if (style === 'serial') {
					await this.fadeVolume(backend, savedVol, FADE_FLOOR_VOLUME, 1200, cancelCtrl.signal);
					if (!isCurrent() || cancelCtrl.signal.aborted) {
						cleanupPrepareIfUnused();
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
						cleanupPrepareIfUnused();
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
			const prepareOutcome = await prepareTask;
			if (!isCurrent() || cancelCtrl.signal.aborted) {
				if (prepareOutcome.ok && prepareOutcome.value?.clip) {
					await this.cleanupClip(prepareOutcome.value.clip);
				}
				return;
			}
			if (prepareOutcome.ok) {
				prepared = prepareOutcome.value;
			} else if (speechCtrl.signal.aborted) {
				skippedDuringPrepare = true;
			} else {
				throw prepareOutcome.error;
			}
			if (prepared) {
				clip = prepared.clip;
			}

			const startMusicAtLowVolume = async () => {
				if (backend) {
					await this.safeSetVolume(backend, FADE_FLOOR_VOLUME);
				}
				try {
					await opts.startMusic();
					musicStarted = true;
				} catch (err) {
					startMusicFailed = true;
					throw err;
				}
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
			diagnostics.error('radio', `radio transition failed: ${errorMessage(error)}`);
			if (startMusicFailed) {
				if (isCurrent()) {
					if (backend) {
						await this.safeSetVolume(backend, this.savedUserVolume);
					}
					this.emitIdle();
				}
				throw error;
			}
			try {
				if (!musicStarted) {
					if (backend) {
						await this.safeSetVolume(backend, FADE_FLOOR_VOLUME);
					}
					await opts.startMusic();
					musicStarted = true;
				}
			} catch (startError) {
				diagnostics.error('radio', `recovery startMusic failed: ${errorMessage(startError)}`);
				if (isCurrent()) {
					if (backend) {
						await this.safeSetVolume(backend, this.savedUserVolume);
					}
					this.emitIdle();
				}
				throw startError;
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
		this.usedLlm = prepared.usedLlm;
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
		const city = config.city?.trim() || '';
		try {
			const weather = await this.fetchWeatherFn(city || undefined, signal);
			if (weather) {
				greeting.weather = weather;
			}
		} catch {
			// Weather is best effort.
		}
		if (signal.aborted) {
			throw createAbortError();
		}
	}

	private takePrefetched(
		trackId: string,
		needSlotGreeting: boolean,
		needDailyBrief: boolean,
	): PrefetchedBroadcast | undefined {
		const hit = this.prefetchCache.get(trackId);
		if (!hit) {
			return undefined;
		}
		if (hit.needSlotGreeting !== needSlotGreeting || hit.hadDailyBrief !== needDailyBrief) {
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
		queueTracks?: readonly Track[],
		trackIndex?: number,
	): Promise<PreparedBroadcast> {
		const config = this.deps.getConfig();
		const daily = this.safeInspectDaily();
		if (signal.aborted) {
			throw createAbortError();
		}

		if (!context.isNewContext) {
			const hit = this.takePrefetched(track.id, daily.needSlotGreeting, daily.needDailyBrief);
			if (hit) {
				diagnostics.info('radio', `prefetch cache hit: track="${track.title}"`);
				return {
					script: hit.script,
					clip: hit.clip,
					segmentKind: hit.segmentKind,
					usedLlm: hit.usedLlm,
					slot: hit.slot,
					hadDailyBrief: hit.hadDailyBrief,
				};
			}
			const inflight = this.inFlightPrefetch;
			if (
				inflight &&
				inflight.trackId === track.id &&
				inflight.needSlotGreeting === daily.needSlotGreeting &&
				inflight.needDailyBrief === daily.needDailyBrief
			) {
				diagnostics.info('radio', `joining in-flight prefetch: track="${track.title}"`);
				const joined = await raceSignal(inflight.promise, signal);
				if (signal.aborted) {
					throw createAbortError();
				}
				if (joined) {
					this.prefetchCache.delete(track.id);
					return {
						script: joined.script,
						clip: joined.clip,
						segmentKind: joined.segmentKind,
						usedLlm: joined.usedLlm,
						slot: joined.slot,
						hadDailyBrief: joined.hadDailyBrief,
					};
				}
			}
		}

		const greeting: RadioGreetingContext = { ...daily };
		let script: string;
		let usedLlm: boolean;
		let segmentKind: RadioSegmentKind;

		if (queueTracks && queueTracks.length > 0) {
			const resolvedIndex =
				typeof trackIndex === 'number' && trackIndex >= 0
					? trackIndex
					: Math.max(
							0,
							queueTracks.findIndex((t) => t.id === track.id),
						);
			const plan = await this.ensurePlaylistPlan(queueTracks, resolvedIndex, context, greeting, signal);
			if (signal.aborted) {
				throw createAbortError();
			}
			const isOpening = context.isNewContext || resolvedIndex === 0;
			if (plan && isOpening && plan.opening) {
				script = plan.opening;
				usedLlm = plan.usedLlm;
				segmentKind = greeting.needDailyBrief
					? 'daily-opening'
					: greeting.needSlotGreeting
						? 'slot-greeting'
						: 'context-intro';
			} else if (plan && plan.transitions[track.id]) {
				script = plan.transitions[track.id];
				usedLlm = plan.usedLlm;
				segmentKind = 'track-intro';
			} else {
				await this.fetchGreetingExtras(config, greeting, signal);
				const generated = await this.generateScriptFn({
					config,
					track,
					previousTrack,
					context,
					greeting,
					signal,
				});
				script = generated.script;
				usedLlm = generated.usedLlm;
				segmentKind = generated.segmentKind;
			}
		} else {
			await this.fetchGreetingExtras(config, greeting, signal);
			const generated = await this.generateScriptFn({
				config,
				track,
				previousTrack,
				context,
				greeting,
				signal,
			});
			script = generated.script;
			usedLlm = generated.usedLlm;
			segmentKind = generated.segmentKind;
		}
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
			diagnostics.error('radio', `TTS synthesis failed, using text-only fallback: ${errorMessage(error)}`);
			clip = { text: script, engineLabel: '系统文字播报', temporary: false, textOnly: true };
		}
		if (signal.aborted) {
			await this.cleanupClip(clip);
			throw createAbortError();
		}
		diagnostics.info(
			'radio',
			`broadcast prepared: track="${track.title}" source=${usedLlm ? `LLM(${config.llmModel})` : 'template'} tts=${clip.engineLabel}`,
		);
		return {
			script,
			clip,
			segmentKind,
			usedLlm,
			slot: greeting.slot,
			hadDailyBrief: greeting.needDailyBrief,
		};
	}

	private async prefetch(
		nextTrack: Track,
		currentTrack: Track | undefined,
		contextLabel: string,
		opts?: { includePendingGreeting?: boolean; followUpTrack?: Track },
	): Promise<PrefetchedBroadcast | undefined> {
		if (!this.isEnabled()) {
			return undefined;
		}
		const daily = this.safeInspectDaily();
		const needSlotGreeting = opts?.includePendingGreeting ? daily.needSlotGreeting : false;
		const needDailyBrief = opts?.includePendingGreeting ? daily.needDailyBrief : false;

		const existing = this.prefetchCache.get(nextTrack.id);
		if (
			existing &&
			existing.needSlotGreeting === needSlotGreeting &&
			existing.hadDailyBrief === needDailyBrief
		) {
			if (opts?.followUpTrack && !this.prefetchCache.has(opts.followUpTrack.id)) {
				void this.prefetch(opts.followUpTrack, nextTrack, contextLabel, {
					includePendingGreeting: false,
				}).catch(() => undefined);
			}
			return existing;
		}

		if (
			this.inFlightPrefetch &&
			this.inFlightPrefetch.trackId === nextTrack.id &&
			this.inFlightPrefetch.needSlotGreeting === needSlotGreeting &&
			this.inFlightPrefetch.needDailyBrief === needDailyBrief
		) {
			return this.inFlightPrefetch.promise;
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

		const taskPromise = (async (): Promise<PrefetchedBroadcast | undefined> => {
			let clip: SynthesizedClip | undefined;
			try {
				const greeting: RadioGreetingContext = {
					...daily,
					needSlotGreeting,
					needDailyBrief,
				};
				await this.fetchGreetingExtras(config, greeting, controller.signal);
				if (controller.signal.aborted) {
					return undefined;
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
				const plannedScript =
					!needSlotGreeting && !needDailyBrief
						? this.activePlan?.transitions[nextTrack.id]
						: undefined;
				let script: string;
				let usedLlm: boolean;
				let segmentKind: RadioSegmentKind;
				if (plannedScript) {
					script = plannedScript;
					usedLlm = Boolean(this.activePlan?.usedLlm);
					segmentKind = 'track-intro';
				} else {
					const generated = await this.generateScriptFn({
						config,
						track: nextTrack,
						previousTrack: currentTrack,
						context,
						greeting,
						signal: controller.signal,
					});
					script = generated.script;
					usedLlm = generated.usedLlm;
					segmentKind = generated.segmentKind;
				}
				if (controller.signal.aborted) {
					return undefined;
				}
				clip = await this.voiceEngine.synthesize(script, config, controller.signal);
				if (controller.signal.aborted) {
					await this.cleanupClip(clip);
					clip = undefined;
					return undefined;
				}
				const entry: PrefetchedBroadcast = {
					trackId: nextTrack.id,
					script,
					clip,
					segmentKind,
					usedLlm,
					slot: daily.slot,
					needSlotGreeting,
					hadDailyBrief: needDailyBrief,
					createdAt: Date.now(),
				};
				this.storePrefetched(entry);
				diagnostics.info(
					'radio',
					`prefetch ready: track="${nextTrack.title}" source=${usedLlm ? `LLM(${config.llmModel})` : 'template'} tts=${clip.engineLabel}`,
				);
				clip = undefined;
				return entry;
			} catch (error) {
				if (!controller.signal.aborted && !isAbortError(error)) {
					diagnostics.warn('radio', `prefetch failed: ${errorMessage(error)}`);
				}
				return undefined;
			} finally {
				if (clip) {
					await this.cleanupClip(clip);
				}
				if (this.prefetchController === controller) {
					this.prefetchController = undefined;
					this.prefetchTrackId = undefined;
					this.inFlightPrefetch = undefined;
				}
			}
		})();

		this.inFlightPrefetch = {
			trackId: nextTrack.id,
			needSlotGreeting,
			needDailyBrief,
			promise: taskPromise,
		};

		const result = await taskPromise;
		if (
			result &&
			opts?.followUpTrack &&
			this.isEnabled() &&
			!controller.signal.aborted &&
			!this.prefetchCache.has(opts.followUpTrack.id)
		) {
			void this.prefetch(opts.followUpTrack, nextTrack, contextLabel, {
				includePendingGreeting: false,
			}).catch(() => undefined);
		}
		return result;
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
		const isFinalTrack =
			(!nextTrack || nextTrack.id === currentId) &&
			repeatMode === 'off' &&
			queueIndex >= 0 &&
			queueIndex === queueItems.length - 1;
		if (!nextTrack || nextTrack.id === currentId) {
			if (!isFinalTrack) {
				this.clearNearEndTimer();
				return;
			}
			const closingKey = `__closing__:${currentId}`;
			if (this.closingSpokenForKey === closingKey) {
				this.clearNearEndTimer();
				return;
			}
			const currentTrack: Track = {
				id: currentId,
				title: state.title,
				artist: state.artist,
				album: state.album,
				durationMs: state.durationMs,
			};
			const closingContext: RadioContextInfo = this.lastContextInfo ?? {
				label: this.lastContextLabel || '当前歌单',
				kind: 'other',
				trackCount: queueItems.length,
				sampleArtists: [],
				sampleTitles: [],
				isNewContext: false,
			};
			const closingScript =
				this.activePlan?.closing ||
				buildFallbackClosing(this.deps.getConfig(), closingContext, currentTrack, currentId.length);
			if (this.lastPrefetchForTrackId !== closingKey && !this.prefetchCache.has(closingKey)) {
				this.lastPrefetchForTrackId = closingKey;
				void this.prefetchClosingClip(closingKey, closingScript).catch(() => undefined);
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
					if (!this.isEnabled() || this.transitioning || this.nearEndTrackId !== currentId) {
						return;
					}
					this.nearEndTriggered = true;
					void this.playClosingBroadcast(currentTrack, closingScript, closingContext.label).catch(
						(error) => {
							diagnostics.error('radio', `closing broadcast failed: ${errorMessage(error)}`);
						},
					);
				}, delay);
			} else if (durationMs < 8000 || remainingMs <= 0) {
				this.clearNearEndTimer();
			}
			return;
		}
		const followUpRaw =
			queueIndex >= 0
				? queueItems[queueIndex + 2] ??
					(repeatMode === 'all' && queueItems.length > 2
						? queueItems[(queueIndex + 2) % queueItems.length]
						: undefined)
				: undefined;
		const followUpTrack =
			followUpRaw && followUpRaw.id !== currentId && followUpRaw.id !== nextTrack.id ? followUpRaw : undefined;

		const prefetchKey = `${currentId}->${nextTrack.id}`;
		if (this.lastPrefetchForTrackId !== prefetchKey) {
			this.lastPrefetchForTrackId = prefetchKey;
			const currentTrack: Track = {
				id: currentId,
				title: state.title,
				artist: state.artist,
				album: state.album,
				durationMs: state.durationMs,
			};
			void this.prefetch(nextTrack, currentTrack, this.lastContextLabel, {
				includePendingGreeting: true,
				followUpTrack,
			}).catch(() => undefined);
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

	private async prefetchClosingClip(closingKey: string, script: string): Promise<void> {
		if (!this.isEnabled() || !script.trim() || this.prefetchCache.has(closingKey)) {
			return;
		}
		const config = this.deps.getConfig();
		const daily = this.safeInspectDaily();
		const controller = new AbortController();
		let clip: SynthesizedClip | undefined;
		try {
			clip = await this.voiceEngine.synthesize(script, config, controller.signal);
			if (!this.isEnabled()) {
				await this.cleanupClip(clip);
				return;
			}
			this.storePrefetched({
				trackId: closingKey,
				script,
				clip,
				segmentKind: 'closing',
				usedLlm: Boolean(this.activePlan?.usedLlm),
				slot: daily.slot,
				needSlotGreeting: false,
				hadDailyBrief: false,
				createdAt: Date.now(),
			});
			diagnostics.info('radio', `closing outro TTS prefetched: tts=${clip.engineLabel}`);
			clip = undefined;
		} catch (error) {
			if (!isAbortError(error)) {
				diagnostics.warn('radio', `closing prefetch failed: ${errorMessage(error)}`);
			}
		} finally {
			if (clip) {
				await this.cleanupClip(clip);
			}
		}
	}

	async playClosingBroadcast(lastTrack: Track, script?: string, contextLabel?: string): Promise<void> {
		if (!this.isEnabled()) {
			return;
		}
		const closingKey = `__closing__:${lastTrack.id}`;
		if (this.closingSpokenForKey === closingKey) {
			return;
		}
		this.closingSpokenForKey = closingKey;

		const config = this.deps.getConfig();
		const backend = this.deps.getBackend();
		const label = contextLabel || this.lastContextLabel || '当前歌单';
		const closingText =
			(script || this.activePlan?.closing || '').trim() ||
			buildFallbackClosing(
				config,
				this.lastContextInfo ?? {
					label,
					kind: 'other',
					trackCount: 1,
					sampleArtists: [],
					sampleTitles: [],
					isNewContext: false,
				},
				lastTrack,
				lastTrack.id.length,
			);

		this.clearNearEndTimer();
		const myGen = ++this.gen;
		const cancelCtrl = new AbortController();
		const speechCtrl = new AbortController();
		this.cancelAbortController = cancelCtrl;
		this.speechAbortController = speechCtrl;
		const combined = combineSignals(cancelCtrl.signal, speechCtrl.signal);
		const savedVol = this.captureSavedVolume();
		const voiceVol = clamp(Number(config.voiceVolume ?? 1.0), 0.2, 1.5);
		const isCurrent = () => this.gen === myGen;

		this.transitioning = true;
		this.fadingVolume = true;
		this.trackTitle = lastTrack.title;
		this.contextLabel = label;
		this.phase = 'preparing';
		this.notifyStatus();

		let clip: SynthesizedClip | undefined;
		try {
			const cached = this.takePrefetched(closingKey, false, false);
			const synthTask = cached
				? Promise.resolve(cached.clip)
				: this.voiceEngine.synthesize(closingText, config, combined).catch((error) => {
						if (combined.aborted || isAbortError(error)) {
							throw createAbortError();
						}
						diagnostics.error('radio', `closing TTS failed: ${errorMessage(error)}`);
						return {
							text: closingText,
							engineLabel: '系统文字播报',
							temporary: false,
							textOnly: true,
						} as SynthesizedClip;
					});

			if (backend) {
				await this.fadeVolume(backend, savedVol, FADE_FLOOR_VOLUME, 1400, cancelCtrl.signal);
				if (!isCurrent() || cancelCtrl.signal.aborted) {
					return;
				}
				await backend.pause().catch(() => undefined);
			}

			clip = await synthTask;
			if (!isCurrent() || cancelCtrl.signal.aborted || speechCtrl.signal.aborted) {
				return;
			}

			this.phase = 'speaking';
			this.segmentKind = 'closing';
			this.script = closingText;
			this.engineLabel = clip.engineLabel;
			this.usedLlm = cached ? cached.usedLlm : Boolean(this.activePlan?.usedLlm);
			this.canSkip = true;
			this.notifyStatus();
			diagnostics.info(
				'radio',
				`closing broadcast speaking: track="${lastTrack.title}" source=${this.usedLlm ? `LLM(${config.llmModel})` : 'template'} tts=${clip.engineLabel}`,
			);

			try {
				await this.voiceEngine.play(clip, voiceVol, combined);
			} catch (error) {
				if (!isCurrent() || cancelCtrl.signal.aborted) {
					return;
				}
				if (!speechCtrl.signal.aborted && !isAbortError(error)) {
					diagnostics.error('radio', `closing voice playback failed: ${errorMessage(error)}`);
				}
			}
			if (backend && isCurrent() && !cancelCtrl.signal.aborted) {
				await this.safeSetVolume(backend, this.savedUserVolume);
			}
			if (isCurrent()) {
				this.emitIdle();
			}
		} catch (error) {
			if (!isCurrent() || cancelCtrl.signal.aborted) {
				return;
			}
			if (!isAbortError(error)) {
				diagnostics.error('radio', `closing broadcast failed: ${errorMessage(error)}`);
			}
			if (backend) {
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
					if (backend) {
						await this.safeSetVolume(backend, this.savedUserVolume);
					}
					this.emitIdle();
				}
			}
		}
	}

	async previewVoice(opts?: {
		text?: string;
		configOverride?: Partial<RadioConfig>;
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

		const baseConfig = this.deps.getConfig();
		const config: RadioConfig = opts?.configOverride ? { ...baseConfig, ...opts.configOverride } : baseConfig;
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
			this.usedLlm = usedLlm;
			this.canSkip = true;
			this.notifyStatus();
			diagnostics.info(
				'radio',
				`test broadcast ready: track="${track.title}" source=${usedLlm ? `LLM(${config.llmModel})` : 'template'} tts=${clip.engineLabel}`,
			);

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
				diagnostics.error('radio', `test broadcast failed: ${errorMessage(error)}`);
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
		const warmCtrl = this.warmUpController;
		this.warmUpController = undefined;
		if (warmCtrl && !warmCtrl.signal.aborted) {
			try {
				warmCtrl.abort();
			} catch {
				// ignore
			}
		}
		this.invalidatePrefetch();
		try {
			this.voiceEngine.stop();
		} catch {
			// ignore
		}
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
		this.usedLlm = undefined;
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
