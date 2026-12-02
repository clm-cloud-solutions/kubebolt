import type { ResourceItem } from '@/types/kubernetes'

// A node's pool as the API names it (package nodepool: the rule the plans
// use): an EKS node group, an AKS node pool, a GKE node pool, a Karpenter
// NodePool. Empty for a node no label places in one (kind, self-managed).
export function nodePoolOf(node: ResourceItem): { pool: string; source: string } {
  const pool = typeof node.pool === 'string' ? node.pool : ''
  const source = typeof node.poolSource === 'string' ? node.poolSource : ''
  return { pool, source: pool ? source : '' }
}

const POOL_KIND: Record<string, string> = {
  eks: 'EKS node group',
  aks: 'AKS node pool',
  gke: 'GKE node pool',
  karpenter: 'Karpenter NodePool',
}

// poolKind says who made the pool, in words: «EKS node group».
export function poolKind(source: string): string {
  return POOL_KIND[source] ?? 'node pool'
}

// NO_POOL is the filter key for nodes in no pool: «-», which no provider
// allows as a pool's name.
export const NO_POOL = '-'

// poolCounts: each pool with its nodes, the largest first, then the name;
// nodes in no pool last, under NO_POOL. Empty when the nodes span fewer than
// two groups: one pool, or none, leaves nothing to filter.
export function poolCounts(nodes: ResourceItem[]): { key: string; label: string; count: number }[] {
  const counts = new Map<string, number>()
  for (const n of nodes) {
    const key = nodePoolOf(n).pool || NO_POOL
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  if (counts.size < 2) return []
  return [...counts.entries()]
    .map(([key, count]) => ({ key, label: key === NO_POOL ? 'No pool' : key, count }))
    .sort((a, b) => Number(a.key === NO_POOL) - Number(b.key === NO_POOL) || b.count - a.count || a.label.localeCompare(b.label))
}

// inPool: the node belongs to the filter's group ('' is every node).
export function inPool(node: ResourceItem, key: string): boolean {
  if (!key) return true
  const pool = nodePoolOf(node).pool
  return key === NO_POOL ? !pool : pool === key
}
