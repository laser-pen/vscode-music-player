export type RadioTransitionStyle = 'serial' | 'ducking';
export type RadioTimeSlot = 'morning' | 'afternoon' | 'evening';
export type RadioPhase = 'idle' | 'preparing' | 'speaking' | 'fading';
export type RadioSegmentKind = 'daily-opening' | 'slot-greeting' | 'context-intro' | 'track-intro' | 'closing';
export type RadioTtsProvider =
	| 'edge'
	| 'azure'
	| 'google'
	| 'dashscope'
	| 'elevenlabs'
	| 'openai'
	| 'system';

export type RadioLlmProtocol = 'openai-compatible' | 'anthropic';

export interface RadioLlmProvider {
	id: string;
	name: string;
	baseUrl: string;
	apiKey: string;
	model: string;
	protocol?: RadioLlmProtocol;
}

export interface RadioTtsProviderProfile {
	id: string;
	name: string;
	provider: RadioTtsProvider;
	baseUrl: string;
	apiKey: string;
	region: string;
	model: string;
	voice: string;
	style: string;
}

export interface RadioConfig {
	enabled: boolean;
	transitionStyle: RadioTransitionStyle;
	stationName: string;
	hostName: string;
	city: string;
	includeNews: boolean;
	newsFeeds: string[];
	llmBaseUrl: string;
	llmApiKey: string;
	llmModel: string;
	llmProviders?: RadioLlmProvider[];
	activeLlmProviderId?: string;
	ttsProvider?: RadioTtsProvider;
	ttsRegion?: string;
	ttsStyle?: string;
	ttsBaseUrl: string;
	ttsApiKey: string;
	ttsModel: string;
	ttsVoice: string;
	ttsProviders?: RadioTtsProviderProfile[];
	activeTtsProviderId?: string;
	ttsSpeed: number;
	voiceVolume: number;
}

export interface WeatherBrief {
	city: string;
	condition: string;
	tempC: number;
	minTempC?: number;
	maxTempC?: number;
	tip?: string;
}

export interface NewsHeadline {
	title: string;
	source: string;
}

export interface RadioGreetingContext {
	needSlotGreeting: boolean;
	needDailyBrief: boolean;
	slot: RadioTimeSlot;
	dateText: string;
	weekdayText: string;
	timeText: string;
	weather?: WeatherBrief;
	news?: NewsHeadline[];
}

export interface RadioContextInfo {
	label: string;
	kind: 'playlist' | 'album' | 'artist' | 'songs' | 'search' | 'other';
	trackCount: number;
	sampleArtists: string[];
	sampleTitles: string[];
	isNewContext: boolean;
	albumArtist?: string;
	albumYear?: string;
	albumGenres?: string[];
}

export interface RadioStatus {
	enabled: boolean;
	phase: RadioPhase;
	segmentKind?: RadioSegmentKind;
	script?: string;
	trackTitle?: string;
	contextLabel?: string;
	anchorName?: string;
	stationName?: string;
	engineLabel?: string;
	usedLlm?: boolean;
	canSkip?: boolean;
}

export const DEFAULT_RADIO_CONFIG: RadioConfig = {
	enabled: false,
	transitionStyle: 'serial',
	stationName: 'Code FM 音乐电台',
	hostName: '林溪',
	city: '',
	includeNews: false,
	newsFeeds: [],
	llmBaseUrl: '',
	llmApiKey: '',
	llmModel: 'deepseek-chat',
	llmProviders: [],
	activeLlmProviderId: '',
	ttsProvider: 'edge',
	ttsRegion: 'eastasia',
	ttsStyle: '',
	ttsBaseUrl: '',
	ttsApiKey: '',
	ttsModel: 'tts-1',
	ttsVoice: '',
	ttsProviders: [],
	activeTtsProviderId: '',
	ttsSpeed: 1.0,
	voiceVolume: 1.0,
};
