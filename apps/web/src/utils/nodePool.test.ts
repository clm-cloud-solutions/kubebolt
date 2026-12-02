import { describe, expect, it } from 'vitest'
import type { ResourceItem } from '@/types/kubernetes'
import { NO_POOL, inPool, nodePoolOf, poolCounts, poolKind } from './nodePool'

const node = (name: string, pool = '', poolSource = ''): ResourceItem =>
  ({ name, namespace: '', status: 'Ready', age: '1d', createdAt: '', labels: {}, annotations: {}, pool, poolSource }) as ResourceItem

describe('nodePool', () => {
  it('reads the pool the API names, and who made it', () => {
    expect(nodePoolOf(node('a', 'ng-a', 'eks'))).toEqual({ pool: 'ng-a', source: 'eks' })
    expect(nodePoolOf(node('b'))).toEqual({ pool: '', source: '' })
    expect(poolKind('eks')).toBe('EKS node group')
    expect(poolKind('aks')).toBe('AKS node pool')
    expect(poolKind('karpenter')).toBe('Karpenter NodePool')
  })

  it('counts pools largest first, nodes in no pool last, and nothing for a single group', () => {
    const nodes = [node('1', 'ng-b', 'eks'), node('2', 'ng-a', 'eks'), node('3', 'ng-a', 'eks'), node('cp')]
    expect(poolCounts(nodes)).toEqual([
      { key: 'ng-a', label: 'ng-a', count: 2 },
      { key: 'ng-b', label: 'ng-b', count: 1 },
      { key: NO_POOL, label: 'No pool', count: 1 },
    ])
    expect(poolCounts([node('1', 'ng-a', 'eks'), node('2', 'ng-a', 'eks')])).toEqual([])
    expect(poolCounts([node('kind-worker'), node('kind-control-plane')])).toEqual([])
  })

  it('filters by pool, or by no pool', () => {
    expect(inPool(node('1', 'ng-a', 'eks'), '')).toBe(true)
    expect(inPool(node('1', 'ng-a', 'eks'), 'ng-a')).toBe(true)
    expect(inPool(node('1', 'ng-a', 'eks'), 'ng-b')).toBe(false)
    expect(inPool(node('cp'), NO_POOL)).toBe(true)
    expect(inPool(node('1', 'ng-a', 'eks'), NO_POOL)).toBe(false)
  })
})
