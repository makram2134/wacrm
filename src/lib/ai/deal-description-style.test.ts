import { describe, expect, it } from 'vitest';
import {
  buildStylePackPromptSection,
  FANCY_ALPHABETS,
  FANCY_ALPHABET_BY_ID,
  RECOMMENDED_TITLE_STYLES,
  STYLE_SYMBOLS,
  styleText,
  unstyleText,
} from './deal-description-style';

describe('FANCY_ALPHABETS (fancy-fonts.com stylish generator)', () => {
  it('holds all 25 styles from the site', () => {
    expect(FANCY_ALPHABETS).toHaveLength(25);
    const ids = FANCY_ALPHABETS.map((a) => a.id);
    expect(new Set(ids).size).toBe(25);
    for (const id of [
      'bold',
      'bold-italic',
      'bold-script',
      'monospace',
      'double-struck',
      'circled',
    ]) {
      expect(ids).toContain(id);
    }
  });

  it('maps A-Z and a-z completely — 26 code points per side', () => {
    for (const a of FANCY_ALPHABETS) {
      expect([...a.upper], `${a.id} upper`).toHaveLength(26);
      expect([...a.lower], `${a.id} lower`).toHaveLength(26);
      // No styled side repeats a character (a broken extraction would).
      expect(new Set([...a.upper]).size, `${a.id} upper unique`).toBe(26);
      expect(new Set([...a.lower]).size, `${a.id} lower unique`).toBe(26);
    }
  });

  it('styles the site sample word exactly as the site does', () => {
    for (const a of FANCY_ALPHABETS) {
      expect(styleText('Stylish', a.id), a.id).toBe(a.sample);
    }
  });

  it('styles the first letter of Bold Accent Sans in italic, the rest plain bold', () => {
    // The site's own quirk: first letter uses the Sans Bold Italic
    // set, later letters use Sans Bold.
    expect(styleText('Sales', 'bold-accent-sans')).toBe('𝙎𝗮𝗹𝗲𝘀');
    expect(styleText('sales', 'bold-accent-sans')).toBe('𝙨𝗮𝗹𝗲𝘀');
  });

  it('leaves digits, spaces and punctuation untouched', () => {
    expect(styleText('Rs 150! TikTok?', 'bold')).toBe('𝐑𝐬 150! 𝐓𝐢𝐤𝐓𝐨𝐤?');
    expect(styleText('Order: 03056611551', 'circled')).toBe(
      'Ⓞⓡⓓⓔⓡ: 03056611551',
    );
  });

  it('round-trips plain text through style + unstyle', () => {
    const plain = 'TikTok Likes Delivered';
    for (const a of FANCY_ALPHABETS) {
      const upperSet = new Set([...a.upper]);
      const lowerSet = new Set([...a.lower]);
      const disjoint = [...upperSet].every((ch) => !lowerSet.has(ch));
      if (disjoint) {
        expect(unstyleText(styleText(plain, a.id), a.id), a.id).toBe(plain);
      } else {
        // Upper-case-only styles (e.g. italic-upper) map both cases to
        // the same glyphs, so only the uppercase form round-trips.
        const upperOnly = plain.toUpperCase();
        expect(
          unstyleText(styleText(upperOnly, a.id), a.id),
          a.id,
        ).toBe(upperOnly);
      }
    }
  });

  it('returns the input unchanged for an unknown style id', () => {
    expect(styleText('Hello', 'no-such-style')).toBe('Hello');
    expect(unstyleText('Hello', 'no-such-style')).toBe('Hello');
  });

  it('keeps the site label next to the true style name', () => {
    // The site's display labels are positional and do not always match
    // the underlying style — both are recorded so the mismatch is
    // visible, not silently "fixed".
    expect(FANCY_ALPHABET_BY_ID['bold'].siteLabel).toBe(
      'Stylish Bold Fraktur',
    );
    expect(FANCY_ALPHABET_BY_ID['double-struck'].siteLabel).toBe(
      'Stylish Fullwidth',
    );
    expect(FANCY_ALPHABET_BY_ID['fraktur'].siteLabel).toBe(
      'Stylish Double Struck',
    );
  });
});

describe('RECOMMENDED_TITLE_STYLES', () => {
  it('only names styles that exist in the pack', () => {
    for (const id of RECOMMENDED_TITLE_STYLES) {
      expect(FANCY_ALPHABET_BY_ID[id]).toBeDefined();
    }
    expect(RECOMMENDED_TITLE_STYLES).toContain('bold');
  });
});

describe('STYLE_SYMBOLS', () => {
  it('holds the required dividers, bullets, stars/hearts and commerce emojis', () => {
    expect(STYLE_SYMBOLS.dividers.join(' ')).toContain('━━');
    expect(STYLE_SYMBOLS.dividers.join(' ')).toContain('✦');
    expect(STYLE_SYMBOLS.bullets).toContain('✅');
    expect(STYLE_SYMBOLS.bullets).toContain('✔️');
    expect(STYLE_SYMBOLS.starsHearts).toContain('★');
    expect(STYLE_SYMBOLS.starsHearts).toContain('♥');
    for (const emoji of ['🔥', '💯', '👑', '💎', '✨', '🎉', '📦', '💰', '🚀']) {
      expect(STYLE_SYMBOLS.commerce).toContain(emoji);
    }
  });
});

describe('buildStylePackPromptSection', () => {
  it('shows every alphabet as an explicit A-Z + a-z mapping', () => {
    const section = buildStylePackPromptSection();
    for (const a of FANCY_ALPHABETS) {
      expect(section).toContain(a.style);
      expect(section).toContain(a.upper);
      expect(section).toContain(a.lower);
      expect(section).toContain(a.sample);
    }
  });

  it('shows the symbols pack and the recommended title styles', () => {
    const section = buildStylePackPromptSection();
    expect(section).toContain('━━ ✦ ━━━━━━━━');
    expect(section).toContain('🔥');
    expect(section).toContain('Bold');
    expect(section).toContain('Double Struck');
  });
});
