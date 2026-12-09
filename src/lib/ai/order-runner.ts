/**
 * Order Runner agent (Part 4 — agent chain).
 *
 * The Order Runner is the ONE agent that runs/creates orders. This
 * module is its executable job: the payment-confirm flow calls
 * `createOrderViaRunner` — never a direct `orders` insert, never
 * a second copy of `createOrderFromPayment`.
 *
 * The run is attributed to the Order Runner agent row when one is
 * configured (`markAgentUsed` / `markAgentFailed`, the same
 * bookkeeping `runHeadTask` does for LLM runs), so the Orders
 * manager can see the runner worked. When no Order Runner agent
 * exists yet (hierarchy not set up), the order is still created —
 * fail-open, head-direct style — and the result says so
 * (`runnerAgentId: null`).
 *
 * The Order Runner never confirms a payment itself: the caller
 * passes `paymentVerified` (see `createOrderFromPayment` — vision
 * output never auto-confirms). The runner also never chats with
 * the customer — chatting is the Chatter's job.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  createOrderFromPayment,
  type CreateOrderFromPaymentInput,
  type CreateOrderFromPaymentOptions,
  type CreateOrderFromPaymentResult,
} from '@/lib/orders/create-from-payment'
import {
  loadHierarchy,
  markAgentFailed,
  markAgentUsed,
  pickAgentByName,
  type HierarchyTree,
} from './hierarchy'

/** The Order Runner's stored agent name (see DEFAULT_MANAGERS). */
export const ORDER_RUNNER_AGENT_NAME = 'Order Runner agent'

export type CreateOrderViaRunnerResult = CreateOrderFromPaymentResult & {
  /** The Order Runner agent row that ran it, or null when no runner is configured. */
  runnerAgentId: string | null
}

/**
 * Find the Order Runner agent in a loaded hierarchy tree.
 * Null when the chain is not set up (no runner row).
 */
export function findOrderRunnerAgent(
  tree: HierarchyTree,
): { managerId: string; agentId: string } | null {
  const pick = pickAgentByName(tree, ORDER_RUNNER_AGENT_NAME)
  if (!pick) return null
  return { managerId: pick.manager.id, agentId: pick.agent.id }
}

/**
 * Run a confirmed payment through the Order Runner: create (or
 * complete) the order via the shared `createOrderFromPayment`
 * function, attributed to the runner agent. Validation failures
 * come back as `{ ok: false, error }` — a database failure throws,
 * like the manual-order route.
 */
export async function createOrderViaRunner(
  db: SupabaseClient,
  accountId: string,
  input: CreateOrderFromPaymentInput,
  opts: CreateOrderFromPaymentOptions & { hierarchy?: HierarchyTree } = {},
): Promise<CreateOrderViaRunnerResult> {
  const hierarchy =
    opts.hierarchy ?? (await loadHierarchy(db, accountId))
  const runner = findOrderRunnerAgent(hierarchy)
  let result: CreateOrderFromPaymentResult
  try {
    result = await createOrderFromPayment(db, input, opts)
  } catch (err) {
    // A real failure (not a validation rejection) — record it on
    // the runner so the manager skips it for a while.
    if (runner) await markAgentFailed(db, runner.agentId, err)
    throw err
  }
  if (result.ok && runner) {
    await markAgentUsed(db, runner.agentId)
  }
  return { ...result, runnerAgentId: runner ? runner.agentId : null }
}
