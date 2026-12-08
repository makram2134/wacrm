/**
 * PCM (16-bit little-endian mono) -> Ogg Opus encoder, pure JS.
 *
 * WhatsApp voice notes must be OGG/Opus (`voice: true` on the media
 * send), but Gemini TTS returns raw 24 kHz PCM. There is no ffmpeg
 * in the Vercel serverless runtime, so the conversion happens here:
 * `opusscript` (a pure-JS Emscripten build of libopus — used with
 * `{ wasm: false }` so no .wasm asset has to load in the bundled
 * server function) encodes 20 ms frames, and this file muxes the
 * packets into Ogg pages (RFC 7845).
 *
 * The muxer is deliberately small and structural: OpusHead + OpusTags
 * header pages, then data pages of up to 48 packets. Granule
 * positions are in 48 kHz samples (the Ogg Opus clock), so each
 * 20 ms frame at 24 kHz advances the granule by 960.
 */
import OpusScript from 'opusscript'

/** Gemini TTS returns 24 kHz 16-bit mono PCM. */
export const OGG_OPUS_SAMPLE_RATE = 24000
/** 20 ms frames at 24 kHz. */
export const OGG_OPUS_FRAME_SAMPLES = 480
/** Max Opus packets per Ogg data page (each packet is one segment). */
const PACKETS_PER_PAGE = 48
/** libopus look-ahead, in 48 kHz samples (OpusHead pre-skip clock). */
const OPUS_PRE_SKIP_48K = 312

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n << 24
    for (let k = 0; k < 8; k++) {
      c = c & 0x80000000 ? ((c << 1) ^ 0x04c11db7) >>> 0 : (c << 1) >>> 0
    }
    table[n] = c >>> 0
  }
  return table
})()

/** Ogg page CRC-32 (polynomial 0x04c11db7, init 0, no final XOR). */
export function oggCrc32(page: Buffer): number {
  let crc = 0
  for (const byte of page) {
    crc = (((crc << 8) >>> 0) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]) >>> 0
  }
  return crc >>> 0
}

function buildOggPage(opts: {
  headerType: number
  granule: bigint
  serial: number
  sequence: number
  packets: Buffer[]
}): Buffer {
  const { headerType, granule, serial, sequence, packets } = opts
  // Lacing: a packet of length L becomes floor(L/255) segments of 255
  // plus one final segment of L%255 (0 when L is a multiple of 255).
  const segments: number[] = []
  for (const packet of packets) {
    let remaining = packet.length
    while (remaining >= 255) {
      segments.push(255)
      remaining -= 255
    }
    segments.push(remaining)
  }
  const header = Buffer.alloc(27 + segments.length)
  header.write('OggS', 0, 'ascii')
  header[4] = 0 // stream structure version
  header[5] = headerType // 2 = BOS, 0 = normal, 4 = EOS
  header.writeBigInt64LE(granule, 6)
  header.writeUInt32LE(serial, 14)
  header.writeUInt32LE(sequence, 18)
  // CRC field (bytes 22-25) stays zero while the CRC is computed.
  header[26] = segments.length
  Buffer.from(segments).copy(header, 27)
  const page = Buffer.concat([header, ...packets])
  page.writeUInt32LE(oggCrc32(page), 22)
  return page
}

/** 19-byte OpusHead identification header (RFC 7845 §5.1). */
function opusHead(inputSampleRate: number): Buffer {
  const head = Buffer.alloc(19)
  head.write('OpusHead', 0, 'ascii')
  head[8] = 1 // version
  head[9] = 1 // mono
  head.writeUInt16LE(OPUS_PRE_SKIP_48K, 10)
  head.writeUInt32LE(inputSampleRate, 12)
  head.writeInt16LE(0, 16) // output gain
  head[18] = 0 // channel mapping family 0 (mono/stereo)
  return head
}

/** OpusTags comment header (RFC 7845 §5.2): vendor string, no comments. */
function opusTags(vendor: string): Buffer {
  const vendorBytes = Buffer.from(vendor, 'utf8')
  const tags = Buffer.alloc(8 + 4 + vendorBytes.length + 4)
  tags.write('OpusTags', 0, 'ascii')
  tags.writeUInt32LE(vendorBytes.length, 8)
  vendorBytes.copy(tags, 12)
  tags.writeUInt32LE(0, 12 + vendorBytes.length) // zero user comments
  return tags
}

/**
 * Encode raw 16-bit LE mono PCM to a complete Ogg Opus file.
 * Throws on empty audio, odd byte length, or an unsupported sample
 * rate. A trailing partial frame is zero-padded to a full 20 ms.
 */
export function pcm16ToOggOpus(
  pcm: Buffer,
  sampleRate: number = OGG_OPUS_SAMPLE_RATE,
): Buffer {
  if (!Buffer.isBuffer(pcm) || pcm.length === 0) {
    throw new Error('pcm audio is empty')
  }
  if (pcm.length % 2 !== 0) {
    throw new Error('pcm audio must be 16-bit (even byte length)')
  }
  if (
    !(
      OpusScript.VALID_SAMPLING_RATES as readonly number[]
    ).includes(sampleRate)
  ) {
    throw new Error(`unsupported Opus sample rate: ${sampleRate}`)
  }
  const frameSamples = Math.round(sampleRate * 0.02)
  const totalFrames = Math.ceil(pcm.length / 2 / frameSamples)
  const granulePerFrame = BigInt(Math.round(frameSamples * (48000 / sampleRate)))

  // asm.js build: no .wasm asset to load, so it works in the bundled
  // server function as well as in plain Node. Output is identical to
  // the WASM build (verified against live Gemini audio).
  const encoder = new OpusScript(
    sampleRate as 8000 | 12000 | 16000 | 24000 | 48000,
    1,
    OpusScript.Application.AUDIO,
    { wasm: false },
  )
  try {
    const packets: Buffer[] = []
    for (let i = 0; i < totalFrames; i++) {
      const frame = Buffer.alloc(frameSamples * 2)
      pcm.copy(
        frame,
        0,
        i * frameSamples * 2,
        Math.min(pcm.length, (i + 1) * frameSamples * 2),
      )
      packets.push(Buffer.from(encoder.encode(frame, frameSamples)))
    }

    const serial = Math.floor(Math.random() * 0x100000000) >>> 0
    const pages: Buffer[] = []
    pages.push(
      buildOggPage({
        headerType: 2, // BOS
        granule: BigInt(0),
        serial,
        sequence: 0,
        packets: [opusHead(sampleRate)],
      }),
    )
    pages.push(
      buildOggPage({
        headerType: 0,
        granule: BigInt(0),
        serial,
        sequence: 1,
        packets: [opusTags('wacrm-tts')],
      }),
    )
    let sequence = 2
    for (let i = 0; i < packets.length; i += PACKETS_PER_PAGE) {
      const chunk = packets.slice(i, i + PACKETS_PER_PAGE)
      const isLast = i + chunk.length >= packets.length
      pages.push(
        buildOggPage({
          headerType: isLast ? 4 : 0, // EOS on the final page
          granule: BigInt(i + chunk.length) * granulePerFrame,
          serial,
          sequence: sequence++,
          packets: chunk,
        }),
      )
    }
    return Buffer.concat(pages)
  } finally {
    encoder.delete()
  }
}
