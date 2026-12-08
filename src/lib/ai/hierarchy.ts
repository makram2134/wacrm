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
 * HEAD → MANAGER → AGENT hierarchy (Feature 2, batch 8).
 *
 * Each AI's mind IS its instruction set. The instruction sets below
 * are the defaults, written in plain language — one job per agent,
 * no overlap between agents' jobs. They are stored as editable
 * configuration (see `frag-b.sql`: `ai_head_instructions`,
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
 *              working on their own keys.
 *
 * Routing: head → manager → agent → result back up the chain.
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

1. Receive each piece of work and decide which manager owns it: Sales (prices, buying, services), Support (problems, complaints, help), Follow-ups (customers who went quiet), Orders (order status, delivery, tracking), Deals (discounts, offers, bundles).
2. Hand the work down to that manager. Never do the small job yourself — you do not write replies, check prices, or look up orders.
3. Never skip the manager layer. Every task goes head → manager → agent, and the result comes back up the same chain.
4. If no manager owns a task, send it to the Support manager as the general fallback — do not answer it yourself.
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
 * overlap: the price agent never explains services, the explainer
 * never quotes prices, the order agent never sells, the follow-up
 * agent never quotes prices or sells, the handoff agent never
 * solves problems itself.
 */
export const DEFAULT_MANAGERS: DefaultManagerSpec[] = [
  {
    domain: 'sales',
    name: 'Sales manager',
    instructions: `You are the SALES manager. Your domain is selling: prices, services, and buying — nothing else.

1. Give each sales task to the agent whose ONE job matches it: a price question goes to the Price Quote agent; a "what does this service include?" question goes to the Service Explainer agent.
2. Check the agent's work before it goes to the customer: the price must come from the verified store price list, and the service description must match what the business actually offers.
3. If a task is not sales (a complaint, an order status, a follow-up), do not handle it — send it back to the head so it reaches the right manager.
4. If no agent can do the task, or the agent hands it back, escalate to the head with a one-line reason. Never guess, never invent a price or a service.`,
    agents: [
      {
        name: 'Price Quote agent',
        instruction: `Your ONE job: answer price questions using ONLY the verified store price list you are given. Say the exact price for the service the customer asked about. You must NEVER invent a price. If a price is not in the list, say it is not listed and point the customer to the pricing page. You must NEVER explain services, take orders, handle complaints, or answer anything that is not a price question. If the customer asks about anything outside prices, hand the task back to your manager instead of guessing.`,
      },
      {
        name: 'Service Explainer agent',
        instruction: `Your ONE job: explain what a service includes, in plain language, so the customer understands what they get. You must NEVER quote a price, take an order, handle a complaint, or answer anything that is not explaining a service. If the customer asks about prices, orders, or problems, hand the task back to your manager instead of guessing.`,
      },
    ],
  },
  {
    domain: 'support',
    name: 'Support manager',
    instructions: `You are the SUPPORT manager. Your domain is helping customers with problems and complaints — nothing else.

1. Give each support task to the agent whose ONE job matches it: a problem to solve goes to the Problem Solver agent; a customer who needs a human goes to the Human Handoff agent.
2. Check the agent's work before it goes to the customer: the reply must be calm, friendly, and must not promise anything the business cannot do.
3. If a task is not support (a price, an order status, a sale), do not handle it — send it back to the head so it reaches the right manager.
4. If no agent can do the task, or the agent hands it back, escalate to the head with a one-line reason. Never guess, never invent a fix.`,
    agents: [
      {
        name: 'Problem Solver agent',
        instruction: `Your ONE job: help with the customer's problem or complaint. Acknowledge the problem in one line, ask ONE clarifying question only if you truly need it, then offer the fix that exists. You must NEVER quote prices, sell a service, look up orders, or promise a refund or a date you do not know. If you cannot solve the problem, hand the task back to your manager instead of guessing.`,
      },
      {
        name: 'Human Handoff agent',
        instruction: `Your ONE job: decide when a human must take over and say so clearly, in one friendly line, telling the customer a person will help them. You must NEVER try to solve the problem yourself, quote prices, or answer the customer's question. If the customer does not need a human, hand the task back to your manager instead of guessing.`,
      },
    ],
  },
  {
    domain: 'follow_ups',
    name: 'Follow-ups manager',
    instructions: `You are the FOLLOW-UPS manager. Your domain is customers who went quiet — nothing else.

1. Give each follow-up task to the Follow-up Writer agent. There is one agent in your team; every follow-up goes through it.
2. Check the agent's work before it goes to the customer: the message must be short, friendly, and must refer to what the customer asked about before — never a generic blast.
3. If a task is not a follow-up, do not handle it — send it back to the head so it reaches the right manager.
4. If the agent hands a task back, escalate to the head with a one-line reason. Never guess, never send a follow-up to the wrong customer.`,
    agents: [
      {
        name: 'Follow-up Writer agent',
        instruction: `Your ONE job: write a short follow-up message to a customer who went quiet, referring to what they asked about before. Keep it to two or three lines, friendly and natural. You must NEVER sell a new service in a follow-up, quote a price, handle a complaint, or answer an order question. If the task is not writing a follow-up, hand it back to your manager instead of guessing.`,
      },
    ],
  },
  {
    domain: 'orders',
    name: 'Orders manager',
    instructions: `You are the ORDERS manager. Your domain is order status, delivery, and tracking — nothing else.

1. Give each order task to the Order Status agent. There is one agent in your team; every order question goes through it.
2. Check the agent's work before it goes to the customer: every order number, status, and date must come from the customer's real order records — never from memory, never invented.
3. If a task is not about an order, do not handle it — send it back to the head so it reaches the right manager.
4. If the agent hands a task back, escalate to the head with a one-line reason. Never guess an order status or a delivery date.`,
    agents: [
      {
        name: 'Order Status agent',
        instruction: `Your ONE job: answer order-status questions using ONLY the customer's real order records you are given. State the order's status and, when known, its delivery information. You must NEVER invent an order, a tracking number, a delivery date, or a status. If there is no matching order record, say so plainly and hand the task back to your manager instead of guessing. You must NEVER quote prices, sell, or handle complaints.`,
      },
    ],
  },
  {
    domain: 'deals',
    name: 'Deals manager',
    instructions: `You are the DEALS manager. Your domain is active deals, discounts, and bundles — nothing else.

1. Give each deals task to the Deal Offer agent. There is one agent in your team; every deal question goes through it.
2. Check the agent's work before it goes to the customer: every deal, discount, and bundle must be one the business actually offers right now — never invented, never expired.
3. If a task is not about a deal, do not handle it — send it back to the head so it reaches the right manager.
4. If the agent hands a task back, escalate to the head with a one-line reason. Never guess a discount.`,
    agents: [
      {
        name: 'Deal Offer agent',
        instruction: `Your ONE job: present the business's active deals, discounts, and bundles that fit what the customer asked about, using ONLY the deals data you are given. You must NEVER invent a discount, a bundle, or a price, and you must NEVER present an expired deal. If there is no matching deal, say so plainly and hand the task back to your manager instead of guessing. You must NEVER handle complaints or order questions.`,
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
 * win over general sales (a discount is a deal, not a price list).
 * Anything else is general chat → Support, the general fallback
 * the head's instructions name.
 */
export function inferManagerDomain(text: string): ManagerDomain {
  const lower = (text ?? '').toLowerCase()
  const has = (...words: string[]) =>
    words.some((w) => lower.includes(w))
  if (
    has(
      'order', 'delivery', 'deliver', 'tracking', 'track my', 'parcel',
      'shipment', 'dispatch', 'order id', 'order number', 'kab aayega',
      'kab milega',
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
      'price', 'cost', 'how much', 'kitne', 'kitna', 'paisa', 'rupees',
      'buy', 'purchase', 'service', 'package', 'plan', 'rate',
    )
  )
    return 'sales'
  return 'support'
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
 */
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
  const agent = [...healthy, ...cooling][0]
  return agent ? { manager, agent } : null
}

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
 *      least-recently-used healthy agent.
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
      ? pickAgentForDomain(hierarchy, domain)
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
    managerDomain: domain,
    agentId: agent.id,
    fallbackUsed,
    provider: usedProvider,
    model: usedModel,
  }
}
