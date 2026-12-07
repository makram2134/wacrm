import { describe, expect, it } from 'vitest'
import {
  ACCOUNT_TIMEZONE,
  aiAutoreplyOffUpdate,
  aiAutoreplyOnUpdate,
  BULK_AI_CHATS_MAX_ROWS,
  startOfTodayKarachi,
} from './autoreply-transitions'

describe('aiAutoreplyOnUpdate — matches the single-chat endpoint (paused: false)', () => {
  it('clears the pause, pins AI on, releases the assignee, resets count + handoff note', () => {
    expect(aiAutoreplyOnUpdate()).toEqual({
      ai_autoreply_disabled: false,
      ai_autoreply_override: true,
      assigned_agent_id: null,
      ai_reply_count: 0,
      ai_handoff_summary: null,
    })
  })
})

describe('aiAutoreplyOffUpdate — matches the single-chat endpoint (paused: true)', () => {
  it('pauses and clears the pin, without touching the assignment by default', () => {
    expect(aiAutoreplyOffUpdate('user-1', false)).toEqual({
      ai_autoreply_disabled: true,
      ai_autoreply_override: false,
    })
  })

  it('assigns the thread to the caller only for the Take over flow', () => {
    expect(aiAutoreplyOffUpdate('user-1', true)).toEqual({
      ai_autoreply_disabled: true,
      ai_autoreply_override: false,
      assigned_agent_id: 'user-1',
    })
  })

  it('never writes an assignment without a user id', () => {
    expect(aiAutoreplyOffUpdate(null, true)).toEqual({
      ai_autoreply_disabled: true,
      ai_autoreply_override: false,
    })
  })
})

describe('startOfTodayKarachi — "today" is the calendar day in Asia/Karachi', () => {
  it('uses the Asia/Karachi timezone', () => {
    expect(ACCOUNT_TIMEZONE).toBe('Asia/Karachi')
  })

  it('is 19:00 UTC the previous day while it is still that day in Karachi', () => {
    // 2026-12-07 23:59:59 PKT == 2026-12-07 18:59:59 UTC — still Dec 7.
    expect(startOfTodayKarachi(new Date('2026-12-07T18:59:59Z'))).toEqual(
      new Date('2026-12-06T19:00:00.000Z'),
    )
  })

  it('rolls over at midnight Karachi (19:00 UTC)', () => {
    // 2026-12-08 00:00:00 PKT == 2026-12-07 19:00:00 UTC — now Dec 8.
    expect(startOfTodayKarachi(new Date('2026-12-07T19:00:00Z'))).toEqual(
      new Date('2026-12-07T19:00:00.000Z'),
    )
  })

  it('is midnight Karachi for a mid-afternoon PKT instant', () => {
    // 2026-12-07 15:00 PKT == 10:00 UTC.
    expect(startOfTodayKarachi(new Date('2026-12-07T10:00:00Z'))).toEqual(
      new Date('2026-12-06T19:00:00.000Z'),
    )
  })

  it('the bulk cap is a sane bound', () => {
    expect(BULK_AI_CHATS_MAX_ROWS).toBe(500)
  })
})
