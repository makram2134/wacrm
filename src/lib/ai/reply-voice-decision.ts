/**
 * Short-vs-explanatory reply classification + explicit voice/text
 * preference detection for the AI voice-reply rule (2026-12-09,
 * user-settled — SUPERSEDES the earlier "text-first" design of
 * always-text + nudge; that design is NOT built here).
 *
 * The user's rule:
 *   - A SHORT reply (half a line / one line — greetings,
 *     confirmations, yes/no, a single price, a short
 *     acknowledgement) → send as TEXT.
 *   - An EXPLANATORY reply (something that needs explaining —
 *     multi-sentence explanations, service details, steps,
 *     how-it-works) → send as VOICE.
 * The reply's length/nature decides, not the customer's message
 * format. Applies in `automatic` mode only; the owner's explicit
 * per-chat mode (text_only / voice_only / male / female / random)
 * still wins — see `decideVoiceReply` in `./voice-mode`.
 *
 * Pure — no DB, no network — so the whole rule is unit-testable.
 */

export type ExplicitVoicePreference = 'voice' | 'text'

/**
 * Threshold, in speakable characters (see `speakableLength`):
 * a reply at or below this is SHORT (text); above it, or carrying
 * step/list markers, it is EXPLANATORY (voice).
 *
 * Chosen from REAL reply shapes in this codebase, not from a
 * round number:
 *   SHORT (all ≤ 119 speakable chars):
 *   - 'Hello!' (6) — the auto-reply test default greeting.
 *   - 'Ji, Rs 150 mein mil jayega' (25).
 *   - 'Ji, TikTok 1000 Likes Rs 150, link bhej dein' (44).
 *   - 'Ji, TikTok 1000 Likes Rs 150 mein mil jayenge. Apna TikTok
 *     link bhej dein?' (74) — a price quote + one short question;
 *     two short sentences, still one line of business.
 *   - The pinned-on handoff fallback (line ~82 of `auto-reply.ts`):
 *     'Ji, batayein aapko exactly kya chahiye? Apni requirement
 *     tafseel se batayein.' — 77 speakable chars. It carries no
 *     website link (2026-12-09: the link goes out only when it is
 *     relevant, never as a default sign-off). Its memory-aware
 *     variant (`buildMemoryAwareHandoffFallback`, 2026-12-10) names
 *     the stored service and can run longer — that only matters for
 *     the short/explanatory split, and the text-only policy (AI
 *     auto-replies are text) supersedes voice synthesis anyway.
 *   - The website pointer 'Ji, aap hamari website ko visit bhi kar
 *     sakte hain: <URL>' (51 speakable chars).
 *   EXPLANATORY (typically 180+ speakable chars):
 *   - Multi-sentence service details / how-it-works replies, e.g.
 *     a three-sentence order walkthrough ("pehle link bhejein,
 *     phir payment karein, uske baad 24 ghante mein order complete
 *     ho jayega…") — ~200 chars, where reading a wall of text
 *     costs the customer more than listening.
 * 140 sits between the longest genuine short (77) and typical
 * explanations (180+), with margin on both sides: a short reply
 * would need ~80% more words to cross it, an explanation would
 * need to lose a quarter of itself to fall under it. It is also
 * ~25 words / ~10 seconds spoken — below that, a voice note is
 * mostly tap-and-wait overhead and text scans faster.
 */
export const EXPLANATORY_REPLY_MIN_SPEAKABLE_CHARS = 140

/** Strip what is never spoken before measuring: bare URLs, markdown
 *  links (`[text](url)` → `text`), markdown formatting markers
 *  (`*`, `_`, `` ` ``, `#`, `>`), and extra whitespace. A bare URL
 *  is not spoken content — the pinned fallback's 36-char store URL
 *  must not push an otherwise short reply over the threshold. */
export function speakableLength(replyText: string): number {
  if (typeof replyText !== 'string') return 0
  const speakable = replyText
    // Markdown links keep their visible text, drop the target.
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    // Bare URLs (http/https/www) carry no spoken content.
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\bwww\.\S+/g, '')
    // Markdown emphasis / code / headings / quotes.
    .replace(/[*_`#]+/g, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  return speakable.length
}

/** True when a line starts a numbered step (`1.`, `2)`, …) or a
 *  bullet (`-`, `*`, `•`), or the reply names a step (`Step 1`). */
const STEP_LIST_RE =
  /(?:^|\n)\s*(?:\d+[.)]\s|[-*•]\s)|(?:^|\n)\s*step\s*\d+\b/i

export function hasStepListMarkers(replyText: string): boolean {
  return typeof replyText === 'string' && STEP_LIST_RE.test(replyText)
}

/**
 * Short or explanatory? Voice when the speakable length exceeds
 * {@link EXPLANATORY_REPLY_MIN_SPEAKABLE_CHARS} OR the reply
 * carries step/list markers (steps need explaining even when
 * short — "1. Link bhejein 2. Payment karein" is an instruction,
 * not a one-liner). Everything else — greetings, confirmations,
 * yes/no, a single price, short acknowledgements — is short.
 * An empty / non-string reply is short (text).
 */
export function isExplanatoryReply(replyText: string): boolean {
  if (typeof replyText !== 'string' || !replyText.trim()) return false
  if (hasStepListMarkers(replyText)) return true
  return speakableLength(replyText) > EXPLANATORY_REPLY_MIN_SPEAKABLE_CHARS
}

// ============================================================
// Explicit preference, latest user turn only (no persistence)
// ============================================================

/**
 * A transcribed voice note reaches the dispatcher as
 * '[Voice message] <transcript>' (see `persistVoiceTranscript` in
 * `./auto-reply`). That marker is the SYSTEM's words, not the
 * customer's — it contains the word "Voice" and would false-fire
 * the voice detector on every transcribed voice note. Strip it
 * before matching, so only what the customer actually said counts.
 */
const VOICE_TRANSCRIPT_PREFIX_RE = /^\s*\[voice message\]\s*/i

/**
 * Small, documented keyword lists. Roman Urdu/Hinglish + English
 * + Urdu script. Deliberately narrow: only phrasings that ask for
 * a FORMAT ("voice mein bolo", "likh ke bhejo"), never bare
 * content words. `voice` alone covers "voice note", "voice pe
 * baat karo", "send a voice note"; `likh` covers "likh ke bhejo",
 * "likh dein", "likh kar bhejo"; `type` covers "type karo".
 */
const VOICE_PATTERNS: RegExp[] = [
  /\bvoice\b/i,
  /\baudio\b/i,
  /\bawaa?z\b/i, // awaz / awaaz — "awaz mein bolo"
  /\bbol\s+ke\b/i, // "bol ke batao"
  /\bbol\s+kar\b/i, // "bol kar samjhao"
  /آواز/, // Urdu script — "آواز میں بولیں"
]

const TEXT_PATTERNS: RegExp[] = [
  /\btext\b/i,
  /\blikh\b/i, // likh ke / likh dein / likh kar
  /\btype\b/i, // type karo / type kar ke bhejo
  /لکھ/, // Urdu script — "لکھ کر بھیجیں"
  /ٹیکسٹ/, // Urdu script for "text"
]

/**
 * Detect an explicit voice/text request in the LATEST user turn
 * only — the turn being answered. Per-turn, no persistence: the
 * next turn is decided fresh (a customer who asked for voice once
 * does not get voice forever, and one who asked for text once is
 * not locked out of voice next turn).
 *
 * When both kinds of marker appear ("voice mein mat bhejo, text
 * mein likh do"), the LAST one wins — the operative instruction
 * in such sentences comes last, and this reads both the
 * "…mat…, …mein…" negation shapes correctly without a
 * negation parser. On an exact position tie, text wins (the
 * cheaper, safer format). Returns null when nothing matches.
 */
export function detectExplicitVoicePreference(
  userTurn: string,
): ExplicitVoicePreference | null {
  if (typeof userTurn !== 'string' || !userTurn.trim()) return null
  const turn = userTurn.replace(VOICE_TRANSCRIPT_PREFIX_RE, '')
  const matches: { preference: ExplicitVoicePreference; index: number }[] = []
  const collect = (patterns: RegExp[], preference: ExplicitVoicePreference) => {
    for (const re of patterns) {
      // Fresh regex each call (literals above are module-level, so
      // reset lastIndex — none is global, but be explicit).
      re.lastIndex = 0
      const m = re.exec(turn)
      if (m) matches.push({ preference, index: m.index })
    }
  }
  collect(VOICE_PATTERNS, 'voice')
  collect(TEXT_PATTERNS, 'text')
  if (matches.length === 0) return null
  matches.sort((a, b) => {
    if (a.index !== b.index) return b.index - a.index // latest first
    // Exact tie: text wins.
    return a.preference === 'text' ? -1 : 1
  })
  return matches[0].preference
}
