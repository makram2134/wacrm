/**
 * Single source of truth for the color-theme catalog.
 *
 * The CSS variables themselves live in `src/app/globals.css` under
 * `html[data-theme="..."]` blocks — that file is the one we paste
 * theme tokens into. This module only carries the metadata the UI
 * (settings picker, no-flash boot script) needs.
 *
 * LOCKED to WhatsApp light (redesign, 2026-12-08): every accent
 * block in globals.css resolves to the same WhatsApp-green tokens,
 * and dark mode resolves to the same light surfaces. The ids below
 * stay registered (other code and tests reference THEME_IDS /
 * MODES) — only the resolved colors changed.
 */

export const THEME_IDS = [
  "violet",
  "emerald",
  "cobalt",
  "amber",
  "rose",
  "whatsapp",
] as const;

export type ThemeId = (typeof THEME_IDS)[number];

export const DEFAULT_THEME: ThemeId = "whatsapp";

export const STORAGE_KEY = "wacrm.theme";

/**
 * MODE — the light/dark dimension, orthogonal to the accent theme.
 *
 * The CSS variables live in `src/app/globals.css` under
 * `html[data-mode="..."]` blocks (neutral surfaces only). Applied
 * at runtime via `document.documentElement.dataset.mode`. Light is
 * the default; dark is LOCKED to the same light surfaces (redesign,
 * 2026-12-08), so the app always renders WhatsApp light.
 *
 * Persisted under its own localStorage key so it composes freely
 * with the accent choice.
 */
export const MODES = ["light", "dark"] as const;

export type Mode = (typeof MODES)[number];

export const DEFAULT_MODE: Mode = "light";

export const MODE_STORAGE_KEY = "wacrm.mode";

export function isMode(value: unknown): value is Mode {
  return (
    typeof value === "string" && (MODES as ReadonlyArray<string>).includes(value)
  );
}

export interface ThemeMeta {
  id: ThemeId;
  name: string;
  tagline: string;
  /**
   * Static swatch color for the picker chip. Hard-coded so the boot
   * script / picker cards don't need a getComputedStyle round trip
   * before the page settles. Must mirror `--primary` of the same
   * theme in globals.css.
   */
  swatch: string;
}

export const THEMES: ReadonlyArray<ThemeMeta> = [
  {
    id: "violet",
    name: "Violet",
    tagline: "The default — confident, slightly playful.",
    // Locked: resolves to WhatsApp green (see globals.css).
    swatch: "#00a884",
  },
  {
    id: "emerald",
    name: "Emerald",
    tagline: "Growth-coded, nods at messaging without copying WhatsApp green.",
    // Locked: resolves to WhatsApp green (see globals.css).
    swatch: "#00a884",
  },
  {
    id: "cobalt",
    name: "Cobalt",
    tagline: "Clean B2B-SaaS blue — calm and product-y.",
    // Locked: resolves to WhatsApp green (see globals.css).
    swatch: "#00a884",
  },
  {
    id: "amber",
    name: "Amber",
    tagline: "Warm and friendly — feels good for SMB teams.",
    // Locked: resolves to WhatsApp green (see globals.css).
    swatch: "#00a884",
  },
  {
    id: "rose",
    name: "Rose",
    tagline: "Bold and modern — D2C, creator-economy, lifestyle.",
    // Locked: resolves to WhatsApp green (see globals.css).
    swatch: "#00a884",
  },
  {
    id: "whatsapp",
    name: "WhatsApp",
    tagline: "White surfaces with WhatsApp green — the only theme.",
    swatch: "#00a884",
  },
];

export function isThemeId(value: unknown): value is ThemeId {
  return (
    typeof value === "string" &&
    (THEME_IDS as ReadonlyArray<string>).includes(value)
  );
}
