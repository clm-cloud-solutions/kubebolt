import { describe, expect, it } from 'vitest'
import type { ClusterInfo } from '@/types/kubernetes'
import { rankClusters, sidebarName, verdictNote } from './sidebarClusterRows'

const cluster = (name: string, clusterId: string, extra: Partial<ClusterInfo> = {}): ClusterInfo =>
  ({ name, context: `agent:${clusterId}`, displayName: name, clusterId, source: 'agent-proxy', agentConnected: true, active: false, server: '', ...extra }) as ClusterInfo

describe('the global sidebar’s clusters', () => {
  it('lists the worst first, the name breaking ties, five at most', () => {
    const clusters = [
      cluster('zeta', 'z'),
      cluster('alpha', 'a'),
      cluster('prod', 'p'),
      cluster('lab', 'l'),
      cluster('edge', 'e'),
      cluster('qa', 'q'),
    ]
    const summary = { p: { critical: 2 }, l: { warning: 4 }, a: {}, z: {}, q: {} }
    const { rows, total } = rankClusters(clusters, summary)
    expect(total).toBe(6)
    expect(rows.map((r) => r.name)).toEqual(['prod', 'lab', 'edge', 'alpha', 'qa'])
    expect(rows.map((r) => r.note)).toEqual(['2 crit', '4 warn', '', '', ''])
  })

  it('puts a cluster whose agent is gone after the warnings', () => {
    const { rows } = rankClusters([cluster('ok', 'o'), cluster('gone', 'g', { agentConnected: false })], { o: {}, g: {} })
    expect(rows.map((r) => [r.name, r.note])).toEqual([['gone', 'no contact'], ['ok', '']])
  })

  it('names a cluster without « (via agent)» and says nothing for a healthy one', () => {
    expect(sidebarName(cluster('kind-kubebolt-dev', 'k'))).toBe('kind-kubebolt-dev')
    expect(verdictNote('healthy', {})).toBe('')
    expect(verdictNote('unknown')).toBe('')
    expect(verdictNote('nocontact')).toBe('no contact')
  })
})
