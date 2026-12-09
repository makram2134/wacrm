// ============================================================
// AI interactive replies — let the model send a WhatsApp
// interactive message (reply buttons / list) INSTEAD of plain text
// when a quick tap answer would help close the deal fast.
//
// The model appends ONE fenced block to its reply:
//
//   ```interactive
//   {"intent": "service_choice", "body": "Kaunsi service chahiye?",
//    "buttons": [{"id": "ai_service_tiktok", "title": "TikTok"}]}
//   ```
//
// `parseInteractiveReply` strips the block from the reply text and
// returns the validated payload (or null). An invalid block is
// stripped too, so the customer never sees raw JSON — the reply
// falls back to plain text.
//
// AI auto-replies are TEXT ONLY (user decision 2026-12-09): an
// interactive message is structured TEXT, never a voice note, so
// this path is compatible with that decision. No voice is involved
// anywhere here.
//
// Rules enforced here (not trusted to the model):
//   - allowlisted intents + stable `ai_` button/row ids only;
//   - Meta limits via `validateInteractivePayload` (body ≤1024,
//     button title ≤20, ≤3 buttons, footer ≤60, list rows ≤10);
//   - at most ONE interactive per reply — a second block is
//     stripped as invalid;
//   - the interactive body must not introduce a price — prices come
//     only from the verified price list the dispatcher grounds the
//     model with. A body carrying a price-like "Rs 950" is rejected.
//   - interactive sends only inside Meta's 24h customer-service
//     window (`isWithin24hWindow` on the latest inbound); outside
//     it the dispatcher falls back to text. No template is ever
//     sent by this path.
// ============================================================

import {
  validateInteractivePayload,
  type InteractiveMessagePayload,
} from '@/lib/whatsapp/interactive'
import { isWithin24hWindow } from '@/lib/payments/receipts'

/** Every AI interactive button/row id starts with this prefix. */
export const AI_INTERACTIVE_ID_PREFIX = 'ai_'

export type AiInteractiveIntent =
  | 'service_choice'
  | 'order_confirm'
  | 'payment_done'
  | 'quantity_options'
  | 'services_list'

export const AI_INTERACTIVE_INTENTS: readonly AiInteractiveIntent[] = [
  'service_choice',
  'order_confirm',
  'payment_done',
  'quantity_options',
  'services_list',
]

/**
 * The ONLY button/row ids the AI may ever emit, per intent. Any id
 * outside this allowlist makes the whole block invalid (stripped,
 * text fallback). `service_choice` is capped at Meta's 3 buttons,
 * so the 4th service (Facebook) lives in `services_list`.
 */
export const AI_INTERACTIVE_ALLOWED_IDS: Record<
  AiInteractiveIntent,
  readonly string[]
> = {
  service_choice: [
    'ai_service_tiktok',
    'ai_service_instagram',
    'ai_service_youtube',
  ],
  order_confirm: ['ai_order_confirm_yes', 'ai_order_confirm_no'],
  payment_done: ['ai_payment_done_yes', 'ai_payment_done_no'],
  quantity_options: ['ai_quantity_1k', 'ai_quantity_5k', 'ai_quantity_10k'],
  services_list: [
    'ai_service_tiktok',
    'ai_service_instagram',
    'ai_service_youtube',
    'ai_service_facebook',
  ],
}

/** Which payload kind each intent maps to. */
const INTENT_KIND: Record<AiInteractiveIntent, 'buttons' | 'list'> = {
  service_choice: 'buttons',
  order_confirm: 'buttons',
  payment_done: 'buttons',
  quantity_options: 'buttons',
  services_list: 'list',
}

const INTERACTIVE_FENCE_RE = /```interactive\s*([\s\S]*?)```/g

/**
 * True when the text carries a price-like fragment ("Rs 950",
 * "950 Rs", "PKR 500", "₨1000"). The interactive body must never
 * introduce a price — the model uses only the verified price list.
 * Bare quantities ("1k", "10k") are NOT prices and pass.
 */
export function interactiveTextHasPrice(text: string): boolean {
  return /(rs\.?|pkr|₨)\s*\d|\d+\s*(rs\.?|pkr|₨)/i.test(text)
}

export interface ParsedInteractiveReply {
  /** Reply text with every ```interactive block removed. */
  text: string
  /** Validated payload, or null when there was no (valid) block. */
  interactive: InteractiveMessagePayload | null
  /** The intent of the parsed block, when one was present. */
  intent: AiInteractiveIntent | null
}

function isIntent(value: unknown): value is AiInteractiveIntent {
  return (
    typeof value === 'string' &&
    (AI_INTERACTIVE_INTENTS as readonly string[]).includes(value)
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validate ONE parsed block object into a payload. Returns null for
 * anything malformed, off-allowlist, over-limit, or price-carrying.
 */
function buildPayload(raw: unknown): {
  payload: InteractiveMessagePayload
  intent: AiInteractiveIntent
} | null {
  if (!isRecord(raw)) return null
  if (!isIntent(raw.intent)) return null
  const intent = raw.intent
  if (INTENT_KIND[intent] !== raw.kind && raw.kind !== undefined) return null
  if (typeof raw.body !== 'string' || raw.body.trim() === '') return null
  if (raw.body.length > 1024) return null
  if (interactiveTextHasPrice(raw.body)) return null

  const allowed = AI_INTERACTIVE_ALLOWED_IDS[intent]
  const header =
    typeof raw.header === 'string' && raw.header.trim() !== ''
      ? raw.header
      : undefined
  const footer =
    typeof raw.footer === 'string' && raw.footer.trim() !== ''
      ? raw.footer
      : undefined
  // A header/footer carrying a price is rejected the same way as
  // the body — the model must not smuggle a price in around it.
  if (header && interactiveTextHasPrice(header)) return null
  if (footer && interactiveTextHasPrice(footer)) return null

  if (INTENT_KIND[intent] === 'buttons') {
    if (!Array.isArray(raw.buttons)) return null
    const seen = new Set<string>()
    const buttons: { id: string; title: string }[] = []
    for (const b of raw.buttons) {
      if (!isRecord(b)) return null
      if (typeof b.id !== 'string' || !allowed.includes(b.id)) return null
      if (seen.has(b.id)) return null
      seen.add(b.id)
      if (typeof b.title !== 'string' || b.title.trim() === '') return null
      if (interactiveTextHasPrice(b.title)) return null
      buttons.push({ id: b.id, title: b.title })
    }
    const payload: InteractiveMessagePayload = {
      kind: 'buttons',
      body: raw.body,
      ...(header ? { header } : {}),
      ...(footer ? { footer } : {}),
      buttons,
    }
    if (!validateInteractivePayload(payload).ok) return null
    return { payload, intent }
  }

  // List intent: needs a button label + sections of rows.
  if (typeof raw.button_label !== 'string' || raw.button_label.trim() === '') {
    return null
  }
  if (!Array.isArray(raw.sections) || raw.sections.length < 1) return null
  const seen = new Set<string>()
  const sections: {
    title?: string
    rows: { id: string; title: string; description?: string }[]
  }[] = []
  for (const s of raw.sections) {
    if (!isRecord(s) || !Array.isArray(s.rows)) return null
    const rows: { id: string; title: string; description?: string }[] = []
    for (const r of s.rows) {
      if (!isRecord(r)) return null
      if (typeof r.id !== 'string' || !allowed.includes(r.id)) return null
      if (seen.has(r.id)) return null
      seen.add(r.id)
      if (typeof r.title !== 'string' || r.title.trim() === '') return null
      if (interactiveTextHasPrice(r.title)) return null
      const row: { id: string; title: string; description?: string } = {
        id: r.id,
        title: r.title,
      }
      if (typeof r.description === 'string' && r.description.trim() !== '') {
        if (interactiveTextHasPrice(r.description)) return null
        row.description = r.description
      }
      rows.push(row)
    }
    sections.push({
      ...(typeof s.title === 'string' && s.title.trim() !== ''
        ? { title: s.title }
        : {}),
      rows,
    })
  }
  const payload: InteractiveMessagePayload = {
    kind: 'list',
    body: raw.body,
    ...(header ? { header } : {}),
    ...(footer ? { footer } : {}),
    button_label: raw.button_label,
    sections,
  }
  if (!validateInteractivePayload(payload).ok) return null
  return { payload, intent }
}

/**
 * Parse the model's reply: strip every ```interactive block from
 * the text and validate (at most) the FIRST block into a payload.
 *
 * A second block is stripped as invalid — one interactive per reply,
 * always. An invalid first block (bad JSON, unknown intent, an id
 * outside the allowlist, duplicate ids, over-limit title/body,
 * price in the body) yields `interactive: null` and the block is
 * still stripped, so the customer sees plain text, never raw JSON.
 *
 * When the reply was ONLY a block and that block is invalid, the
 * stripped text is empty — fall back to the block's body as plain
 * text when it is a clean string (no price, ≤1024 chars), so the
 * customer still gets the message. When even the body is unusable
 * the text stays empty and the caller must not send raw JSON.
 */
export function parseInteractiveReply(replyText: string): ParsedInteractiveReply {
  const blocks: string[] = []
  const text = replyText
    .replace(INTERACTIVE_FENCE_RE, (_match, body: string) => {
      blocks.push(body)
      return ''
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  if (blocks.length === 0) {
    return { text, interactive: null, intent: null }
  }

  let parsedJson: unknown = null
  let jsonOk = false
  try {
    parsedJson = JSON.parse(blocks[0])
    jsonOk = true
  } catch {
    jsonOk = false
  }
  const intent: AiInteractiveIntent | null =
    jsonOk && isRecord(parsedJson) && isIntent(parsedJson.intent)
      ? parsedJson.intent
      : null

  const built = jsonOk ? buildPayload(parsedJson) : null
  if (built) {
    return { text, interactive: built.payload, intent: built.intent }
  }

  // Invalid block: never surface it. If the reply had no other text,
  // salvage the block's body as plain text when it is clean.
  if (text === '' && jsonOk && isRecord(parsedJson)) {
    const body = parsedJson.body
    if (
      typeof body === 'string' &&
      body.trim() !== '' &&
      body.length <= 1024 &&
      !interactiveTextHasPrice(body)
    ) {
      return { text: body.trim(), interactive: null, intent }
    }
  }
  return { text, interactive: null, intent }
}

/**
 * True when an interactive may go out for this reply: the
 * customer's latest inbound is inside Meta's 24h window. A missing
 * timestamp means the inbound just landed (this dispatch was
 * triggered by it), so it counts as inside — fail-open, never a
 * lost reply for a missing column.
 */
export function canSendInteractive(
  latestInboundAt: Date | string | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!latestInboundAt) return true
  const at =
    latestInboundAt instanceof Date
      ? latestInboundAt
      : new Date(latestInboundAt)
  if (Number.isNaN(at.getTime())) return true
  return isWithin24hWindow(at, now)
}

/**
 * System-prompt instruction for the AI interactive format. Appended
 * next to WEBSITE_LINK_INSTRUCTION in the dispatcher. Teaches the
 * model the fenced-block format, the allowlisted intents/ids, when
 * to use it (only when a tap would genuinely help grab the deal
 * fast — never on every reply), and that prices come only from the
 * price list.
 *
 * Button titles are what the customer sees (Hinglish/English as
 * the customer writes). Titles ≤20 chars, body ≤1024 chars, at
 * most 3 buttons — a list is for more than 3 options.
 */
export const AI_INTERACTIVE_INSTRUCTION =
  'When a quick tap answer would genuinely help close the deal fast — the customer is choosing a service, confirming an order, or confirming a payment — you may send reply buttons (or a list for more than 3 options) INSTEAD of plain text, by appending ONE fenced block AFTER your full reply text:\n' +
  '```interactive\n' +
  '{"intent": "service_choice", "body": "Kaunsi service chahiye?", "buttons": [{"id": "ai_service_tiktok", "title": "TikTok"}, {"id": "ai_service_instagram", "title": "Instagram"}, {"id": "ai_service_youtube", "title": "YouTube"}]}\n' +
  '```\n' +
  'Rules, all strict: only ONE block per reply, and only these intents and button/row ids — service_choice (ai_service_tiktok, ai_service_instagram, ai_service_youtube), services_list for more than 3 options (the same three plus ai_service_facebook, as a list with "button_label" and "sections" of "rows"), order_confirm (ai_order_confirm_yes "Yes", ai_order_confirm_no "No"), payment_done (ai_payment_done_yes "Paid", ai_payment_done_no "Not yet"), quantity_options (ai_quantity_1k "1k", ai_quantity_5k "5k", ai_quantity_10k "10k"). ' +
  'Never invent another id. Button titles are at most 20 characters, the body at most 1024 characters, at most 3 buttons — anything else is dropped and the reply goes out as plain text. ' +
  'The body must repeat the key question from your reply text, so nothing is lost if the buttons do not send. ' +
  'NEVER put a price in the body, a button title, or a list row — prices come ONLY from the price list you were given; a price anywhere in the block drops the whole block. ' +
  'Use this only when it genuinely helps grab the deal fast — service choice, order confirmation, payment confirmation — never on every reply, never for long explanations, and never instead of answering the question.'
