import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const SYSTEM_USERS = new Set(['All Users', 'Default', 'Default User', 'Public', 'defaultuser0']);

export function isWsl(): boolean {
	return process.platform === 'linux' && os.release().toLowerCase().includes('microsoft');
}

/**
 * Resolves a single shared data root per host OS:
 * - Windows native & WSL Remote VS Code: `%LOCALAPPDATA%\music-player`
 * - macOS: `~/Library/Application Support/music-player`
 * - Other Linux: falls back to `fallbackDir` (VS Code globalStorageUri)
 *
 * That way library snapshots, lyrics, track lists, covers, session metadata and
 * the active queue are shared seamlessly across all VS Code windows.
 */
export function resolveSharedRoot(fallbackDir: string): string {
	if (process.platform === 'win32') {
		const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
		return path.join(local, 'music-player');
	}

	if (process.platform === 'darwin') {
		return path.join(os.homedir(), 'Library', 'Application Support', 'music-player');
	}

	if (isWsl()) {
		const usersDir = '/mnt/c/Users';
		try {
			if (fs.existsSync(usersDir)) {
				const entries = fs
					.readdirSync(usersDir, { withFileTypes: true })
					.filter((e) => e.isDirectory() && !SYSTEM_USERS.has(e.name))
					.map((e) => e.name);

				// Prefer the Windows profile that already holds our browser profile or cache.
				for (const name of entries) {
					const candidate = path.join(usersDir, name, 'AppData', 'Local', 'music-player');
					if (fs.existsSync(candidate)) {
						return candidate;
					}
				}
				// Next prefer a matching Linux username.
				const linuxUser = os.userInfo().username;
				const matched = entries.find((n) => n.toLowerCase() === linuxUser.toLowerCase());
				if (matched) {
					return path.join(usersDir, matched, 'AppData', 'Local', 'music-player');
				}
				// Otherwise pick the first real Windows user with an AppData/Local folder.
				for (const name of entries) {
					const local = path.join(usersDir, name, 'AppData', 'Local');
					if (fs.existsSync(local)) {
						return path.join(local, 'music-player');
					}
				}
			}
		} catch {
			// Fall back to extension globalStorageUri if /mnt/c is unavailable.
		}
	}

	return fallbackDir;
}

export function resolveSharedCacheDir(fallbackDir: string): string {
	return path.join(resolveSharedRoot(fallbackDir), 'cache');
}

export function readJsonFile<T>(filePath: string): T | undefined {
	try {
		const raw = fs.readFileSync(filePath, 'utf8');
		return JSON.parse(raw) as T;
	} catch {
		return undefined;
	}
}

export async function writeJsonFileAtomic(filePath: string, value: unknown): Promise<void> {
	try {
		await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
		const temp = `${filePath}.${process.pid}.tmp`;
		await fs.promises.writeFile(temp, JSON.stringify(value), 'utf8');
		await fs.promises.rename(temp, filePath);
	} catch {
		// Best effort: disk/permission issues must not break playback.
	}
}

export function writeJsonFileSync(filePath: string, value: unknown): void {
	try {
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		const temp = `${filePath}.${process.pid}.tmp`;
		fs.writeFileSync(temp, JSON.stringify(value), 'utf8');
		fs.renameSync(temp, filePath);
	} catch {
		// Best effort.
	}
}
