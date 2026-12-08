import { describe, it, expect } from 'vitest';
import {
  buildWinnerCode,
  performDraw,
  pickWinner,
  type LuckyDrawRow,
  type LuckyDrawStore,
} from './lucky-draw';

function makeDraw(overrides: Partial<LuckyDrawRow> = {}): LuckyDrawRow {
  return {
    id: 'draw-1',
    account_id: 'acct-1',
    broadcast_id: 'broadcast-1',
    status: 'open',
    winner_contact_id: null,
    promo_code_id: null,
    created_at: '2026-12-01T00:00:00.000Z',
    drawn_at: null,
    ...overrides,
  };
}

class FakeStore implements LuckyDrawStore {
  draw: LuckyDrawRow | null;
  responders: string[];
  promoCodes: { code: string; discount_value: number; max_uses: number }[] = [];

  constructor(draw: LuckyDrawRow | null, responders: string[]) {
    this.draw = draw;
    this.responders = responders;
  }

  async list(): Promise<LuckyDrawRow[]> {
    return this.draw ? [this.draw] : [];
  }

  async create(input: {
    account_id: string;
    broadcast_id: string | null;
  }): Promise<LuckyDrawRow> {
    this.draw = makeDraw({ ...input, id: 'draw-new' });
    return this.draw;
  }

  async get(): Promise<LuckyDrawRow | null> {
    return this.draw;
  }

  async listResponders(): Promise<string[]> {
    return [...this.responders];
  }

  async createPromoCode(input: {
    account_id: string;
    code: string;
    discount_value: number;
    expires_at: string;
    max_uses: number;
  }): Promise<{ id: string; code: string }> {
    this.promoCodes.push({
      code: input.code,
      discount_value: input.discount_value,
      max_uses: input.max_uses,
    });
    return { id: `promo-${this.promoCodes.length}`, code: input.code };
  }

  async markDrawn(
    _id: string,
    _accountId: string,
    winnerContactId: string,
    promoCodeId: string,
    drawnAt: string
  ): Promise<LuckyDrawRow | null> {
    if (!this.draw) return null;
    this.draw = {
      ...this.draw,
      status: 'drawn',
      winner_contact_id: winnerContactId,
      promo_code_id: promoCodeId,
      drawn_at: drawnAt,
    };
    return this.draw;
  }
}

describe('pickWinner', () => {
  it('picks a responder from the list', () => {
    const responders = ['contact-1', 'contact-2', 'contact-3'];
    for (let i = 0; i < 20; i += 1) {
      expect(responders).toContain(pickWinner(responders));
    }
  });

  it('picks the only responder when there is one', () => {
    expect(pickWinner(['contact-1'])).toBe('contact-1');
  });

  it('throws on an empty list', () => {
    expect(() => pickWinner([])).toThrow('no responders');
  });
});

describe('buildWinnerCode', () => {
  it('is LUCKY- plus 6 uppercase hex chars', () => {
    expect(buildWinnerCode()).toMatch(/^LUCKY-[0-9A-F]{6}$/);
  });
});

describe('performDraw', () => {
  const now = new Date('2026-12-08T00:00:00.000Z');

  it('draws a winner, creates a single-use 10% code and marks drawn', async () => {
    const store = new FakeStore(makeDraw(), ['contact-1', 'contact-2']);
    const result = await performDraw(store, {
      drawId: 'draw-1',
      accountId: 'acct-1',
      now,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(['contact-1', 'contact-2']).toContain(result.winnerContactId);
      expect(result.promoCode).toMatch(/^LUCKY-[0-9A-F]{6}$/);
      expect(result.draw.status).toBe('drawn');
      expect(result.draw.winner_contact_id).toBe(result.winnerContactId);
      expect(result.draw.drawn_at).toBe('2026-12-08T00:00:00.000Z');
    }
    expect(store.promoCodes).toHaveLength(1);
    expect(store.promoCodes[0].discount_value).toBe(10);
    expect(store.promoCodes[0].max_uses).toBe(1);
  });

  it('rejects a draw that is already drawn or cancelled', async () => {
    const drawn = new FakeStore(makeDraw({ status: 'drawn' }), ['contact-1']);
    expect(
      await performDraw(drawn, { drawId: 'draw-1', accountId: 'acct-1', now })
    ).toEqual({ ok: false, reason: 'already_drawn' });

    const cancelled = new FakeStore(makeDraw({ status: 'cancelled' }), [
      'contact-1',
    ]);
    expect(
      await performDraw(cancelled, {
        drawId: 'draw-1',
        accountId: 'acct-1',
        now,
      })
    ).toEqual({ ok: false, reason: 'cancelled' });
  });

  it('rejects a draw with no responders and a draw with no broadcast', async () => {
    const empty = new FakeStore(makeDraw(), []);
    expect(
      await performDraw(empty, { drawId: 'draw-1', accountId: 'acct-1', now })
    ).toEqual({ ok: false, reason: 'no_responders' });

    const noBroadcast = new FakeStore(makeDraw({ broadcast_id: null }), [
      'contact-1',
    ]);
    expect(
      await performDraw(noBroadcast, {
        drawId: 'draw-1',
        accountId: 'acct-1',
        now,
      })
    ).toEqual({ ok: false, reason: 'no_responders' });
    expect(noBroadcast.promoCodes).toHaveLength(0);
  });

  it('rejects a missing draw', async () => {
    const store = new FakeStore(null, ['contact-1']);
    expect(
      await performDraw(store, { drawId: 'draw-1', accountId: 'acct-1', now })
    ).toEqual({ ok: false, reason: 'not_found' });
  });
});
