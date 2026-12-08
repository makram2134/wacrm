import { describe, it, expect } from 'vitest';

import {
  applyAiDecisions,
  buildDealAiPrompt,
  parseDealAiReply,
} from './ai-relevance';
import type { DealInput } from './relevance';
import type { DealRelevance } from './relevance';

const DEAL: DealInput = {
  title: 'TikTok Followers Special',
  description: '1K TikTok followers at a special price.',
  serviceName: 'TikTok 1000 Followers',
  serviceCategory: 'TikTok',
};

function relevance(overrides: Partial<DealRelevance> = {}): DealRelevance {
  return {
    contactId: 'c1',
    name: 'Ayesha',
    phone: '+14155550101',
    score: 50,
    included: true,
    reasons: ['Purchased similar service before.'],
    exclusionReason: null,
    ...overrides,
  };
}

describe('buildDealAiPrompt', () => {
  it('includes the deal and each candidate with score and excerpt', () => {
    const prompt = buildDealAiPrompt(DEAL, [
      { contactId: 'c1', score: 50, reasons: ['Purchased similar service before.'], excerpt: 'tiktok followers chahiye' },
    ]);
    expect(prompt).toMatch(/TikTok Followers Special/);
    expect(prompt).toMatch(/c1 \| score 50/);
    expect(prompt).toMatch(/tiktok followers chahiye/);
  });

  it('never includes phone numbers', () => {
    const prompt = buildDealAiPrompt(DEAL, [
      { contactId: 'c1', score: 50, reasons: [], excerpt: 'hi' },
    ]);
    expect(prompt).not.toMatch(/\+14155550101/);
  });
});

describe('parseDealAiReply', () => {
  it('parses decisions JSON even wrapped in prose', () => {
    const parsed = parseDealAiReply(
      'Here is my ranking:\n{"decisions": [{"contactId": "c1", "keep": true, "score": 50, "reason": "genuine interest"}]}',
    );
    expect(parsed).toHaveLength(1);
    expect(parsed?.[0].contactId).toBe('c1');
  });

  it('returns null for unparseable replies', () => {
    expect(parseDealAiReply('not json at all')).toBeNull();
    expect(parseDealAiReply('')).toBeNull();
    expect(parseDealAiReply('{"nope": true}')).toBeNull();
  });
});

describe('applyAiDecisions', () => {
  it('removes a candidate the AI rejects, with an AI reason', () => {
    const out = applyAiDecisions([relevance()], [
      { contactId: 'c1', keep: false, reason: 'meant Instagram, not TikTok' },
    ]);
    expect(out[0].included).toBe(false);
    expect(out[0].exclusionReason).toMatch(/meant Instagram/);
  });

  it('never raises a score above the deterministic score', () => {
    const out = applyAiDecisions([relevance({ score: 40 })], [
      { contactId: 'c1', keep: true, score: 99, reason: 'very keen' },
    ]);
    expect(out[0].score).toBe(40);
    expect(out[0].included).toBe(true);
  });

  it('demotes below the threshold when the AI lowers the score', () => {
    const out = applyAiDecisions([relevance({ score: 40 })], [
      { contactId: 'c1', keep: true, score: 10, reason: 'weak match' },
    ]);
    expect(out[0].included).toBe(false);
    expect(out[0].score).toBe(10);
  });

  it('cannot resurrect a deterministically excluded customer', () => {
    const out = applyAiDecisions(
      [relevance({ included: false, score: 0, exclusionReason: 'No signal.' })],
      [{ contactId: 'c1', keep: true, score: 90, reason: 'looks great' }],
    );
    expect(out[0].included).toBe(false);
    expect(out[0].exclusionReason).toMatch(/No signal/);
  });

  it('keeps deterministic results for candidates with no AI verdict', () => {
    const out = applyAiDecisions([relevance()], []);
    expect(out[0]).toEqual(relevance());
  });
});
