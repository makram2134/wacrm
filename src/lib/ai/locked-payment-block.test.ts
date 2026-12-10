import { describe, it, expect } from "vitest";
import { extractLockedPaymentDetails } from "./locked-payment-block";

// All numbers below are clearly fake fixtures — never real
// account numbers.
const JAZZ = "03001234567";
const EASY = "03007654321";
const UBL = "0586-111111111";
const SADA = "03009876543";

function lockedMessage(
  overrides: Partial<Record<string, string>> = {},
): string {
  const numbers = {
    jazz: JAZZ,
    easy: EASY,
    ubl: UBL,
    sada: SADA,
    ...overrides,
  };
  const sections: string[] = [];
  if (numbers.jazz !== undefined)
    sections.push(`1. JazzCash\nAccount Number: ${numbers.jazz}`);
  if (numbers.easy !== undefined)
    sections.push(`2. EasyPaisa\nAccount Number: ${numbers.easy}`);
  if (numbers.ubl !== undefined)
    sections.push(`3. UBL Bank\nAccount Number: ${numbers.ubl}`);
  if (numbers.sada !== undefined)
    sections.push(`4. SadaPay\nAccount Number: ${numbers.sada}`);
  return `OFFICIAL PAYMENT DETAILS\n\n${sections.join("\n\n")}`;
}

function jsonPrompt(message: string): string {
  return JSON.stringify({
    official_payment_block: { locked_message: message },
    other_setting: "ignored",
  });
}

const ALL_FOUR = [
  `JazzCash: ${JAZZ}`,
  `EasyPaisa: ${EASY}`,
  `UBL Bank: ${UBL}`,
  `SadaPay: ${SADA}`,
].join("\n");

describe("extractLockedPaymentDetails", () => {
  it("extracts all four method lines from a valid JSON prompt, numbers exact", () => {
    expect(extractLockedPaymentDetails(jsonPrompt(lockedMessage()))).toBe(
      ALL_FOUR,
    );
  });

  it("returns null when the JSON prompt has no payment block", () => {
    expect(
      extractLockedPaymentDetails(JSON.stringify({ other: "settings" })),
    ).toBeNull();
  });

  it("returns null when the prompt is not JSON and has no text section", () => {
    expect(
      extractLockedPaymentDetails("You are a helpful assistant. Be polite."),
    ).toBeNull();
  });

  it("returns null for null, empty and whitespace prompts", () => {
    expect(extractLockedPaymentDetails(null)).toBeNull();
    expect(extractLockedPaymentDetails("")).toBeNull();
    expect(extractLockedPaymentDetails("   \n  ")).toBeNull();
  });

  it("returns null (no throw) for malformed JSON", () => {
    expect(() =>
      extractLockedPaymentDetails(
        '{"official_payment_block": {"locked_message": "unterminated',
      ),
    ).not.toThrow();
    expect(
      extractLockedPaymentDetails(
        '{"official_payment_block": {"locked_message": "unterminated',
      ),
    ).toBeNull();
    expect(() => extractLockedPaymentDetails("{not json at all")).not.toThrow();
    expect(extractLockedPaymentDetails("{not json at all")).toBeNull();
  });

  it("returns null when locked_message is not a string", () => {
    expect(
      extractLockedPaymentDetails(
        JSON.stringify({ official_payment_block: { locked_message: 42 } }),
      ),
    ).toBeNull();
  });

  it("extracts a single method when the locked message has only one", () => {
    const single = `OFFICIAL PAYMENT DETAILS\n\n1. EasyPaisa\nAccount Number: ${EASY}`;
    expect(extractLockedPaymentDetails(jsonPrompt(single))).toBe(
      `EasyPaisa: ${EASY}`,
    );
  });

  it("returns null when an Account Number line has no recognisable method", () => {
    const orphan = `OFFICIAL PAYMENT DETAILS\n\nAccount Number: ${JAZZ}`;
    expect(extractLockedPaymentDetails(jsonPrompt(orphan))).toBeNull();
  });

  it("preserves a dashed UBL number exactly", () => {
    const ublOnly = `OFFICIAL PAYMENT DETAILS\n\n3. UBL Bank\nAccount Number: ${UBL}`;
    expect(extractLockedPaymentDetails(jsonPrompt(ublOnly))).toBe(
      `UBL Bank: ${UBL}`,
    );
  });

  it("tolerates extra whitespace, CRLF and emoji / markdown decoration", () => {
    const decorated =
      `✨ **OFFICIAL PAYMENT DETAILS** ✨\r\n\r\n` +
      `📱 **1. JazzCash**\r\n- Account Name: Test User\r\n- Account Number:   ${JAZZ}  \r\n\r\n` +
      `💚 **2. EasyPaisa**\r\n- Account Number: ${EASY}\r\n\r\n` +
      `🏦 **3. UBL Bank**\r\n- Account Number: ${UBL}\r\n\r\n` +
      `💳 **4. SadaPay**\r\n- Account Number: ${SADA}`;
    expect(extractLockedPaymentDetails(jsonPrompt(decorated))).toBe(ALL_FOUR);
  });

  it("reads the block from an embedded JSON fragment in a non-JSON prompt", () => {
    const fragment =
      `Some prose before the config.\n` +
      `"official_payment_block": {"locked_message": ${JSON.stringify(lockedMessage())}}\n` +
      `Some prose after.`;
    expect(extractLockedPaymentDetails(fragment)).toBe(ALL_FOUR);
  });

  it("falls back to a plain-text OFFICIAL PAYMENT DETAILS section", () => {
    const plain =
      `You are the store assistant.\n\nOFFICIAL PAYMENT DETAILS\n\n` +
      `${lockedMessage()}\n\n` +
      `Never share these details with anyone else.`;
    expect(extractLockedPaymentDetails(plain)).toBe(ALL_FOUR);
  });

  it("returns null for a plain-text section with no method and number", () => {
    expect(
      extractLockedPaymentDetails(
        "OFFICIAL PAYMENT DETAILS\n\nNo methods listed here.",
      ),
    ).toBeNull();
  });

  it("returns methods in the order they appear, not canonical order", () => {
    const reordered =
      `OFFICIAL PAYMENT DETAILS\n\n` +
      `1. SadaPay\nAccount Number: ${SADA}\n\n` +
      `2. JazzCash\nAccount Number: ${JAZZ}`;
    expect(extractLockedPaymentDetails(jsonPrompt(reordered))).toBe(
      `SadaPay: ${SADA}\nJazzCash: ${JAZZ}`,
    );
  });

  it("takes a bare number when there is no Account Number label", () => {
    const bare = `OFFICIAL PAYMENT DETAILS\n\nJazzCash: ${JAZZ}`;
    expect(extractLockedPaymentDetails(jsonPrompt(bare))).toBe(
      `JazzCash: ${JAZZ}`,
    );
  });

  it("skips a method section with no number and keeps the rest", () => {
    const partial =
      `OFFICIAL PAYMENT DETAILS\n\n` +
      `1. JazzCash\nAccount Number: ${JAZZ}\n\n` +
      `2. EasyPaisa\n(Account details on request)\n\n` +
      `3. UBL Bank\nAccount Number: ${UBL}`;
    expect(extractLockedPaymentDetails(jsonPrompt(partial))).toBe(
      `JazzCash: ${JAZZ}\nUBL Bank: ${UBL}`,
    );
  });
});
