import * as fs from 'node:fs';

export interface WavNormalizeOptions {
	targetRmsDb?: number;
	maxGainDb?: number;
}

interface WavFormat {
	audioFormat: number;
	channels: number;
	sampleRate: number;
	bitsPerSample: number;
}

interface WavLayout {
	format: WavFormat;
	dataOffset: number;
	dataSize: number;
}

function clamp(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) {
		return min;
	}
	return Math.min(max, Math.max(min, value));
}

function parseWavLayout(buffer: Buffer): WavLayout | null {
	if (buffer.length < 12) {
		return null;
	}
	if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
		return null;
	}
	let format: WavFormat | undefined;
	let dataOffset = -1;
	let dataSize = 0;
	let offset = 12;
	while (offset + 8 <= buffer.length) {
		const id = buffer.toString('ascii', offset, offset + 4);
		const size = buffer.readUInt32LE(offset + 4);
		const bodyOffset = offset + 8;
		const available = buffer.length - bodyOffset;
		if (id === 'fmt ') {
			if (size >= 16 && available >= 16) {
				format = {
					audioFormat: buffer.readUInt16LE(bodyOffset),
					channels: buffer.readUInt16LE(bodyOffset + 2),
					sampleRate: buffer.readUInt32LE(bodyOffset + 4),
					bitsPerSample: buffer.readUInt16LE(bodyOffset + 14),
				};
			}
		} else if (id === 'data') {
			if (available <= 0) {
				return null;
			}
			dataOffset = bodyOffset;
			dataSize = Math.min(size, available);
			break;
		}
		if (size > available) {
			break;
		}
		offset = bodyOffset + size + (size % 2);
	}
	if (!format || dataOffset < 0 || dataSize <= 0) {
		return null;
	}
	return { format, dataOffset, dataSize };
}

function isSupportedFormat(format: WavFormat): boolean {
	if (format.channels <= 0 || format.sampleRate <= 0) {
		return false;
	}
	if (format.audioFormat === 1) {
		return format.bitsPerSample === 16 || format.bitsPerSample === 24;
	}
	if (format.audioFormat === 3) {
		return format.bitsPerSample === 32;
	}
	return false;
}

function readSample(buffer: Buffer, offset: number, format: WavFormat): number {
	if (format.audioFormat === 3) {
		return buffer.readFloatLE(offset);
	}
	if (format.bitsPerSample === 16) {
		return buffer.readInt16LE(offset) / 32768;
	}
	return buffer.readIntLE(offset, 3) / 8388608;
}

function writeSample(buffer: Buffer, offset: number, value: number, format: WavFormat): void {
	if (format.audioFormat === 3) {
		buffer.writeFloatLE(value, offset);
		return;
	}
	if (format.bitsPerSample === 16) {
		const sample = Math.max(-32768, Math.min(32767, Math.round(value * 32768)));
		buffer.writeInt16LE(sample, offset);
		return;
	}
	const sample = Math.max(-8388608, Math.min(8388607, Math.round(value * 8388608)));
	buffer.writeIntLE(sample, offset, 3);
}

function softLimit(y: number): number {
	const abs = Math.abs(y);
	const knee = 0.84;
	const headroom = 0.13; // 0.84 + 0.13 = 0.97 max
	if (abs <= knee) {
		return y;
	}
	const limited = knee + headroom * Math.tanh((abs - knee) / headroom);
	return y < 0 ? -limited : limited;
}

export function normalizeWavBuffer(
	buffer: Buffer,
	userVolume = 1.0,
	opts?: WavNormalizeOptions,
): Buffer {
	const layout = parseWavLayout(buffer);
	if (!layout || !isSupportedFormat(layout.format)) {
		return buffer;
	}
	const { format, dataOffset, dataSize } = layout;
	const bytesPerSample = format.bitsPerSample / 8;
	const frameSize = bytesPerSample * format.channels;
	const frameCount = Math.floor(dataSize / frameSize);
	if (frameCount <= 0) {
		return buffer;
	}
	const totalSamples = frameCount * format.channels;

	const frameSamples = Math.max(1, Math.round(format.sampleRate * 0.02)) * format.channels;
	const activeThreshold = 0.0056;
	let activeSumSq = 0;
	let activeCount = 0;
	let totalSumSq = 0;
	for (let start = 0; start < totalSamples; start += frameSamples) {
		const count = Math.min(frameSamples, totalSamples - start);
		let frameSumSq = 0;
		for (let i = 0; i < count; i += 1) {
			const value = readSample(buffer, dataOffset + (start + i) * bytesPerSample, format);
			frameSumSq += value * value;
		}
		totalSumSq += frameSumSq;
		const frameRms = Math.sqrt(frameSumSq / count);
		if (frameRms > activeThreshold) {
			activeSumSq += frameSumSq;
			activeCount += count;
		}
	}

	let activeRms = activeCount > 0 ? Math.sqrt(activeSumSq / activeCount) : 0;
	if (activeCount === 0) {
		activeRms = Math.sqrt(totalSumSq / totalSamples);
	}
	if (!(activeRms > 1e-6)) {
		return buffer;
	}

	const targetRmsDb = opts?.targetRmsDb ?? -13.5;
	const targetRms = Math.pow(10, targetRmsDb / 20);
	const vol = clamp(Number.isFinite(userVolume) ? userVolume : 1.0, 0.2, 1.8);
	const maxGainDb = opts?.maxGainDb ?? 16;
	const maxGain = Math.pow(10, maxGainDb / 20);
	const rawGain = (targetRms / activeRms) * vol;
	const gain = Math.min(maxGain, Math.max(0.1, rawGain));

	const out = Buffer.from(buffer);
	for (let i = 0; i < totalSamples; i += 1) {
		const sampleOffset = dataOffset + i * bytesPerSample;
		const x = readSample(buffer, sampleOffset, format);
		const y = softLimit(x * gain);
		writeSample(out, sampleOffset, y, format);
	}
	return out;
}

export async function normalizeWavFile(
	filePath: string,
	userVolume = 1.0,
	opts?: WavNormalizeOptions,
): Promise<boolean> {
	try {
		const original = await fs.promises.readFile(filePath);
		const normalized = normalizeWavBuffer(original, userVolume, opts);
		if (normalized !== original) {
			await fs.promises.writeFile(filePath, normalized);
		}
		return true;
	} catch {
		return false;
	}
}
