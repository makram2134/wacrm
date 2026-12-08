/**
 * WhatsApp Flows order form (Phase 6, Worker D, feature 2).
 *
 * Builds the order-form flow DEFINITION — a plain object in the same
 * shape `/api/flows` accepts (name, trigger, entry_node_id, nodes[])
 * — using ONLY the existing engine's node types (start, send_list,
 * collect_input, send_message, handoff, end). Nothing here edits
 * the engine or the existing flow routes; the API route inserts the
 * definition through the service-role client exactly like the
 * template-clone path in `/api/flows` POST does.
 *
 * Shape of the form:
 *   start → service picker (send_list of categories, ≤10 rows — the
 *   Meta cap) → per-category service list (send_list, prices from
 *   the verified store list ONLY, never invented) → collect
 *   quantity → collect name → collect phone → confirmation
 *   (send_message, interpolating {{vars.*}} — the engine
 *   interpolates every customer-visible string) → handoff → end.
 *
 * ENGINE GAPS / HONEST LIMITS (no engine change was made to paper
 * over these):
 *   1. `collect_input` validation is ACCEPTED on the config but
 *      IGNORED by the v1.5 runner (see types.ts) — quantity and
 *      phone are captured as free text and the agent must confirm
 *      them at handoff. No numeric/phone enforcement exists until
 *      the engine's v2 validation lands.
 *   2. There is NO `create_order` node type — the flow cannot
 *      create a real order by itself. It ends in `handoff` and the
 *      agent confirms the order (priced from src/lib/store-prices.ts)
 *      exactly like the voice-ordering draft flow does. Never
 *      auto-confirm an order from a flow run.
 *   3. The service picker is static: services are baked into the
 *      definition at creation time from the live store list. If a
 *      price changes, the flow must be re-created (same as the
 *      starter templates).
 *   4. A tapped list row / button is NOT stored in flow_runs.vars —
 *      the engine routes on reply_id only. The confirmation message
 *      therefore cannot name the chosen service from a var; the
 *      agent reads it from the thread at handoff.
 */

import type { StorePriceEntry } from '@/lib/store-prices';
import {
  validateFlowForActivation,
  type ValidationIssue,
} from '@/lib/flows/validate';

export type OrderFormNodeType =
  | 'start'
  | 'send_list'
  | 'collect_input'
  | 'send_message'
  | 'handoff'
  | 'end';

export interface OrderFormNode {
  node_key: string;
  node_type: OrderFormNodeType;
  config: Record<string, unknown>;
}

export interface OrderFormDefinition {
  name: string;
  description: string;
  trigger_type: 'keyword';
  trigger_config: { keywords: string[]; match_type: 'contains' };
  entry_node_id: 'start';
  nodes: OrderFormNode[];
}

/** Keywords that start the order form from a customer message. */
export const ORDER_FORM_TRIGGER_KEYWORDS = [
  'order',
  'buy',
  'place order',
  'i want to order',
];

/** Customer-facing copy. The API route overrides these with the
 *  `Ops.orderForm.*` translations when they resolve; the English
 *  defaults below keep the builder pure and unit-testable. */
export interface OrderFormTexts {
  /** send_list body on the category picker. */
  pickCategory: string;
  pickCategoryButton: string;
  /** send_list body on each per-category service list. */
  pickService: string;
  pickServiceButton: string;
  quantityPrompt: string;
  namePrompt: string;
  phonePrompt: string;
  /** Confirmation text — {{vars.*}} interpolated by the engine. */
  confirmText: string;
  handoffNote: string;
}

export const DEFAULT_ORDER_FORM_TEXTS: OrderFormTexts = {
  pickCategory:
    'What would you like to order? Pick a category first and I will show you the services.',
  pickCategoryButton: 'Categories',
  pickService: 'Pick a service — prices are shown next to each one.',
  pickServiceButton: 'Services',
  quantityPrompt: 'How many do you need? Reply with a number (e.g. 1).',
  namePrompt: 'Thanks! What is your full name for the order?',
  phonePrompt:
    'And your phone number, so we can confirm the order with you?',
  confirmText:
    'Here is your order so far:\nQuantity: {{vars.order_quantity}}\nName: {{vars.order_name}}\nPhone: {{vars.order_phone}}\n\nAn agent will confirm the service, price and payment with you shortly. Reply here if anything needs changing.',
  handoffNote: 'Order-form completed — confirm price/payment with customer.',
};

/** Meta caps (mirrored in validate.ts): list row title ≤24 chars,
 *  description ≤72 chars, ≤10 rows per send_list. */
export const ORDER_FORM_LIST_TITLE_MAX = 24;
export const ORDER_FORM_LIST_DESCRIPTION_MAX = 72;
export const ORDER_FORM_LIST_ROWS_MAX = 10;

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** "Rs 150" / "Rs 459 / Rs 589 / Rs 659" — from the verified list. */
export function formatServicePrice(entry: StorePriceEntry): string {
  return `Rs ${entry.prices.join(' / Rs ')}`;
}

/**
 * Group entries by category, preserving first-seen order. Categories
 * with no services are dropped; a category with more than 10
 * services is capped at 10 rows (Meta's send_list cap) and the rest
 * are reported in `droppedServices` so the caller knows the form is
 * incomplete for that category.
 */
export function groupServicesByCategory(
  entries: readonly StorePriceEntry[],
): {
  categories: Array<{ category: string; services: StorePriceEntry[] }>;
  droppedServices: string[];
} {
  const byCategory = new Map<string, StorePriceEntry[]>();
  for (const entry of entries) {
    const list = byCategory.get(entry.category) ?? [];
    list.push(entry);
    byCategory.set(entry.category, list);
  }
  const categories: Array<{ category: string; services: StorePriceEntry[] }> =
    [];
  const droppedServices: string[] = [];
  for (const [category, services] of byCategory) {
    if (services.length === 0) continue;
    const kept = services.slice(0, ORDER_FORM_LIST_ROWS_MAX);
    for (const s of services.slice(ORDER_FORM_LIST_ROWS_MAX)) {
      droppedServices.push(s.name);
    }
    categories.push({ category, services: kept });
  }
  return { categories, droppedServices };
}

export interface OrderFormBuildResult {
  definition: OrderFormDefinition;
  /** Services that did not fit the 10-row Meta cap in their category. */
  droppedServices: string[];
  /** Validation issues for the built definition (empty = activatable). */
  issues: ValidationIssue[];
}

/**
 * Pure: build the order-form flow definition from the verified
 * store price list. Returns the definition plus any services that
 * could not fit and any validation issues (the API route rejects
 * the create when `issues` contains an error).
 */
export function buildOrderFormFlowDefinition(
  entries: readonly StorePriceEntry[],
  texts: OrderFormTexts = DEFAULT_ORDER_FORM_TEXTS,
): OrderFormBuildResult {
  const { categories, droppedServices } = groupServicesByCategory(entries);

  const nodes: OrderFormNode[] = [
    {
      node_key: 'start',
      node_type: 'start',
      config: { next_node_key: 'pick_category' },
    },
    {
      node_key: 'pick_category',
      node_type: 'send_list',
      config: {
        text: texts.pickCategory,
        button_label: texts.pickCategoryButton,
        sections: [
          {
            rows: categories.map(({ category }) => ({
              reply_id: `cat:${slugify(category)}`,
              title: truncate(category, ORDER_FORM_LIST_TITLE_MAX),
              next_node_key: `services_${slugify(category)}`,
            })),
          },
        ],
      },
    },
  ];

  for (const { category, services } of categories) {
    const key = `services_${slugify(category)}`;
    nodes.push({
      node_key: key,
      node_type: 'send_list',
      config: {
        text: texts.pickService,
        button_label: texts.pickServiceButton,
        sections: [
          {
            title: truncate(category, ORDER_FORM_LIST_TITLE_MAX),
            rows: services.map((service) => ({
              reply_id: `svc:${slugify(service.name)}`,
              title: truncate(service.name, ORDER_FORM_LIST_TITLE_MAX),
              description: truncate(
                formatServicePrice(service),
                ORDER_FORM_LIST_DESCRIPTION_MAX,
              ),
              next_node_key: 'collect_quantity',
            })),
          },
        ],
      },
    });
  }

  // Every service row lands here. The tapped service is visible to
  // the agent in the thread (the list reply), but the engine does
  // NOT store it in flow_runs.vars — list/button taps carry only
  // reply_id, so there is no `order_service` var to interpolate in
  // the confirmation below. The quantity/name/phone captures ARE
  // stored in vars. If a future engine version stores the tapped
  // reply title in vars, the confirmation can name the service.
  nodes.push(
    {
      node_key: 'collect_quantity',
      node_type: 'collect_input',
      config: {
        prompt_text: texts.quantityPrompt,
        var_key: 'order_quantity',
        validation: 'regex',
        regex: '^[1-9][0-9]*$',
        next_node_key: 'collect_name',
      },
    },
    {
      node_key: 'collect_name',
      node_type: 'collect_input',
      config: {
        prompt_text: texts.namePrompt,
        var_key: 'order_name',
        next_node_key: 'collect_phone',
      },
    },
    {
      node_key: 'collect_phone',
      node_type: 'collect_input',
      config: {
        prompt_text: texts.phonePrompt,
        var_key: 'order_phone',
        validation: 'phone',
        next_node_key: 'confirm',
      },
    },
    {
      node_key: 'confirm',
      node_type: 'send_message',
      config: {
        text: texts.confirmText,
        next_node_key: 'handoff',
      },
    },
    {
      node_key: 'handoff',
      node_type: 'handoff',
      config: { note: texts.handoffNote },
    },
    { node_key: 'end', node_type: 'end', config: {} },
  );

  const definition: OrderFormDefinition = {
    name: 'Order form',
    description:
      'Customer order form: pick a service, quantity, name and phone, then hand off to an agent to confirm price and payment.',
    trigger_type: 'keyword',
    trigger_config: {
      keywords: ORDER_FORM_TRIGGER_KEYWORDS,
      match_type: 'contains',
    },
    entry_node_id: 'start',
    nodes,
  };

  const issues = validateFlowForActivation(
    {
      name: definition.name,
      trigger_type: definition.trigger_type,
      trigger_config: definition.trigger_config,
      entry_node_id: definition.entry_node_id,
    },
    definition.nodes.map((n) => ({
      node_key: n.node_key,
      node_type: n.node_type,
      config: n.config,
    })),
  );

  return { definition, droppedServices, issues };
}
