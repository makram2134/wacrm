import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  AUDIT_POOL_SIZE,
  DEFAULT_AUDIT_SAMPLE_SIZE,
  listAuditScores,
  listRecentAiReplies,
  pickAuditSample,
  recordAuditScore,
  summarizeAuditScores,
  validateAuditScoreInput,
} from '@/lib/team/quality-audit';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * GET /api/team/audit — quality audit, read-only sampling.
 *   ?view=sample (default) → { sample, pool_size, seed }.
 *     Draws `sample` (1–50, default 10) recent AI replies with a
 *     seeded shuffle; `seed` defaults to today (UTC) so the sample
 *     is stable within a day and fresh the next. Replies the caller
 *     already scored are excluded from fresh samples.
 *   ?view=scores → { scores, summary } — recorded scores plus the
 *     count / average / distribution roll-up. Optional
 *     ?conversation_id=<id> and ?reviewer=me filters.
 *
 * POST /api/team/audit — score one AI reply (agent+).
 * Body: { message_id, conversation_id, score (1–5), notes? }.
 * The message must be an AI reply in one of this account's
 * conversations. Scores live only in `quality_audits`; the message
 * itself is never edited.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const params = new URL(request.url).searchParams;
    const view = params.get('view') ?? 'sample';

    if (view === 'scores') {
      const conversationId =
        params.get('conversation_id') ?? undefined;
      const scores = await listAuditScores(supabase, accountId, {
        conversationId,
        reviewerUserId:
          params.get('reviewer') === 'me' ? userId : undefined,
      });
      return NextResponse.json({
        scores,
        summary: summarizeAuditScores(scores),
      });
    }

    if (view !== 'sample') {
      return NextResponse.json(
        { error: 'view must be sample or scores' },
        { status: 400 }
      );
    }

    const requested = Number(params.get('sample') ?? '');
    const sampleSize =
      Number.isInteger(requested) && requested > 0
        ? Math.min(requested, 50)
        : DEFAULT_AUDIT_SAMPLE_SIZE;
    const seed =
      params.get('seed') ?? new Date().toISOString().slice(0, 10);

    const pool = await listRecentAiReplies(supabase, accountId, AUDIT_POOL_SIZE);
    const alreadyScored = new Set(
      (
        await listAuditScores(supabase, accountId, {
          reviewerUserId: userId,
        })
      ).map((audit) => audit.message_id)
    );
    const fresh = pool.filter(
      (candidate) => !alreadyScored.has(candidate.message_id)
    );
    const sample = pickAuditSample(fresh, sampleSize, seed);
    return NextResponse.json({
      sample,
      pool_size: fresh.length,
      seed,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    const validated = validateAuditScoreInput(body);
    if (!validated.ok) {
      return NextResponse.json(
        { error: validated.errors.join('; ') },
        { status: 400 }
      );
    }

    let audit;
    try {
      audit = await recordAuditScore(
        supabase,
        accountId,
        userId,
        validated.audit
      );
    } catch (error) {
      if (error instanceof Error && error.message === 'not an AI reply') {
        return NextResponse.json(
          { error: 'message is not an AI reply in this account' },
          { status: 400 }
        );
      }
      throw error;
    }
    return NextResponse.json({ audit }, { status: 201 });
  } catch (error) {
    if (isMissingTableError(error)) {
      return NextResponse.json(
        { error: 'quality audit is not available yet' },
        { status: 500 }
      );
    }
    return toErrorResponse(error);
  }
}
