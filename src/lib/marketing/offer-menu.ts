/**
 * Stateless "Order Now / See Prices" offer-menu handler.
 *
 * The approved marketing templates carry quick-reply buttons titled
 * "Order Now" and "See Prices" with NO payload, so Meta reports the
 * tap with `interactiveReplyId` equal to the button title itself —
 * and until now nothing answered those taps. This handler is wired
 * into the webhook's inbound dispatch BEFORE flows / automations /
 * AI: a matched input is consumed here with exactly one outbound
 * message, everything else falls through untouched.
 *
 * Stateless by design: every step encodes its position in the
 * interactive reply id (`ah_offer:...`), so no DB row or session is
 * needed between taps:
 *
 *   Order Now ──▶ buttons: Likes / Followers / Views
 *                   └─▶ list: TikTok / Instagram / YouTube / Facebook
 *                         └─▶ detail buttons: Order Karna Hai /
 *                               Other Services / See Prices
 *                               └─▶ text prompt asking for quantity
 *                                     + link/username
 *   See Prices ─▶ banner image + store link + Order Now button
 *
 * Hard rules (same as the rest of the bot):
 *   - Prices are NEVER invented. A price is quoted only when the
 *     exact verified entry exists in the store price list (live list
 *     first, baked-in FALLBACK_PRICES entry second). Services with
 *     no verified price (Facebook Likes/Views, YouTube Views) get
 *     "confirm kar lein" wording and the store link — no number.
 *   - Payment account numbers are NEVER sent here. The copy only
 *     promises that payment details follow after confirmation; the
 *     locked payment-details path owns the actual numbers.
 *   - Only TikTok Likes may mention a Lifetime Guarantee option.
 */
import {
  FALLBACK_PRICES,
  getStorePrices,
  type StorePriceEntry,
} from '../store-prices';
import {
  engineSendInteractiveButtons,
  engineSendInteractiveList,
  engineSendText,
} from '../flows/meta-send';
import { supabaseAdmin } from '../flows/admin-client';

const STORE_URL = 'https://ah-vision-store.vercel.app/';
const FOOTER_TEXT = 'AH Vision Store • 24/7 Support';

/**
 * Last-resort banner for the See Prices message, used when the
 * account's welcome flow has no usable header image (or the lookup
 * fails for any reason).
 */
const FALLBACK_BANNER_URL =
  'https://wzxdmaknryhdcolrzert.supabase.co/storage/v1/object/public/flow-media/account-ad068b8d-7056-462f-b3f6-13add06a9e58/1796826788775-ah-vision-store-welcome-banner.jpg';

type OfferType = 'likes' | 'followers' | 'views';
type OfferPlatform = 'tiktok' | 'instagram' | 'youtube' | 'facebook';

type OfferAction =
  | { kind: 'menu' }
  | { kind: 'prices' }
  | { kind: 'type'; type: OfferType }
  | { kind: 'detail'; type: OfferType; platform: OfferPlatform }
  | { kind: 'order'; type: OfferType; platform: OfferPlatform };

const TYPES: OfferType[] = ['likes', 'followers', 'views'];
const PLATFORMS: OfferPlatform[] = [
  'tiktok',
  'instagram',
  'youtube',
  'facebook',
];

const PLATFORM_LABEL: Record<OfferPlatform, string> = {
  tiktok: 'TikTok',
  instagram: 'Instagram',
  youtube: 'YouTube',
  facebook: 'Facebook',
};

const TYPE_EMOJI: Record<OfferType, string> = {
  likes: '👍',
  followers: '👥',
  views: '👀',
};

/**
 * Exact verified price-entry name per type/platform, or null when
 * there is NO verified price for that combination — those must never
 * be quoted a number.
 */
const PRICE_ENTRY_NAME: Record<
  OfferType,
  Record<OfferPlatform, string | null>
> = {
  likes: {
    tiktok: 'TikTok 1000 Likes',
    instagram: 'Instagram 1000 Likes',
    youtube: 'YouTube 1000 Likes',
    facebook: null,
  },
  followers: {
    tiktok: 'TikTok 1000 Followers',
    instagram: 'Instagram 1000 Followers',
    youtube: 'YouTube 1000 Subscribers',
    facebook: 'Facebook 1000 Followers Page',
  },
  views: {
    tiktok: 'TikTok 1000 Views',
    instagram: 'Instagram 1000 Views',
    youtube: null,
    facebook: null,
  },
};

/** Customer-facing service noun ("YouTube Subscribers", not Followers). */
function serviceNoun(type: OfferType, platform: OfferPlatform): string {
  if (type === 'followers' && platform === 'youtube') return 'Subscribers';
  if (type === 'followers' && platform === 'facebook') return 'Page Followers';
  if (type === 'likes') return 'Likes';
  if (type === 'followers') return 'Followers';
  return 'Views';
}

function serviceLabel(type: OfferType, platform: OfferPlatform): string {
  return `${PLATFORM_LABEL[platform]} ${serviceNoun(type, platform)}`;
}

/** What the customer must send us to place the order, per service. */
function orderTarget(type: OfferType, platform: OfferPlatform): string {
  const label = PLATFORM_LABEL[platform];
  if (type === 'followers') {
    if (platform === 'youtube') return 'Apne YouTube channel ka link ya naam';
    if (platform === 'facebook') return 'Apne Facebook page ka link ya naam';
    return `Apna ${label} username ya profile link`;
  }
  if (type === 'likes' && platform === 'instagram') {
    return 'Apni Instagram post/reel ka link';
  }
  if (type === 'likes' && platform === 'facebook') {
    return 'Apni Facebook post/video ka link';
  }
  return `Apni ${label} video ka link`;
}

// ------------------------------------------------------------
// Input matching
// ------------------------------------------------------------

const TYPE_ID_RE = /^ah_offer:(likes|followers|views)$/;
const DETAIL_ID_RE =
  /^ah_offer:(likes|followers|views):(tiktok|instagram|youtube|facebook)$/;
const ORDER_ID_RE =
  /^ah_offer:order:(likes|followers|views):(tiktok|instagram|youtube|facebook)$/;

function parseAction(
  interactiveReplyId: string | null | undefined,
  text: string | null | undefined
): OfferAction | null {
  // Template quick replies carry no payload: Meta reports the tap
  // with the button title as the reply id, matched EXACTLY.
  if (interactiveReplyId === 'Order Now') return { kind: 'menu' };
  if (interactiveReplyId === 'See Prices') return { kind: 'prices' };
  if (interactiveReplyId === 'ah_offer:restart') return { kind: 'menu' };
  if (interactiveReplyId) {
    const order = ORDER_ID_RE.exec(interactiveReplyId);
    if (order) {
      return {
        kind: 'order',
        type: order[1] as OfferType,
        platform: order[2] as OfferPlatform,
      };
    }
    const detail = DETAIL_ID_RE.exec(interactiveReplyId);
    if (detail) {
      return {
        kind: 'detail',
        type: detail[1] as OfferType,
        platform: detail[2] as OfferPlatform,
      };
    }
    const type = TYPE_ID_RE.exec(interactiveReplyId);
    if (type) return { kind: 'type', type: type[1] as OfferType };
  }

  // Bonus: the same words typed exactly (trimmed, lowercased,
  // trailing .!? ignored). Anything longer is normal chat and must
  // fall through to flows/automations/AI untouched.
  if (text) {
    const normalized = text
      .trim()
      .toLowerCase()
      .replace(/[.?!]+$/, '')
      .trim();
    if (normalized === 'order now') return { kind: 'menu' };
    if (normalized === 'see prices') return { kind: 'prices' };
  }

  return null;
}

/** True when this inbound belongs to the offer menu (see header). */
export function isOfferMenuInput(
  interactiveReplyId: string | null | undefined,
  text: string | null | undefined
): boolean {
  return parseAction(interactiveReplyId, text) !== null;
}

// ------------------------------------------------------------
// Prices + banner resolution (never throws)
// ------------------------------------------------------------

function formatRs(price: number): string {
  return `Rs ${price.toLocaleString('en-US')}`;
}

/**
 * Verified prices for one service, or null when there is no verified
 * price. Exact entry-name lookup in the supplied list first, then
 * the baked-in FALLBACK_PRICES entry — never a fuzzy match, never a
 * guessed number.
 */
function lookupPrices(
  entries: StorePriceEntry[],
  type: OfferType,
  platform: OfferPlatform
): number[] | null {
  const entryName = PRICE_ENTRY_NAME[type][platform];
  if (!entryName) return null;
  const entry =
    entries.find((e) => e.name === entryName) ??
    FALLBACK_PRICES.find((e) => e.name === entryName);
  if (!entry) return null;
  const prices = [
    ...new Set(entry.prices.filter((p) => Number.isFinite(p) && p > 0)),
  ].sort((a, b) => a - b);
  return prices.length > 0 ? prices : null;
}

/**
 * The welcome banner the customer already sees: the header image on
 * the account's active first-inbound (welcome) flow's send_buttons
 * node. Any failure or missing value falls back to the known banner
 * URL so See Prices always carries an image.
 */
async function defaultBannerUrl(accountId: string): Promise<string> {
  try {
    const db = supabaseAdmin();
    const { data: flows, error: flowErr } = await db
      .from('flows')
      .select('id')
      .eq('account_id', accountId)
      .eq('status', 'active')
      .eq('trigger_type', 'first_inbound_message')
      .order('created_at', { ascending: true })
      .limit(1);
    if (flowErr || !flows?.length) return FALLBACK_BANNER_URL;

    const { data: nodes, error: nodeErr } = await db
      .from('flow_nodes')
      .select('config')
      .eq('flow_id', flows[0].id)
      .eq('node_type', 'send_buttons')
      .order('created_at', { ascending: true });
    if (nodeErr || !nodes) return FALLBACK_BANNER_URL;

    for (const node of nodes) {
      const cfg = (node.config ?? {}) as { header_image_url?: unknown };
      const url =
        typeof cfg.header_image_url === 'string'
          ? cfg.header_image_url.trim()
          : '';
      // Skip empty values and un-interpolated {{vars.*}} placeholders
      // Meta could never fetch.
      if (/^https?:\/\//.test(url) && !url.includes('{{')) return url;
    }
    return FALLBACK_BANNER_URL;
  } catch (err) {
    console.warn('[offer-menu] banner lookup failed, using fallback:', err);
    return FALLBACK_BANNER_URL;
  }
}

// ------------------------------------------------------------
// Handler
// ------------------------------------------------------------

export async function handleOfferMenu(deps: {
  accountId: string;
  userId: string;
  contactId: string;
  conversationId: string;
  interactiveReplyId: string | null;
  text: string | null;
  getPrices?: () => Promise<StorePriceEntry[]>;
  getBannerUrl?: () => Promise<string | null>;
  sendText?: (text: string) => Promise<unknown>;
  sendButtons?: (args: {
    bodyText: string;
    headerImageUrl?: string;
    footerText?: string;
    buttons: { id: string; title: string }[];
  }) => Promise<unknown>;
  sendList?: (args: {
    bodyText: string;
    buttonLabel: string;
    footerText?: string;
    sections: {
      title?: string;
      rows: { id: string; title: string; description?: string }[];
    }[];
  }) => Promise<unknown>;
}): Promise<{ consumed: boolean }> {
  const action = parseAction(deps.interactiveReplyId, deps.text);
  if (!action) return { consumed: false };

  const { accountId, userId, contactId, conversationId } = deps;
  const sendText =
    deps.sendText ??
    ((text: string) =>
      engineSendText({ accountId, userId, contactId, conversationId, text }));
  const sendButtons =
    deps.sendButtons ??
    ((args) =>
      engineSendInteractiveButtons({
        accountId,
        userId,
        contactId,
        conversationId,
        ...args,
      }));
  const sendList =
    deps.sendList ??
    ((args) =>
      engineSendInteractiveList({
        accountId,
        userId,
        contactId,
        conversationId,
        ...args,
      }));

  const resolvePrices = async (): Promise<StorePriceEntry[]> => {
    try {
      return deps.getPrices
        ? await deps.getPrices()
        : await getStorePrices().catch(() => FALLBACK_PRICES);
    } catch (err) {
      console.warn('[offer-menu] price lookup failed, using fallback:', err);
      return FALLBACK_PRICES;
    }
  };

  const resolveBannerUrl = async (): Promise<string> => {
    try {
      const url = deps.getBannerUrl
        ? await deps.getBannerUrl()
        : await defaultBannerUrl(accountId);
      return url?.trim() ? url.trim() : FALLBACK_BANNER_URL;
    } catch (err) {
      console.warn('[offer-menu] banner lookup failed, using fallback:', err);
      return FALLBACK_BANNER_URL;
    }
  };

  /** The single primary outbound message for this action. */
  const sendPrimary = async (): Promise<void> => {
    switch (action.kind) {
      case 'menu': {
        await sendButtons({
          bodyText:
            'Assalam-o-Alaikum! 👋\n\n' +
            'AH Vision Store mein khush amdeed. Aap kya order karna ' +
            'chahte hain? Neeche se choose karein 👇',
          footerText: FOOTER_TEXT,
          buttons: TYPES.map((type) => ({
            id: `ah_offer:${type}`,
            title:
              type === 'likes'
                ? 'Likes'
                : type === 'followers'
                  ? 'Followers'
                  : 'Views',
          })),
        });
        return;
      }

      case 'prices': {
        await sendButtons({
          headerImageUrl: await resolveBannerUrl(),
          bodyText:
            '💰 *AH Vision Store — Prices*\n\n' +
            'Tamam services ki latest prices hamari website par ' +
            'available hain:\n' +
            `🌐 ${STORE_URL}\n\n` +
            'Wahan apni service choose karke yahin WhatsApp par order ' +
            'kar sakte hain. Koi sawal ho to bas message kar dein, ' +
            'hum madad kar dein ge. 😊',
          footerText: FOOTER_TEXT,
          buttons: [
            { id: 'Order Now', title: 'Order Now' },
            { id: 'ah_offer:restart', title: 'Other Services' },
          ],
        });
        return;
      }

      case 'type': {
        const entries = await resolvePrices();
        const noun =
          action.type === 'likes'
            ? 'Likes'
            : action.type === 'followers'
              ? 'Followers'
              : 'Views';
        await sendList({
          bodyText:
            `${TYPE_EMOJI[action.type]} *${noun}* ke liye platform ` +
            'choose karein 👇\n' +
            'Har platform ki price per 1,000 neeche di gayi hai.',
          // Meta caps the list button label at 20 chars.
          buttonLabel: 'Choose Platform',
          footerText: FOOTER_TEXT,
          sections: [
            {
              title: 'Platforms',
              rows: PLATFORMS.map((platform) => {
                const prices = lookupPrices(entries, action.type, platform);
                return {
                  id: `ah_offer:${action.type}:${platform}`,
                  title: PLATFORM_LABEL[platform],
                  description: prices
                    ? `${serviceNoun(action.type, platform)}: ` +
                      `${prices.map(formatRs).join(' / ')} per 1,000`
                    : 'Price confirm karne ke liye tap karein',
                };
              }),
            },
          ],
        });
        return;
      }

      case 'detail': {
        const entries = await resolvePrices();
        const prices = lookupPrices(entries, action.type, action.platform);
        const label = serviceLabel(action.type, action.platform);
        const noun = serviceNoun(action.type, action.platform);

        const lines = [`🛒 *${label}*`, ''];
        if (prices) {
          lines.push(
            `💰 Price: ${prices.map(formatRs).join(' / ')} per 1,000 ${noun}` +
              (prices.length > 1 ? ' (quality ke hisaab se options hain)' : '')
          );
          // Only TikTok Likes may carry a guarantee claim.
          if (action.type === 'likes' && action.platform === 'tiktok') {
            lines.push('✅ Lifetime Guarantee wala option bhi available hai.');
          }
        } else {
          lines.push(
            'Is service ki latest price website par check karein ya ' +
              'support se confirm kar lein — hum yahan ghalat price ' +
              'quote nahi karna chahte. 🙏',
            `🌐 ${STORE_URL}`
          );
        }
        lines.push(
          '',
          'Order karne ke liye quantity aur apna link/username ' +
            'bhejein. Hum confirm karke payment details bhej dein ' +
            'ge. 👍'
        );

        await sendButtons({
          bodyText: lines.join('\n'),
          footerText: FOOTER_TEXT,
          buttons: [
            {
              id: `ah_offer:order:${action.type}:${action.platform}`,
              title: 'Order Karna Hai',
            },
            { id: 'ah_offer:restart', title: 'Other Services' },
            { id: 'See Prices', title: 'See Prices' },
          ],
        });
        return;
      }

      case 'order': {
        const label = serviceLabel(action.type, action.platform);
        const noun = serviceNoun(action.type, action.platform);
        await sendText(
          `✅ *Order: ${label}*\n\n` +
            'Please ye details bhejein:\n' +
            `1️⃣ Quantity (kitne ${noun} chahiye)\n` +
            `2️⃣ ${orderTarget(action.type, action.platform)}\n\n` +
            'Details milte hi hum order confirm karke payment ' +
            'details bhej dein ge. Payment ke baad screenshot yahin ' +
            'bhej dijiye ga. Shukriya! 🙏'
        );
        return;
      }
    }
  };

  try {
    await sendPrimary();
  } catch (err) {
    // The tap is still consumed — exactly one short fallback text so
    // the customer is never left with silence, even if that fails too.
    console.error('[offer-menu] primary send failed:', err);
    try {
      await sendText(
        'Maazrat, abhi menu load nahi ho saka. 🙏 Aap hamari website ' +
          `par tamam services aur prices dekh sakte hain: ${STORE_URL} ` +
          '— ya apni required service yahin likh kar bhej dein, hum ' +
          'madad kar dein ge.'
      );
    } catch (fallbackErr) {
      console.error('[offer-menu] fallback send also failed:', fallbackErr);
    }
  }

  return { consumed: true };
}
