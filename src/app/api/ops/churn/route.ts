import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { loadAiConfig } from '@/lib/ai/config';
import {
  applyAiChurnScoring,
  clampChurnLimit,
  getChurnList,
  parseChurnMinRisk,
} from '@/lib/ops/churn';

/**
 * GET /api/ops/churn?risk=medium&limit=50 — customers
 * estimated likely to stop buying, highest score first.
 *
 * The risk is an ESTIMATE (heuristic from order recency /
 * frequency / trend), never a certainty. When the account has
 * an active AI config, the top candidates also get an AI second
 * opinion (`scoring: 'ai'`); otherwise — or when the AI call
 * fails — the heuristic runs alone (`scoring: 'heuristic'`,
 * with `ai_error` when an AI attempt failed).
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const params = new URL(request.url).searchParams;
    const minRisk = parseChurnMinRisk(params.get('risk'));
    const limit = clampChurnLimit(
      params.get('limit') === null ? undefined : Number(params.get('limit'))
    );

    const { at_risk, evaluated } = await getChurnList(supabase, accountId, {
      minRisk,
      limit,
    });

    let scoring: 'heuristic' | 'ai' = 'heuristic';
    let atRisk = at_risk;
    let aiError: string | undefined;

    let config = null;
    try {
      config = await loadAiConfig(supabase, accountId);
    } catch (err) {
      aiError =
        err instanceof Error ? err.message : 'AI config could not be loaded';
    }

    if (config) {
      const ai = await applyAiChurnScoring(config, atRisk);
      if (ai.ok) {
        scoring = 'ai';
        atRisk = ai.scored;
      } else {
        aiError = ai.error;
      }
    }

    return NextResponse.json({
      scoring,
      ...(aiError ? { ai_error: aiError } : {}),
      at_risk: atRisk,
      evaluated,
      generated_at: new Date().toISOString(),
      estimate_notice:
        'Churn risk is an estimate based on past orders, not a prediction. No action is taken automatically from it.',
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
