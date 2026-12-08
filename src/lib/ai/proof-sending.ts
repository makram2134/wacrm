/**
 * Automatic proof sending (AI automation batch, Feature 4).
 *
 * When a customer asks about a service AND asks for proof, the AI
 * auto-reply sends the relevant proof image/video instead of the
 * customer having to wait for a human. The proofs come from assets
 * the owner already has — never invented:
 *
 *   1. The `service_proofs` registry table (owner-registered proof
 *      media per service), when it exists.
 *   2. The existing automations/workflows: `send_media` steps, and
 *      the service-poster `header_image_url`s on the service
 *      automations (TikTok / Instagram / Facebook / YouTube /
 *      CapCut / Canva posters, uploaded to the `flow-media` bucket).
 *
 * What is NOT proof: there are no customer-result screenshots
 * (delivered-follower proofs, before/after results) anywhere in the
 * repo or the automations — the posters above are marketing posters
 * for the service. When no proof exists for a service, the AI says
 * so honestly and offers the website/services list instead of
 * sending a wrong proof.
 *
 * PAYMENT GUARD: a payment confirmation ("payment kar di hai",
 * "screenshot bhej di") is NOT a proof request — `isProofRequest`
 * excludes anything `PAYMENT_CONFIRMATION_RE` matches, so this
 * feature can never consume or reclassify a payment-confirmation
 * message. The FAQ payment guard and the voice-ordering payment
 * guard are untouched.
 */
import { PAYMENT_CONFIRMATION_RE } from '../marketing/inbound-menu';
import { matchServices } from '../marketing/catalog-search';
import { PRICING_PAGE_URL, type StorePriceEntry } from '../store-prices';
import { isMissingTableError } from '../sales/db';

/**
 * "proof dikhao" / "show me proof" / "screenshot bhejo" / "review
 * dikhao" — the customer wants evidence the service is real. The
 * word "screenshot" alone is NOT enough: "payment screenshot bhej
 * di" is a payment confirmation (excluded below), and a bare
 * "screenshot" with no proof verb is ambiguous.
 */
const PROOF_REQUEST_RE =
  /\b(proof|prove|reviews?|results?|screenshots?|screen\s*shots?)\b[\s\S]{0,40}\b(dikhao|dikhayen|dikha dein|bhejo|bhej dein|send|show|share|share kar|dekhna|chahiye)\b|\b(dikhao|dikhayen|show me|send me)\b[\s\S]{0,40}\b(proof|review|result|screenshot|screen\s*shot)\b/i;

/** The customer asks for proof — and the message is NOT a payment confirmation. */
export function isProofRequest(text: string): boolean {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return false;
  if (PAYMENT_CONFIRMATION_RE.test(trimmed)) return false;
  return PROOF_REQUEST_RE.test(trimmed);
}

/**
 * Which store service the message is about, using the same
 * confident-match rule as the inbound menu's catalog search
 * (≥2 shared tokens, ≥half the service name's tokens). Returns null
 * when the message names no service — a bare "proof dikhao" with no
 * service is not actionable.
 */
export function matchProofService(
  text: string,
  priceEntries: StorePriceEntry[],
): StorePriceEntry | null {
  if (!text.trim()) return null;
  const matches = matchServices(text, priceEntries);
  if (matches.length === 0) return null;
  return matches[0].entry;
}

export type ProofMediaKind = 'image' | 'video';

export interface ServiceProof {
  /** Public URL Meta fetches at send time. */
  mediaUrl: string;
  kind: ProofMediaKind;
  /** Where it came from: the owner registry, or an automation step. */
  source: 'registry' | 'automation';
  /** Human label for logs / the AI prompt (service or automation name). */
  label: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDb = any;

interface RegistryRow {
  service_name: string;
  media_url: string;
  media_kind: string;
  is_active: boolean;
}

interface AutomationRow {
  id: string;
  name: string;
  is_active: boolean;
}

interface AutomationStepRow {
  automation_id: string;
  step_type: string;
  step_config: Record<string, unknown>;
}

function kindFromUrl(url: string, fallback: ProofMediaKind): ProofMediaKind {
  if (/\.(mp4|mov|3gp|webm)(\?|$)/i.test(url)) return 'video';
  if (/\.(jpe?g|png|webp|gif)(\?|$)/i.test(url)) return 'image';
  return fallback;
}

/**
 * Find the proof media for a service. Registry first (the owner
 * explicitly registered it), then the existing automations' media.
 * Fail-open everywhere: a missing `service_proofs` table (migration
 * not applied yet) or a failed lookup means "no proof found", never
 * a thrown error on the webhook's hot path.
 */
export async function findServiceProof(
  db: AnyDb,
  accountId: string,
  service: StorePriceEntry,
): Promise<ServiceProof | null> {
  // --- 1. Owner registry --------------------------------------
  try {
    const { data, error } = await db
      .from('service_proofs')
      .select('service_name, media_url, media_kind, is_active')
      .eq('account_id', accountId)
      .eq('is_active', true);
    if (!error && data) {
      const rows = data as RegistryRow[];
      const byName = rows.find(
        (r) =>
          r.media_url?.trim() &&
          r.service_name.trim().toLowerCase() ===
            service.name.trim().toLowerCase(),
      );
      const byCategory = rows.find(
        (r) =>
          r.media_url?.trim() &&
          r.service_name.trim().toLowerCase() ===
            service.category.trim().toLowerCase(),
      );
      const row = byName ?? byCategory;
      if (row) {
        return {
          mediaUrl: row.media_url.trim(),
          kind:
            row.media_kind === 'video' ? 'video' : 'image',
          source: 'registry',
          label: row.service_name,
        };
      }
    } else if (error && !isMissingTableError(error)) {
      console.warn('[proof-sending] service_proofs lookup failed:', error);
    }
  } catch (err) {
    console.warn('[proof-sending] service_proofs lookup failed:', err);
  }

  // --- 2. Existing automations / workflows --------------------
  // The service posters live here: `send_media` steps, and the
  // `header_image_url` on the service automations' send_buttons /
  // send_list steps. Match on the automation NAME mentioning the
  // service's category or name (e.g. "List: TikTok", "TikTok
  // Keywords") — the step itself carries no service tag. Active
  // automations win over inactive ones.
  try {
    const { data: autos, error: autoErr } = await db
      .from('automations')
      .select('id, name, is_active')
      .eq('account_id', accountId);
    if (autoErr || !autos) return null;
    const candidates = (autos as AutomationRow[]).filter((a) => {
      const name = (a.name ?? '').toLowerCase();
      return (
        name.includes(service.category.toLowerCase()) ||
        name.includes(service.name.toLowerCase())
      );
    });
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => Number(b.is_active) - Number(a.is_active));

    const { data: steps, error: stepErr } = await db
      .from('automation_steps')
      .select('automation_id, step_type, step_config')
      .in(
        'automation_id',
        candidates.map((c) => c.id),
      )
      .order('position', { ascending: true });
    if (stepErr || !steps) return null;
    const stepsByAuto = new Map<string, AutomationStepRow[]>();
    for (const s of steps as AutomationStepRow[]) {
      const list = stepsByAuto.get(s.automation_id) ?? [];
      list.push(s);
      stepsByAuto.set(s.automation_id, list);
    }
    for (const auto of candidates) {
      for (const step of stepsByAuto.get(auto.id) ?? []) {
        const cfg = step.step_config ?? {};
        if (step.step_type === 'send_media') {
          const url =
            typeof cfg.media_url === 'string' ? cfg.media_url.trim() : '';
          if (!url) continue;
          return {
            mediaUrl: url,
            kind: kindFromUrl(
              url,
              cfg.media_type === 'video' ? 'video' : 'image',
            ),
            source: 'automation',
            label: auto.name,
          };
        }
        // Service posters ride on the button/list steps as a header
        // image — the same asset the customer already gets from the
        // menu automations.
        const header =
          typeof cfg.header_image_url === 'string'
            ? cfg.header_image_url.trim()
            : '';
        if (header) {
          return {
            mediaUrl: header,
            kind: kindFromUrl(header, 'image'),
            source: 'automation',
            label: auto.name,
          };
        }
      }
    }
  } catch (err) {
    console.warn('[proof-sending] automation proof scan failed:', err);
  }
  return null;
}

/**
 * Instruction appended to the auto-reply system prompt when the
 * customer asked for proof. Keeps the model's reply consistent
 * with what actually happens: the proof media is sent as its own
 * message just before the text reply, or — when there is no proof —
 * the model must say so honestly instead of describing a proof
 * that was never sent.
 */
export function proofInstructionForSystemPrompt(args: {
  service: StorePriceEntry;
  proof: ServiceProof | null;
}): string {
  const { service, proof } = args;
  if (proof) {
    return (
      `The customer asked for proof of "${service.name}". A proof ${proof.kind} for this service is being sent as a separate message just before this reply — ` +
      `mention it briefly (e.g. "proof upar bhej di hai, dekh lein") and do not describe results or numbers that are not in the image. ` +
      `Never invent delivery results.`
    );
  }
  return (
    `The customer asked for proof of "${service.name}", but no proof image or video is on file for this service. ` +
    `Say so honestly in one line, and offer the full services list instead: ${PRICING_PAGE_URL} — ` +
    `do not invent a proof, do not describe results you have not seen, and do not claim a proof was sent.`
  );
}

/** Caption sent with the proof media. Short, factual, no invented results. */
export function proofCaption(service: StorePriceEntry): string {
  return `${service.name} — proof 👆\nOrder karne ke liye service ka naam likhein.`;
}
