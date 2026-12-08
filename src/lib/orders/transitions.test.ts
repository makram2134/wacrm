import { describe, it, expect } from 'vitest'
import { canTransition, orderStatusToStageName } from './transitions'

describe('canTransition', () => {
  it('allows order_placed -> payment_done with payment proof', () => {
    expect(
      canTransition('order_placed', 'payment_done', {
        hasPaymentProof: true,
        explicitConfirm: false,
      }),
    ).toEqual({ ok: true })
  })

  it('allows order_placed -> payment_done with an explicit agent confirm', () => {
    expect(
      canTransition('order_placed', 'payment_done', {
        hasPaymentProof: false,
        explicitConfirm: true,
      }),
    ).toEqual({ ok: true })
  })

  it('blocks order_placed -> payment_done with neither proof nor confirm', () => {
    expect(
      canTransition('order_placed', 'payment_done', {
        hasPaymentProof: false,
        explicitConfirm: false,
      }),
    ).toEqual({ ok: false, reason: 'payment_proof_or_confirm_required' })
  })

  it('allows payment_done -> delivered', () => {
    expect(
      canTransition('payment_done', 'delivered', {
        hasPaymentProof: true,
        explicitConfirm: false,
      }),
    ).toEqual({ ok: true })
  })

  it('blocks order_placed -> delivered (must confirm payment first)', () => {
    expect(
      canTransition('order_placed', 'delivered', {
        hasPaymentProof: true,
        explicitConfirm: true,
      }),
    ).toEqual({ ok: false, reason: 'invalid_transition' })
  })

  it('allows cancelling from any open status', () => {
    for (const from of ['order_placed', 'payment_done'] as const) {
      expect(
        canTransition(from, 'cancelled', {
          hasPaymentProof: false,
          explicitConfirm: false,
        }),
      ).toEqual({ ok: true })
    }
  })

  it('blocks every transition out of delivered and cancelled', () => {
    for (const from of ['delivered', 'cancelled'] as const) {
      for (const to of ['payment_done', 'delivered', 'cancelled'] as const) {
        const result = canTransition(from, to, {
          hasPaymentProof: true,
          explicitConfirm: true,
        })
        expect(result.ok).toBe(false)
        expect(result.reason).toBe(
          from === to ? 'already_in_status' : 'order_is_closed',
        )
      }
    }
  })

  it('blocks payment_done -> order_placed (no going backwards)', () => {
    expect(
      canTransition('payment_done', 'order_placed', {
        hasPaymentProof: false,
        explicitConfirm: false,
      }),
    ).toEqual({ ok: false, reason: 'invalid_transition' })
  })
})

describe('orderStatusToStageName', () => {
  it('maps each status to its pipeline stage', () => {
    expect(orderStatusToStageName('order_placed')).toBe('Order Placed')
    expect(orderStatusToStageName('payment_done')).toBe('Payment Done')
    expect(orderStatusToStageName('delivered')).toBe('Completed')
    expect(orderStatusToStageName('cancelled')).toBeNull()
  })
})
