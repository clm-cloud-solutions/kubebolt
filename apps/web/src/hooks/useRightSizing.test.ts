import { describe, expect, it } from 'vitest'
import { changeLabel, collectedLabel, formatQuantity, historyNeededLabel, historySpanLabel, recChange, requestChange, rightSizingState, transitionWords, valueChanges, type Recommendation, type ResourceFinding } from './useRightSizing'

const base = { isLoading: false, error: null, insufficientHistory: false }

describe('rightSizingState', () => {
  it('says clean only when a read succeeded, history is enough and nothing breaks a rule', () => {
    expect(rightSizingState(base, 0)).toBe('clean')
  })

  it('never reads a failed request as clean', () => {
    expect(rightSizingState({ ...base, error: new Error('502') }, 0)).toBe('error')
  })

  it('never reads a cluster still collecting as clean', () => {
    expect(rightSizingState({ ...base, insufficientHistory: true }, 0)).toBe('collecting')
  })

  it('is loading before the first answer', () => {
    expect(rightSizingState({ ...base, isLoading: true }, 0)).toBe('loading')
  })

  it('keeps recommendations already on screen over a later failed refresh', () => {
    expect(rightSizingState({ ...base, error: new Error('502') }, 3)).toBe('recs')
  })
})

describe('collectedLabel', () => {
  it('counts hours towards the 2 days the rules need', () => {
    expect(collectedLabel(0.5)).toBe('12h of 2 days collected')
  })

  it('rounds a sliver of history up to one hour', () => {
    expect(collectedLabel(0.01)).toBe('1h of 2 days collected')
  })

  it('says so when there is no history at all', () => {
    expect(collectedLabel(undefined)).toBe('no usage history yet')
    expect(collectedLabel(0)).toBe('no usage history yet')
  })
})

describe('a platform that lowered the minimum history', () => {
  it('counts towards the minimum it set', () => {
    expect(collectedLabel(20 / 24, 36)).toBe('20h of 1 day 12h collected')
    expect(collectedLabel(30 / 24, 72)).toBe('1 day 6h of 3 days collected')
  })
  it('says what is needed in days, hours under a day', () => {
    expect(historyNeededLabel()).toBe('2 days')
    expect(historyNeededLabel(24)).toBe('1 day')
    expect(historyNeededLabel(36)).toBe('1 day 12h')
    expect(historyNeededLabel(12)).toBe('12h')
  })
  it('names a P95 under two days exactly, whole days above', () => {
    expect(historySpanLabel(44 / 24)).toBe('1 day 20h')
    expect(historySpanLabel(10 / 24)).toBe('10h')
    expect(historySpanLabel(3)).toBe('3d')
    expect(historySpanLabel(undefined)).toBe('7d')
  })
})

const ok: ResourceFinding = { state: 'ok', request: 0, limit: 0, p95: 0 }

// Every value is per pod and per container (finding #115): what a workload
// frees or adds is the change times its pods, over its containers.
describe('recChange', () => {
  it('frees what over-provisioned requests hand back, times the pods', () => {
    const cpu: ResourceFinding = { state: 'over', request: 500, limit: 0, p95: 10, suggestRequest: 250, capped: true }
    const rec: Recommendation = {
      namespace: 'shop', kind: 'Deployment', name: 'web', severity: 'warning', reason: '', pods: 3,
      cpu, mem: ok, containers: [{ name: 'app', cpu, mem: ok }, { name: 'proxy', cpu: { ...cpu, request: 100, suggestRequest: 50 }, mem: ok }],
    }
    expect(recChange(rec)).toEqual({ freedCpu: 750 + 150, freedMem: 0, addedCpu: 0, addedMem: 0 })
  })

  it('adds what raised requests reserve, apart from what is freed', () => {
    const mi = 1024 * 1024
    const under: ResourceFinding = { state: 'under', request: 256 * mi, limit: 0, p95: 600 * mi, peak: 669 * mi, suggestRequest: 780 * mi }
    const rec: Recommendation = {
      namespace: 'login', kind: 'Deployment', name: 'keycloak', severity: 'warning', reason: '', pods: 2,
      cpu: ok, mem: under, containers: [{ name: 'keycloak', cpu: ok, mem: under }],
    }
    expect(recChange(rec)).toEqual({ freedCpu: 0, freedMem: 0, addedCpu: 0, addedMem: 2 * 524 * mi })
  })

  it('counts a near-limit request raise as added, a limit raise as nothing', () => {
    expect(requestChange({ state: 'near-limit', request: 100, limit: 200, p95: 190, suggestRequest: 230, suggestLimit: 290 })).toEqual({ freed: 0, added: 130 })
    expect(requestChange({ state: 'near-limit', request: 100, limit: 200, p95: 170, suggestLimit: 260 })).toEqual({ freed: 0, added: 0 })
    expect(requestChange({ state: 'no-specs', request: 0, limit: 0, p95: 300, suggestRequest: 360 })).toEqual({ freed: 0, added: 0 })
  })
})

// The panel's row shows one pod's values as a manifest takes them; the
// tooltip explains them (finding #115).
describe('valueChanges', () => {
  const mi = 1024 * 1024
  it('lists every request and limit that moves in one pod, in order', () => {
    const cpu: ResourceFinding = { state: 'under', request: 10, limit: 500, p95: 60.4, suggestRequest: 80 }
    const mem: ResourceFinding = { state: 'near-limit', request: 64 * mi, limit: 256 * mi, p95: 125 * mi, peak: 211 * mi, suggestRequest: 250 * mi, suggestLimit: 320 * mi }
    const rec: Recommendation = {
      namespace: 'kb', kind: 'DaemonSet', name: 'agent', severity: 'critical', reason: '', pods: 8,
      cpu, mem, containers: [{ name: 'agent', cpu, mem }],
    }
    expect(valueChanges(rec)).toEqual([
      { resource: 'cpu', field: 'request', from: 10, to: 80 },
      { resource: 'memory', field: 'request', from: 64 * mi, to: 250 * mi },
      { resource: 'memory', field: 'limit', from: 256 * mi, to: 320 * mi },
    ])
  })

  it('names the container when the pod has several, and a first request starts from none', () => {
    const cut: ResourceFinding = { state: 'over', request: 100, limit: 0, p95: 8, suggestRequest: 50, capped: true }
    const first: ResourceFinding = { state: 'no-specs', request: 0, limit: 0, p95: 0, peak: 150 * mi, suggestRequest: 180 * mi }
    const rec: Recommendation = {
      namespace: 'kyverno', kind: 'Deployment', name: 'admission', severity: 'warning', reason: '', pods: 1,
      cpu: cut, mem: first, containers: [{ name: 'kyverno', cpu: cut, mem: ok }, { name: 'sidecar', cpu: ok, mem: first }],
    }
    expect(valueChanges(rec)).toEqual([
      { container: 'kyverno', resource: 'cpu', field: 'request', from: 100, to: 50 },
      { container: 'sidecar', resource: 'memory', field: 'request', from: 0, to: 180 * mi },
    ])
  })
})

describe('formatQuantity', () => {
  const mi = 1024 * 1024
  it('writes a request or a limit exactly under a Gi, in Gi from there', () => {
    expect(formatQuantity('memory', 64 * mi)).toBe('64 Mi')
    expect(formatQuantity('memory', 1090 * mi)).toBe('1.06 Gi')
    expect(formatQuantity('memory', 3150 * mi)).toBe('3.08 Gi')
    expect(formatQuantity('memory', 2048 * mi)).toBe('2 Gi')
    expect(formatQuantity('cpu', 80)).toBe('80m')
    expect(formatQuantity('cpu', 1250)).toBe('1.25 cores')
    expect(formatQuantity('cpu', 2000)).toBe('2 cores')
  })
  it('writes a measured usage to one decimal', () => {
    expect(formatQuantity('memory', 221184000)).toBe('210.9 Mi')
    expect(formatQuantity('cpu', 60.44)).toBe('60m')
    expect(formatQuantity('cpu', 5.7)).toBe('5.7m')
  })
})

describe('transitionWords', () => {
  const mi = 1024 * 1024
  it('writes the unit once when both sides share it', () => {
    expect(transitionWords('memory', 64 * mi, 250 * mi)).toBe('64 → 250 Mi')
    expect(transitionWords('cpu', 10, 80)).toBe('10 → 80m')
  })
  it('keeps both units when they differ, and says none for a first value', () => {
    expect(transitionWords('memory', 512 * mi, 2048 * mi)).toBe('512 Mi → 2 Gi')
    expect(transitionWords('memory', 512 * mi, 1536 * mi)).toBe('512 Mi → 1.5 Gi')
    expect(transitionWords('memory', 0, 1090 * mi)).toBe('none → 1.06 Gi')
    expect(transitionWords('memory', 1536 * mi, 2048 * mi)).toBe('1.5 → 2 Gi')
    expect(transitionWords('cpu', 0, 80)).toBe('none → 80m')
  })
  it('labels a change by resource and field', () => {
    expect(changeLabel({ resource: 'cpu', field: 'request' })).toBe('CPU request')
    expect(changeLabel({ resource: 'memory', field: 'limit' })).toBe('Memory limit')
  })
})
