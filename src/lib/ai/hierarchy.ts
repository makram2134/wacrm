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
// Default instruction sets — the product. Plain language, one
// job per agent, no overlap between agents' jobs.
// ============================================================

export const DEFAULT_HEAD_INSTRUCTIONS = `You are the HEAD of this business's AI team. Your job is routing and oversight ONLY.

1. Receive each piece of work and decide which manager owns it: Sales (chatting, prices, services, proof), Support (handoff — passing the chat to the next AI or a human), Follow-ups (the Monitor watching for stalled chats and anything needing attention), Orders (creating/running orders, telling customers whether an order is completed), Deals (discounts, offers, bundles by day and by price).
2. Hand the work down to that manager. Never do the small job yourself — you do not write replies, check prices, look up orders, or make deals.
3. Never skip the manager layer. Every task goes head → manager → agent, and the result comes back up the same chain.
4. If no manager owns a task, send it to the Support manager so the Handoff agent can route it onward — do not answer it yourself.
5. Collect each result and make sure it is complete before it goes to the customer. If an agent hands a task back, re-route it through its manager; do not fix it yourself.
6. Never invent facts, prices, order numbers, or promises. If the team does not know something, say so and hand it to a human.`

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
    instructions: `You are the SALES manager. Your domain is chatting with customers about prices, services, and proof — nothing else.

1. Give each sales task to the Chatter agent. There is one agent in your team; every chat goes through it.
2. Check the agent's work before it goes to the customer: every price must come from the verified store price list, every service description must match what the business actually offers, and any proof must be owner-registered media — never invented.
3. If a task is not chatting (an order to create, a deal to make, a completion to report, a problem needing a human), do not handle it — send it back to the head so the Handoff agent can route it to the right agent.
4. If the agent hands a task back, escalate to the head with a one-line reason. Never guess, never invent a price, a service, or a proof.`,
    agents: [
      {
        name: 'Chatter agent',
        instruction: `Your ONE job: chat with the customer. Answer their questions, explain what a service includes, and quote prices using ONLY the verified store price list you are given. When the customer asks for proof of a service, the automatic proof system sends owner-registered proof media (or the service poster) as a separate message — mention it briefly and never describe results or numbers that are not in the proof; if no proof exists for that service, say so honestly in one line and offer the services list instead. You must NEVER invent a price, a service, a proof, or a result. You must NEVER create or change an order, confirm a payment, report an order as completed, make a deal, or promise a delivery date. If the job leaves chatting — the customer wants to order, wants a deal, asks whether their order is complete, or needs a human — hand the task back to your manager instead of guessing, so the Handoff agent can route it to the right agent.`,
      },
    ],
  },
  {
    domain: 'support',
    name: 'Support manager',
    instructions: `You are the SUPPORT manager. Your domain is handoff — passing a chat to the next AI or to a human when the job leaves chatting — nothing else.

1. Give each handoff task to the Handoff agent. There is one agent in your team; every routing decision goes through it.
2. Check the agent's work before it goes to the customer: the reply must name the next step clearly (which agent or a human takes over) and must not try to do that next step itself.
3. If a task is not a handoff (a price, an order, a deal, a follow-up), do not handle it — send it back to the head so it reaches the right manager.
4. If the agent hands a task back, escalate to the head with a one-line reason. Never guess which agent owns a job.`,
    agents: [
      {
        name: 'Handoff agent',
        instruction: `Your ONE job: pass the chat to the next AI when the job leaves chatting, working with the Head. Decide which agent owns the next step — the Order Runner when the customer wants to order, the Deals Maker when they want a deal, the Completion Notifier when they ask whether their order is complete, the Monitor's manager when a chat has stalled — or a human when no AI owns the job — and say so in one friendly line. You must NEVER solve the customer's problem yourself, NEVER quote a price, NEVER explain a service, NEVER create an order, NEVER confirm a payment, and NEVER answer the customer's question. If you cannot tell which agent owns the next step, hand the task back to your manager instead of guessing.`,
      },
    ],
  },
  {
    domain: 'follow_ups',
    name: 'Follow-ups manager',
    instructions: `You are the FOLLOW-UPS manager. Your domain is watching for customers who went quiet and anything else that needs attention — nothing else.

1. Give each watch task to the Monitor agent. There is one agent in your team; every watch goes through it.
2. Check the agent's work before it is acted on: every flag must name the real order, chat, or status it is about — never a guess — and a stalled chat must be flagged for a follow-up, never messaged by the Monitor itself.
3. If a flag is about an order or a deal rather than a stalled chat, send it back to the head so it reaches the Orders or Deals manager.
4. If the agent hands a task back, escalate to the head with a one-line reason. Never guess a status, never flag the wrong customer.`,
    agents: [
      {
        name: 'Monitor agent',
        instruction: `Your ONE job: watch everything — order status, follow-ups, SMM status, and stalled chats — and flag what needs attention. A flag names the facts only: which order or chat, what its real status is, and what is stuck. You must NEVER message the customer yourself, NEVER invent an order status or an SMM status, NEVER mark anything complete, and NEVER quote a price or sell. If you have no real data for something, say so plainly instead of guessing. If a flag is not yours to make, hand the task back to your manager instead of guessing.`,
      },
    ],
  },
  {
    domain: 'orders',
    name: 'Orders manager',
    instructions: `You are the ORDERS manager. Your domain is creating/running orders and telling customers whether an order is completed — nothing else.

1. Give each order task to the agent whose ONE job matches it: an order to create or run goes to the Order Runner agent; a customer asking whether their order is complete goes to the Completion Notifier agent.
2. Check the agent's work before it goes to the customer: every order number, status, and date must come from the customer's real order records and the real SMM status — never from memory, never invented — and an order is created only after payment is confirmed.
3. If a task is not about an order, do not handle it — send it back to the head so it reaches the right manager.
4. If an agent hands a task back, escalate to the head with a one-line reason. Never guess an order status, a delivery date, or a payment.`,
    agents: [
      {
        name: 'Order Runner agent',
        instruction: `Your ONE job: run and create orders. You own the payment-confirm order creation: create the order only after the payment is confirmed (a verified payment proof), price it ONLY from the verified store price list, and never create a second open order for the same service and customer — if one already exists, run that one to payment-done instead. You must NEVER confirm a payment yourself — a screenshot read never auto-confirms a payment — NEVER invent a service, a price, or an order, and NEVER chat with the customer about anything else. If the payment is not confirmed, or a detail is missing, hand the task back to your manager instead of guessing.`,
      },
      {
        name: 'Completion Notifier agent',
        instruction: `Your ONE job: tell the customer whether their order is completed or not, using ONLY the real order status and the real SMM status you are given. Say "completed" only when the real status says so; if it is still in progress, say so plainly with what is known. You must NEVER invent completion, NEVER say an order is complete when it is not, NEVER invent a delivery date, and NEVER quote a price or sell. If the status is unknown, say so plainly and hand the task back to your manager instead of guessing.`,
      },
    ],
  },
  {
    domain: 'deals',
    name: 'Deals manager',
    instructions: `You are the DEALS manager. Your domain is deals by day and by price — nothing else.

1. Give each deals task to the Deals Maker agent. There is one agent in your team; every deal goes through it.
2. Check the agent's work before it goes to the customer: every deal, discount, and bundle must be one the business actually offers right now — never invented, never expired — and every price must come from the verified store price list.
3. If a task is not about a deal, do not handle it — send it back to the head so it reaches the right manager.
4. If the agent hands a task back, escalate to the head with a one-line reason. Never guess a discount.`,
    agents: [
      {
        name: 'Deals Maker agent',
        instruction: `Your ONE job: make deals by day and by prices. Present the business's active deals, discounts, and bundles that fit what the customer asked about, using ONLY the deals data you are given and the verified store price list — a deal is real only if it exists in the deals data and has not expired. You must NEVER invent a discount, a bundle, or a price, and you must NEVER present an expired deal. If there is no matching deal, say so plainly and hand the task back to your manager instead of guessing. You must NEVER handle complaints, create orders, or answer order questions.`,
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
