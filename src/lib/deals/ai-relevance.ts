// ============================================================
// AI refinement for smart deal distribution (Feature 8).
//
// The deterministic relevance engine (relevance.ts) always runs
// first and is the result when the AI is unavailable. This module
// optionally asks the account's ALREADY-CONFIGURED AI provider
// (via generateReply + loadAiConfig) to re-rank the shortlist
// using the customers' own words — e.g. spotting that someone
// who asked about "followers" really meant Instagram, not
// TikTok, which keyword matching alone cannot tell.
//
// Guardrails:
//   - This uses a NEW, deal-specific system prompt for this one
//     task. The account's reply system prompt / AI instructions
//     are never read, edited, or replaced here.
//   - The AI may only REMOVE or DEMOTE candidates and add a
//     reason — it can never ADD a customer the deterministic
//     engine excluded (blocked / opted-out / disinterested /
//     no-signal stay excluded), and it can never raise a score
//     above the deterministic score.
//   - Any provider failure, timeout, or unparseable reply falls
//     back to the deterministic ranking, flagged honestly
//     (`aiApplied: false`, `aiError`).
//   - Only anonymised signals go to the model: no phone numbers,
//     no full chat history — just the deal + each candidate's
//     score, reasons, and a short excerpt of their own words.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { generateReply } from '@/lib/ai/generate';
import { loadAiConfig } from '@/lib/ai/config';
import {
  INCLUDE_THRESHOLD,
  type DealInput,
  type DealRelevance,
} from './relevance';

export const DEAL_AI_SYSTEM_PROMPT = [
  'You rank customers for a WhatsApp marketing deal. Reply with JSON only, no other text.',
  'Input: a deal and a list of candidates, each with a relevance score (0-100), reasons, and a short excerpt of the customer\'s own words.',
  'Rules:',
  '1. Keep only customers who are genuinely interested in THIS deal\'s service. A customer asking about a different service is NOT relevant, even if keywords overlap.',
  '2. Remove anyone whose excerpt shows disinterest, a complaint, or that they already bought this exact deal.',
  '3. You may lower a score when the excerpt weakens the match, but never raise a score and never add a customer.',
  '4. Output: {"decisions": [{"contactId": "...", "keep": true|false, "score": <number>, "reason": "<short reason>"}]} — one entry per candidate, same contactIds.',
].join('\n');

export interface AiRefineInput {
  contactId: string;
  score: number;
  reasons: string[];
  /** Short excerpt of the customer's own words (already truncated). */
  excerpt: string;
}

export interface AiRefineResult {
  aiApplied: boolean;
  aiError: string | null;
  refined: DealRelevance[];
}

/** Build the one user message sent to the model for a deal. */
export function buildDealAiPrompt(deal: DealInput, candidates: AiRefineInput[]): string {
  const lines = candidates.map(
    (c) =>
      `- ${c.contactId} | score ${c.score} | reasons: ${c.reasons.join('; ') || 'none'} | customer said: "${c.excerpt}"`,
  );
  return [
    `Deal: "${deal.title}" — ${deal.description}`,
    `Service: ${deal.serviceName} (${deal.serviceCategory})`,
    'Candidates:',
    ...lines,
  ].join('\n');
}

interface AiDecision {
  contactId?: unknown;
  keep?: unknown;
  score?: unknown;
  reason?: unknown;
}

/** Parse the model's JSON reply. Returns null when unparseable. */
export function parseDealAiReply(text: string): AiDecision[] | null {
  if (!text) return null;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as { decisions?: unknown };
    if (!parsed || !Array.isArray(parsed.decisions)) return null;
    return parsed.decisions as AiDecision[];
  } catch {
    return null;
  }
}

/**
 * Apply AI decisions onto deterministic relevance. The AI can only
 * remove/demote; exclusions and caps are enforced here, not trusted
 * to the model output.
 */
export function applyAiDecisions(
  deterministic: DealRelevance[],
  decisions: AiDecision[],
): DealRelevance[] {
  const byId = new Map(decisions.map((d) => [String(d.contactId ?? ''), d]));
  return deterministic.map((r) => {
    const d = byId.get(r.contactId);
    if (!d) return r; // no AI verdict → keep deterministic result
    if (d.keep === false) {
      return {
        ...r,
        included: false,
        score: 0,
        exclusionReason:
          typeof d.reason === 'string' && d.reason.trim()
            ? `AI review: ${d.reason.trim()}`
            : 'AI review: not relevant for this deal.',
      };
    }
    const aiScore = typeof d.score === 'number' && Number.isFinite(d.score) ? d.score : r.score;
    // Never raise above the deterministic score.
    const capped = Math.max(0, Math.min(r.score, aiScore));
    const included = r.included && capped >= INCLUDE_THRESHOLD;
    return {
      ...r,
      score: capped,
      included,
      reasons:
        typeof d.reason === 'string' && d.reason.trim()
          ? [...r.reasons, `AI review: ${d.reason.trim()}`]
          : r.reasons,
      exclusionReason: included
        ? null
        : (r.exclusionReason ??
          `Score ${capped} is below the relevance threshold (${INCLUDE_THRESHOLD}).`),
    };
  });
}

/**
 * Run the AI refinement pass. Never throws — any failure returns
 * the deterministic ranking with aiApplied: false.
 */
export async function refineDealRelevanceWithAi(
  db: SupabaseClient,
  accountId: string,
  deal: DealInput,
  deterministic: DealRelevance[],
  excerpts: Map<string, string>,
): Promise<AiRefineResult> {
  const fallback: AiRefineResult = { aiApplied: false, aiError: null, refined: deterministic };
  const included = deterministic.filter((r) => r.included);
  if (included.length === 0) return fallback;
  try {
    const config = await loadAiConfig(db, accountId);
    if (!config) {
      return { ...fallback, aiError: 'AI is not configured for this account.' };
    }
    const prompt = buildDealAiPrompt(deal, included.map((r) => ({
      contactId: r.contactId,
      score: r.score,
      reasons: r.reasons,
      excerpt: (excerpts.get(r.contactId) ?? '').slice(0, 280),
    })));
    const result = await generateReply({
      config,
      systemPrompt: DEAL_AI_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: prompt }],
    });
    const decisions = parseDealAiReply(result.text ?? '');
    if (!decisions) {
      return { ...fallback, aiError: 'AI reply was not parseable as JSON.' };
    }
    return { aiApplied: true, aiError: null, refined: applyAiDecisions(deterministic, decisions) };
  } catch (err) {
    return {
      ...fallback,
      aiError: err instanceof Error ? err.message : 'AI refinement failed.',
    };
  }
}
