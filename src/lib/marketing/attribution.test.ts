import { describe, it, expect } from 'vitest'
import {
  parseReferral,
  groupAttribution,
} from './attribution'

describe('parseReferral', () => {
  it('parses a full click-to-WhatsApp referral', () => {
    expect(
      parseReferral({
        referral: {
          source_url: 'https://www.facebook.com/ads/123',
          source_id: '123456789',
          source_type: 'ad',
          headline: 'Best TikTok Likes',
          body: 'Cheap and fast',
          ctwa_clid: 'abc-def-123',
        },
      }),
    ).toEqual({
      sourceId: '123456789',
      sourceType: 'ad',
      ctwaClid: 'abc-def-123',
    })
  })

  it('returns null when there is no referral', () => {
    expect(parseReferral({})).toBeNull()
    expect(parseReferral(null)).toBeNull()
    expect(parseReferral(undefined)).toBeNull()
    expect(parseReferral({ referral: null })).toBeNull()
  })

  it('returns null when the referral has no source_id', () => {
    expect(parseReferral({ referral: { source_type: 'ad' } })).toBeNull()
    expect(parseReferral({ referral: { source_id: '   ' } })).toBeNull()
  })

  it('keeps missing optional fields as null instead of inventing them', () => {
    expect(parseReferral({ referral: { source_id: '999' } })).toEqual({
      sourceId: '999',
      sourceType: null,
      ctwaClid: null,
    })
  })
})

describe('groupAttribution', () => {
  it('groups by ad source with distinct customers, order counts and revenue', () => {
    const groups = groupAttribution([
      { ad_source_id: 'ad-1', contact_id: 'c1', total_rs: 150 },
      { ad_source_id: 'ad-1', contact_id: 'c1', total_rs: 459 },
      { ad_source_id: 'ad-1', contact_id: 'c2', total_rs: 50 },
      { ad_source_id: 'ad-2', contact_id: 'c3', total_rs: 919 },
      { ad_source_id: null, contact_id: 'c4', total_rs: 150 },
    ])
    expect(groups).toEqual([
      { adSourceId: 'ad-2', customers: 1, orders: 1, revenue: 919 },
      { adSourceId: 'ad-1', customers: 2, orders: 3, revenue: 659 },
      { adSourceId: null, customers: 1, orders: 1, revenue: 150 },
    ])
  })

  it('counts a null total as Rs 0 and returns [] for no rows', () => {
    const groups = groupAttribution([
      { ad_source_id: 'ad-1', contact_id: 'c1', total_rs: null },
    ])
    expect(groups).toEqual([
      { adSourceId: 'ad-1', customers: 1, orders: 1, revenue: 0 },
    ])
    expect(groupAttribution([])).toEqual([])
  })
})
