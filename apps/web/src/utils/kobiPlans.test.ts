import { describe, expect, it } from 'vitest'
import {
  blockWords,
  changeLines,
  editableValues,
  excludedByReason,
  expiresIn,
  freedUnits,
  historyWords,
  raises,
  reservesMore,
  ownerWords,
  applyWhere,
  baselineWords,
  observedImpact,
  quantityBytes,
  quantityMilli,
  requestedBefore,
  rollbackCommand,
  rollbackFor,
  scopeWords,
  sharedNamespace,
  valueRange,
  valuesBody,
  workloadName,
  shortfallWords,
} from './kobiPlans'
import { kyvernoPlan } from '@/components/kobiPlans/planFixture'

describe('a step\'s editable values', () => {
  it('offers only what the step changes, with the engine\'s value and the per-pod P95 floor', () => {
    const step = kyvernoPlan().steps[0]
    const rows = editableValues({ ...step, engineParams: { containers: [{ container: 'kyverno', requests: { cpu: '20m' } }] } })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ container: 'kyverno', field: 'requests', res: 'cpu', value: '20m', engine: '20m', floor: '16m', today: '100m' })
    expect(valueRange(rows[0])).toBe('at least 16m (P95 per pod) · under 100m (today)')
    expect(valuesBody(rows, { [rows[0].key]: ' 30m ' })).toEqual({ containers: [{ container: 'kyverno', requests: { cpu: '30m' } }] })
    // Untouched values go back as they are.
    expect(valuesBody(rows, {})).toEqual({ containers: [{ container: 'kyverno', requests: { cpu: '20m' } }] })
  })
})

describe('kobiPlans words', () => {
  it('names the owner in words', () => {
    expect(ownerWords({ kind: 'helm', ref: 'kyverno' })).toBe('Helm · release kyverno')
    expect(ownerWords({ kind: 'gitops', ref: 'argocd:shop' })).toBe('Argo CD · shop')
    expect(ownerWords({ kind: 'provider', ref: 'aks' })).toBe('provider · AKS')
    expect(ownerWords({ kind: 'unknown' })).toBe('not identified')
    expect(ownerWords(undefined)).toBe('not identified')
  })

  it('names only what a step frees', () => {
    expect(freedUnits({ cpuMilli: 330, memBytes: 0, money: null })).toBe('330m CPU')
    expect(freedUnits({ cpuMilli: 90, memBytes: 120 * 1024 * 1024, money: null })).toBe('90m CPU · 120 Mi memory')
    expect(freedUnits({ cpuMilli: 1500, memBytes: 3 * 1024 ** 3, money: null })).toBe('1.5 cores CPU · 3 Gi memory')
    expect(freedUnits({ cpuMilli: 0, memBytes: 0, money: null })).toBeNull()
  })

  it('says the window and, for a younger cluster, how much data it covers', () => {
    expect(historyWords({ engine: { name: 'rightsizing', windowDays: 7, lowConfidence: false, computedAt: '' } })).toBe('CPU P95 and memory peak of the last 7 days')
    expect(historyWords({ engine: { name: 'rightsizing', windowDays: 3.1, lowConfidence: false, computedAt: '' } })).toMatch(/^CPU P95 and memory peak of the last 7 days \(3.1 days of data\)$/)
    expect(historyWords({ engine: { name: 'node-shape', windowDays: 7, lowConfidence: false, computedAt: '' } })).toBe('P95 of the last 7 days')
  })

  it('keeps the P95 wording for a right-sizing plan made before memory was sized from the peak', () => {
    const old = { evidence: { pods: 2 } } as never
    expect(historyWords({ engine: { name: 'rightsizing', windowDays: 7, lowConfidence: false, computedAt: '' }, steps: [old] })).toBe('P95 of the last 7 days')
  })

  it('says the scope', () => {
    expect(scopeWords({ scope: { namespaces: [], workloads: [] } })).toBe('whole cluster')
    expect(scopeWords({ scope: { namespaces: ['kyverno'], workloads: [] } })).toBe('namespace kyverno')
    expect(
      scopeWords({ scope: { namespaces: ['kyverno'], workloads: ['kyverno/a', 'kyverno/b', 'kyverno/c', 'kyverno/d'] } }),
    ).toBe('namespace kyverno · 4 workloads')
    expect(scopeWords({ scope: { namespaces: ['kyverno'], workloads: ['kyverno/deployment/a'] } })).toBe('namespace kyverno · a')
    expect(scopeWords({ scope: { namespaces: [], workloads: ['shop/api'] } })).toBe('shop/api')
  })

  it('says the namespace once when every workload shares it', () => {
    const t = (namespace: string, name: string) => ({ target: { type: 'deployments', namespace, name } })
    const one = { steps: [t('kyverno', 'a'), t('kyverno', 'b')], excluded: [] } as never
    const two = { steps: [t('kyverno', 'a')], excluded: [t('kube-system', 'c')] } as never
    expect(sharedNamespace(one)).toBe('kyverno')
    expect(sharedNamespace(two)).toBeNull()
    expect(workloadName({ namespace: 'kyverno', name: 'a' }, 'kyverno')).toBe('a')
    expect(workloadName({ namespace: 'kyverno', name: 'a' }, null)).toBe('kyverno / a')
  })

  it('says each change with what it was', () => {
    const lines = changeLines({
      params: { containers: [{ container: 'api', requests: { cpu: '120m', memory: '300Mi' } }] },
      before: { containers: [{ container: 'api', requests: { cpu: '500m', memory: '1Gi' }, limits: { cpu: '1' } }] },
    })
    expect(lines.map((l) => l.text)).toEqual(['cpu request 500m → 120m', 'memory request 1Gi → 300Mi'])
  })

  it('writes the rollback as a kubectl command', () => {
    expect(
      rollbackCommand({
        target: { type: 'deployments', namespace: 'payments', name: 'api' },
        rollback: { action: 'set_resources', params: { containers: [{ container: 'api', requests: { cpu: '500m', memory: '1Gi' } }] } },
      }),
    ).toBe('kubectl -n payments set resources deployment/api -c api --requests=cpu=500m,memory=1Gi')
    expect(rollbackCommand({ target: { type: 'pvcs', name: 'x' }, rollback: undefined })).toBeNull()
  })

  // A Helm or GitOps workload is undone where it was changed: a kubectl
  // command would be overwritten by the next upgrade or sync.
  it('undoes a step where its owner lets it be undone', () => {
    const rollback = { action: 'set_resources', params: { containers: [{ container: 'controller', requests: { cpu: '100m' } }] } }
    const helm = rollbackFor({ target: { type: 'deployments', namespace: 'kyverno', name: 'cleanup', owner: { kind: 'helm', ref: 'kyverno' } }, rollback })
    expect(helm.command).toBe('helm rollback kyverno -n kyverno')
    expect(helm.text).toMatch(/put cpu request 100m back in the values of release kyverno/)
    const other = rollbackFor({ target: { type: 'deployments', namespace: 'apps', name: 'x', owner: { kind: 'helm', ref: 'rel', namespace: 'infra' } }, rollback })
    expect(other.command).toBe('helm rollback rel -n infra')
    const gitops = rollbackFor({ target: { type: 'deployments', namespace: 'shop', name: 'web', owner: { kind: 'gitops', ref: 'argocd:shop' } }, rollback })
    expect(gitops.command).toBeNull()
    expect(gitops.text).toMatch(/Revert the change in the repository/)
    const nobody = rollbackFor({ target: { type: 'deployments', namespace: 'shop', name: 'web', owner: { kind: 'unknown' } }, rollback })
    expect(nobody.command).toBe('kubectl -n shop set resources deployment/web -c controller --requests=cpu=100m')
    expect(applyWhere({ kind: 'helm', ref: 'kyverno' })).toBe('in the values of release kyverno')
    expect(applyWhere({ kind: 'unknown' })).toBeNull()
  })

  it('groups exclusions by reason', () => {
    const groups = excludedByReason([
      { target: { type: 'deployments', name: 'a' }, reason: 'hpa_target' },
      { target: { type: 'deployments', name: 'b' }, reason: 'provider_managed' },
      { target: { type: 'deployments', name: 'c' }, reason: 'hpa_target' },
    ])
    expect(groups.map((g) => [g.reason, g.items.length])).toEqual([['hpa_target', 2], ['provider_managed', 1]])
  })

  it('counts the days to expiry', () => {
    const now = Date.parse('2026-11-25T18:00:00Z')
    expect(expiresIn('2026-12-02T18:00:00Z', now)).toBe('in 7 days')
    expect(expiresIn('2026-11-25T20:00:00Z', now)).toBe('today')
    expect(expiresIn('2026-11-24T18:00:00Z', now)).toBeNull()
  })

  // The impact card says what the plan's workloads cost before: none until
  // the first export, then their monthly cost and the data it averages.
  it('says the baseline', () => {
    const eur = (monthly: number) => ({ monthly, currency: 'eur', source: 'opencost' })
    const steps = [
      { baseline: { capturedAt: 'x', windowDays: 3.3, allocatedCost: eur(4.61) } },
      { baseline: { capturedAt: 'x', windowDays: 3.3, allocatedCost: eur(2.66) } },
    ] as never
    expect(baselineWords({ exportedAt: null, baseline: null, steps })).toBe('baseline taken at export')
    expect(baselineWords({ exportedAt: 'x', baseline: { capturedAt: 'x', windowDays: 3.3 }, steps })).toMatch(/^before: €?7[.,]27(\s?€)?\/month · 3\.3 days of data$/)
    const noMoney = [{ baseline: { capturedAt: 'x' } }] as never
    expect(baselineWords({ exportedAt: 'x', baseline: { capturedAt: 'x' }, steps: noMoney })).toBe("before: each step's requests")
    // With the cluster's bill, that is the baseline the impact is read against.
    expect(baselineWords({ exportedAt: 'x', baseline: { capturedAt: 'x', windowDays: 7, clusterCost: eur(96.5), clusterCostCovers: 'bill' }, steps })).toMatch(
      /^cluster bill before: €?96[.,]50(\s?€)?\/month · 7 days of data$/,
    )
  })

  // What a plan frees is not a saving (26-nov): measured, the headline is the
  // cluster's bill before and after; without it, the capacity freed, idle
  // while the nodes stay.
  it('reads the observed impact on the cluster bill, never as a saving', () => {
    const base = { steps: [], baseline: { capturedAt: 'x', clusterCostCovers: 'bill' as const }, exportedAt: 'x' }
    const observed = { measuredAt: 'x', windowDays: 7, cpuMilliFreed: 1140, memBytesFreed: 0, allocatedCost: { before: 20, after: 6.5, currency: 'eur' } }
    const flat = observedImpact({ ...base, impact: { estimated: { cpuMilli: 1140, memBytes: 0, money: null }, observed: { ...observed, clusterCost: { before: 100, after: 100, currency: 'eur', attributed: false } } } })
    expect(flat.value).toMatch(/^\+/)
    expect(flat.description).toBe('on the cluster bill: no saving yet')
    expect(flat.caption).toContain('1.14 cores CPU freed')
    const fell = observedImpact({ ...base, impact: { estimated: { cpuMilli: 1140, memBytes: 0, money: null }, observed: { ...observed, clusterCost: { before: 100, after: 96, currency: 'eur', attributed: false } } } })
    // The sign is joined to the amount: a narrow card broke them apart.
    expect(fell.value).toMatch(/^−\u2060€?4[.,]00/)
    expect(fell.description).toBe('on the cluster bill, every change on it counted')
    const noBill = observedImpact({ ...base, impact: { estimated: { cpuMilli: 1140, memBytes: 0, money: null }, observed } })
    // Without the bill: how much of the estimate was measured, never the
    // estimate's own figure again.
    expect([noBill.value, noBill.unit, noBill.description]).toEqual(['100%', 'of the estimate', 'measured: 1.14 cores CPU freed, idle while the nodes stay'])
    expect(noBill.compare).toEqual({ dim: 'cpu', estimated: 1140, measured: 1140 })
    expect(fell.bills).toEqual({ before: 100, after: 96, currency: 'eur' })
    expect(noBill.caption).toMatch(/13[.,]50.*\/month at list prices$/)
    for (const c of [flat, fell, noBill]) expect(`${c.description} ${c.caption}`).not.toMatch(/savings/)
    // Both units freed: CPU is the figure, memory rides in the description,
    // never the whole phrase as the figure (it wrapped onto two lines).
    const both = observedImpact({ ...base, impact: { estimated: { cpuMilli: 150, memBytes: 0, money: null }, observed: { ...observed, cpuMilliFreed: 150, memBytesFreed: 100 * 2 ** 20, allocatedCost: undefined } } })
    expect([both.value, both.unit, both.description, both.highlight]).toEqual(['100%', 'of the estimate', 'measured: 150m CPU freed, plus 100 Mi memory', '100 Mi memory'])
    const withCost = observedImpact({ ...base, impact: { estimated: { cpuMilli: 150, memBytes: 0, money: null }, observed: { ...observed, cpuMilliFreed: 150, memBytesFreed: 100 * 2 ** 20 } } })
    expect([withCost.value, withCost.unit, withCost.description]).toEqual(['100%', 'of the estimate', 'measured: 150m CPU freed, plus 100 Mi memory, idle while the nodes stay'])
  })

  // The «capacity it frees» chart: today's requests of the plan's workloads,
  // per pod times the pods, in the plan's own quantities.
  it("reads what the plan's workloads request today", () => {
    expect([quantityMilli('100m'), quantityMilli('1'), quantityMilli('0.5'), quantityMilli('x')]).toEqual([100, 1000, 500, null])
    expect([quantityBytes('512Mi'), quantityBytes('1Gi'), quantityBytes('1G'), quantityBytes('?')]).toEqual([512 * 2 ** 20, 2 ** 30, 1e9, null])
    const step = (status: string, before: string, pods: number) => ({
      action: 'set_resources', status, evidence: { pods },
      params: { containers: [{ container: 'app', requests: { cpu: '50m' } }] },
      before: { containers: [{ container: 'app', requests: { cpu: before } }, { container: 'sidecar', requests: { cpu: '1' } }] },
    })
    const limitOnly = { ...step('pending', '300m', 2), params: { containers: [{ container: 'app', limits: { memory: '1Gi' } }] } }
    const plan = { steps: [step('pending', '200m', 3), step('applied', '1', 1), step('expired', '5', 1), limitOnly] } as never
    expect(requestedBefore(plan, 'cpu')).toBe(1600)
  })
})

describe('blockWords', () => {
  it('says which scheduling rule keeps a node, in words', () => {
    expect(blockWords({ node: 'node-3', reason: 'no_place', pod: 'shop/cache-3', owner: 'shop/cache' })).toBe(
      'a pod of shop/cache has nowhere to go among the nodes that stay: its scheduling rules (one per node, node affinity, host ports, selector or taints) leave none, so it keeps node-3',
    )
    expect(blockWords({ node: 'node-2', reason: 'unsimulated_rules', pod: 'shop/api-1', owner: 'shop/api' })).toBe(
      'shop/api has scheduling rules the plan does not simulate (pod affinity, a hard topology spread or anti-affinity across zones), so it keeps node-2',
    )
  })
})

// Finding #115: a right-sizing plan may reserve more than it frees.
describe('reservesMore', () => {
  const eur = (monthly: number) => ({ monthly, currency: 'eur', source: 'opencost' })
  it('compares the list prices when both sides have one', () => {
    expect(reservesMore({ estimated: { cpuMilli: 150, memBytes: 0, money: eur(3.12) }, adds: { cpuMilli: 680, memBytes: 0, money: eur(19.45) } })).toBe(true)
    expect(reservesMore({ estimated: { cpuMilli: 900, memBytes: 0, money: eur(20) }, adds: { cpuMilli: 100, memBytes: 0, money: eur(2) } })).toBe(false)
  })
  it('compares both units without prices, and is false with nothing raised', () => {
    expect(reservesMore({ estimated: { cpuMilli: 100, memBytes: 0, money: null }, adds: { cpuMilli: 200, memBytes: 0, money: null } })).toBe(true)
    expect(reservesMore({ estimated: { cpuMilli: 100, memBytes: 512, money: null }, adds: { cpuMilli: 200, memBytes: 0, money: null } })).toBe(false)
    expect(reservesMore({ estimated: { cpuMilli: 100, memBytes: 0, money: null } })).toBe(false)
    expect(raises({ adds: { cpuMilli: 0, memBytes: 0, money: null } })).toBe(false)
    expect(raises({ adds: { cpuMilli: 10, memBytes: 0, money: null } })).toBe(true)
  })
})

// Finding #115: a plan that raises requests is measured both ways, and what
// OpenCost allocates is said before → after, never as idle capacity.
describe('observedImpact of a plan that raises requests', () => {
  const mi = 1024 * 1024
  const eur = (monthly: number) => ({ monthly, currency: 'eur', source: 'opencost' })
  const impact = {
    estimated: { cpuMilli: 150, memBytes: 0, money: eur(3.12) },
    adds: { cpuMilli: 680, memBytes: 1935 * mi, money: eur(19.45) },
  }
  const base = { steps: [], baseline: null, exportedAt: '2026-12-01T00:00:00Z' }
  it('compares the change it estimated, freed and added, with what was measured', () => {
    const card = observedImpact({
      ...base,
      impact: {
        ...impact,
        observed: { measuredAt: '', windowDays: 7, cpuMilliFreed: 150, memBytesFreed: 0, cpuMilliAdded: 680, memBytesAdded: 1935 * mi, allocatedCost: { before: 10, after: 14.5, currency: 'eur' } },
      },
    } as never)
    expect([card.value, card.unit]).toEqual(['100%', 'of the estimate'])
    expect(card.description).toBe('measured: +\u2060680m CPU · +\u20601.89 Gi memory added, \u2212\u2060150m CPU freed')
    expect(card.bars?.map((b) => [b.label, b.share, b.display, b.tone])).toEqual([
      ['CPU added', 100, '+\u2060680m', 'added'],
      ['memory added', 100, '+\u20601.89 Gi', 'added'],
      ['CPU freed', 100, '\u2212\u2060150m', 'freed'],
    ])
    expect(card.caption).toMatch(/^7 days measured · allocated .*10\.00 → .*14\.50\/month at list prices$/)
  })
  it('does not call a bill that did not fall a saving that has not come yet', () => {
    const card = observedImpact({
      ...base,
      impact: {
        ...impact,
        observed: { measuredAt: '', windowDays: 7, cpuMilliFreed: 150, memBytesFreed: 0, cpuMilliAdded: 680, memBytesAdded: 0, clusterCost: { before: 100, after: 100, currency: 'eur', attributed: false } },
      },
    } as never)
    expect(card.description).toBe('on the cluster\'s nodes, every change on it counted')
    expect(card.caption).toContain('680m CPU added')
  })
})

// Until the plan is done its impact is not measured as a whole (P20): the
// steps measured so far say what they measured, and how many steps that is.
describe('observedImpact before the plan is done', () => {
  const mi = 1024 * 1024
  const eur = (monthly: number) => ({ monthly, currency: 'eur', source: 'opencost' })
  const step = (status: string, observed: unknown, adds?: unknown, pods = 1) =>
    ({ status, appliedAt: '2026-12-01T16:30:00Z', evidence: { pods }, impact: { estimated: { cpuMilli: 0, memBytes: 0, money: eur(0) }, adds, observed } }) as never
  it('adds up the steps measured so far against what they estimated', () => {
    const card = observedImpact({
      impact: { estimated: { cpuMilli: 150, memBytes: 0, money: eur(3.12) }, adds: { cpuMilli: 680, memBytes: 1935 * mi, money: eur(19.45) }, observed: null },
      steps: [
        step('verified', { measuredAt: '', windowDays: 0, cpuMilliFreed: 0, memBytesFreed: 0, cpuMilliAdded: 560, memBytesAdded: 1488 * mi, allocatedCost: { before: 4, after: 9.5, currency: 'eur' } }, { cpuMilli: 560, memBytes: 1488 * mi, money: eur(15.73) }, 8),
        step('verified', { measuredAt: '', windowDays: 0, cpuMilliFreed: 0, memBytesFreed: 0, memBytesAdded: 140 * mi, allocatedCost: { before: 1, after: 1.5, currency: 'eur' } }, { cpuMilli: 0, memBytes: 140 * mi, money: eur(0.38) }),
        step('pending', null),
        step('pending', null),
        step('expired', null),
      ],
      baseline: null,
      exportedAt: '2026-12-01T16:20:00Z',
    } as never)
    // Against the whole plan's estimate, marked as so far: 560 of 680m CPU
    // added, 1628 of 1935 Mi memory added, none of the 150m CPU to free yet.
    expect([card.value, card.unit]).toEqual(['55%', 'of the estimate, so far'])
    expect(card.description).toBe('measured so far: +\u2060560m CPU · +\u20601.59 Gi memory added, over 9 pods')
    expect(card.bars?.map((b) => [b.label, Math.round(b.share), b.display])).toEqual([
      ['CPU added', 82, '+\u2060560m of 680m'],
      ['memory added', 84, '+\u20601.59 Gi of 1.89 Gi'],
      ['CPU freed', 0, '0m of 150m'],
    ])
    expect(card.caption).toMatch(/^allocated .*5\.00 → .*11\.00\/month at list prices$/)
  })

  it('marks a plan that only lowers requests as partial too', () => {
    const card = observedImpact({
      impact: { estimated: { cpuMilli: 400, memBytes: 0, money: eur(8) }, observed: null },
      steps: [step('verified', { measuredAt: '', windowDays: 0, cpuMilliFreed: 100, memBytesFreed: 0 }), step('pending', null)],
      baseline: null,
      exportedAt: '2026-12-01T16:20:00Z',
    } as never)
    expect([card.value, card.unit, card.caption]).toEqual(['25%', 'of the estimate, so far', 'no OpenCost prices'])
    expect(card.description).toBe('measured so far: 100m CPU freed')
  })
})

// P37: a right-sizing plan's figure is what it changed; the cluster's bill is
// context, rate against rate with the nodes on each side, so a cluster that
// grew from 5 to 8 nodes in the meantime is not read as the plan's doing.
describe('observedImpact of a finished right-sizing plan', () => {
  const eur = (monthly: number) => ({ monthly, currency: 'eur', source: 'opencost' })
  const done = { status: 'verified', evidence: { pods: 8 } } as never
  const base = {
    kind: 'rightsizing' as const,
    impact: { estimated: { cpuMilli: 0, memBytes: 0, money: eur(0) }, adds: { cpuMilli: 560, memBytes: 0, money: eur(15) } },
    steps: [done],
    baseline: null,
    exportedAt: '2026-12-01T16:20:00Z',
  }
  it('heads with the plan\'s change and gives the bill at its rate, with the nodes', () => {
    const card = observedImpact({
      ...base,
      impact: {
        ...base.impact,
        observed: {
          measuredAt: '', windowDays: 7, cpuMilliFreed: 0, memBytesFreed: 0, cpuMilliAdded: 560,
          clusterCost: { before: 1181.69, after: 1700.32, currency: 'eur', attributed: false },
          clusterRate: { before: 1100, after: 1700.32, currency: 'eur', nodesBefore: 5, nodesAfter: 8 },
        },
      },
    } as never)
    expect([card.value, card.unit]).toEqual(['100%', 'of the estimate'])
    expect(card.bills).toBeUndefined()
    expect(card.caption).toMatch(/· cluster bill at its rate .*1,100\.00 → .*1,700\.32\/month · 5 → 8 nodes$/)
  })
  it('says what an older plan has: the 7-day bill against the window after, every change counted', () => {
    const card = observedImpact({
      ...base,
      impact: {
        ...base.impact,
        observed: { measuredAt: '', windowDays: 7, cpuMilliFreed: 0, memBytesFreed: 0, cpuMilliAdded: 560, clusterCost: { before: 1181.69, after: 1700.32, currency: 'eur', attributed: false } },
      },
    } as never)
    expect(card.value).toBe('100%')
    expect(card.caption).toMatch(/· cluster bill .*1,181\.69 → .*1,700\.32\/month, every change counted$/)
  })
})

describe('shortfallWords', () => {
  it('says what a pool lacks, rounded up like the server', () => {
    expect(shortfallWords({ pool: 'general', nodes: 3, cpuMilli: 1300, memBytes: 4.75 * 1024 ** 3 })).toBe(
      'If its largest node failed, its pods would need 1.3 cores of CPU and 4.75 Gi of memory more than the other 2 can allocate, and some would wait for room.',
    )
    expect(shortfallWords({ pool: 'general', nodes: 4, memBytes: 300 * 1024 ** 2 + 1 })).toBe(
      'If its largest node failed, its pods would need 301 Mi of memory more than the other 3 can allocate, and some would wait for room.',
    )
    expect(shortfallWords({ pool: 'general', nodes: 3, cpuMilli: 1001, memBytes: 10 * 1024 ** 3 })).toContain('1.01 cores of CPU and 10 Gi of memory')
    expect(shortfallWords({ pool: 'general', nodes: 3, cpuMilli: 999 })).toContain('need 999m of CPU more')
  })
})
