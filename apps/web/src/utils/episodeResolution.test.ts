import { describe, expect, it } from 'vitest'
import { resolutionLabel } from './episodeResolution'

describe('resolutionLabel', () => {
  it('writes out the kinds the API stores', () => {
    expect(resolutionLabel('auto_recovered')).toBe('auto-recovered')
    expect(resolutionLabel('rule_changed')).toBe('rule changed')
  })

  it('passes a one-word kind through', () => {
    expect(resolutionLabel('remediated')).toBe('remediated')
    expect(resolutionLabel('manual')).toBe('manual')
  })

  it('never shows an underscore, even for a kind it does not know', () => {
    expect(resolutionLabel('closed_by_operator')).toBe('closed by operator')
  })

  it('answers empty when there is no kind, so callers can fall back', () => {
    expect(resolutionLabel(undefined)).toBe('')
    expect(resolutionLabel(null)).toBe('')
    expect(resolutionLabel('')).toBe('')
  })
})
