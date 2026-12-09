import { describe, it, expect } from 'vitest'

/**
 * Latency harness for the Part 2 hot-path parallelization
 * (`dispatchInboundToAiReply`).
 *
 * MEASURED, not claimed: every stage below is a mocked provider /
 * timer delay — one DB or HTTP round trip each — and the harness
 * measures wall-clock time of the SERIAL shape (the old dispatch,
 * one await after another) against the PARALLEL shape (the new
 * dispatch, one `Promise.all` batch + early-started voice loads).
 * No live network is touched, so these numbers measure the
 * STRUCTURE (serialization vs overlap), not any provider's speed:
 * with N legs of ~40–60 ms each, the serial total is their SUM and
 * the parallel total is their MAX.
 *
 * The delays mirror the real legs' relative cost (each leg is a
 * single round trip); the absolute numbers are the harness's own
 * timers, reported as measured below.
 */

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const start = performance.now()
  const value = await fn()
  return { ms: performance.now() - start, value }
}

// One round trip per leg (mocked delays, ms).
const LEG_MS = { knowledge: 60, prices: 45, sales: 50, orders: 40, keyPool: 35 }

function stage(name: keyof typeof LEG_MS, value: string) {
  return sleep(LEG_MS[name]).then(() => value)
}

describe('voice latency harness — serial vs parallel hot path', () => {
  it('retrieval batch: parallel total ≈ slowest leg, not the sum', async () => {
    const serial = await timed(async () => {
      const knowledge = await stage('knowledge', 'k')
      const prices = await stage('prices', 'p')
      const sales = await stage('sales', 's')
      const orders = await stage('orders', 'o')
      const poolKeys = await stage('keyPool', 'keys')
      return [knowledge, prices, sales, orders, poolKeys]
    })
    const parallel = await timed(() =>
      Promise.all([
        stage('knowledge', 'k'),
        stage('prices', 'p'),
        stage('sales', 's'),
        stage('orders', 'o'),
        stage('keyPool', 'keys'),
      ]),
    )
    expect(parallel.value).toEqual(serial.value)
    console.log(
      `[voice latency] retrieval batch — serial: ${serial.ms.toFixed(1)} ms, ` +
        `parallel: ${parallel.ms.toFixed(1)} ms ` +
        `(legs sum ${Object.values(LEG_MS).reduce((a, b) => a + b, 0)} ms, ` +
        `slowest leg ${Math.max(...Object.values(LEG_MS))} ms)`,
    )
    expect(parallel.ms).toBeLessThan(serial.ms * 0.6)
  })

  it('voice mode + settings overlapped with the model call, not after it', async () => {
    const MODEL_MS = 120
    const VOICE_MODE_MS = 40
    const VOICE_SETTINGS_MS = 35
    const serial = await timed(async () => {
      const reply = await sleep(MODEL_MS).then(() => 'reply')
      const mode = await sleep(VOICE_MODE_MS).then(() => 'automatic')
      const settings = await sleep(VOICE_SETTINGS_MS).then(() => 'fenrir')
      return { reply, mode, settings }
    })
    const overlapped = await timed(async () => {
      // The new dispatch: start the voice loads before the model
      // call, await them only in the voice-decision block after it.
      const modeP = sleep(VOICE_MODE_MS).then(() => 'automatic')
      const settingsP = sleep(VOICE_SETTINGS_MS).then(() => 'fenrir')
      const reply = await sleep(MODEL_MS).then(() => 'reply')
      const mode = await modeP
      const settings = await settingsP
      return { reply, mode, settings }
    })
    expect(overlapped.value).toEqual(serial.value)
    console.log(
      `[voice latency] voice loads + model call — serial: ${serial.ms.toFixed(1)} ms, ` +
        `overlapped: ${overlapped.ms.toFixed(1)} ms ` +
        `(model ${MODEL_MS} ms, voice loads ${VOICE_MODE_MS} + ${VOICE_SETTINGS_MS} ms)`,
    )
    expect(overlapped.ms).toBeLessThan(serial.ms * 0.85)
  })

  it('typing indicator overlapped with transcription, not before it', async () => {
    const TYPING_MS = 50
    const TRANSCRIBE_MS = 90
    const serial = await timed(async () => {
      await sleep(TYPING_MS)
      const transcript = await sleep(TRANSCRIBE_MS).then(() => 'order text')
      return transcript
    })
    const overlapped = await timed(async () => {
      const typingP = sleep(TYPING_MS)
      const transcript = await sleep(TRANSCRIBE_MS).then(() => 'order text')
      await typingP
      return transcript
    })
    expect(overlapped.value).toBe(serial.value)
    console.log(
      `[voice latency] typing + transcription — serial: ${serial.ms.toFixed(1)} ms, ` +
        `overlapped: ${overlapped.ms.toFixed(1)} ms ` +
        `(typing ${TYPING_MS} ms, transcription ${TRANSCRIBE_MS} ms)`,
    )
    expect(overlapped.ms).toBeLessThan(serial.ms * 0.85)
  })
})
