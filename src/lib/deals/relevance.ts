// ============================================================
// AI-powered smart deal distribution — relevance engine
// (Feature 8, deterministic layer).
//
// This is the auditable core the AI pass refines (see
// ai-relevance.ts): every candidate customer gets a score +
// human-readable reasons, and every exclusion gets a reason.
// The deterministic layer runs FIRST and is the fallback when
// the AI provider is unavailable — a deal is never distributed
// on an AI-only guess.
//
// Signals (weights):
//   +50  bought this / a similar service before (orders)
//   +40  asked about this service in chat (keyword + intent)
//   +30  carries a matching customer label/tag (optional —
//        Worker C's taxonomy; read defensively, never required)
//   +15  repeat buyer of any service
//   +10  engaged recently (inbound message in the last 30 days)
//
// Exclusions (never sent, with a recorded reason):
//   - blocked contact / opted out of bulk messages / no phone
//   - explicit disinterest in chat ("stop", "not interested",
//     "unsubscribe", "don't message me", ...)
//   - no signal at all: never bought, never asked, never engaged
//     with anything related — irrelevant customers must NOT
//     receive the offer.
//
// A customer is `included` when score >= INCLUDE_THRESHOLD and
// at least one of {purchased similar, asked about it, label
// match} fired. Everything else is listed as excluded so the
// reviewer can see exactly why someone was left out.
// ============================================================

export const INCLUDE_THRESHOLD = 30;

export const DISINTEREST_PHRASES = [
  'stop',
  'do not message',
  'dont message',
  "don't message",
  'not interested',
  'unsubscribe',
  'remove me',
  'stop messaging',
  'no more messages',
  'leave me alone',
];

export interface DealOrderSignal {
  serviceName: string | null;
  serviceCategory: string | null;
  status: string | null;
}

export interface DealMessageSignal {
  text: string | null;
  senderType: string | null;
}

export interface DealCandidate {
  contactId: string;
  name: string | null;
  phone: string | null;
  isBlocked?: boolean | null;
  optedOut?: boolean | null;
  /** Tag/label names on the contact (optional filter only). */
  tags?: string[];
  orders?: DealOrderSignal[];
  /** Recent customer messages (newest first is fine, any order). */
  messages?: DealMessageSignal[];
  /** ISO timestamp of the last inbound message, if any. */
  lastInboundAt?: string | null;
}

export interface DealInput {
  title: string;
  description: string;
  /** Store service this deal is for (must match store-prices.ts). */
  serviceName: string;
  serviceCategory: string;
  /** Extra keywords the user typed (e.g. "followers", "1k"). */
  keywords?: string[];
}

export interface DealRelevance {
  contactId: string;
  name: string | null;
  phone: string | null;
  score: number;
  included: boolean;
  reasons: string[];
  exclusionReason: string | null;
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Keywords describing the deal: service name/category + title + extras. */
export function dealKeywords(deal: DealInput): string[] {
  const out = new Set<string>();
  for (const src of [deal.serviceName, deal.serviceCategory, deal.title, ...(deal.keywords ?? [])]) {
    for (const word of normalize(src ?? '').split(' ')) {
      if (word.length >= 3) out.add(word);
    }
  }
  // "tiktok 1000 followers" → keep the service token together too.
  const service = normalize(deal.serviceName);
  if (service) out.add(service);
  return [...out];
}

function textMentionsService(text: string, keywords: string[]): boolean {
  const hay = normalize(text);
  if (!hay) return false;
  // A full service phrase match wins; otherwise any two distinct
  // keywords (or one long distinctive keyword) counts.
  for (const kw of keywords) {
    if (kw.includes(' ') && hay.includes(kw)) return true;
  }
  const single = keywords.filter((k) => !k.includes(' '));
  const hits = single.filter((k) => k.length >= 4 && hay.includes(k));
  return hits.length >= 2 || (hits.length === 1 && hits[0].length >= 6);
}

function orderMatchesDeal(order: DealOrderSignal, deal: DealInput, keywords: string[]): boolean {
  const name = normalize(order.serviceName ?? '');
  const cat = normalize(order.serviceCategory ?? '');
  if (cat && cat === normalize(deal.serviceCategory)) return true;
  if (name && textMentionsService(order.serviceName ?? '', keywords)) return true;
  return false;
}

export function scoreCustomerForDeal(candidate: DealCandidate, deal: DealInput): DealRelevance {
  const base: DealRelevance = {
    contactId: candidate.contactId,
    name: candidate.name,
    phone: candidate.phone,
    score: 0,
    included: false,
    reasons: [],
    exclusionReason: null,
  };
  const keywords = dealKeywords(deal);

  // --- hard exclusions (checked first, always win) ---
  if (candidate.isBlocked) {
    return { ...base, exclusionReason: 'Contact is blocked.' };
  }
  if (candidate.optedOut) {
    return { ...base, exclusionReason: 'Contact opted out of bulk messages.' };
  }
  if (!(candidate.phone ?? '').trim().startsWith('+')) {
    return { ...base, exclusionReason: 'No valid international phone number.' };
  }
  const customerTexts = (candidate.messages ?? [])
    .filter((m) => m.senderType === 'customer')
    .map((m) => m.text ?? '');
  const joined = customerTexts.join(' ');
  const disinterest = DISINTEREST_PHRASES.find((p) => normalize(joined).includes(normalize(p)));
  if (disinterest) {
    return { ...base, exclusionReason: `Customer asked not to be messaged ("${disinterest}").` };
  }

  // --- positive signals ---
  let strongSignal = false;
  const orders = candidate.orders ?? [];
  const similarPurchase = orders.find((o) => orderMatchesDeal(o, deal, keywords));
  if (similarPurchase) {
    base.score += 50;
    strongSignal = true;
    base.reasons.push(
      `Purchased similar service before (${similarPurchase.serviceName ?? similarPurchase.serviceCategory ?? 'order'}).`,
    );
  } else if (orders.length > 0) {
    base.score += 15;
    base.reasons.push(`Repeat buyer (${orders.length} past order${orders.length > 1 ? 's' : ''}).`);
  }

  if (customerTexts.some((t) => textMentionsService(t, keywords))) {
    base.score += 40;
    strongSignal = true;
    base.reasons.push('Asked about this service in chat before.');
  }

  const tagHit = (candidate.tags ?? []).find((tag) =>
    keywords.some((kw) => normalize(tag).includes(kw) || kw.includes(normalize(tag))),
  );
  if (tagHit) {
    base.score += 30;
    strongSignal = true;
    base.reasons.push(`Labelled "${tagHit}".`);
  }

  if (candidate.lastInboundAt) {
    const days = (Date.now() - new Date(candidate.lastInboundAt).getTime()) / 86_400_000;
    if (Number.isFinite(days) && days <= 30) {
      base.score += 10;
      base.reasons.push('Engaged recently (last 30 days).');
    }
  }

  if (!strongSignal && base.score < INCLUDE_THRESHOLD) {
    return {
      ...base,
      score: 0,
      reasons: [],
      exclusionReason:
        'No signal: never bought, asked about, or engaged with anything related to this deal.',
    };
  }
  base.included = base.score >= INCLUDE_THRESHOLD && strongSignal;
  if (!base.included) {
    base.exclusionReason = `Score ${base.score} is below the relevance threshold (${INCLUDE_THRESHOLD}).`;
  }
  return base;
}

/** Rank a whole candidate set: included first (score desc), then excluded. */
export function rankDealCandidates(
  candidates: DealCandidate[],
  deal: DealInput,
): DealRelevance[] {
  return candidates
    .map((c) => scoreCustomerForDeal(c, deal))
    .sort((a, b) => {
      if (a.included !== b.included) return a.included ? -1 : 1;
      return b.score - a.score;
    });
}
