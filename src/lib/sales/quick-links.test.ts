import { describe, it, expect } from 'vitest';
import { orderLinkForService, qrImageUrl } from './quick-links';

describe('orderLinkForService', () => {
  it('builds a wa.me link with the order message and total', () => {
    expect(
      orderLinkForService({
        businessPhone: '+92 300 1234567',
        serviceName: 'TikTok 1000 Likes',
        quantity: 2,
        unitPriceRs: 150,
      })
    ).toBe(
      'https://wa.me/923001234567?text=' +
        encodeURIComponent(
          'Hi! I want to order TikTok 1000 Likes x2 (Rs 300). Please confirm.'
        )
    );
  });

  it('strips non-digits from the phone (+, spaces, dashes, parentheses)', () => {
    const link = orderLinkForService({
      businessPhone: '+92 (300) 123-4567',
      serviceName: 'Canva Pro (1 Month)',
      quantity: 1,
      unitPriceRs: 299,
    });
    expect(link.startsWith('https://wa.me/923001234567?text=')).toBe(true);
  });

  it('encodes spaces, & and other reserved characters in the message', () => {
    const link = orderLinkForService({
      businessPhone: '03001234567',
      serviceName: 'CapCut Pro & Canva Bundle',
      quantity: 1,
      unitPriceRs: 500,
    });
    expect(link).toContain('CapCut%20Pro%20%26%20Canva%20Bundle');
    expect(link).not.toContain(' & ');
    // Decodes back to the exact message.
    const text = new URL(link).searchParams.get('text');
    expect(text).toBe(
      'Hi! I want to order CapCut Pro & Canva Bundle x1 (Rs 500). Please confirm.'
    );
  });

  it('encodes non-ASCII service names', () => {
    const link = orderLinkForService({
      businessPhone: '03001234567',
      serviceName: 'Café Boost ☕',
      quantity: 3,
      unitPriceRs: 100,
    });
    const text = new URL(link).searchParams.get('text');
    expect(text).toBe(
      'Hi! I want to order Café Boost ☕ x3 (Rs 300). Please confirm.'
    );
  });

  it('multiplies quantity by unit price for the total', () => {
    const link = orderLinkForService({
      businessPhone: '03001234567',
      serviceName: 'TikTok 1000 Views',
      quantity: 10,
      unitPriceRs: 50,
    });
    expect(new URL(link).searchParams.get('text')).toContain('(Rs 500)');
  });
});

describe('qrImageUrl', () => {
  it('points at the QR image service with a 200x200 size', () => {
    const waLink = 'https://wa.me/923001234567?text=Hi%20there';
    expect(qrImageUrl(waLink)).toBe(
      'https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=' +
        encodeURIComponent(waLink)
    );
  });

  it('round-trips the wa.me link through the data param', () => {
    const waLink = orderLinkForService({
      businessPhone: '+92 300 1234567',
      serviceName: 'TikTok 1000 Likes & Views',
      quantity: 1,
      unitPriceRs: 150,
    });
    const data = new URL(qrImageUrl(waLink)).searchParams.get('data');
    expect(data).toBe(waLink);
  });
});
