import { describe, expect, it } from 'vitest'
import { ingestNotice } from './IngestTruncatedBanner'
import type { CapabilityState } from '@/services/api'

const cap = (id: string, status: CapabilityState['status'], detail: Record<string, unknown>): CapabilityState => ({
  id,
  status,
  reason: '',
  detail,
  since: '2026-12-03T10:00:00Z',
  audience: 'customer',
})

const freeOver = cap('ingest_caps', 'near', { nodes: 12, maxNodes: 10, pods: 120, maxPods: 150, hardCaps: true })
const seriesCap = cap('active_series', 'degraded', { count: 25000, max: 25000 })

// Finding #117: only the series cap loses data. Nodes and pods past Free's
// size are said in amber, never as «ingestion truncated».
describe('ingestNotice', () => {
  it('says nothing within the plan', () => {
    expect(ingestNotice({})).toBeNull()
    expect(ingestNotice({ ingest_caps: cap('ingest_caps', 'ok', { nodes: 3, maxNodes: 10, hardCaps: true }) })).toBeNull()
  })

  it('gives Free past its nodes or pods the amber notice', () => {
    expect(ingestNotice({ ingest_caps: freeOver })?.kind).toBe('past-plan-size')
    const podsOver = cap('ingest_caps', 'near', { nodes: 4, maxNodes: 10, pods: 151, maxPods: 150, hardCaps: true })
    expect(ingestNotice({ ingest_caps: podsOver })?.kind).toBe('past-plan-size')
  })

  it('says nothing while Free is only approaching its size', () => {
    const approaching = cap('ingest_caps', 'near', { nodes: 9, maxNodes: 10, pods: 140, maxPods: 150, hardCaps: true })
    expect(ingestNotice({ ingest_caps: approaching })).toBeNull()
  })

  it('says nothing on a paid plan past its soft caps', () => {
    const paid = cap('ingest_caps', 'near', { nodes: 40, maxNodes: 10, pods: 900, maxPods: 150, hardCaps: false })
    expect(ingestNotice({ ingest_caps: paid })).toBeNull()
  })

  it('lets the series cap win: it is the one that drops data', () => {
    expect(ingestNotice({ ingest_caps: freeOver, active_series: seriesCap })?.kind).toBe('series-cap')
    expect(ingestNotice({ active_series: seriesCap })?.kind).toBe('series-cap')
  })
})
