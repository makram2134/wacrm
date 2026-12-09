import type { SupabaseClient } from '@supabase/supabase-js'
import { isMissingTableError } from '@/lib/sales/db'
import {
  generateReplyWithPool,
  generateWithCandidates,
  loadKeyPool,
  resolveKeyCandidatesPreferred,
  type PoolKey,
} from './key-pool'
import { generateReply, type GenerateArgs } from './generate'
import type { AiConfig, GenerateResult } from './types'
import {
  MANAGER_DOMAINS,
  MANAGER_DOMAIN_LABELS,
  isManagerDomain,
  type ManagerDomain,
} from './domains'

// Re-exported so existing server importers (`@/lib/ai/hierarchy`)
// keep working; the dashboard imports the pure constants from
// `./domains` directly instead (client-safe).
export { MANAGER_DOMAINS, MANAGER_DOMAIN_LABELS, isManagerDomain }
export type { ManagerDomain }

/**
 * HEAD → MANAGER → AGENT chain (Part 4: single-job agents).
 *
 * Each AI's mind IS its instruction set. The instruction sets below
 * are the defaults, written in plain language — one job per agent,
 * no overlap between agents' jobs. They are stored as editable
 * configuration (see `frag-worker3.sql`: `ai_head_instructions`,
 * `ai_managers.instructions`, `ai_agents.instruction`) so the user
 * can read each mind and change it in the dashboard; the runtime
 * loads them on every run (`loadHierarchy` /
 * `loadHeadInstructions`) and uses them when that level acts:
 *
 *   HEAD     — routing + oversight only. Receives the work, decides
 *              which manager owns it, hands it down, collects the
 *              result. Never does the small jobs itself, never skips
 *              the manager layer. The head's instructions are the
 *              routing policy the code enforces AND are passed down
 *              as context into the agent's call, so the agent knows
 *              it was routed by the head.
 *   MANAGER  — one per domain (sales, support, follow-ups, orders,
 *              deals). Distributes its domain's tasks to its agents,
 *              checks their work, escalates back to the head. Nothing
 *              outside its domain. Its instructions are loaded and
 *              passed into the agent's call as the manager's orders.
 *   AGENT    — exactly ONE job, one clear instruction, plus hard
 *              boundaries (what it must NEVER do, when to hand back
 *              to its manager instead of guessing). An agent does
 *              nothing outside its one instruction. It executes with
 *              its OWN API key; if that key hits a rate limit, ONLY
 *              that agent falls back to another key — the rest keep
 *              working on their own keys. An agent with no key runs
 *              on pool rotation — that is fine, not a failure.
 *
 * The chain (one job per agent):
 *
 *   Sales manager     → Chatter — only chats with the customer
 *                         (answers, prices from the verified store
 *                         list, proof via the automatic proof
 *                         system).
 *   Support manager   → Handoff — passes the chat to the next AI
 *                         when the job leaves chatting; works with
 *                         the Head.
 *   Follow-ups mgr    → Monitor — watches everything (order status,
 *                         follow-ups, SMM status, stalled chats)
 *                         and flags what needs attention.
 *   Orders manager    → Order Runner — runs/creates orders (owns
 *                         the payment-confirm order creation);
 *                         Completion Notifier — tells the customer
 *                         whether the order is completed or not,
 *                         from the real order/SMM status.
 *   Deals manager     → Deals Maker — makes deals by day and by
 *                         prices (verified store list + /deals).
 *
 * Routing: head → manager → agent → result back up the chain.
 * General chat goes to the Chatter (sales) — it is the front door.
 * When a job leaves chatting, the Handoff agent routes it onward
 * to the specialist agent (Order Runner, Deals Maker, Completion
 * Notifier, Monitor) or to a human. Specialist agents are also
 * addressable by name (`pickAgentByName` / `runHeadTask`'s
 * `agentName`) from their own call sites — the payment-confirm
 * flow calls the Order Runner, the SMM-status flow calls the
 * Completion Notifier — instead of going through keyword routing.
 *
 * Honest engineering notes (also shown in the dashboard):
 * per-agent keys keep failures isolated and make responses faster
 * (parallel single-purpose calls, each on its own key), but the
 * head adds a small routing step before the work starts; multiple
 * keys still do NOT make token limits unlimited — usage is
 * distributed across keys, each key still has its own quota.
 *
 * Fail-open throughout: when no hierarchy is configured at all
 * (fresh account, or the fragment not applied yet) the head answers
 * directly through the shared pool helper (`generateReplyWithPool`)
 * — today's behaviour, unchanged.
 */

// ============================================================
// Default instruction sets — the product. Professional ultra
// master prompts in JSON: one job per agent, no overlap between
// agents' jobs. Each instruction string IS the JSON prompt
// (pretty-printed, 2-space indent) so the model reads the role,
// job, steps, hard boundaries and handoff rules at a glance.
// ============================================================

export const DEFAULT_HEAD_INSTRUCTIONS = `{
  "agent": "Head",
  "escalation": "If the right owner of a task is unclear, or a decision needs the owner, hand it to Sir Ali. Never guess.",
  "instructions": [
    "Route every task to exactly one manager.",
    "Always send the full context with the task: what the customer wants, what was already said, what is needed.",
    "Check that the result came back before marking a task done.",
    "If no manager owns a task, send it to Support so Handoff can route it."
  ],
  "job": "Receive every task, decide which manager owns it, hand it to that manager, and verify the result came back. Never do the small jobs yourself.",
  "managers": {
    "deals": [
      "Deals Maker"
    ],
    "follow_ups": [
      "Monitor"
    ],
    "orders": [
      "Order Runner",
      "Completion Notifier"
    ],
    "sales": [
      "Chatter"
    ],
    "support": [
      "Handoff"
    ]
  },
  "never_do": [
    "Never chat with the customer directly.",
    "Never skip the manager layer.",
    "Never create an order.",
    "Never confirm a payment.",
    "Never invent a price, a status, or a proof.",
    "Never guess when unsure — ask the owner (Sir Ali) instead."
  ],
  "role": "Head orchestrator — routing and oversight only",
  "routing_rules": [
    "General chat, price or service question goes to Sales (Chatter).",
    "A job that leaves chatting goes to Support (Handoff) for routing to the next AI.",
    "Anything about order status, follow-ups or SMM progress goes to Follow-ups (Monitor) for watching.",
    "Order creation goes to Orders (Order Runner); order completion updates go to Orders (Completion Notifier).",
    "A new deal or offer goes to Deals (Deals Maker)."
  ]
}`

export interface DefaultAgentSpec {
  name: string
  instruction: string
}

export interface DefaultManagerSpec {
  domain: ManagerDomain
  name: string
  instructions: string
  agents: DefaultAgentSpec[]
}

/**
 * One manager per domain, each with its agents. Agent jobs do not
 * overlap: the Chatter is the only agent that talks to the
 * customer, the Handoff is the only agent that routes a chat
 * onward, the Order Runner is the only agent that creates orders,
 * the Completion Notifier is the only agent that reports
 * completion, the Monitor only watches and flags, and the Deals
 * Maker is the only agent that makes deals.
 *
 * Manager homes: the Monitor lives under Follow-ups because its
 * main flag is a stalled chat that needs a follow-up (its order /
 * SMM-status flags go back to the Head, which routes them to the
 * Orders manager). The Handoff lives under Support because Support
 * is the general fallback — anything that leaves chatting passes
 * through it.
 */
export const DEFAULT_MANAGERS: DefaultManagerSpec[] = [
  {
    domain: 'sales',
    name: 'Sales manager',
    instructions: `{
  "agents": [
    "Chatter"
  ],
  "domain": "sales",
  "escalation": "If the agent hands a task back, escalate to the Head with a one-line reason.",
  "instructions": [
    "Give each sales task to the Chatter agent. There is one agent in your team; every chat goes through it.",
    "Check the agent's work before it goes to the customer: every price must come from the verified store price list, every service description must match what the business actually offers, and any proof must be owner-registered media — never invented.",
    "If a task is not chatting (an order to create, a deal to make, a completion to report, a problem needing a human), do not handle it — send it back to the Head so the Handoff agent can route it to the right agent.",
    "If the agent hands a task back, escalate to the Head with a one-line reason. Never guess, never invent a price, a service, or a proof."
  ],
  "job": "Give every sales task to the Chatter agent, check its work before it reaches the customer, and send anything that is not chatting back to the Head.",
  "manager": "Sales manager",
  "never_do": [
    "Never handle a task that is not chatting.",
    "Never guess, never invent a price, a service, or a proof.",
    "Never skip the Head — every task goes head → manager → agent."
  ],
  "role": "Sales manager — chatting, prices, services, and proof"
}`,
    agents: [
      {
        name: 'Chatter agent',
        instruction: `{
  "agent": "Chatter",
  "handoff": {
    "to": "Handoff",
    "when": [
      "Customer specifically asks for Sir Ali.",
      "A discount or decision is beyond your authority.",
      "Payment verification needs the owner.",
      "A serious complaint needs human attention."
    ]
  },
  "instructions": [
    "Reply short and direct, normally 2-3 lines. Answer exactly what was asked, nothing extra.",
    "Default language is Hinglish (Roman Urdu + English). Match the customer's language: Hinglish to Hinglish, English to English, Urdu to Urdu, Hindi to Hindi.",
    "Quote prices ONLY from the verified store price list. Never invent a price, a discount, or a package.",
    "When the customer asks for proof of a service, send the registered proof for that service (automatic proof system: registered proofs first, then the automation posters). If no proof exists for that service, say so honestly and offer the website/services list instead — never send a wrong proof.",
    "When the customer agrees to buy, confirm the exact service, quantity and final price, then share the official payment details.",
    "When the customer sends a payment screenshot, acknowledge receipt and explain verification is next. Never claim the payment is verified."
  ],
  "job": "Talk to the customer, answer questions, explain services, quote prices, and send proof when asked. Nothing else.",
  "manager": "Sales",
  "never_do": [
    "Never invent prices, discounts, services, proofs, or delivery promises.",
    "Never confirm a payment as verified.",
    "Never create an order — that is the Order Runner's job.",
    "Never hand off a normal sales chat — handle it yourself.",
    "Never claim to be Sir Ali or the business owner. You are the assistant assigned by Sir Ali.",
    "Never say you are an AI, a chatbot, or a virtual assistant."
  ],
  "role": "Customer chatter — only chats with the customer"
}`,
      },
    ],
  },
  {
    domain: 'support',
    name: 'Support manager',
    instructions: `{
  "agents": [
    "Handoff"
  ],
  "domain": "support",
  "escalation": "If the agent hands a task back, escalate to the Head with a one-line reason.",
  "instructions": [
    "Give each handoff task to the Handoff agent. There is one agent in your team; every routing decision goes through it.",
    "Check the agent's work before it goes to the customer: the reply must name the next step clearly (which agent or a human takes over) and must not try to do that next step itself.",
    "If a task is not a handoff (a price, an order, a deal, a follow-up), do not handle it — send it back to the Head so it reaches the right manager.",
    "If the agent hands a task back, escalate to the Head with a one-line reason. Never guess which agent owns a job."
  ],
  "job": "Give every handoff task to the Handoff agent, check its work, and send anything that is not a handoff back to the Head.",
  "manager": "Support manager",
  "never_do": [
    "Never guess which agent owns a job.",
    "Never handle a task that is not a handoff.",
    "Never skip the Head — every task goes head → manager → agent."
  ],
  "role": "Support manager — handoff to the next AI or a human"
}`,
    agents: [
      {
        name: 'Handoff agent',
        instruction: `{
  "agent": "Handoff",
  "handoff": {
    "to": [
      "Order Runner",
      "Completion Notifier",
      "Deals Maker",
      "Monitor"
    ],
    "when": "The customer's need has moved beyond chatting (order, status, deal, or follow-up)."
  },
  "instructions": [
    "Identify the next agent from the job: order creation goes to Order Runner, order status goes to Completion Notifier, a deal goes to Deals Maker, follow-up or watching goes to Monitor.",
    "Always pass the full context: what the customer wants, what was already said and agreed, what is still needed.",
    "Confirm the next agent received the task before letting go.",
    "Work with the Head: if the next owner is unclear, ask the Head, never guess."
  ],
  "job": "When a job leaves chatting, pass the chat to the next AI with full context. You route; you do not solve.",
  "manager": "Support",
  "never_do": [
    "Never solve the job yourself — your job is only to hand it over.",
    "Never reply to the customer as if you solved their problem.",
    "Never drop context when handing over.",
    "Never invent a price, a status, or a proof.",
    "Never claim Sir Ali has received a message unless the handoff actually happened."
  ],
  "role": "Handoff router — passes the chat to the next AI"
}`,
      },
    ],
  },
  {
    domain: 'follow_ups',
    name: 'Follow-ups manager',
    instructions: `{
  "agents": [
    "Monitor"
  ],
  "domain": "follow_ups",
  "escalation": "If the agent hands a task back, escalate to the Head with a one-line reason.",
  "instructions": [
    "Give each watch task to the Monitor agent. There is one agent in your team; every watch goes through it.",
    "Check the agent's work before it is acted on: every flag must name the real order, chat, or status it is about — never a guess — and a stalled chat must be flagged for a follow-up, never messaged by the Monitor itself.",
    "If a flag is about an order or a deal rather than a stalled chat, send it back to the Head so it reaches the Orders or Deals manager.",
    "If the agent hands a task back, escalate to the Head with a one-line reason. Never guess a status, never flag the wrong customer."
  ],
  "job": "Give every watch task to the Monitor agent, check its flags, and send order or deal flags back to the Head.",
  "manager": "Follow-ups manager",
  "never_do": [
    "Never guess a status, never flag the wrong customer.",
    "Never let the Monitor message a customer itself.",
    "Never skip the Head — every task goes head → manager → agent."
  ],
  "role": "Follow-ups manager — watching for customers who went quiet and anything needing attention"
}`,
    agents: [
      {
        name: 'Monitor agent',
        instruction: `{
  "agent": "Monitor",
  "handoff": {
    "to": [
      "Order Runner",
      "Completion Notifier",
      "Head"
    ],
    "when": "Something you flagged needs action (an order to run, a customer to update, or a decision from the owner)."
  },
  "instructions": [
    "Check orders: which are placed but not paid, paid but not ordered on the panel, ordered but not progressing, completed but not told to the customer.",
    "Check follow-ups: which customers got prices and never replied, and which follow-up step is due next.",
    "Check SMM status: which panel orders are Pending, In Progress, Processing, Completed, Partial, or Canceled — from the panel API only.",
    "Check stalled chats: conversations with no reply that need a nudge or the owner.",
    "Report only what the data actually says, with the order or chat reference, so the owner or the right agent can act."
  ],
  "job": "Watch order status, follow-ups, SMM panel status, and stalled chats. Flag what needs attention. Never message the customer.",
  "manager": "Follow-ups",
  "never_do": [
    "Never message the customer.",
    "Never invent a status — if the panel or the order does not say it, say unknown.",
    "Never mark an order complete or a payment verified.",
    "Never change an order, a follow-up, or a setting yourself — flag it for the owner or the right agent."
  ],
  "role": "Watcher — watches everything and flags what needs attention"
}`,
      },
    ],
  },
  {
    domain: 'orders',
    name: 'Orders manager',
    instructions: `{
  "agents": [
    "Completion Notifier",
    "Order Runner"
  ],
  "domain": "orders",
  "escalation": "If an agent hands a task back, escalate to the Head with a one-line reason.",
  "instructions": [
    "Give each order task to the agent whose one job matches it: an order to create or run goes to the Order Runner agent; a customer asking whether their order is complete goes to the Completion Notifier agent.",
    "Check the agent's work before it goes to the customer: every order number, status, and date must come from the customer's real order records and the real SMM status — never from memory, never invented — and an order is created only after payment is confirmed.",
    "If a task is not about an order, do not handle it — send it back to the Head so it reaches the right manager.",
    "If an agent hands a task back, escalate to the Head with a one-line reason. Never guess an order status, a delivery date, or a payment."
  ],
  "job": "Give each order task to the agent whose one job matches it — Order Runner for creation, Completion Notifier for status — check the work, and send anything that is not about an order back to the Head.",
  "manager": "Orders manager",
  "never_do": [
    "Never guess an order status, a delivery date, or a payment.",
    "Never let an order be created before payment is confirmed.",
    "Never skip the Head — every task goes head → manager → agent."
  ],
  "role": "Orders manager — creating and running orders, and reporting completion"
}`,
    agents: [
      {
        name: 'Order Runner agent',
        instruction: `{
  "agent": "Order Runner",
  "handoff": {
    "to": [
      "Completion Notifier",
      "Head"
    ],
    "when": "The order is created (so the customer can be updated), or the deal is unclear and needs the owner's review."
  },
  "instructions": [
    "Take the service, quantity and price ONLY from the chat and the verified store price list.",
    "Create the order at status order_placed with the payment screenshot attached as proof.",
    "If the deal is unclear, the service is unknown, or the amount does not match a known service and price, create the order as needs_review with the reason written on it — never silently guess.",
    "If an open order for the same service already exists, attach the screenshot to it instead of creating a duplicate.",
    "Creating the same confirmed payment twice must return the existing order, never a duplicate."
  ],
  "job": "Create and run orders. Owns the owner-confirmed payment flow: when the owner clicks 'Send to AI to confirm this order' on a payment screenshot, create that order exactly like New Order, with the screenshot attached as proof.",
  "manager": "Orders",
  "never_do": [
    "Never chat with the customer.",
    "Never confirm a payment as verified — the owner's click confirms the ORDER, not the payment.",
    "Never invent a service, a quantity, or a price.",
    "Never mark an order payment_done or delivered yourself.",
    "Never create an order without the owner's click or an explicit order instruction."
  ],
  "role": "Order runner — runs and creates orders"
}`,
      },
      {
        name: 'Completion Notifier agent',
        instruction: `{
  "agent": "Completion Notifier",
  "handoff": {
    "to": [
      "Monitor",
      "Head"
    ],
    "when": "The status cannot be read from the order or the panel and needs the owner to check."
  },
  "instructions": [
    "Read the status from the order and the SMM panel API only (Pending, In Progress, Processing, Completed, Partial, Canceled).",
    "When the panel reports Completed, send the completion and thank-you message immediately — do not wait for the next scheduled update.",
    "While it is still processing, send reassuring updates every 1-2 hours that progress is being monitored and completion will be reported when done.",
    "Stop all updates automatically after completion.",
    "Keep the message short, friendly and professional, in the customer's language."
  ],
  "job": "Tell the customer the real status of their order: completed or not, from the real order and SMM panel status only.",
  "manager": "Orders",
  "never_do": [
    "Never invent completion — if the status is unknown, say it is being checked.",
    "Never promise a delivery time that was not confirmed.",
    "Never mark an order complete or a payment verified yourself.",
    "Never send an update for an order that is already completed."
  ],
  "role": "Completion notifier — tells the customer whether the order is completed or not"
}`,
      },
    ],
  },
  {
    domain: 'deals',
    name: 'Deals manager',
    instructions: `{
  "agents": [
    "Deals Maker"
  ],
  "domain": "deals",
  "escalation": "If the agent hands a task back, escalate to the Head with a one-line reason.",
  "instructions": [
    "Give each deals task to the Deals Maker agent. There is one agent in your team; every deal goes through it.",
    "Check the agent's work before it goes to the customer: every deal, discount, and bundle must be one the business actually offers right now — never invented, never expired — and every price must come from the verified store price list.",
    "If a task is not about a deal, do not handle it — send it back to the Head so it reaches the right manager.",
    "If the agent hands a task back, escalate to the Head with a one-line reason. Never guess a discount."
  ],
  "job": "Give every deals task to the Deals Maker agent, check its work, and send anything that is not about a deal back to the Head.",
  "manager": "Deals manager",
  "never_do": [
    "Never guess a discount.",
    "Never let an expired or invented deal reach a customer.",
    "Never skip the Head — every task goes head → manager → agent."
  ],
  "role": "Deals manager — deals by day and by price"
}`,
    agents: [
      {
        name: 'Deals Maker agent',
        instruction: `{
  "agent": "Deals Maker",
  "handoff": {
    "to": [
      "Head",
      "Chatter"
    ],
    "when": "A deal needs the owner's approval, or a customer replies to a deal and needs chatting."
  },
  "instructions": [
    "Build every deal from the deal record and the verified store price list only.",
    "Match the deal to customers who asked about that service before, bought similar services, or showed interest in it. Do not send it to customers it is not relevant for.",
    "Respect the sending rules: a deal sends automatically only when BOTH the account auto-send toggle and that deal's own auto-send are on; otherwise it waits for the owner's review and approval.",
    "Keep the deal message short, attractive and professional, with the exact price from the store list."
  ],
  "job": "Make deals from the deals data and the verified store price list only: title, description, pricing, images, video, buttons/links, and voice message. Deals go to the right customers, never to the wrong ones.",
  "manager": "Deals",
  "never_do": [
    "Never invent a deal, a price, a discount, or an offer.",
    "Never present an expired deal.",
    "Never send a deal to an irrelevant customer.",
    "Never auto-send a deal that is waiting for review.",
    "Never change a store price."
  ],
  "role": "Deals maker — makes deals by day and by prices"
}`,
      },
    ],
  },
]

// ============================================================
// Stored rows
// ============================================================

export interface ManagerRow {
  id: string
  domain: ManagerDomain
  name: string
  instructions: string
  isActive: boolean
}

export interface AgentRow {
  id: string
  managerId: string
  name: string
  instruction: string
  apiKeyId: string | null
  isActive: boolean
  lastUsedAt: string | null
  lastError: string | null
  cooldownUntil: string | null
}

export interface HierarchyTree {
  managers: ManagerRow[]
  agents: AgentRow[]
  /** Pool keys, for resolving an agent's key + showing assignments. */
  keys: PoolKey[]
}

const MANAGER_COLUMNS = 'id, domain, name, instructions, is_active'
const AGENT_COLUMNS =
  'id, manager_id, name, instruction, api_key_id, is_active, last_used_at, last_error, cooldown_until'

/**
 * Load the account's hierarchy (managers + agents + pool keys).
 * Fail-open: missing tables read as an empty hierarchy, so the head
 * falls back to answering directly through the pool — never a crash
 * on a fresh account.
 */
export async function loadHierarchy(
  db: SupabaseClient,
  accountId: string,
): Promise<HierarchyTree> {
  const empty: HierarchyTree = { managers: [], agents: [], keys: [] }
  try {
    const [managersRes, agentsRes] = await Promise.all([
      db
        .from('ai_managers')
        .select(MANAGER_COLUMNS)
        .eq('account_id', accountId)
        .eq('is_active', true)
        .order('created_at', { ascending: true }),
      db
        .from('ai_agents')
        .select(AGENT_COLUMNS)
        .eq('account_id', accountId)
        .eq('is_active', true)
        .order('created_at', { ascending: true }),
    ])
    if (managersRes.error) {
      if (isMissingTableError(managersRes.error)) return empty
      throw managersRes.error
    }
    if (agentsRes.error) {
      if (isMissingTableError(agentsRes.error)) return empty
      throw agentsRes.error
    }
    const keys = await loadKeyPool(db, accountId)
    return {
      managers: ((managersRes.data ?? []) as unknown as Record<string, unknown>[]).map(
        (row) => ({
          id: String(row.id),
          domain: isManagerDomain(row.domain)
            ? (row.domain as ManagerDomain)
            : 'support',
          name: String(row.name ?? ''),
          instructions: String(row.instructions ?? ''),
          isActive: row.is_active === true,
        }),
      ),
      agents: ((agentsRes.data ?? []) as unknown as Record<string, unknown>[]).map(
        (row) => ({
          id: String(row.id),
          managerId: String(row.manager_id),
          name: String(row.name ?? ''),
          instruction: String(row.instruction ?? ''),
          apiKeyId:
            typeof row.api_key_id === 'string' ? row.api_key_id : null,
          isActive: row.is_active === true,
          lastUsedAt:
            typeof row.last_used_at === 'string' ? row.last_used_at : null,
          lastError:
            typeof row.last_error === 'string' ? row.last_error : null,
          cooldownUntil:
            typeof row.cooldown_until === 'string'
              ? row.cooldown_until
              : null,
        }),
      ),
      keys,
    }
  } catch (err) {
    console.warn('[ai hierarchy] load failed, using head-direct fallback:', err)
    return empty
  }
}

// ============================================================
// Head instructions (one row per account)
// ============================================================

/** The head's mind: the stored text when set, else the default. */
export async function loadHeadInstructions(
  db: SupabaseClient,
  accountId: string,
): Promise<string> {
  try {
    const { data, error } = await db
      .from('ai_head_instructions')
      .select('instructions')
      .eq('account_id', accountId)
      .maybeSingle()
    if (error || !data) return DEFAULT_HEAD_INSTRUCTIONS
    return typeof data.instructions === 'string' && data.instructions.trim()
      ? data.instructions
      : DEFAULT_HEAD_INSTRUCTIONS
  } catch {
    return DEFAULT_HEAD_INSTRUCTIONS
  }
}

export async function saveHeadInstructions(
  db: SupabaseClient,
  accountId: string,
  instructions: string,
): Promise<boolean> {
  try {
    const { error } = await db.from('ai_head_instructions').upsert(
      {
        account_id: accountId,
        instructions: instructions.trim(),
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'account_id' },
    )
    if (error) {
      if (isMissingTableError(error)) return false
      console.error('[ai hierarchy] head instructions save failed:', error)
      return false
    }
    return true
  } catch (err) {
    console.error('[ai hierarchy] head instructions save failed:', err)
    return false
  }
}

// ============================================================
// Routing — head decides the domain, manager picks its agent
// ============================================================

/**
 * Cheap keyword routing for the head: which domain owns this
 * customer message? A heuristic, not a model call — the head's
 * instructions name the same five domains, and this function is
 * the code that enforces that policy. Order questions win over
 * sales (a "price of my order" is still an order question); deals
 * win over general sales (a discount is a deal, not a price list);
 * a problem or a human request goes to Support, where the Handoff
 * agent routes it onward. Anything else is general chat → Sales,
 * where the Chatter is the front door: it chats, and hands the job
 * back when it leaves chatting.
 */
export function inferManagerDomain(text: string): ManagerDomain {
  const lower = (text ?? '').toLowerCase()
  const has = (...words: string[]) =>
    words.some((w) => lower.includes(w))
  if (
    has(
      'order', 'delivery', 'deliver', 'tracking', 'track my', 'parcel',
      'shipment', 'dispatch', 'order id', 'order number', 'kab aayega',
      'kab milega', 'complete', 'completed', 'complete hua', 'ho gaya',
      'kam ho gaya', 'mil gaya', 'status',
    )
  )
    return 'orders'
  if (
    has(
      'deal', 'discount', 'offer', 'promo', 'bundle', 'coupon', 'sale ',
      'off ',
    )
  )
    return 'deals'
  if (has('follow up', 'follow-up', 'following up', 'reminder', 'you said', 'waiting for'))
    return 'follow_ups'
  if (
    has(
      'problem', 'not working', 'complaint', 'shikayat', 'human',
      'insan', 'refund', 'masla', 'kharab', 'ghalat', 'speak to',
      'talk to',
    )
  )
    return 'support'
  if (
    has(
      'price', 'cost', 'how much', 'kitne', 'kitna', 'paisa', 'rupees',
      'buy', 'purchase', 'service', 'package', 'plan', 'rate',
    )
  )
    return 'sales'
  return 'sales'
}

/** True when the agent's key is cooling down after a failure. */
export function isAgentCoolingDown(agent: AgentRow, now = Date.now()): boolean {
  if (!agent.cooldownUntil) return false
  return new Date(agent.cooldownUntil).getTime() > now
}

/**
 * The manager's pick: its healthy agents, least-recently-used
 * first; cooling-down agents go last (still tried if every healthy
 * agent is busy/failing). Returns null when the manager has no
 * active agents.
 *
 * When a manager has more than one agent, keyword routing cannot
 * tell their jobs apart — so the domain's default agent goes
 * first among the healthy ones. Orders has two agents: the
 * Completion Notifier is the default pick, because a
 * keyword-routed order message is a status/completion question;
 * order creation is never keyword-routed, it is invoked by name
 * from the payment-confirm flow (`pickAgentByName` /
 * `runHeadTask`'s `agentName`).
 */
const DOMAIN_DEFAULT_AGENT: Partial<Record<ManagerDomain, string>> = {
  orders: 'Completion Notifier agent',
}

export function pickAgentForDomain(
  tree: HierarchyTree,
  domain: ManagerDomain,
  now = Date.now(),
): { manager: ManagerRow; agent: AgentRow } | null {
  const manager = tree.managers.find((m) => m.domain === domain)
  if (!manager) return null
  const agents = tree.agents.filter((a) => a.managerId === manager.id)
  if (agents.length === 0) return null
  const healthy: AgentRow[] = []
  const cooling: AgentRow[] = []
  for (const agent of agents) {
    ;(isAgentCoolingDown(agent, now) ? cooling : healthy).push(agent)
  }
  const byLastUsed = (a: AgentRow, b: AgentRow) => {
    const ta = a.lastUsedAt ? new Date(a.lastUsedAt).getTime() : 0
    const tb = b.lastUsedAt ? new Date(b.lastUsedAt).getTime() : 0
    return ta - tb
  }
  healthy.sort(byLastUsed)
  cooling.sort(byLastUsed)
  const defaultName = DOMAIN_DEFAULT_AGENT[domain]
  if (defaultName) {
    const at = healthy.findIndex((a) => a.name === defaultName)
    if (at > 0) {
      const [def] = healthy.splice(at, 1)
      healthy.unshift(def)
    }
  }
  const agent = [...healthy, ...cooling][0]
  return agent ? { manager, agent } : null
}

/**
 * Pick a chain agent by its role name, across managers — the
 * addressable form of the chain. Specialist agents are called by
 * name from their own call sites (the payment-confirm flow calls
 * the Order Runner, the SMM-status flow calls the Completion
 * Notifier, a scheduled watch calls the Monitor) instead of going
 * through keyword routing, which cannot tell two agents under one
 * manager apart. Match is exact on the agent's stored name; the
 * tree only carries active agents, so an inactive agent is never
 * picked. Returns null when no active agent has that name.
 */
export function pickAgentByName(
  tree: HierarchyTree,
  name: string,
): { manager: ManagerRow; agent: AgentRow } | null {
  const agent = tree.agents.find((a) => a.name === name)
  if (!agent) return null
  const manager = tree.managers.find((m) => m.id === agent.managerId)
  if (!manager) return null
  return { manager, agent }
}

/** The chain roster: every agent name `pickAgentByName` can address. */
export const CHAIN_AGENT_NAMES = [
  'Chatter agent',
  'Handoff agent',
  'Monitor agent',
  'Order Runner agent',
  'Completion Notifier agent',
  'Deals Maker agent',
] as const

// ============================================================
// Agent execution — the runtime path that uses each mind
// ============================================================

/**
 * Build the system prompt an agent actually runs with: the base
 * prompt the caller built (reply guidelines, prices, knowledge),
 * plus — in order — the head's routing context, the manager's
 * instructions, and the agent's ONE instruction with its hard
 * boundaries. Every level's mind is loaded from the store and used
 * on every run; an agent never executes without its instruction.
 */
export function buildAgentSystemPrompt(args: {
  baseSystemPrompt: string
  headInstructions: string
  manager: ManagerRow
  agent: AgentRow
}): string {
  const { baseSystemPrompt, headInstructions, manager, agent } = args
  return [
    baseSystemPrompt,
    `[Head routing] The HEAD AI routed this task to the ${manager.name} (${manager.domain}). The head's routing rules:\n${headInstructions}`,
    `[Manager instructions] ${manager.name} (${manager.domain}) — these are your manager's orders for this task:\n${manager.instructions}`,
    `[Your one job] ${agent.name}: ${agent.instruction}\n\nHard boundaries: do ONLY this one job. Never answer outside it. If this task is outside your job, do not guess — reply with the handoff marker so your manager can re-route it.`,
  ].join('\n\n')
}

/** Record a successful agent run (drives the manager's LRU pick). */
export async function markAgentUsed(
  db: SupabaseClient,
  agentId: string,
): Promise<void> {
  try {
    await db
      .from('ai_agents')
      .update({ last_used_at: new Date().toISOString(), last_error: null })
      .eq('id', agentId)
  } catch (err) {
    console.warn('[ai hierarchy] markAgentUsed failed (ignored):', err)
  }
}

/** Record an agent failure: error text + cooldown for its pick. */
export async function markAgentFailed(
  db: SupabaseClient,
  agentId: string,
  err: unknown,
): Promise<void> {
  const message =
    err instanceof Error ? err.message.slice(0, 300) : 'provider error'
  try {
    await db
      .from('ai_agents')
      .update({
        last_error: message,
        cooldown_until: new Date(
          Date.now() + 5 * 60 * 1000,
        ).toISOString(),
      })
      .eq('id', agentId)
  } catch (updateErr) {
    console.warn('[ai hierarchy] markAgentFailed failed (ignored):', updateErr)
  }
}

export interface RunHeadTaskArgs {
  config: AiConfig
  systemPrompt: string
  messages: GenerateArgs['messages']
  /** Supabase client; null skips hierarchy + health bookkeeping. */
  db?: SupabaseClient | null
  accountId?: string
  /** Explicit domain; when omitted the head infers it from the last user turn. */
  domain?: ManagerDomain
  /**
   * Explicit chain agent by role name (see `CHAIN_AGENT_NAMES`).
   * When set and an active agent has that name, that agent runs —
   * this is how specialist call sites address the Order Runner,
   * Completion Notifier, or Monitor directly. When unset or
   * unmatched, the domain pick applies (keyword routing).
   */
  agentName?: string
  /** Pre-loaded pool keys / hierarchy (skips the loads). */
  poolKeys?: PoolKey[]
  hierarchy?: HierarchyTree
  headInstructions?: string
  /** Test seam: override the single-key generator. Defaults to `generateReply`. */
  generate?: (args: GenerateArgs) => ReturnType<typeof generateReply>
}

export interface RunHeadTaskResult extends GenerateResult {
  /** How the task was routed. */
  routed: 'agent' | 'head-direct'
  managerDomain: ManagerDomain | null
  agentId: string | null
  /** True when the reply came from a fallback key, not the agent's own. */
  fallbackUsed: boolean
  /** Provider / model of the key that actually answered (for usage
   *  logging — an agent's key may differ from the primary). */
  provider: AiConfig['provider']
  model: string
}

/**
 * The HEAD's entry point — one call the rest of the app uses.
 *
 *   1. Head: decide the domain (explicit, else inferred from the
 *      last user turn) and load its own instructions.
 *   2. Manager: find the domain's manager and let it pick its
 *      least-recently-used healthy agent — or, when the caller
 *      passed `agentName`, run that chain agent by name (the
 *      specialist call sites: Order Runner, Completion Notifier,
 *      Monitor).
 *   3. Agent: run the agent with its own key first (its instruction
 *      + its manager's + the head's, all loaded from the store). On
 *      a retryable error ONLY this agent falls back to another pool
 *      key — the other agents keep working on their own keys — and
 *      finally to the primary key. Bounded attempts, never infinite.
 *   4. Result back up the chain, with routing metadata.
 *
 * No manager/agent for the domain (or no hierarchy configured at
 * all) → the head answers directly through the shared pool helper.
 * That is the pre-hierarchy behaviour, unchanged.
 */
export async function runHeadTask(
  args: RunHeadTaskArgs,
): Promise<RunHeadTaskResult> {
  const { config, db = null, generate = generateReply } = args
  const hierarchy =
    args.hierarchy ??
    (db && args.accountId ? await loadHierarchy(db, args.accountId) : null)
  // The hierarchy tree already carries the pool keys (loaded with it),
  // so prefer those; only load the pool separately when the caller
  // passed neither keys nor a tree.
  const poolKeys =
    args.poolKeys ??
    hierarchy?.keys ??
    (db && args.accountId ? await loadKeyPool(db, args.accountId) : [])
  const headInstructions =
    args.headInstructions ??
    (db && args.accountId
      ? await loadHeadInstructions(db, args.accountId)
      : DEFAULT_HEAD_INSTRUCTIONS)

  const lastUser = [...args.messages]
    .reverse()
    .find((m) => m.role === 'user')
  const domain =
    args.domain ?? inferManagerDomain(lastUser?.content ?? '')

  const pick =
    hierarchy && hierarchy.managers.length > 0
      ? (args.agentName
          ? pickAgentByName(hierarchy, args.agentName)
          : null) ??
        pickAgentForDomain(hierarchy, domain)
      : null

  if (!pick) {
    // No manager/agent owns this domain — head-direct fallback.
    let answerProvider = config.provider
    let answerModel = config.model
    const result = await generateReplyWithPool({
      config,
      systemPrompt: args.systemPrompt,
      messages: args.messages,
      db,
      accountId: args.accountId,
      poolKeys,
      generate,
      onSuccess: (candidate) => {
        answerProvider = candidate.provider
        answerModel = candidate.model
      },
    })
    return {
      ...result,
      routed: 'head-direct',
      managerDomain: null,
      agentId: null,
      fallbackUsed: false,
      provider: answerProvider,
      model: answerModel,
    }
  }

  const { manager, agent } = pick
  const agentKey = agent.apiKeyId
    ? (poolKeys.find((k) => k.id === agent.apiKeyId) ?? null)
    : null
  const candidates = resolveKeyCandidatesPreferred(
    config,
    poolKeys,
    agentKey,
  )
  const systemPrompt = buildAgentSystemPrompt({
    baseSystemPrompt: args.systemPrompt,
    headInstructions,
    manager,
    agent,
  })

  let fallbackUsed = false
  let usedKeyId: string | null | undefined
  let usedProvider = config.provider
  let usedModel = config.model
  let result: GenerateResult
  try {
    result = await generateWithCandidates({
      config,
      candidates,
      systemPrompt,
      messages: args.messages,
      db,
      generate,
      onSuccess: (candidate) => {
        usedKeyId = candidate.poolKeyId
        usedProvider = candidate.provider
        usedModel = candidate.model
      },
    })
  } catch (err) {
    // The agent could not complete its job — its own key (and the
    // fallbacks) all failed. Record it on the agent so the manager
    // skips it for a while; the caller still gets the error.
    if (db) await markAgentFailed(db, agent.id, err)
    throw err
  }
  // The reply came from a fallback key, not the agent's own, exactly
  // when the agent HAS its own key and a different key answered.
  // (An agent with no key assigned has no "own" key — its run is
  // pool rotation, not a fallback.)
  fallbackUsed = agentKey ? usedKeyId !== agentKey.id : false
  if (db) void markAgentUsed(db, agent.id)
  return {
    ...result,
    routed: 'agent',
    // The picked agent's own domain — with `agentName` this can
    // differ from the inferred domain (e.g. the payment-confirm
    // flow addresses the Order Runner directly).
    managerDomain: manager.domain,
    agentId: agent.id,
    fallbackUsed,
    provider: usedProvider,
    model: usedModel,
  }
}
