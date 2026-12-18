import { describe, expect, it } from 'vitest'
import { insightAttentionItems } from './insightAttention'

const clusters = [
  { clusterId: 'uid-a', name: 'ctx-a', displayName: 'prod' },
  { clusterId: 'uid-b', name: 'ctx-b' },
  { name: 'kubeconfig-only' },
]

describe('insightAttentionItems', () => {
  it('raises one critical row per cluster with a critical insight open, and opens that cluster', () => {
    const rows = insightAttentionItems(clusters, { 'uid-a': { critical: 2, warning: 3 }, 'uid-b': { warning: 4 } })
    expect(rows).toEqual([
      {
        sev: 'crit',
        source: 'insights',
        text: '2 critical insights open',
        hint: 'and 3 warnings',
        where: 'prod',
        to: '/insights',
        cluster: 'uid-a',
      },
    ])
  })

  it('names the cluster by its context when it has no display name, and says so when there are no warnings', () => {
    const rows = insightAttentionItems(clusters, { 'uid-b': { critical: 1 } })
    expect(rows[0]).toMatchObject({ text: '1 critical insight open', hint: 'in this cluster', where: 'ctx-b' })
  })

  it('adds nothing while the summary has not arrived, or for a cluster with no id', () => {
    expect(insightAttentionItems(clusters, undefined)).toEqual([])
    expect(insightAttentionItems([{ name: 'kubeconfig-only' }], { '': { critical: 5 } })).toEqual([])
  })
})
