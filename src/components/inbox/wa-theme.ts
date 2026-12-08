/**
 * WhatsApp Web palette for the inbox redesign (REDESIGN_SPEC.md).
 *
 * The `.wa-*` utilities live in globals.css (Worker A) and are used
 * here via the class constants below — literal hex values are only
 * used for the remaining surfaces (text, borders, badges) that have
 * no Worker A utility. Do not redefine the palette elsewhere —
 * import from here.
 *
 * Rounding note: the `.wa-bubble-*` utilities in globals.css square
 * the TOP (tail) corner, matching WhatsApp Web and the reference
 * image; the constants below additionally set that corner to
 * exactly 0 via the Tailwind utility (utilities layer comes after
 * the components layer, so the override is deterministic).
 */

/** Primary WhatsApp green. */
export const WA_GREEN = "#00A884";
/** Darker green for text/icons on light surfaces. */
export const WA_GREEN_DARK = "#008069";
/** Chat (message list) background. */
export const WA_CHAT_BG = "#EFE7DD";
/** Outgoing bubble fill. */
export const WA_BUBBLE_OUT = "#D9FDD3";
/** Primary text. */
export const WA_TEXT = "#111B21";
/** Secondary text (timestamps, previews). */
export const WA_SECONDARY = "#667781";
/** Hairline borders. */
export const WA_BORDER = "#E9EDEF";
/** Read-tick blue. */
export const WA_TICK_BLUE = "#53BDEB";
/** Input / pressed-surface grey. */
export const WA_INPUT_BG = "#F0F2F5";
/** Active conversation row. */
export const WA_ACTIVE_ROW = "#E7F8F3";
/** List hover. */
export const WA_HOVER = "#F5F6F6";

/** Cream chat background + faint doodle tile (globals.css utility). */
export const WA_CHAT_BG_CLASSES = "wa-chat-bg";

/** Outgoing bubble (globals.css utility + top-right tail corner). */
export const WA_BUBBLE_OUT_CLASSES = "wa-bubble-out rounded-tr-none";

/** Incoming bubble (globals.css utility + top-left tail corner). */
export const WA_BUBBLE_IN_CLASSES = "wa-bubble-in rounded-tl-none";
