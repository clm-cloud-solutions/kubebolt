import type { ClusterInfo } from '@/types/kubernetes'
import { clusterVerdict, type HealthVerdict, type InsightCounts } from '@/utils/clusterHealth'
import { parseClusterDisplayName } from '@/utils/cluster'

// The global sidebar's «Clusters» section: the door into a cluster that the
// global menu did not have (2.8.1). Worst first, by the order Fleet uses, so
// the cluster that needs someone is the first one under the cursor.

/** How many clusters the section lists; the rest are one click away in Fleet. */
export const SIDEBAR_CLUSTERS = 5

const HEALTH_ORDER: Record<HealthVerdict, number> = { critical: 0, warning: 1, nocontact: 2, unknown: 3, healthy: 4 }

export interface SidebarClusterRow {
  cluster: ClusterInfo
  /** The name without the « (via agent)» decoration: the sidebar is narrow. */
  name: string
  verdict: HealthVerdict
  /** What the row says beside the name, empty when there is nothing to say. */
  note: string
}

/** sidebarName: the cluster's display name, without « (via agent)». */
export function sidebarName(cluster: ClusterInfo): string {
  return parseClusterDisplayName(cluster).replace(/ \(via agent\)$/, '')
}

/** verdictNote: «2 crit», «4 warn», «no contact»; nothing for a healthy
 * cluster or one with no data yet. */
export function verdictNote(verdict: HealthVerdict, counts?: InsightCounts): string {
  switch (verdict) {
    case 'critical':
      return `${counts?.critical ?? 0} crit`
    case 'warning':
      return `${counts?.warning ?? 0} warn`
    case 'nocontact':
      return 'no contact'
    default:
      return ''
  }
}

/** rankClusters: the clusters worst first, the name breaking ties, at most
 * `limit` of them, and how many there are in all. */
export function rankClusters(
  clusters: ClusterInfo[],
  bySeverityCluster: Record<string, InsightCounts> | undefined,
  limit = SIDEBAR_CLUSTERS,
): { rows: SidebarClusterRow[]; total: number } {
  const rows = clusters.map((cluster) => {
    const counts = cluster.clusterId ? bySeverityCluster?.[cluster.clusterId] : undefined
    const verdict = clusterVerdict(cluster, counts)
    return { cluster, name: sidebarName(cluster), verdict, note: verdictNote(verdict, counts) }
  })
  rows.sort((a, b) => HEALTH_ORDER[a.verdict] - HEALTH_ORDER[b.verdict] || a.name.localeCompare(b.name))
  return { rows: rows.slice(0, limit), total: clusters.length }
}
