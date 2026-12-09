/**
 * MP3 -> 16-bit mono PCM decoding for ElevenLabs TTS audio.
 *
 * ElevenLabs returns MP3, but WhatsApp voice notes MUST be Ogg/Opus
 * (`voice: true`) — sending the MP3 would be an audio file, not a
 * voice note. The existing `pcm16ToOggOpus` (opus-ogg.ts) does the
 * PCM -> Ogg/Opus step in pure JS, so this module only bridges the
 * MP3 -> PCM gap.
 *
 * Decoder: `mpg123-decoder` 1.0.3 — a WASM build of libmpg123 whose
 * binary is embedded in its JS bundle (no separate `.wasm` asset to
 * fetch, no network, no ffmpeg, no server binary). Verified
 * 2026-12-09 against real ffmpeg-encoded MP3 fixtures in
 * `__fixtures__/` (44100 / 22050 / 24000 Hz, mono, 0.5 s sine).
 *
 * Sample-rate handling: `pcm16ToOggOpus` only accepts Opus-native
 * rates (8000 / 12000 / 16000 / 24000 / 48000). MP3s commonly arrive
 * at 44100 / 32000 / 22050 / 11025 Hz, which Opus rejects — those
 * are linear-interpolation resampled here to 24000 Hz (voice is
 * unaffected at that rate and the payload halves vs 48000). Rates
 * that are already Opus-native pass through untouched, with no
 * resampling loss. The decoder always yields stereo channel data
 * (mono input is duplicated), so channels are mixed down to mono
 * by averaging.
 */
import { MPEGDecoder } from 'mpg123-decoder';

/** Opus-native sample rates accepted by `pcm16ToOggOpus`. */
export const OPUS_NATIVE_SAMPLE_RATES: readonly number[] = [
  8000, 12000, 16000, 24000, 48000,
];

/** Resample target for MP3 rates Opus cannot encode (e.g. 44100). */
export const MP3_DECODE_TARGET_SAMPLE_RATE = 24000;

export interface DecodedMp3 {
  /** 16-bit little-endian mono PCM, at `sampleRate`. */
  pcm: Buffer;
  /** Opus-native sample rate (native passthrough, or 24000 resampled). */
  sampleRate: number;
  /** Always 1 — the decoder's channels are mixed down to mono. */
  channels: 1;
}

/** Mix Float32 channel data down to mono and convert to 16-bit PCM. */
export function floatChannelsToPcm16Mono(channelData: Float32Array[]): Buffer {
  if (channelData.length === 0) return Buffer.alloc(0);
  const samples = channelData[0].length;
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    let sum = 0;
    for (const channel of channelData) {
      sum += channel[i] ?? 0;
    }
    const mono = sum / channelData.length;
    const clamped = Math.max(-1, Math.min(1, mono));
    pcm.writeInt16LE(Math.round(clamped * 32767), i * 2);
  }
  return pcm;
}

/**
 * Linear-interpolation resampler for 16-bit mono PCM. Adequate for
 * voice; no filtering, so it is only used for the MP3 -> 24000 Hz
 * step, never as a general audio pipeline.
 */
export function resamplePcm16Mono(
  pcm: Buffer,
  fromRate: number,
  toRate: number
): Buffer {
  if (fromRate === toRate) return pcm;
  if (pcm.length === 0 || pcm.length % 2 !== 0) {
    throw new Error('pcm audio must be non-empty 16-bit (even byte length)');
  }
  if (fromRate <= 0 || toRate <= 0) {
    throw new Error('sample rates must be positive');
  }
  const inSamples = pcm.length / 2;
  const outSamples = Math.max(1, Math.round((inSamples * toRate) / fromRate));
  const out = Buffer.alloc(outSamples * 2);
  const ratio = fromRate / toRate;
  for (let i = 0; i < outSamples; i++) {
    const pos = i * ratio;
    const index = Math.floor(pos);
    const frac = pos - index;
    const s0 = pcm.readInt16LE(Math.min(index, inSamples - 1) * 2);
    const s1 = pcm.readInt16LE(Math.min(index + 1, inSamples - 1) * 2);
    out.writeInt16LE(Math.round(s0 + (s1 - s0) * frac), i * 2);
  }
  return out;
}

/**
 * Decode a whole MP3 buffer to 16-bit mono PCM at an Opus-native
 * sample rate. Throws on empty input, on undecodable data, or when
 * the MP3 yields no samples. Never returns fake or silent audio —
 * an empty decode is an error, not a zero buffer.
 */
export async function decodeMp3ToPcm16(mp3: Buffer): Promise<DecodedMp3> {
  if (!Buffer.isBuffer(mp3) || mp3.length === 0) {
    throw new Error('mp3 audio is empty');
  }
  const decoder = new MPEGDecoder();
  try {
    await decoder.ready;
    const decoded = decoder.decode(new Uint8Array(mp3));
    if (decoded.samplesDecoded === 0 || decoded.channelData.length === 0) {
      const firstError = decoded.errors?.[0]?.message;
      throw new Error(
        `mp3 decode produced no audio${firstError ? `: ${firstError}` : ''}`
      );
    }
    const sampleRate = decoded.sampleRate;
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
      throw new Error('mp3 decode returned an invalid sample rate');
    }
    let pcm = floatChannelsToPcm16Mono(decoded.channelData);
    if (pcm.length === 0) {
      throw new Error('mp3 decode produced no audio');
    }
    let outRate = sampleRate;
    if (!(OPUS_NATIVE_SAMPLE_RATES as readonly number[]).includes(sampleRate)) {
      pcm = resamplePcm16Mono(pcm, sampleRate, MP3_DECODE_TARGET_SAMPLE_RATE);
      outRate = MP3_DECODE_TARGET_SAMPLE_RATE;
    }
    return { pcm, sampleRate: outRate, channels: 1 };
  } finally {
    decoder.free();
  }
}
