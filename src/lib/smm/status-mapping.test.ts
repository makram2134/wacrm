import { describe, it, expect } from 'vitest'
import { isTerminalPanelStatus, mapPanelStatus } from './status-mapping'

describe('mapPanelStatus', () => {
  it('maps the standard SMM-panel vocabulary', () => {
    expect(mapPanelStatus('Pending')).toBe('pending')
    expect(mapPanelStatus('In progress')).toBe('in_progress')
    expect(mapPanelStatus('In Progress')).toBe('in_progress')
    expect(mapPanelStatus('Processing')).toBe('processing')
    expect(mapPanelStatus('Completed')).toBe('completed')
    expect(mapPanelStatus('Partial')).toBe('partial')
    expect(mapPanelStatus('Canceled')).toBe('canceled')
  })

  it('handles spelling and separator variants', () => {
    expect(mapPanelStatus('in_progress')).toBe('in_progress')
    expect(mapPanelStatus('Cancelled')).toBe('canceled')
    expect(mapPanelStatus('complete')).toBe('completed')
    expect(mapPanelStatus('IN PROGRESS')).toBe('in_progress')
  })

  it('returns unknown for anything outside the vocabulary', () => {
    expect(mapPanelStatus('Refunded')).toBe('unknown')
    expect(mapPanelStatus('')).toBe('unknown')
    expect(mapPanelStatus(null)).toBe('unknown')
    expect(mapPanelStatus(42)).toBe('unknown')
  })
})

describe('isTerminalPanelStatus', () => {
  it('treats completed / partial / canceled as terminal', () => {
    expect(isTerminalPanelStatus('completed')).toBe(true)
    expect(isTerminalPanelStatus('partial')).toBe(true)
    expect(isTerminalPanelStatus('canceled')).toBe(true)
    expect(isTerminalPanelStatus('pending')).toBe(false)
    expect(isTerminalPanelStatus('in_progress')).toBe(false)
    expect(isTerminalPanelStatus('processing')).toBe(false)
  })
})
