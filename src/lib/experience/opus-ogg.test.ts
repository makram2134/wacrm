import { describe, it, expect } from 'vitest'
import OpusScript from 'opusscript'
import {
  pcm16ToOggOpus,
  oggCrc32,
  OGG_OPUS_FRAME_SAMPLES,
} from './opus-ogg'

interface OggPage {
  headerType: number
  granule: bigint
  sequence: number
  packets: Buffer[]
}

/** Minimal Ogg page walker: splits a muxed stream into its pages. */
function parseOggPages(buf: Buffer): OggPage[] {
  const pages: OggPage[] = []
  let offset = 0
  while (offset < buf.length) {
    expect(buf.subarray(offset, offset + 4).toString('ascii')).toBe('OggS')
    const headerType = buf[offset + 5]
    const granule = buf.readBigInt64LE(offset + 6)
    const sequence = buf.readUInt32LE(offset + 18)
    const segmentCount = buf[offset + 26]
    const segments = [...buf.subarray(offset + 27, offset + 27 + segmentCount)]
    // Stored CRC must match a recomputation with the CRC field zeroed.
    const storedCrc = buf.readUInt32LE(offset + 22)
    const pageForCrc = Buffer.from(
      buf.subarray(offset, offset + 27 + segmentCount),
    )
    pageForCrc.writeUInt32LE(0, 22)
    const bodyLength = segments.reduce((a, b) => a + b, 0)
    const bodyStart = offset + 27 + segmentCount
    const body = buf.subarray(bodyStart, bodyStart + bodyLength)
    const crcInput = Buffer.concat([pageForCrc, body])
    expect(oggCrc32(crcInput)).toBe(storedCrc)
    // Reassemble packets from the lacing values.
    const packets: Buffer[] = []
    let packetStart = 0
    let packetLength = 0
    for (const seg of segments) {
      packetLength += seg
      if (seg < 255) {
        packets.push(Buffer.from(body.subarray(packetStart, packetStart + packetLength)))
        packetStart += packetLength
        packetLength = 0
      }
    }
    pages.push({ headerType, granule, sequence, packets })
    offset = bodyStart + bodyLength
  }
  return pages
}

/** 1 second of 24 kHz mono sine-ish PCM (deterministic, non-silent). */
function makePcm(samples: number): Buffer {
  const pcm = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i++) {
    pcm.writeInt16LE(Math.round(12000 * Math.sin((i * 2 * Math.PI * 440) / 24000)), i * 2)
  }
  return pcm
}

describe('pcm16ToOggOpus', () => {
  it('produces OpusHead + OpusTags header pages and valid data pages', () => {
    const ogg = pcm16ToOggOpus(makePcm(4800)) // 10 frames
    expect(ogg.subarray(0, 4).toString('ascii')).toBe('OggS')
    const pages = parseOggPages(ogg)
    expect(pages[0].headerType).toBe(2) // BOS
    expect(pages[0].packets[0].subarray(0, 8).toString('ascii')).toBe('OpusHead')
    expect(pages[0].packets[0].readUInt32LE(12)).toBe(24000)
    expect(pages[1].packets[0].subarray(0, 8).toString('ascii')).toBe('OpusTags')
    const dataPages = pages.slice(2)
    const dataPackets = dataPages.flatMap((p) => p.packets)
    expect(dataPackets).toHaveLength(10)
    // Granule clock is 48 kHz: 10 frames x 960 = 9600.
    expect(pages[pages.length - 1].granule).toBe(BigInt(9600))
    expect(pages[pages.length - 1].headerType).toBe(4) // EOS
    expect(pages.map((p) => p.sequence)).toEqual(
      pages.map((_, i) => i),
    )
  })

  it('round-trips through the Opus decoder with the right sample count', () => {
    const ogg = pcm16ToOggOpus(makePcm(4800))
    const pages = parseOggPages(ogg)
    const dataPackets = pages.slice(2).flatMap((p) => p.packets)
    const decoder = new OpusScript(24000, 1, OpusScript.Application.AUDIO, {
      wasm: false,
    })
    try {
      let decodedSamples = 0
      for (const packet of dataPackets) {
        decodedSamples += decoder.decode(packet).length / 2
      }
      expect(decodedSamples).toBe(4800)
    } finally {
      decoder.delete()
    }
  })

  it('zero-pads a trailing partial frame', () => {
    const ogg = pcm16ToOggOpus(makePcm(500)) // 480 + 20 -> 2 frames
    const pages = parseOggPages(ogg)
    const dataPackets = pages.slice(2).flatMap((p) => p.packets)
    expect(dataPackets).toHaveLength(2)
    expect(pages[pages.length - 1].granule).toBe(BigInt(1920))
  })

  it('throws on empty audio', () => {
    expect(() => pcm16ToOggOpus(Buffer.alloc(0))).toThrow('pcm audio is empty')
  })

  it('throws on odd byte length (not 16-bit)', () => {
    expect(() => pcm16ToOggOpus(Buffer.alloc(3))).toThrow('16-bit')
  })

  it('throws on an unsupported sample rate', () => {
    expect(() => pcm16ToOggOpus(makePcm(480), 44100)).toThrow(
      'unsupported Opus sample rate',
    )
  })

  it('uses 20 ms frames at 24 kHz', () => {
    expect(OGG_OPUS_FRAME_SAMPLES).toBe(480)
  })
})
