import { describe, it, expect, vi, afterEach } from 'vitest';
import { FALLBACK_PRICES, type StorePriceEntry } from '../store-prices';
import { handleOfferMenu, isOfferMenuInput } from './offer-menu';

const STORE_URL = 'https://ah-vision-store.vercel.app/';
const FALLBACK_BANNER_URL =
  'https://wzxdmaknryhdcolrzert.supabase.co/storage/v1/object/public/flow-media/account-ad068b8d-7056-462f-b3f6-13add06a9e58/1796826788775-ah-vision-store-welcome-banner.jpg';

/** Injected verified prices — price-specific assertions use these,
 *  never the baked-in fallback (which the owner updates separately). */
const PRICES: StorePriceEntry[] = [
  { category: 'TikTok', name: 'TikTok 1000 Likes', prices: [950] },
  { category: 'Instagram', name: 'Instagram 1000 Likes', prices: [499] },
  { category: 'YouTube', name: 'YouTube 1000 Likes', prices: [1058] },
  { category: 'TikTok', name: 'TikTok 1000 Followers', prices: [2499] },
  { category: 'Instagram', name: 'Instagram 1000 Followers', prices: [1499] },
  { category: 'YouTube', name: 'YouTube 1000 Subscribers', prices: [3918] },
  {
    category: 'Facebook',
    name: 'Facebook 1000 Followers Page',
    prices: [6518],
  },
  { category: 'TikTok', name: 'TikTok 1000 Views', prices: [60] },
  { category: 'Instagram', name: 'Instagram 1000 Views', prices: [70] },
];

interface Sent {
  kind: 'text' | 'buttons' | 'list';
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  args: any;
}

type Deps = Parameters<typeof handleOfferMenu>[0];

function createHarness(overrides: Partial<Deps> = {}) {
  const sent: Sent[] = [];
  const deps: Deps = {
    accountId: 'account-1',
    userId: 'user-1',
    contactId: 'contact-1',
    conversationId: 'conv-1',
    interactiveReplyId: null,
    text: null,
    getPrices: async () => PRICES,
    getBannerUrl: async () => 'https://cdn.example.com/banner.jpg',
    sendText: async (text: string) => {
      sent.push({ kind: 'text', args: { text } });
    },
    sendButtons: async (args) => {
      sent.push({ kind: 'buttons', args });
    },
    sendList: async (args) => {
      sent.push({ kind: 'list', args });
    },
    ...overrides,
  };
  return { sent, deps };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('isOfferMenuInput', () => {
  it('matches template titles, internal ids and exact typed text', () => {
    expect(isOfferMenuInput('Order Now', null)).toBe(true);
    expect(isOfferMenuInput('See Prices', null)).toBe(true);
    expect(isOfferMenuInput('ah_offer:likes', null)).toBe(true);
    expect(isOfferMenuInput('ah_offer:followers:youtube', null)).toBe(true);
    expect(isOfferMenuInput('ah_offer:order:views:tiktok', null)).toBe(true);
    expect(isOfferMenuInput('ah_offer:restart', null)).toBe(true);
    expect(isOfferMenuInput(null, 'order now')).toBe(true);
    expect(isOfferMenuInput(null, '  See Prices! ')).toBe(true);
  });

  it('rejects near-misses and other flows’ ids', () => {
    expect(isOfferMenuInput(null, null)).toBe(false);
    expect(isOfferMenuInput('order now', null)).toBe(false);
    expect(isOfferMenuInput('ah_offer:comments', null)).toBe(false);
    expect(isOfferMenuInput('ah_offer:likes:myspace', null)).toBe(false);
    expect(isOfferMenuInput('some_flow_button', null)).toBe(false);
    expect(isOfferMenuInput(null, 'order now please')).toBe(false);
    expect(isOfferMenuInput(null, 'prices kya hain?')).toBe(false);
  });
});

describe('handleOfferMenu — unmatched', () => {
  it('consumes nothing and sends nothing', async () => {
    for (const input of [
      { interactiveReplyId: null, text: null },
      { interactiveReplyId: null, text: 'Assalam-o-Alaikum, price?' },
      { interactiveReplyId: 'welcome_flow_button', text: null },
      { interactiveReplyId: null, text: 'order now please' },
    ]) {
      const { sent, deps } = createHarness(input);
      await expect(handleOfferMenu(deps)).resolves.toEqual({
        consumed: false,
      });
      expect(sent).toHaveLength(0);
    }
  });
});

describe('handleOfferMenu — Order Now menu', () => {
  it('sends one buttons message: Likes / Followers / Views', async () => {
    const { sent, deps } = createHarness({ interactiveReplyId: 'Order Now' });
    await expect(handleOfferMenu(deps)).resolves.toEqual({ consumed: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].kind).toBe('buttons');
    expect(sent[0].args.bodyText).toMatch(/Likes.*Followers.*Views|choose/);
    expect(sent[0].args.buttons).toEqual([
      { id: 'ah_offer:likes', title: 'Likes' },
      { id: 'ah_offer:followers', title: 'Followers' },
      { id: 'ah_offer:views', title: 'Views' },
    ]);
    for (const b of sent[0].args.buttons) {
      expect(b.title.length).toBeLessThanOrEqual(20);
    }
  });

  it('restart returns to the same menu', async () => {
    const { sent, deps } = createHarness({
      interactiveReplyId: 'ah_offer:restart',
    });
    await expect(handleOfferMenu(deps)).resolves.toEqual({ consumed: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].kind).toBe('buttons');
    expect(sent[0].args.buttons.map((b: { id: string }) => b.id)).toEqual([
      'ah_offer:likes',
      'ah_offer:followers',
      'ah_offer:views',
    ]);
  });

  it('typed exact text works as a bonus entry', async () => {
    const { sent, deps } = createHarness({ text: '  Order Now! ' });
    await expect(handleOfferMenu(deps)).resolves.toEqual({ consumed: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].kind).toBe('buttons');

    const prices = createHarness({ text: 'see prices.' });
    await expect(handleOfferMenu(prices.deps)).resolves.toEqual({
      consumed: true,
    });
    expect(prices.sent).toHaveLength(1);
    expect(prices.sent[0].args.bodyText).toContain(STORE_URL);
  });
});

describe('handleOfferMenu — platform lists', () => {
  it.each([
    {
      type: 'likes',
      descriptions: [
        'Likes: Rs 950 per 1,000',
        'Likes: Rs 499 per 1,000',
        'Likes: Rs 1,058 per 1,000',
        'Price confirm karne ke liye tap karein',
      ],
    },
    {
      type: 'followers',
      descriptions: [
        'Followers: Rs 2,499 per 1,000',
        'Followers: Rs 1,499 per 1,000',
        'Subscribers: Rs 3,918 per 1,000',
        'Page Followers: Rs 6,518 per 1,000',
      ],
    },
    {
      type: 'views',
      descriptions: [
        'Views: Rs 60 per 1,000',
        'Views: Rs 70 per 1,000',
        'Price confirm karne ke liye tap karein',
        'Price confirm karne ke liye tap karein',
      ],
    },
  ])('$type sends one list with 4 priced/unpriced platform rows', async (c) => {
    const { sent, deps } = createHarness({
      interactiveReplyId: `ah_offer:${c.type}`,
    });
    await expect(handleOfferMenu(deps)).resolves.toEqual({ consumed: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].kind).toBe('list');
    // Lists never carry an image header.
    expect(sent[0].args.headerImageUrl).toBeUndefined();
    expect(sent[0].args.buttonLabel).toBe('Choose Platform');
    expect(sent[0].args.buttonLabel.length).toBeLessThanOrEqual(20);

    const rows = sent[0].args.sections.flatMap(
      (s: { rows: unknown[] }) => s.rows
    );
    expect(rows.map((r: { title: string }) => r.title)).toEqual([
      'TikTok',
      'Instagram',
      'YouTube',
      'Facebook',
    ]);
    expect(rows.map((r: { id: string }) => r.id)).toEqual([
      `ah_offer:${c.type}:tiktok`,
      `ah_offer:${c.type}:instagram`,
      `ah_offer:${c.type}:youtube`,
      `ah_offer:${c.type}:facebook`,
    ]);
    expect(rows.map((r: { description: string }) => r.description)).toEqual(
      c.descriptions
    );
  });
});

describe('handleOfferMenu — service detail', () => {
  it('priced detail: Rs per 1,000, how to order, 3 buttons', async () => {
    const { sent, deps } = createHarness({
      interactiveReplyId: 'ah_offer:followers:instagram',
    });
    await expect(handleOfferMenu(deps)).resolves.toEqual({ consumed: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].kind).toBe('buttons');
    const body: string = sent[0].args.bodyText;
    expect(body).toContain('Instagram Followers');
    expect(body).toContain('Rs 1,499 per 1,000');
    expect(body).toMatch(/quantity/i);
    expect(body).toMatch(/payment details/i);
    // No guarantee claim outside TikTok Likes, no payment numbers.
    expect(body).not.toMatch(/guarantee/i);
    expect(body).not.toMatch(/\d{7,}/);
    expect(sent[0].args.buttons).toEqual([
      { id: 'ah_offer:order:followers:instagram', title: 'Order Karna Hai' },
      { id: 'ah_offer:restart', title: 'Other Services' },
      { id: 'See Prices', title: 'See Prices' },
    ]);
    for (const b of sent[0].args.buttons) {
      expect(b.title.length).toBeLessThanOrEqual(20);
    }
  });

  it('TikTok Likes detail may mention the Lifetime Guarantee option', async () => {
    const { sent, deps } = createHarness({
      interactiveReplyId: 'ah_offer:likes:tiktok',
    });
    await handleOfferMenu(deps);
    expect(sent[0].args.bodyText).toContain('Rs 950 per 1,000');
    expect(sent[0].args.bodyText).toMatch(/Lifetime Guarantee/);
  });

  it('YouTube/Facebook followers use Subscribers / Page Followers labels', async () => {
    const yt = createHarness({
      interactiveReplyId: 'ah_offer:followers:youtube',
    });
    await handleOfferMenu(yt.deps);
    expect(yt.sent[0].args.bodyText).toContain('YouTube Subscribers');
    expect(yt.sent[0].args.bodyText).toContain('Rs 3,918 per 1,000');

    const fb = createHarness({
      interactiveReplyId: 'ah_offer:followers:facebook',
    });
    await handleOfferMenu(fb.deps);
    expect(fb.sent[0].args.bodyText).toContain('Facebook Page Followers');
    expect(fb.sent[0].args.bodyText).toContain('Rs 6,518 per 1,000');
  });

  it('unpriced detail invents no Rs number and points to the store', async () => {
    for (const id of [
      'ah_offer:likes:facebook',
      'ah_offer:views:youtube',
      'ah_offer:views:facebook',
    ]) {
      const { sent, deps } = createHarness({ interactiveReplyId: id });
      await expect(handleOfferMenu(deps)).resolves.toEqual({
        consumed: true,
      });
      expect(sent).toHaveLength(1);
      const body: string = sent[0].args.bodyText;
      expect(body).not.toMatch(/Rs\s*[\d,]+/);
      expect(body).toContain(STORE_URL);
      expect(body).not.toMatch(/guarantee/i);
      expect(sent[0].args.buttons[0].title).toBe('Order Karna Hai');
    }
  });

  it('falls back to the baked-in entry when the live list lacks it', async () => {
    const fallback = FALLBACK_PRICES.find(
      (e) => e.name === 'TikTok 1000 Likes'
    );
    expect(fallback).toBeDefined();
    const { sent, deps } = createHarness({
      interactiveReplyId: 'ah_offer:likes:tiktok',
      getPrices: async () => [],
    });
    await handleOfferMenu(deps);
    const expected = `Rs ${fallback!.prices[0].toLocaleString('en-US')} per 1,000`;
    expect(sent[0].args.bodyText).toContain(expected);
  });

  it('a throwing price lookup still sends (fallback prices)', async () => {
    const { sent, deps } = createHarness({
      interactiveReplyId: 'ah_offer:views:tiktok',
      getPrices: async () => {
        throw new Error('store down');
      },
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(handleOfferMenu(deps)).resolves.toEqual({ consumed: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].kind).toBe('buttons');
  });
});

describe('handleOfferMenu — See Prices', () => {
  it('sends banner image, store link and Order Now button', async () => {
    const { sent, deps } = createHarness({
      interactiveReplyId: 'See Prices',
    });
    await expect(handleOfferMenu(deps)).resolves.toEqual({ consumed: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].kind).toBe('buttons');
    expect(sent[0].args.headerImageUrl).toBe(
      'https://cdn.example.com/banner.jpg'
    );
    expect(sent[0].args.bodyText).toContain(STORE_URL);
    expect(sent[0].args.bodyText).not.toContain('pricing.html');
    expect(sent[0].args.footerText).toBe('AH Vision Store • 24/7 Support');
    expect(sent[0].args.buttons).toEqual([
      { id: 'Order Now', title: 'Order Now' },
      { id: 'ah_offer:restart', title: 'Other Services' },
    ]);
  });

  it('uses the fallback banner when the lookup returns null or throws', async () => {
    for (const getBannerUrl of [
      async () => null,
      async () => {
        throw new Error('db down');
      },
    ]) {
      const { sent, deps } = createHarness({
        interactiveReplyId: 'See Prices',
        getBannerUrl,
      });
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await expect(handleOfferMenu(deps)).resolves.toEqual({
        consumed: true,
      });
      expect(sent).toHaveLength(1);
      expect(sent[0].args.headerImageUrl).toBe(FALLBACK_BANNER_URL);
    }
  });
});

describe('handleOfferMenu — order prompt', () => {
  it('asks for quantity + page link, no payment numbers', async () => {
    const { sent, deps } = createHarness({
      interactiveReplyId: 'ah_offer:order:followers:facebook',
    });
    await expect(handleOfferMenu(deps)).resolves.toEqual({ consumed: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].kind).toBe('text');
    const text: string = sent[0].args.text;
    expect(text).toContain('Facebook Page Followers');
    expect(text).toMatch(/quantity/i);
    expect(text).toMatch(/page ka link/i);
    expect(text).toMatch(/confirm karke payment details/i);
    expect(text).toMatch(/screenshot/i);
    // No payment-number-like long digit runs, ever.
    expect(text).not.toMatch(/\d{7,}/);
    expect(text).not.toMatch(/jazzcash|easypaisa/i);
  });

  it('tailors the target per service (video link / username / channel)', async () => {
    const cases: Array<[string, RegExp]> = [
      ['ah_offer:order:views:tiktok', /TikTok video ka link/],
      ['ah_offer:order:likes:instagram', /post\/reel ka link/],
      ['ah_offer:order:followers:instagram', /username ya profile link/],
      ['ah_offer:order:followers:youtube', /channel ka link/],
    ];
    for (const [id, pattern] of cases) {
      const { sent, deps } = createHarness({ interactiveReplyId: id });
      await handleOfferMenu(deps);
      expect(sent).toHaveLength(1);
      expect(sent[0].args.text).toMatch(pattern);
      expect(sent[0].args.text).not.toMatch(/\d{7,}/);
    }
  });
});

describe('handleOfferMenu — send failure', () => {
  it('tries exactly one fallback text and still consumes', async () => {
    const fallbackTexts: string[] = [];
    const { deps } = createHarness({
      interactiveReplyId: 'Order Now',
      sendButtons: async () => {
        throw new Error('meta down');
      },
      sendText: async (text: string) => {
        fallbackTexts.push(text);
      },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(handleOfferMenu(deps)).resolves.toEqual({ consumed: true });
    expect(fallbackTexts).toHaveLength(1);
    expect(fallbackTexts[0]).toContain(STORE_URL);
  });

  it('still consumes when the fallback also fails', async () => {
    let attempts = 0;
    const { deps } = createHarness({
      interactiveReplyId: 'ah_offer:order:likes:tiktok',
      sendText: async () => {
        attempts += 1;
        throw new Error('meta down');
      },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(handleOfferMenu(deps)).resolves.toEqual({ consumed: true });
    // Primary text + exactly one fallback attempt.
    expect(attempts).toBe(2);
  });
});
