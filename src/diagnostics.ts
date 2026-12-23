import type * as vscode from 'vscode';

export type DiagnosticLevel = 'info' | 'warn' | 'error';

interface Entry {
	at: number;
	level: DiagnosticLevel;
	scope: string;
	message: string;
	detail?: string;
}

/** How many recent entries the settings page can summarise. */
const KEEP = 200;

/**
 * Everything that fails in this extension happens in a place the user cannot
 * see (CDP requests, token scraping, lyric providers). One output channel plus a
 * ring buffer is enough to debug a report without guessing.
 */
class Diagnostics {
	private channel: vscode.OutputChannel | undefined;
	private readonly entries: Entry[] = [];

	init(): void {
		// Required lazily so the data layer stays loadable by plain Node probes;
		// a top-level import made every consumer of this module fail there.
		const api = require('vscode') as typeof vscode;
		this.channel = api.window.createOutputChannel('音乐播放器');
	}

	info(scope: string, message: string, detail?: string): void {
		this.write('info', scope, message, detail);
	}

	warn(scope: string, message: string, detail?: string): void {
		this.write('warn', scope, message, detail);
	}

	error(scope: string, message: string, detail?: string): void {
		this.write('error', scope, message, detail);
	}

	/** Recent failures, newest last. Used by the settings page. */
	recentFailures(limit = 10): { at: number; scope: string; message: string }[] {
		return this.entries
			.filter((entry) => entry.level === 'error')
			.slice(-limit)
			.map(({ at, scope, message }) => ({ at, scope, message }));
	}

	show(): void {
		this.channel?.show(true);
	}

	private write(level: DiagnosticLevel, scope: string, message: string, detail?: string): void {
		const at = Date.now();
		this.entries.push({ at, level, scope, message, detail });
		if (this.entries.length > KEEP) {
			this.entries.splice(0, this.entries.length - KEEP);
		}
		const stamp = new Date(at).toISOString().slice(11, 23);
		const line = `${stamp} ${level.toUpperCase().padEnd(5)} [${scope}] ${message}`;
		this.channel?.appendLine(detail ? `${line}\n    ${detail}` : line);
	}
}

export const diagnostics = new Diagnostics();
