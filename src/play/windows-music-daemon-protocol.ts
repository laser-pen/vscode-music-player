import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { NowPlaying } from '../core/model';
import type { SharedQueueState } from './backend';

export type DaemonOp =
	| 'getSnapshot'
	| 'setQueue'
	| 'jump'
	| 'next'
	| 'previous'
	| 'setShuffle'
	| 'setRepeat'
	| 'play'
	| 'pause'
	| 'toggle'
	| 'seek'
	| 'volume'
	| 'hide'
	| 'syncClientQueue'
	| 'updateTrackMetadata'
	| 'shutdown';

export interface DaemonAuthMessage {
	auth: string;
}

export interface DaemonRequest {
	id: number;
	op: DaemonOp;
	[key: string]: unknown;
}

export type DaemonReply =
	| { id: number; ok: true; value: unknown }
	| { id: number; ok: false; error: string };

export interface DaemonHelloPayload {
	queue: SharedQueueState;
	state: NowPlaying | undefined;
	stateCode?: number;
}

export interface DaemonStateEventValue {
	state: NowPlaying | undefined;
	stateCode?: number;
}

export type DaemonEvent =
	| { event: 'hello'; value: DaemonHelloPayload }
	| { event: 'state'; value: DaemonStateEventValue }
	| { event: 'queue'; value: SharedQueueState };

export interface DaemonDiscoveryRecord {
	pid: number;
	host: string;
	port: number;
	token: string;
	version: string;
	platform: string;
	startedAt: number;
}

export function daemonDiscoveryPath(sharedCacheDir: string): string {
	return path.join(sharedCacheDir, `windows-daemon-${process.platform}.json`);
}

export function daemonLockPath(sharedCacheDir: string): string {
	return path.join(sharedCacheDir, `windows-daemon-${process.platform}.lock`);
}

/**
 * Hashes the daemon runtime sources (daemon JS + bridge PS1). A changed hash
 * tells every VS Code window that an older shared daemon must be replaced.
 */
export function computeDaemonVersion(files: string[]): string {
	const hash = crypto.createHash('sha256');
	for (const file of files) {
		try {
			hash.update(fs.readFileSync(file));
		} catch {
			// Missing files simply contribute no bytes; callers still get a stable hash.
		}
	}
	return hash.digest('hex').slice(0, 12);
}

export function isPidAlive(pid: number | undefined): boolean {
	if (typeof pid !== 'number' || !Number.isFinite(pid) || pid <= 0) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		if (code === 'ESRCH') {
			return false;
		}
		// EPERM means the process exists but belongs to another user/session.
		return code === 'EPERM';
	}
}
