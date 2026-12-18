import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/**
 * A bounded key/value map persisted as one JSON file.
 *
 * Debounced saves run asynchronously so cache writes never block the extension
 * host event loop; `flush()` remains synchronous for `deactivate()` and tests.
 */
export class JsonCache<T> {
	private readonly file: string;
	private readonly entries = new Map<string, T>();
	private saveTimer: NodeJS.Timeout | undefined;
	private loaded = false;
	private writing = false;
	private dirty = false;

	constructor(
		directory: string,
		private readonly name: string,
		private readonly limit: number,
	) {
		this.file = path.join(directory, `${name}.json`);
	}

	/** Reads the file once. A corrupt or truncated file is discarded, not fatal. */
	load(): void {
		if (this.loaded) {
			return;
		}
		this.loaded = true;
		try {
			const raw = fs.readFileSync(this.file, 'utf8');
			const parsed = JSON.parse(raw) as Record<string, T>;
			for (const [key, value] of Object.entries(parsed)) {
				this.entries.set(key, value);
			}
		} catch {
			// first run, or a file from a killed process
		}
	}

	get(key: string): T | undefined {
		this.load();
		return this.entries.get(key);
	}

	has(key: string): boolean {
		this.load();
		return this.entries.has(key);
	}

	set(key: string, value: T): void {
		this.load();
		this.entries.delete(key);
		this.entries.set(key, value);
		while (this.entries.size > this.limit) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) {
				break;
			}
			this.entries.delete(oldest);
		}
		this.scheduleSave();
	}

	delete(key: string): void {
		this.load();
		if (this.entries.delete(key)) {
			this.scheduleSave();
		}
	}

	clear(): void {
		this.load();
		this.entries.clear();
		this.scheduleSave();
	}

	get size(): number {
		this.load();
		return this.entries.size;
	}

	private scheduleSave(): void {
		this.dirty = true;
		if (this.saveTimer) {
			clearTimeout(this.saveTimer);
		}
		this.saveTimer = setTimeout(() => {
			this.saveTimer = undefined;
			void this.flushAsync();
		}, 400);
		if (typeof this.saveTimer.unref === 'function') {
			this.saveTimer.unref();
		}
	}

	private snapshotJson(): string {
		const plain: Record<string, T> = {};
		for (const [key, value] of this.entries) {
			plain[key] = value;
		}
		return JSON.stringify(plain);
	}

	private async flushAsync(): Promise<void> {
		if (!this.loaded || !this.dirty) {
			return;
		}
		if (this.writing) {
			return;
		}
		this.writing = true;
		this.dirty = false;
		try {
			await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
			const temp = `${this.file}.${process.pid}.tmp`;
			await fs.promises.writeFile(temp, this.snapshotJson(), 'utf8');
			await fs.promises.rename(temp, this.file);
		} catch {
			// Best effort: never break playback.
		} finally {
			this.writing = false;
			if (this.dirty) {
				void this.flushAsync();
			}
		}
	}

	/** Synchronous flush for deactivate() and tests. */
	flush(): void {
		if (this.saveTimer) {
			clearTimeout(this.saveTimer);
			this.saveTimer = undefined;
		}
		if (!this.loaded) {
			return;
		}
		this.dirty = false;
		try {
			fs.mkdirSync(path.dirname(this.file), { recursive: true });
			const temp = `${this.file}.${process.pid}.tmp`;
			fs.writeFileSync(temp, this.snapshotJson(), 'utf8');
			fs.renameSync(temp, this.file);
		} catch {
			// A full disk or a locked file must not break playback.
		}
	}

	fileSize(): number {
		try {
			return fs.statSync(this.file).size;
		} catch {
			return 0;
		}
	}

	get filePath(): string {
		return this.file;
	}
}

export interface CoverStore {
	get(key: string): string | undefined;
	set(key: string, dataUri: string): void;
	clear(): void;
	flush(): void;
	readonly size: number;
	fileSize(): number;
}

/**
 * Stores cover artwork as individual binary files under `<directory>/<name>/`
 * instead of rewriting a single multi-megabyte base64 JSON file on every track
 * change. Keeps a hot in-memory map for instant tooltip hits and prunes oldest
 * files asynchronously when over `limit`.
 */
export class BinaryCoverCache implements CoverStore {
	private readonly dir: string;
	private readonly memory = new Map<string, string>();
	private readonly index = new Map<string, { file: string; mime: string }>();
	private readonly indexFile: string;
	private loaded = false;
	private saveTimer: NodeJS.Timeout | undefined;

	constructor(
		directory: string,
		name: string,
		private readonly limit: number,
	) {
		this.dir = path.join(directory, name);
		this.indexFile = path.join(this.dir, 'index.json');
	}

	private load(): void {
		if (this.loaded) {
			return;
		}
		this.loaded = true;
		try {
			const raw = fs.readFileSync(this.indexFile, 'utf8');
			const parsed = JSON.parse(raw) as Record<string, { file: string; mime: string }>;
			for (const [k, v] of Object.entries(parsed)) {
				if (v && typeof v.file === 'string' && typeof v.mime === 'string') {
					this.index.set(k, v);
				}
			}
		} catch {
			// Fresh cache.
		}
	}

	get(key: string): string | undefined {
		this.load();
		const hot = this.memory.get(key);
		if (hot) {
			return hot;
		}
		const meta = this.index.get(key);
		if (!meta) {
			return undefined;
		}
		try {
			const buf = fs.readFileSync(path.join(this.dir, meta.file));
			const uri = `data:${meta.mime};base64,${buf.toString('base64')}`;
			this.memory.set(key, uri);
			return uri;
		} catch {
			this.index.delete(key);
			this.scheduleIndexSave();
			return undefined;
		}
	}

	set(key: string, dataUri: string): void {
		this.load();
		this.memory.set(key, dataUri);
		const match = /^data:([^;]+);base64,(.+)$/.exec(dataUri);
		if (!match) {
			return;
		}
		const mime = match[1];
		const buf = Buffer.from(match[2], 'base64');
		const hash = crypto.createHash('sha1').update(key).digest('hex').slice(0, 16);
		const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg';
		const file = `${hash}.${ext}`;

		this.index.delete(key);
		this.index.set(key, { file, mime });

		const evicted: string[] = [];
		while (this.index.size > this.limit) {
			const oldestKey = this.index.keys().next().value;
			if (oldestKey === undefined) {
				break;
			}
			const oldest = this.index.get(oldestKey);
			this.index.delete(oldestKey);
			this.memory.delete(oldestKey);
			if (oldest) {
				evicted.push(oldest.file);
			}
		}

		void this.writeEntryAsync(file, buf, evicted);
		this.scheduleIndexSave();
	}

	private async writeEntryAsync(file: string, buf: Buffer, evicted: string[]): Promise<void> {
		try {
			await fs.promises.mkdir(this.dir, { recursive: true });
			await fs.promises.writeFile(path.join(this.dir, file), buf);
			for (const old of evicted) {
				await fs.promises.unlink(path.join(this.dir, old)).catch(() => undefined);
			}
		} catch {
			// Best effort.
		}
	}

	private scheduleIndexSave(): void {
		if (this.saveTimer) {
			clearTimeout(this.saveTimer);
		}
		this.saveTimer = setTimeout(() => {
			this.saveTimer = undefined;
			void this.saveIndexAsync();
		}, 400);
		if (typeof this.saveTimer.unref === 'function') {
			this.saveTimer.unref();
		}
	}

	private indexJson(): string {
		const plain: Record<string, { file: string; mime: string }> = {};
		for (const [k, v] of this.index) {
			plain[k] = v;
		}
		return JSON.stringify(plain);
	}

	private async saveIndexAsync(): Promise<void> {
		try {
			await fs.promises.mkdir(this.dir, { recursive: true });
			const temp = `${this.indexFile}.${process.pid}.tmp`;
			await fs.promises.writeFile(temp, this.indexJson(), 'utf8');
			await fs.promises.rename(temp, this.indexFile);
		} catch {
			// Best effort.
		}
	}

	clear(): void {
		this.load();
		this.memory.clear();
		this.index.clear();
		try {
			fs.rmSync(this.dir, { recursive: true, force: true });
		} catch {
			// Best effort.
		}
	}

	flush(): void {
		if (this.saveTimer) {
			clearTimeout(this.saveTimer);
			this.saveTimer = undefined;
		}
		if (!this.loaded) {
			return;
		}
		try {
			fs.mkdirSync(this.dir, { recursive: true });
			const temp = `${this.indexFile}.${process.pid}.tmp`;
			fs.writeFileSync(temp, this.indexJson(), 'utf8');
			fs.renameSync(temp, this.indexFile);
		} catch {
			// Best effort.
		}
	}

	get size(): number {
		this.load();
		return this.index.size;
	}

	fileSize(): number {
		this.load();
		let total = 0;
		try {
			for (const entry of fs.readdirSync(this.dir)) {
				try {
					total += fs.statSync(path.join(this.dir, entry)).size;
				} catch {
					// ignore
				}
			}
		} catch {
			return 0;
		}
		return total;
	}
}
