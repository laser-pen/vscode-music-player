import { diagnostics } from '../diagnostics';
import type { CdpBridge } from '../play/bridge';

const JWT = /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g;
const UA =
	'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';

/** The web player's token is bound to this Origin; requests from Node set it manually. */
export const ORIGIN = 'https://music.apple.com';

export interface TokenPair {
	developer: string;
	user: string;
}

export interface SecretBox {
	get(key: string): Promise<string | undefined>;
	set(key: string, value: string): Promise<void>;
	delete(key: string): Promise<void>;
}

interface DevToken {
	token: string;
	exp: number;
}

export class ApiHttpError extends Error {
	constructor(
		public readonly status: number,
		public readonly path: string,
	) {
		super(`Apple Music API ${status}：${path}`);
	}
}

function decodePayload(token: string): Record<string, unknown> {
	const part = token.split('.')[1];
	const padded = part + '='.repeat((4 - (part.length % 4)) % 4);
	const json = Buffer.from(padded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
	return JSON.parse(json) as Record<string, unknown>;
}

const USER_TOKEN_KEY = 'music.mediaUserToken';

/**
 * Manages both the developer JWT (valid ~70 days) and the user's
 * `media-user-token` (cached in SecretStorage so library browsing and refreshes
 * work without even needing Edge to be running; automatically refreshed via CDP
 * on 401).
 */
export class TokenManager {
	private dev: DevToken | undefined;
	private devPending: Promise<DevToken> | undefined;
	private user: string | undefined;

	constructor(
		private readonly storefront: string,
		private readonly cache: { get<T>(key: string): T | undefined; set(key: string, value: unknown): void },
		private readonly secrets?: SecretBox,
	) {
		const saved = this.cache.get<DevToken>('devToken');
		if (saved && saved.exp * 1000 > Date.now() + 86_400_000) {
			this.dev = saved;
		}
	}

	get storefrontId(): string {
		return this.storefront;
	}

	async developerToken(): Promise<string> {
		if (this.dev) {
			return this.dev.token;
		}
		this.devPending ??= this.scrape().finally(() => (this.devPending = undefined));
		this.dev = await this.devPending;
		this.cache.set('devToken', this.dev);
		return this.dev.token;
	}

	invalidateDeveloperToken(): void {
		this.dev = undefined;
		this.cache.set('devToken', undefined);
	}

	/**
	 * Reads the cached `media-user-token` first (memory -> SecretStorage), only
	 * touching CDP when missing or explicitly forced.
	 */
	async getUserToken(bridge: CdpBridge, forceCdp = false): Promise<string> {
		if (!forceCdp) {
			if (this.user) {
				return this.user;
			}
			const stored = await this.secrets?.get(USER_TOKEN_KEY);
			if (stored) {
				this.user = stored;
				return stored;
			}
		}
		const fresh = await TokenManager.userToken(bridge);
		this.user = fresh;
		void this.secrets?.set(USER_TOKEN_KEY, fresh);
		return fresh;
	}

	async peekCachedUserToken(): Promise<string | undefined> {
		if (this.user) {
			return this.user;
		}
		const stored = await this.secrets?.get(USER_TOKEN_KEY);
		if (stored) {
			this.user = stored;
			return stored;
		}
		return undefined;
	}

	async hasCachedUserToken(): Promise<boolean> {
		if (this.user) {
			return true;
		}
		const stored = await this.secrets?.get(USER_TOKEN_KEY);
		if (stored) {
			this.user = stored;
			return true;
		}
		return false;
	}

	async clearUserToken(): Promise<void> {
		this.user = undefined;
		await this.secrets?.delete(USER_TOKEN_KEY);
	}

	private async scrape(): Promise<DevToken> {
		const home = await fetch(`${ORIGIN}/${this.storefront}`, {
			headers: { 'User-Agent': UA },
		});
		if (!home.ok) {
			throw new Error(`无法打开 Apple Music 页面（HTTP ${home.status}）`);
		}
		const html = await home.text();
		const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);

		for (const src of scripts) {
			const url = src.startsWith('http') ? src : ORIGIN + src;
			let body: string;
			try {
				const res = await fetch(url, { headers: { 'User-Agent': UA } });
				if (!res.ok) {
					continue;
				}
				body = await res.text();
			} catch {
				continue;
			}
			for (const token of body.match(JWT) ?? []) {
				try {
					const payload = decodePayload(token);
					if (typeof payload.exp === 'number' && typeof payload.iss === 'string') {
						return { token, exp: payload.exp };
					}
				} catch {
					// not a JWT we can use
				}
			}
		}
		throw new Error('未能从网页播放器提取 Developer Token');
	}

	/** Session cookie is HttpOnly, so it must be read through CDP. */
	static async userToken(bridge: CdpBridge): Promise<string> {
		if (!(await bridge.probe())) {
			throw new Error('未登录：请先在播放器窗口里登录 Apple Music');
		}
		const res = await bridge.send<{ cookies: { name: string; value: string }[] }>(
			'Network.getCookies',
			{ urls: [ORIGIN] },
		);
		const cookie = res.cookies.find((c) => c.name === 'media-user-token');
		if (!cookie) {
			throw new Error('未登录：资料库需要先登录 Apple Music');
		}
		return cookie.value;
	}
}

export interface ApiRequestOptions {
	path: string;
	developer: string;
	user?: string;
	method?: 'GET' | 'POST' | 'DELETE';
	host?: 'api' | 'amp';
	body?: unknown;
}

export async function apiRequest<T = unknown>(opts: ApiRequestOptions): Promise<T | undefined> {
	const base = opts.host === 'amp' ? 'https://amp-api.music.apple.com' : 'https://api.music.apple.com';
	const headers: Record<string, string> = {
		Authorization: `Bearer ${opts.developer}`,
		Origin: ORIGIN,
		Referer: `${ORIGIN}/`,
		'User-Agent': UA,
	};
	if (opts.user) {
		headers['Music-User-Token'] = opts.user;
	}
	const init: RequestInit = {
		method: opts.method ?? 'GET',
		headers,
	};
	if (opts.body !== undefined) {
		headers['Content-Type'] = 'application/json';
		init.body = JSON.stringify(opts.body);
	}
	const res = await fetch(`${base}${opts.path}`, init);
	if (!res.ok) {
		diagnostics.error('api', `${res.status} ${opts.path}`, 'Apple Music API request rejected');
		throw new ApiHttpError(res.status, opts.path);
	}
	if (res.status === 204) {
		return undefined;
	}
	const text = await res.text();
	if (!text.trim()) {
		return undefined;
	}
	return JSON.parse(text) as T;
}

export async function apiGet<T>(
	path: string,
	developer: string,
	user: string,
): Promise<T> {
	const data = await apiRequest<T>({ path, developer, user, method: 'GET', host: 'api' });
	return data as T;
}
