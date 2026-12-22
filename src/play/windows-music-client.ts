import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isWsl } from '../shared-paths';

const SYSTEM_USERS = new Set(['All Users', 'Default', 'Default User', 'Public', 'defaultuser0']);

function hasAppleMusicClient(localAppData: string): boolean {
	try {
		// Installed MSIX apps expose an execution alias here (2-byte reparse point).
		if (fs.existsSync(path.join(localAppData, 'Microsoft', 'WindowsApps', 'AppleMusic.exe'))) {
			return true;
		}
		const packages = path.join(localAppData, 'Packages');
		if (!fs.existsSync(packages)) {
			return false;
		}
		return fs.readdirSync(packages).some((name) => name.startsWith('AppleInc.AppleMusicWin_'));
	} catch {
		return false;
	}
}

function windowsLocalAppDataCandidates(): string[] {
	if (process.platform === 'win32') {
		return [process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')];
	}
	if (!isWsl()) {
		return [];
	}
	const out: string[] = [];
	try {
		const usersDir = '/mnt/c/Users';
		if (!fs.existsSync(usersDir)) {
			return out;
		}
		const entries = fs
			.readdirSync(usersDir, { withFileTypes: true })
			.filter((e) => e.isDirectory() && !SYSTEM_USERS.has(e.name))
			.map((e) => e.name);
		for (const name of entries) {
			out.push(path.join(usersDir, name, 'AppData', 'Local'));
		}
	} catch {
		// /mnt/c unavailable
	}
	return out;
}

/**
 * Synchronous detection of the installed Apple Music Windows client. Works from
 * both a Windows extension host and a WSL Remote extension host.
 */
export function isWindowsMusicAppInstalled(): boolean {
	return windowsLocalAppDataCandidates().some((local) => hasAppleMusicClient(local));
}
