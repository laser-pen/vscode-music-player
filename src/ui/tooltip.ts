import * as vscode from 'vscode';
import type { CoverStore } from '../cache';
import type { NowPlaying } from '../core/model';

/**
 * Album art is downloaded once per track and persisted via `BinaryCoverCache`.
 * The tooltip renders a transparent-background SVG media header + minimalist
 * clickable SVG transport icons so it blends seamlessly with VS Code's native
 * hover surface (no nested double-card borders).
 */
let coverCache: CoverStore | undefined;

export function useCoverCache(cache: CoverStore): void {
	coverCache = cache;
}

async function coverFor(state: NowPlaying): Promise<string | undefined> {
	const key = state.trackId;
	if (!key || !state.artworkUrl) {
		return undefined;
	}
	const saved = coverCache?.get(key);
	if (saved) {
		return saved;
	}
	try {
		const url =
			state.artworkUrl.includes('{w}') || state.artworkUrl.includes('{h}')
				? state.artworkUrl.replace(/\{w\}/g, '240').replace(/\{h\}/g, '240')
				: state.artworkUrl.replace(/\/\d+x\d+([a-z]*\.[a-z0-9]+)(?=\?|$)/i, '/240x240$1');
		const res = await fetch(url);
		if (!res.ok) {
			return undefined;
		}
		const type = (res.headers.get('content-type') ?? 'image/jpeg').split(';')[0];
		const uri = `data:${type};base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}`;
		coverCache?.set(key, uri);
		return uri;
	} catch {
		return undefined;
	}
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function clipVisual(raw: string, maxUnits: number): string {
	let units = 0;
	let out = '';
	for (const ch of raw) {
		const code = ch.codePointAt(0) ?? 0;
		const w =
			(code >= 0x1100 && code <= 0x11ff) ||
			(code >= 0x2e80 && code <= 0xa4cf) ||
			(code >= 0xac00 && code <= 0xd7af) ||
			(code >= 0xf900 && code <= 0xfaff) ||
			(code >= 0xfe10 && code <= 0xfe6f) ||
			(code >= 0xff00 && code <= 0xff60) ||
			(code >= 0x20000 && code <= 0x2fa1f)
				? 1.85
				: 1;
		if (units + w > maxUnits) {
			return out.trimEnd() + '…';
		}
		units += w;
		out += ch;
	}
	return out;
}

function clock(ms: number): string {
	const total = Math.max(0, Math.round(ms / 1000));
	return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function svgDataUri(svg: string): string {
	return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}

interface Palette {
	title: string;
	sub: string;
	muted: string;
	artBg: string;
	artBorder: string;
	icon: string;
	iconMain: string;
	accent: string;
}

function isLightTheme(): boolean {
	const kind = vscode.window?.activeColorTheme?.kind;
	return kind === vscode.ColorThemeKind?.Light || kind === vscode.ColorThemeKind?.HighContrastLight;
}

function paletteForTheme(light: boolean): Palette {
	if (light) {
		return {
			title: '#1c1c1e',
			sub: '#48484a',
			muted: '#7a7a80',
			artBg: '#e5e5ea',
			artBorder: 'rgba(0,0,0,0.08)',
			icon: '#2c2c2e',
			iconMain: '#111113',
			accent: '#fa233b',
		};
	}
	return {
		title: '#f5f5f7',
		sub: '#c7c7cc',
		muted: '#8e8e93',
		artBg: '#323338',
		artBorder: 'rgba(255,255,255,0.14)',
		icon: '#d8d8dc',
		iconMain: '#ffffff',
		accent: '#fa233b',
	};
}

/**
 * Transparent-background SVG so VS Code's own hover box serves as the single
 * unified card container (clean track info left, rounded artwork right, with
 * comfortable margins and no brand header).
 */
function buildHeaderSvg(state: NowPlaying, coverUri: string | undefined, p: Palette): string {
	const title = escapeXml(clipVisual(state.title || '未在播放', 19));
	const artist = escapeXml(clipVisual(state.artist || '', 23));
	const dur = state.durationMs > 0 ? clock(state.durationMs) : '';
	const albumPart = state.album && state.album !== state.title ? clipVisual(state.album, 16) : '';
	const metaLine = escapeXml([albumPart, dur].filter(Boolean).join(' · '));
	const statusDotColor = state.paused ? p.muted : p.accent;

	const artBlock = coverUri
		? `<image href="${coverUri}" x="210" y="12" width="74" height="74" preserveAspectRatio="xMidYMid slice" clip-path="url(#artClip)"/>`
		: `<rect x="210" y="12" width="74" height="74" rx="10" fill="${p.artBg}"/>
		   <path d="M243 59v-17l15-3.5v16.5" fill="none" stroke="${p.muted}" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>
		   <circle cx="239.5" cy="59" r="3.6" fill="${p.muted}"/>
		   <circle cx="254.5" cy="55.5" r="3.6" fill="${p.muted}"/>`;

	const font = `-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', 'Microsoft YaHei', sans-serif`;

	return `<svg xmlns="http://www.w3.org/2000/svg" width="294" height="98" viewBox="0 0 294 98">
	<defs>
		<clipPath id="artClip">
			<rect x="210" y="12" width="74" height="74" rx="10" ry="10"/>
		</clipPath>
		<filter id="artShadow" x="200" y="4" width="94" height="94" filterUnits="userSpaceOnUse">
			<feDropShadow dx="0" dy="3" stdDeviation="4" flood-color="#000000" flood-opacity="0.28"/>
		</filter>
	</defs>

	<!-- Track metadata left with comfortable top & side padding, rounded artwork right -->
	<text x="10" y="33" font-family="${font}" font-size="15.5" font-weight="700" fill="${p.title}">${title}</text>
	${artist ? `<text x="10" y="55" font-family="${font}" font-size="12.5" font-weight="400" fill="${p.sub}">${artist}</text>` : ''}
	<circle cx="13.5" cy="73.5" r="2.6" fill="${statusDotColor}"/>
	<text x="22" y="77" font-family="${font}" font-size="11" font-weight="400" fill="${p.muted}">${metaLine || (state.paused ? '已暂停' : '正在播放')}</text>

	<g filter="url(#artShadow)">
		${artBlock}
		<rect x="210.5" y="12.5" width="73" height="73" rx="9.5" ry="9.5" fill="none" stroke="${p.artBorder}" stroke-width="1"/>
	</g>
</svg>`;
}

/** Minimalist Fluent-style transparent icon buttons matching the unified card. */
function buildButtonSvg(kind: 'prev' | 'play' | 'pause' | 'next', p: Palette): string {
	const w = 36;
	const h = 28;
	const fg = kind === 'play' || kind === 'pause' ? p.iconMain : p.icon;

	let glyph = '';
	if (kind === 'prev') {
		glyph = `<rect x="9.5" y="7" width="2.4" height="14" rx="1" fill="${fg}"/>
		         <path d="M24.2 7.4c.78-.46 1.8.1 1.8 1.02v11.16c0 .92-1.02 1.48-1.8 1.02l-9.2-5.58a1.18 1.18 0 0 1 0-2.04l9.2-5.58z" fill="${fg}"/>`;
	} else if (kind === 'next') {
		glyph = `<path d="M11.8 7.4c-.78-.46-1.8.1-1.8 1.02v11.16c0 .92 1.02 1.48 1.8 1.02l9.2-5.58a1.18 1.18 0 0 0 0-2.04l-9.2-5.58z" fill="${fg}"/>
		         <rect x="24.1" y="7" width="2.4" height="14" rx="1" fill="${fg}"/>`;
	} else if (kind === 'pause') {
		glyph = `<rect x="11.2" y="5.5" width="4.5" height="17" rx="1.4" fill="${fg}"/>
		         <rect x="20.3" y="5.5" width="4.5" height="17" rx="1.4" fill="${fg}"/>`;
	} else {
		glyph = `<path d="M12.2 6.2c0-1.02 1.12-1.64 2-1.1l11.6 6.9a1.28 1.28 0 0 1 0 2.2l-11.6 6.9c-.88.54-2-.08-2-1.1V6.2z" fill="${fg}"/>`;
	}

	return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
	${glyph}
</svg>`;
}

export async function playingTooltip(state: NowPlaying): Promise<vscode.MarkdownString> {
	const md = new vscode.MarkdownString(undefined, true);
	md.isTrusted = true;
	md.supportThemeIcons = true;
	md.supportHtml = true;

	const cover = await coverFor(state);
	const p = paletteForTheme(isLightTheme());

	const heroUri = svgDataUri(buildHeaderSvg(state, cover, p));
	const prevUri = svgDataUri(buildButtonSvg('prev', p));
	const mainUri = svgDataUri(buildButtonSvg(state.paused ? 'play' : 'pause', p));
	const nextUri = svgDataUri(buildButtonSvg('next', p));
	const toggleTitle = state.paused ? '播放' : '暂停';

	md.appendMarkdown(
		`<img width="294" height="98" src="${heroUri}" alt="${escapeXml(state.title)}"><br>` +
			`<div align="center">` +
			`<a href="command:music.previous" title="上一首"><img width="36" height="28" src="${prevUri}" alt="上一首"></a>` +
			`&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;` +
			`<a href="command:music.playPause" title="${toggleTitle}"><img width="36" height="28" src="${mainUri}" alt="${toggleTitle}"></a>` +
			`&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;` +
			`<a href="command:music.next" title="下一首"><img width="36" height="28" src="${nextUri}" alt="下一首"></a>` +
			`</div>`,
	);
	return md;
}
