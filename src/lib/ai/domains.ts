/**
 * Manager domains for the HEAD → MANAGER → AGENT hierarchy.
 *
 * Pure constants — no imports — so the Settings dashboard (a client
 * component) can use them without pulling in the server-side
 * hierarchy runtime (`src/lib/ai/hierarchy.ts`, which loads keys and
 * calls providers). The server modules import from here.
 */

export const MANAGER_DOMAINS = [
  'sales',
  'support',
  'follow_ups',
  'orders',
  'deals',
] as const

export type ManagerDomain = (typeof MANAGER_DOMAINS)[number]

export const MANAGER_DOMAIN_LABELS: Record<ManagerDomain, string> = {
  sales: 'Sales',
  support: 'Support',
  follow_ups: 'Follow-ups',
  orders: 'Orders',
  deals: 'Deals',
}

export function isManagerDomain(value: unknown): value is ManagerDomain {
  return (
    typeof value === 'string' &&
    (MANAGER_DOMAINS as readonly string[]).includes(value)
  )
}
