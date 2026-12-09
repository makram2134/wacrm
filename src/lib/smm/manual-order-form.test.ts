import { describe, it, expect } from 'vitest';
import {
  buildManualOrderPayload,
  canSaveManualOrder,
  collectLinksFromMessages,
  isValidServiceLinkUrl,
} from './manual-order-form';

describe('collectLinksFromMessages', () => {
  it('pulls URLs from message text, newest first, deduped', () => {
    expect(
      collectLinksFromMessages([
        { content_text: 'yeh raha link https://vt.tiktok.com/ZSG1WXQKD/' },
        { content_text: 'aur yeh https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
        { content_text: 'dobara https://vt.tiktok.com/ZSG1WXQKD/' },
        { content_text: 'koi link nahi hai' },
        { content_text: null },
        {},
      ])
    ).toEqual([
      'https://vt.tiktok.com/ZSG1WXQKD/',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ]);
  });

  it('skips payment links — they are never service links', () => {
    expect(
      collectLinksFromMessages([
        {
          content_text:
            'payment https://www.jazzcash.com.pk/pay/abc aur link https://vm.tiktok.com/ZMabc123/',
        },
      ])
    ).toEqual(['https://vm.tiktok.com/ZMabc123/']);
  });

  it('returns an empty list when no message carries a link', () => {
    expect(collectLinksFromMessages([])).toEqual([]);
    expect(collectLinksFromMessages([{ content_text: '' }])).toEqual([]);
  });
});

describe('isValidServiceLinkUrl', () => {
  it('accepts http(s) URLs and trims surrounding whitespace', () => {
    expect(isValidServiceLinkUrl('https://vt.tiktok.com/ZSG1WXQKD/')).toBe(
      true
    );
    expect(isValidServiceLinkUrl('  http://example.com/x  ')).toBe(true);
  });

  it('rejects empty, relative and non-http(s) values', () => {
    expect(isValidServiceLinkUrl('')).toBe(false);
    expect(isValidServiceLinkUrl('   ')).toBe(false);
    expect(isValidServiceLinkUrl('not a link')).toBe(false);
    expect(isValidServiceLinkUrl('www.tiktok.com/@user')).toBe(false);
    expect(isValidServiceLinkUrl('ftp://example.com/file')).toBe(false);
  });
});

describe('canSaveManualOrder', () => {
  it('needs both a conversation and a valid link', () => {
    expect(
      canSaveManualOrder('conv-1', 'https://vt.tiktok.com/ZSG1WXQKD/')
    ).toBe(true);
    expect(canSaveManualOrder(null, 'https://vt.tiktok.com/ZSG1WXQKD/')).toBe(
      false
    );
    expect(canSaveManualOrder('', 'https://vt.tiktok.com/ZSG1WXQKD/')).toBe(
      false
    );
    expect(canSaveManualOrder('conv-1', '')).toBe(false);
    expect(canSaveManualOrder('conv-1', 'not a link')).toBe(false);
  });
});

describe('buildManualOrderPayload', () => {
  it('sends conversation_id + service_link, trimmed', () => {
    expect(
      buildManualOrderPayload('conv-1', '  https://vt.tiktok.com/ZSG1WXQKD/  ')
    ).toEqual({
      conversation_id: 'conv-1',
      service_link: 'https://vt.tiktok.com/ZSG1WXQKD/',
    });
  });

  it('includes panel_order_id only when given', () => {
    expect(
      buildManualOrderPayload(
        'conv-1',
        'https://vt.tiktok.com/ZSG1WXQKD/',
        '1785119'
      )
    ).toEqual({
      conversation_id: 'conv-1',
      service_link: 'https://vt.tiktok.com/ZSG1WXQKD/',
      panel_order_id: '1785119',
    });
    expect(
      buildManualOrderPayload('conv-1', 'https://vt.tiktok.com/ZSG1WXQKD/', '')
    ).toEqual({
      conversation_id: 'conv-1',
      service_link: 'https://vt.tiktok.com/ZSG1WXQKD/',
    });
    expect(
      buildManualOrderPayload(
        'conv-1',
        'https://vt.tiktok.com/ZSG1WXQKD/',
        '   '
      )
    ).toEqual({
      conversation_id: 'conv-1',
      service_link: 'https://vt.tiktok.com/ZSG1WXQKD/',
    });
  });
});
