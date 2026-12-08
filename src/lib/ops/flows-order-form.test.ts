import { describe, it, expect } from 'vitest';

import {
  buildOrderFormFlowDefinition,
  formatServicePrice,
  groupServicesByCategory,
  ORDER_FORM_TRIGGER_KEYWORDS,
} from './flows-order-form';
import { FALLBACK_PRICES, type StorePriceEntry } from '@/lib/store-prices';

const entries: StorePriceEntry[] = [
  { category: 'TikTok', name: 'TikTok 1000 Likes', prices: [150] },
  { category: 'TikTok', name: 'TikTok 1000 Followers', prices: [459, 589, 659] },
  { category: 'Instagram', name: 'Instagram 1000 Followers', prices: [919] },
];

describe('formatServicePrice', () => {
  it('joins tiers from the verified list only', () => {
    expect(formatServicePrice(entries[1])).toBe('Rs 459 / Rs 589 / Rs 659');
    expect(formatServicePrice(entries[0])).toBe('Rs 150');
  });
});

describe('groupServicesByCategory', () => {
  it('groups by category preserving order', () => {
    const { categories, droppedServices } = groupServicesByCategory(entries);
    expect(categories.map((c) => c.category)).toEqual(['TikTok', 'Instagram']);
    expect(categories[0].services).toHaveLength(2);
    expect(droppedServices).toEqual([]);
  });

  it('caps a category at 10 rows and reports the dropped services', () => {
    const many: StorePriceEntry[] = Array.from({ length: 12 }, (_, i) => ({
      category: 'TikTok',
      name: `TikTok Service ${i + 1}`,
      prices: [100 + i],
    }));
    const { categories, droppedServices } = groupServicesByCategory(many);
    expect(categories[0].services).toHaveLength(10);
    expect(droppedServices).toEqual(['TikTok Service 11', 'TikTok Service 12']);
  });
});

describe('buildOrderFormFlowDefinition', () => {
  it('builds a validatable definition from the store list', () => {
    const { definition, droppedServices, issues } =
      buildOrderFormFlowDefinition(entries);
    expect(droppedServices).toEqual([]);
    expect(issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(definition.trigger_type).toBe('keyword');
    expect(definition.trigger_config.keywords).toEqual(
      ORDER_FORM_TRIGGER_KEYWORDS,
    );
    expect(definition.entry_node_id).toBe('start');

    const keys = definition.nodes.map((n) => n.node_key);
    expect(keys).toContain('pick_category');
    expect(keys).toContain('services_tiktok');
    expect(keys).toContain('services_instagram');
    expect(keys).toContain('collect_quantity');
    expect(keys).toContain('collect_name');
    expect(keys).toContain('collect_phone');
    expect(keys).toContain('confirm');
    expect(keys).toContain('handoff');
    expect(keys).toContain('end');
  });

  it('uses only existing engine node types', () => {
    const { definition } = buildOrderFormFlowDefinition(FALLBACK_PRICES);
    const allowed = new Set([
      'start',
      'send_list',
      'collect_input',
      'send_message',
      'handoff',
      'end',
    ]);
    for (const node of definition.nodes) {
      expect(allowed.has(node.node_type)).toBe(true);
    }
  });

  it('builds a validatable definition from the full fallback price list', () => {
    const { definition, issues } =
      buildOrderFormFlowDefinition(FALLBACK_PRICES);
    expect(issues.filter((i) => i.severity === 'error')).toEqual([]);
    // One send_list per category (6 categories in the fallback list).
    const lists = definition.nodes.filter((n) => n.node_type === 'send_list');
    expect(lists).toHaveLength(7); // category picker + 6 service lists
    for (const list of lists) {
      const sections = list.config.sections as Array<{ rows: unknown[] }>;
      const total = sections.reduce((sum, s) => sum + s.rows.length, 0);
      expect(total).toBeLessThanOrEqual(10);
    }
  });

  it('never interpolates a var no node sets', () => {
    const { definition } = buildOrderFormFlowDefinition(entries);
    const confirm = definition.nodes.find((n) => n.node_key === 'confirm');
    const text = (confirm?.config as { text: string }).text;
    // order_service is never captured (list taps carry reply_id only).
    expect(text).not.toContain('order_service');
    expect(text).toContain('{{vars.order_quantity}}');
    expect(text).toContain('{{vars.order_name}}');
    expect(text).toContain('{{vars.order_phone}}');
  });

  it('collects quantity with a numeric regex and phone with phone validation', () => {
    const { definition } = buildOrderFormFlowDefinition(entries);
    const qty = definition.nodes.find((n) => n.node_key === 'collect_quantity');
    expect((qty?.config as Record<string, unknown>).var_key).toBe(
      'order_quantity',
    );
    expect((qty?.config as Record<string, unknown>).regex).toBe('^[1-9][0-9]*$');
    const phone = definition.nodes.find((n) => n.node_key === 'collect_phone');
    expect((phone?.config as Record<string, unknown>).validation).toBe('phone');
  });
});
