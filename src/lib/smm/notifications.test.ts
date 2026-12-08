import { describe, it, expect } from 'vitest'
import {
  buildCompletedText,
  buildProgressUpdateText,
  isProgressUpdateDue,
  SMM_COMPLETED_TEXT,
  SMM_PROGRESS_UPDATE_INTERVAL_MS,
  SMM_PROGRESS_UPDATE_TEXT,
} from './notifications'

describe('SMM notification texts', () => {
  it('uses the owner’s example tone verbatim', () => {
    expect(buildProgressUpdateText()).toBe(SMM_PROGRESS_UPDATE_TEXT)
    expect(buildProgressUpdateText()).toContain('In Progress hai')
    expect(buildProgressUpdateText()).toContain('pareshan na hon')
    expect(buildCompletedText()).toBe(SMM_COMPLETED_TEXT)
    expect(buildCompletedText()).toContain('successfully complete ho gaya hai')
    expect(buildCompletedText()).toContain('bohat shukriya')
  })

  it('inserts the service name when known, without inventing anything else', () => {
    expect(buildProgressUpdateText('TikTok Likes 1K')).toContain(
      'TikTok Likes 1K order abhi In Progress hai',
    )
    expect(buildCompletedText('TikTok Likes 1K')).toContain(
      'TikTok Likes 1K order successfully complete ho gaya hai',
    )
    expect(buildProgressUpdateText('  ')).toBe(SMM_PROGRESS_UPDATE_TEXT)
  })
})

describe('isProgressUpdateDue', () => {
  it('is due when never notified', () => {
    expect(isProgressUpdateDue(null)).toBe(true)
    expect(isProgressUpdateDue(undefined)).toBe(true)
  })

  it('is due only after the 1–2h interval', () => {
    const now = Date.now()
    expect(
      isProgressUpdateDue(new Date(now - 30 * 60 * 1000).toISOString(), now),
    ).toBe(false)
    expect(
      isProgressUpdateDue(
        new Date(now - SMM_PROGRESS_UPDATE_INTERVAL_MS).toISOString(),
        now,
      ),
    ).toBe(true)
    expect(
      isProgressUpdateDue(new Date(now - 2 * 60 * 60 * 1000).toISOString(), now),
    ).toBe(true)
  })
})
