/**
 * Locked payment-block extraction.
 *
 * The account's real payment details live in the AI config's raw
 * system prompt as JSON containing
 * `official_payment_block.locked_message` — a verbatim message
 * listing the payment methods and their account numbers. The
 * `payment_settings` table is empty for this account, so the
 * website-order reply has nothing else to read them from.
 *
 * This module parses that locked message out of the prompt and
 * reduces it to one `Method: number` line per method. It is pure
 * string parsing: it never touches the database, never sends
 * anything, and never logs the extracted numbers.
 *
 * Shape assumed about the locked message (from the fixture in
 * deal-description.test.ts): a header line reading "OFFICIAL
 * PAYMENT DETAILS", then one numbered section per method
 * (JazzCash, EasyPaisa, UBL Bank, SadaPay), each with an
 * "Account Number:" line. The parser tolerates missing numbers,
 * emoji / markdown decoration, CRLF line endings and extra
 * whitespace around all of that.
 */

const METHODS = [
  {
    key: "jazzcash",
    label: "JazzCash",
    heading: /^jazz\s*cash\b/i,
    mention: /jazz\s*cash/i,
  },
  {
    key: "easypaisa",
    label: "EasyPaisa",
    heading: /^easy\s*paisa\b/i,
    mention: /easy\s*paisa/i,
  },
  {
    key: "ubl",
    label: "UBL Bank",
    heading: /^ubl(?:\s+bank)?\b/i,
    mention: /ubl(?:\s+bank)?/i,
  },
  {
    key: "sadapay",
    label: "SadaPay",
    heading: /^sada\s*pay\b/i,
    mention: /sada\s*pay/i,
  },
] as const;

type MethodDef = (typeof METHODS)[number];

const MIN_ACCOUNT_DIGITS = 7;
const MAX_PLAIN_TEXT_LINES = 40;

/**
 * Extracts the locked payment details from a raw AI system prompt.
 *
 * Returns one `Method: number` line per method found, joined with
 * '\n' in the order the methods appear in the message, or null
 * when no method yields an account number. Never throws and never
 * logs the extracted numbers.
 */
export function extractLockedPaymentDetails(
  systemPrompt: string | null,
): string | null {
  try {
    if (!systemPrompt || !systemPrompt.trim()) return null;
    const lockedMessage = findLockedMessage(systemPrompt);
    if (!lockedMessage) return null;
    return extractMethodLines(lockedMessage);
  } catch {
    return null;
  }
}

/**
 * Finds the locked message text inside the raw prompt, trying in
 * order: the whole prompt as JSON, an embedded JSON fragment, and
 * a plain-text "OFFICIAL PAYMENT DETAILS" section.
 */
function findLockedMessage(systemPrompt: string): string | null {
  // 1. The whole prompt parses as JSON.
  try {
    const parsed: unknown = JSON.parse(systemPrompt);
    if (parsed && typeof parsed === "object") {
      const block = (parsed as Record<string, unknown>).official_payment_block;
      if (block && typeof block === "object") {
        const locked = (block as Record<string, unknown>).locked_message;
        if (typeof locked === "string" && locked.trim()) return locked;
      }
    }
  } catch {
    // Not JSON — fall through to the fragment / plain-text paths.
  }

  // 2. The prompt is not JSON, but contains the block as an
  // embedded JSON fragment (e.g. truncated or wrapped in prose).
  // The capture is a JSON string literal, so unescape it with
  // JSON.parse on the quoted capture.
  const embedded =
    /"official_payment_block"[\s\S]*?"locked_message"\s*:\s*("(?:\\.|[^"\\])*")/.exec(
      systemPrompt,
    );
  if (embedded) {
    try {
      const unescaped: unknown = JSON.parse(embedded[1]);
      if (typeof unescaped === "string" && unescaped.trim()) return unescaped;
    } catch {
      // Fall through to the plain-text path.
    }
  }

  // 3. Plain-text section headed "OFFICIAL PAYMENT DETAILS".
  return findPlainTextPaymentSection(systemPrompt);
}

/**
 * Takes the lines after an "OFFICIAL PAYMENT DETAILS" header, up
 * to the next blank-line-separated non-payment section (capped at
 * ~40 lines). Returns null when there is no such header.
 */
function findPlainTextPaymentSection(systemPrompt: string): string | null {
  const lines = systemPrompt.replace(/\r\n?/g, "\n").split("\n");
  const headerIndex = lines.findIndex((line) =>
    /official\s+payment\s+details/i.test(line),
  );
  if (headerIndex === -1) return null;

  const collected: string[] = [];
  for (
    let i = headerIndex + 1;
    i < lines.length && collected.length < MAX_PLAIN_TEXT_LINES;
    i++
  ) {
    const line = lines[i];
    if (line.trim() === "") {
      // A blank line ends the section when the next non-blank line
      // does not look like payment content.
      const next = lines
        .slice(i + 1)
        .find((candidate) => candidate.trim() !== "");
      if (next && !looksLikePaymentLine(next)) break;
      continue;
    }
    collected.push(line);
  }
  if (collected.length === 0) return null;
  return collected.join("\n");
}

function looksLikePaymentLine(line: string): boolean {
  return /official\s+payment\s+details|jazz\s*cash|easy\s*paisa|ubl|sada\s*pay|account/i.test(
    line,
  );
}

/**
 * Reduces a locked message to one `Method: number` line per
 * method, in the order the methods appear. Returns null when no
 * method yields an account number.
 */
function extractMethodLines(lockedMessage: string): string | null {
  const lines = lockedMessage.replace(/\r\n?/g, "\n").split("\n");
  const headings = findHeadings(lines);
  if (headings.length === 0) return null;

  const out: string[] = [];
  for (let h = 0; h < headings.length; h++) {
    const start = headings[h].lineIndex;
    const end =
      h + 1 < headings.length ? headings[h + 1].lineIndex : lines.length;
    const number = accountNumberInSegment(lines.slice(start, end));
    if (number) out.push(`${headings[h].method.label}: ${number}`);
  }
  return out.length > 0 ? out.join("\n") : null;
}

type Heading = { method: MethodDef; lineIndex: number };

/**
 * Finds the method headings in the message, in order, first
 * occurrence per method. A heading is a line that starts with the
 * method name once emoji, numbering and markdown decoration are
 * stripped; when no line looks like that, any line mentioning a
 * method counts (e.g. a single-line "JazzCash: <number>" format).
 */
function findHeadings(lines: string[]): Heading[] {
  const headings: Heading[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const method = headingMethod(lines[i]);
    if (method && !seen.has(method.key)) {
      seen.add(method.key);
      headings.push({ method, lineIndex: i });
    }
  }
  if (headings.length > 0) return headings;

  for (let i = 0; i < lines.length; i++) {
    for (const method of METHODS) {
      if (!seen.has(method.key) && method.mention.test(lines[i])) {
        seen.add(method.key);
        headings.push({ method, lineIndex: i });
      }
    }
  }
  return headings.sort((a, b) => a.lineIndex - b.lineIndex);
}

/** Strips leading decoration, then the line must start with a method name. */
function headingMethod(line: string): MethodDef | null {
  const cleaned = line
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/^\d+[.)]\s*/, "")
    .replace(/^\*+/, "")
    .trim();
  for (const method of METHODS) {
    if (method.heading.test(cleaned)) return method;
  }
  return null;
}

/**
 * Finds the account number in one method's segment. Prefers an
 * explicit "Account Number:" label; otherwise takes a bare digit
 * sequence (dashes allowed) from the heading or a following line.
 * The number is returned exactly as written, dashes included —
 * only surrounding whitespace is trimmed.
 */
function accountNumberInSegment(segmentLines: string[]): string | null {
  const joined = segmentLines.join("\n");

  const labelled = /account\s*number\s*:?\s*([0-9][0-9\- ]*[0-9])/i.exec(
    joined,
  );
  if (labelled) {
    const number = labelled[1].replace(/ /g, "");
    if (countDigits(number) >= MIN_ACCOUNT_DIGITS) return number;
  }

  for (const line of segmentLines) {
    const bare = /([0-9][0-9\- ]*[0-9])/.exec(line);
    if (bare) {
      const number = bare[1].replace(/ /g, "");
      if (countDigits(number) >= MIN_ACCOUNT_DIGITS) return number;
    }
  }
  return null;
}

function countDigits(value: string): number {
  return value.replace(/[^0-9]/g, "").length;
}
