import { execFile } from 'node:child_process';
import * as fs from 'node:fs';

export const MAC_MUSIC_APP_PATHS = [
	'/System/Applications/Music.app',
	'/Applications/Music.app',
];

export function isMacMusicAppInstalled(): boolean {
	if (process.platform !== 'darwin') {
		return false;
	}
	return MAC_MUSIC_APP_PATHS.some((p) => fs.existsSync(p));
}

export class MacAutomationPermissionError extends Error {
	constructor(detail?: string) {
		super(
			`macOS 拒绝了控制「音乐 (Music.app)」的自动化权限。请在「系统设置 → 隐私与安全性 → 自动化」中允许 Visual Studio Code 控制「音乐」。${detail ? ` (${detail})` : ''}`,
		);
		this.name = 'MacAutomationPermissionError';
	}
}

function execFileAsync(
	file: string,
	args: string[],
	timeoutMs = 20_000,
): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		execFile(
			file,
			args,
			{ timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
			(err, stdout, stderr) => {
				if (err) {
					const combined = `${stderr || ''} ${err.message || ''}`;
					if (combined.includes('-1743') || /Not authorized to send Apple events/i.test(combined)) {
						reject(new MacAutomationPermissionError(stderr?.trim() || err.message));
						return;
					}
					reject(new Error(stderr?.trim() || err.message));
					return;
				}
				resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
			},
		);
	});
}

/**
 * Executes a JXA script with optional string arguments forwarded to `run(argv)`
 * and parses its JSON stdout return value.
 */
export async function runJxaJson<T>(
	script: string,
	argv: string[] = [],
	timeoutMs = 20_000,
): Promise<T> {
	const wrapped = `function run(argv) {\n${script}\n}`;
	const args = ['-l', 'JavaScript', '-e', wrapped, ...argv];
	const { stdout } = await execFileAsync('osascript', args, timeoutMs);
	const trimmed = stdout.trim();
	if (!trimmed) {
		return undefined as T;
	}
	return JSON.parse(trimmed) as T;
}

/**
 * Launches macOS `Music.app` quietly in the background (`-g` no focus, `-j` hidden)
 * when it is not already running, and waits briefly until its Apple Events respond.
 */
export async function ensureMacMusicAppRunning(): Promise<void> {
	const running = await runJxaJson<boolean>('return JSON.stringify(Application("Music").running());').catch(
		() => false,
	);
	if (running) {
		return;
	}
	await execFileAsync('open', ['-g', '-j', '-a', 'Music'], 10_000);
	const deadline = Date.now() + 8_000;
	while (Date.now() < deadline) {
		const up = await runJxaJson<boolean>('return JSON.stringify(Application("Music").running());').catch(
			() => false,
		);
		if (up) {
			return;
		}
		await new Promise((r) => setTimeout(r, 200));
	}
}
