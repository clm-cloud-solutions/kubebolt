import { useQuery } from '@tanstack/react-query'
import { NavLink, useNavigate } from 'react-router-dom'
import { ArrowRight, House } from 'lucide-react'
import { api } from '@/services/api'
import { useSwitchCluster } from '@/hooks/useSwitchCluster'
import { HEALTH_RAIL_CLASS, clusterVerdict, type InsightCounts } from '@/utils/clusterHealth'
import { rankClusters, sidebarName } from './sidebarClusterRows'

// The sidebar is the door between the two altitudes (2.8.1). Inside a cluster
// the only way back was the small «Fleet» crumb, and it led to Fleet, not
// Home; from global nothing said how to enter a cluster. These are the two
// halves of that door:
//   - ClusterExit, on top of the cluster menu: «Home», then the cluster's name
//     over its menu, so the menu says whose it is;
//   - GlobalClusterList, in the global menu: the clusters, worst first, each
//     one click from its Overview.
// Both links cross altitude on purpose and say so in their words, which is
// why they live here and not in the menus' tables (the sidebar scope test
// keeps every table item at its own altitude).

// The insights summary every global surface reads (Home, Fleet): same key,
// one request.
function useInsightsSummary() {
  return useQuery({
    queryKey: ['insights-summary'],
    queryFn: api.getInsightsSummary,
    refetchInterval: 60_000,
    retry: false,
  })
}

export function ClusterExit({ collapsed }: { collapsed: boolean }) {
  const { data: clusters } = useQuery({ queryKey: ['clusters'], queryFn: api.listClusters })
  const { data: summary } = useInsightsSummary()
  const active = clusters?.find((c) => c.active)
  const counts: InsightCounts | undefined = active?.clusterId ? summary?.bySeverityCluster?.[active.clusterId] : undefined
  const verdict = active ? clusterVerdict(active, counts) : 'unknown'
  return (
    <div>
      <NavLink
        to="/home"
        title={collapsed ? 'Home · every cluster' : 'Back to Home: what needs you in every cluster'}
        className="flex items-center gap-2.5 px-2 py-1.5 rounded-md text-[13px] text-kb-text-primary hover:bg-kb-card transition-colors"
      >
        <span className="shrink-0">
          <House className="w-4 h-4" />
        </span>
        {!collapsed && <span className="flex-1 truncate">Home</span>}
        {!collapsed && <span className="text-[10px] font-mono text-kb-text-tertiary">all clusters</span>}
      </NavLink>
      <div className="h-px bg-kb-border mx-1 mt-3" />
      {!collapsed && active && (
        <div className="px-2 mt-3">
          <div className="text-[11px] font-mono font-semibold uppercase tracking-[0.1em] text-kb-text-secondary">Cluster</div>
          <div className="flex items-center gap-2 mt-1 min-w-0" title={active.context}>
            <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${HEALTH_RAIL_CLASS[verdict]}`} />
            <span className="text-xs font-mono text-kb-text-primary truncate">{sidebarName(active)}</span>
          </div>
        </div>
      )}
    </div>
  )
}

export function GlobalClusterList({ collapsed }: { collapsed: boolean }) {
  const navigate = useNavigate()
  const { data: clusters } = useQuery({ queryKey: ['clusters'], queryFn: api.listClusters })
  const { data: summary } = useInsightsSummary()
  // The switch lands on the cluster's Overview when it succeeds.
  const switchMutation = useSwitchCluster()
  const { rows, total } = rankClusters(clusters ?? [], summary?.bySeverityCluster)
  if (total === 0) return null

  const open = (context: string, isActive: boolean) => {
    if (isActive) navigate('/')
    else switchMutation.mutate(context)
  }

  return (
    <div className="space-y-0.5">
      {rows.map((r) => (
        <button
          key={r.cluster.context}
          type="button"
          onClick={() => open(r.cluster.context, r.cluster.active)}
          disabled={switchMutation.isPending}
          title={`Open ${r.name}${r.cluster.active ? ' · last opened' : ''}${r.note ? ` · ${r.note}` : ''} — ${r.cluster.context}`}
          className="w-full flex items-start gap-2.5 px-2 py-1.5 rounded-md text-[13px] text-kb-text-primary hover:bg-kb-card transition-colors disabled:opacity-50 text-left"
        >
          <span className="w-4 h-4 shrink-0 flex items-center justify-center">
            <span className={`w-2 h-2 rounded-full ${HEALTH_RAIL_CLASS[r.verdict]}`} />
          </span>
          {/* The name gets the whole width; what there is to say about the
              cluster goes on a line of its own under it: «last opened» for the
              one you were in (the topbar no longer names it in global) and its
              warnings. A row with nothing to say stays one line. */}
          {!collapsed && (
            <span className="flex-1 min-w-0">
              <span className="block truncate font-mono text-xs leading-4">{r.name}</span>
              {(r.cluster.active || r.note) && (
                <span className="block text-[10px] font-mono leading-4 truncate">
                  {r.cluster.active && <span className="text-kb-accent">last opened</span>}
                  {r.cluster.active && r.note && <span className="text-kb-text-tertiary"> · </span>}
                  {r.note && (
                    <span
                      className={
                        r.verdict === 'critical' ? 'text-status-error' : r.verdict === 'warning' ? 'text-status-warn' : 'text-kb-text-tertiary'
                      }
                    >
                      {r.note}
                    </span>
                  )}
                </span>
              )}
            </span>
          )}
        </button>
      ))}
      {!collapsed && (
        <NavLink
          to="/fleet"
          className="flex items-center gap-1.5 px-2 pt-1 text-[11px] font-mono text-kb-accent hover:underline"
        >
          {total > rows.length ? `All ${total} clusters` : 'All clusters'}
          <ArrowRight className="w-3 h-3" />
        </NavLink>
      )}
    </div>
  )
}
