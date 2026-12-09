import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { parseCreditsValue } from '@/lib/elevenlabs/client';
import { elevenLabsErrorResponse, loadElevenLabsClient } from '../helpers';

/**
 * GET /api/elevenlabs/me — connection check: plan, credits,
 * limits and engines for the saved key.
 *
 * No key configured → `{ configured: false }` (never a 500). With
 * a key → the cached `/v1/me` (60 s TTL in the client). `credits`
 * is the raw value as returned — a number or the string
 * "unlimited", never recomputed; `creditsLeft` mirrors the
 * numeric balance (`/v1/me` reports no separate credits_left, so
 * it is null when the plan is unlimited or the value is unknown).
 * The key is never returned.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const ctx = await loadElevenLabsClient(supabase, accountId);
    if (!ctx) {
      return NextResponse.json({ configured: false });
    }

    let me;
    try {
      me = await ctx.client.getMe();
    } catch (err) {
      return elevenLabsErrorResponse(err);
    }
    const parsed = parseCreditsValue(me.credits);
    return NextResponse.json({
      configured: true,
      plan: me.plan ?? null,
      credits: me.credits ?? null,
      creditsLeft: parsed.kind === 'numeric' ? parsed.value : null,
      charsPerGeneration: me.charsPerGeneration ?? null,
      concurrentJobs: me.concurrentJobs ?? null,
      rateLimitPerMin: me.rateLimitPerMin ?? null,
      pollLimitPerMin: me.pollLimitPerMin ?? null,
      historyKept: me.historyKept ?? null,
      engines: (me.engines ?? []).map((e) => ({
        engine: e.engine,
        name: e.name ?? null,
        unlocked: e.unlocked,
      })),
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
