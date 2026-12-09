import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  decodeMp3ToPcm16,
  floatChannelsToPcm16Mono,
  resamplePcm16Mono,
} from './mp3-decode';

function fixture(name: string): Buffer {
  return readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url));
}

function maxAbs(pcm: Buffer): number {
  let max = 0;
  for (let i = 0; i < pcm.length; i += 2) {
    max = Math.max(max, Math.abs(pcm.readInt16LE(i)));
  }
  return max;
}

describe('decodeMp3ToPcm16 (real ffmpeg fixtures, no network)', () => {
  it('decodes a 44100 Hz MP3 and resamples to 24000 Hz', async () => {
    const decoded = await decodeMp3ToPcm16(fixture('test-tone-44100.mp3'));
    expect(decoded.sampleRate).toBe(24000);
    expect(decoded.channels).toBe(1);
    // 0.5 s at 24000 Hz = 12000 samples = 24000 bytes.
    expect(decoded.pcm.length).toBe(24000);
    expect(maxAbs(decoded.pcm)).toBeGreaterThan(1000);
  });

  it('decodes a 22050 Hz MP3 and resamples to 24000 Hz', async () => {
    const decoded = await decodeMp3ToPcm16(fixture('test-tone-22050.mp3'));
    expect(decoded.sampleRate).toBe(24000);
    expect(decoded.pcm.length).toBe(24000);
    expect(maxAbs(decoded.pcm)).toBeGreaterThan(1000);
  });

  it('passes a 24000 Hz MP3 through with no resampling', async () => {
    const decoded = await decodeMp3ToPcm16(fixture('test-tone-24000.mp3'));
    expect(decoded.sampleRate).toBe(24000);
    expect(decoded.pcm.length).toBe(24000);
    expect(maxAbs(decoded.pcm)).toBeGreaterThan(1000);
  });

  it('throws on empty input and on undecodable garbage (never fake audio)', async () => {
    await expect(decodeMp3ToPcm16(Buffer.alloc(0))).rejects.toThrow(/empty/);
    await expect(
      decodeMp3ToPcm16(Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]))
    ).rejects.toThrow(/no audio/);
  });
});

describe('resamplePcm16Mono', () => {
  it('returns the same buffer when rates match', () => {
    const pcm = Buffer.from([0, 1, 0, 2]);
    expect(resamplePcm16Mono(pcm, 24000, 24000)).toBe(pcm);
  });

  it('halves the sample count going 48000 -> 24000', () => {
    const pcm = Buffer.alloc(48000 * 2);
    for (let i = 0; i < 48000; i++) pcm.writeInt16LE(i % 1000, i * 2);
    const out = resamplePcm16Mono(pcm, 48000, 24000);
    expect(out.length).toBe(24000 * 2);
    expect(out.readInt16LE(0)).toBe(0);
  });

  it('throws on empty or odd-length PCM', () => {
    expect(() => resamplePcm16Mono(Buffer.alloc(0), 44100, 24000)).toThrow();
    expect(() => resamplePcm16Mono(Buffer.alloc(3), 44100, 24000)).toThrow();
  });
});

describe('floatChannelsToPcm16Mono', () => {
  it('averages stereo channels and clamps to int16', () => {
    const left = new Float32Array([1, -1, 0.5]);
    const right = new Float32Array([0.5, -0.5, -0.5]);
    const pcm = floatChannelsToPcm16Mono([left, right]);
    expect(pcm.readInt16LE(0)).toBe(Math.round(0.75 * 32767));
    expect(pcm.readInt16LE(2)).toBe(Math.round(-0.75 * 32767));
    expect(pcm.readInt16LE(4)).toBe(0);
    expect(floatChannelsToPcm16Mono([]).length).toBe(0);
  });
});
