import { useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { Activity } from 'lucide-react'
import { useResources } from '@/hooks/useResources'
import { useClusterOverview } from '@/hooks/useClusterOverview'
import { LoadingSpinner } from '@/components/shared/LoadingSpinner'
import { ErrorState } from '@/components/shared/ErrorState'
import { DataFreshnessIndicator } from '@/components/shared/DataFreshnessIndicator'
import { ResourceTypeIcon, resourceTypeDescription } from '@/utils/resourceIcons'
import { NodesSummaryStrip } from './NodesSummaryStrip'
import { UsageBar } from './UsageBar'
import { NodeActionMenu } from './NodeActionMenu'
import { DrainModal } from './DrainModal'
import { AgentRequiredPlaceholder } from '@/components/shared/AgentRequiredPlaceholder'
import { MetricChart } from '@/components/shared/MetricChart'
import { RangeSelector } from '@/components/shared/RangeSelector'
import { useDashboardRange } from '@/hooks/useDashboardRange'
import { HoverTooltip, TooltipHeader, TooltipRow } from '@/components/shared/Tooltip'
import { api } from '@/services/api'
import { Th, TD, TR } from '@/components/shared/table/Th'
import { ViewToggle, useStoredView } from '@/components/shared/ViewToggle'
import { formatCPU, formatMemory } from '@/utils/formatters'
import {
  useNodeStress,
  classifyPSI,
  PSI_WARN,
  PSI_CRIT,
  type NodeStress,
} from '@/hooks/useNodeStress'
import type { ResourceItem } from '@/types/kubernetes'
import { inPool, nodePoolOf, poolCounts, poolKind } from '@/utils/nodePool'

function NodeCard({
  node,
  onDrain,
  stress,
  isIdle = false,
}: {
  node: ResourceItem
  onDrain: (node: ResourceItem) => void
  stress?: NodeStress
  // Flagged by the page as the least-loaded node — shown as an "idle"
  // condition badge (an observation, not a drain verdict; see the
  // summary strip's Consolidation card).
  isIdle?: boolean
}) {
  const cpuPercent = Number(node.cpuPercent ?? 0)
  const memPercent = Number(node.memoryPercent ?? 0)
  const cpuUsage = Number(node.cpuUsage ?? 0)
  const memUsage = Number(node.memoryUsage ?? 0)
  const cpuAlloc = Number(node.cpuAllocatable ?? 0)
  const memAlloc = Number(node.memoryAllocatable ?? 0)
  const podCount = Number(node.podCount ?? 0)
  const podCapacity = Number(node.podCapacity ?? 110)
  const kubeletVersion = (node.kubeletVersion as string) ?? ''
  const containerRuntime = (node.containerRuntime as string) ?? ''
  const hasMetrics = cpuUsage > 0 || memUsage > 0
  const unschedulable = (node as unknown as { unschedulable?: boolean }).unschedulable === true

  const dotClass = nodeDotClass(node, memPercent, stress)

  return (
    <Link to={`/nodes/_/${node.name}`} className="kb-panel kb-panel-hover block p-5 overflow-hidden">
      {/* Header */}
      <div className="flex items-center gap-2.5 mb-2.5">
        <div className={`w-2.5 h-2.5 rounded-full shrink-0 ${dotClass}`} />
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5">
            <div className="text-[13px] font-semibold text-kb-text-primary truncate">{node.name}</div>
            {unschedulable && (
              <span
                className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-status-warn-dim text-status-warn uppercase tracking-wide whitespace-nowrap"
                title="Node is cordoned — new pods will not be scheduled here"
              >
                SchedulingDisabled
              </span>
            )}
          </div>
          <div className="text-[10px] font-mono text-kb-text-tertiary truncate" title={poolTitle(node)}>
            {nodeMeta(node)}
          </div>
        </div>
        <NodeActionMenu node={node} onDrain={onDrain} />
      </div>

      {/* Condition badges — derived from existing metrics; only render
          when there's something to say, so healthy nodes stay quiet. */}
      <NodeBadges node={node} memPercent={memPercent} stress={stress} isIdle={isIdle} />


      {/* Bars */}
      <div className="space-y-2.5">
        <div>
          <div className="flex items-center justify-between mb-1">
            <span className="text-[10px] text-kb-text-tertiary">CPU</span>
            <span className="text-[10px] font-mono text-kb-text-secondary">
              {hasMetrics ? `${Math.round(cpuPercent)}% · ${formatCPU(cpuUsage)}/${formatCPU(cpuAlloc)}` : `${formatCPU(cpuAlloc)} alloc`}
            </span>
          </div>
          <UsageBar percent={cpuPercent} height={6} />
        </div>

        <div>
          <div className="flex items-center justify-between mb-1">
            <span className="text-[10px] text-kb-text-tertiary">Mem</span>
            <span className="text-[10px] font-mono text-kb-text-secondary">
              {hasMetrics ? `${Math.round(memPercent)}% · ${formatMemory(memUsage)}/${formatMemory(memAlloc)}` : `${formatMemory(memAlloc)} alloc`}
            </span>
          </div>
          <UsageBar percent={memPercent} height={6} />
        </div>

        <div>
          <div className="flex items-center justify-between mb-1">
            <span className="text-[10px] text-kb-text-tertiary">Pods</span>
            <span className="text-[10px] font-mono text-kb-text-secondary">{podCount}/{podCapacity}</span>
          </div>
          <UsageBar percent={podCapacity > 0 ? (podCount / podCapacity) * 100 : 0} height={6} />
        </div>
      </div>

      {/* Load + PSI row — only renders when node-exporter is shipping
          (stress map populated). Load is always shown when present;
          the PSI badge is gated on the WARN threshold so quiet
          nodes stay quiet. The Activity icon next to the badge
          telegraphs "this is a stress signal" before the user
          parses the percentage. Tooltip carries the full per-axis
          breakdown so an operator hovering on a yellow badge can
          tell whether it's CPU, IO, or memory binding. */}
      {stress && (
        <NodeStressRow stress={stress} />
      )}

      {/* Footer */}
      <div className="mt-3 text-[10px] font-mono text-kb-text-tertiary">
        {kubeletVersion}{containerRuntime ? ` · ${containerRuntime}` : ''}
      </div>
    </Link>
  )
}

// nodeDotClass colours a node's status dot. Memory usage is the binding
// signal (CPU rarely pressures a node before memory), with PSI memory as a
// corroborating axis; a node that is not Ready is critical. The dot used to
// paint a rail down the card's left edge; a dot reads at a glance without
// washing the card, the same grammar as Fleet's cluster cards.
function nodeDotClass(node: ResourceItem, memPercent: number, stress?: NodeStress): string {
  const severity: 'ok' | 'warn' | 'crit' =
    node.status !== 'Ready'
      ? 'crit'
      : memPercent >= 90 || (stress && stress.psiMemory >= PSI_CRIT)
        ? 'crit'
        : memPercent >= 80 || (stress && stress.psiMemory >= PSI_WARN)
          ? 'warn'
          : 'ok'
  return severity === 'crit' ? 'bg-status-error' : severity === 'warn' ? 'bg-status-warn' : 'bg-status-ok'
}

function NodeStressRow({ stress }: { stress: NodeStress }) {
  return (
    <div className="mt-3 flex items-center justify-between text-[10px] font-mono">
      <span className="text-kb-text-tertiary">
        Load <LoadNumbers stress={stress} />
      </span>
      <PsiBadge stress={stress} />
    </div>
  )
}

function LoadNumbers({ stress }: { stress: NodeStress }) {
  return (
    <>
      <span className="text-kb-text-secondary tabular-nums">{stress.load1.toFixed(2)}</span>
      <span className="text-kb-text-tertiary/60"> · </span>
      <span className="text-kb-text-secondary tabular-nums">{stress.load5.toFixed(2)}</span>
      <span className="text-kb-text-tertiary/60"> · </span>
      <span className="text-kb-text-secondary tabular-nums">{stress.load15.toFixed(2)}</span>
    </>
  )
}

// PsiBadge shows the worst pressure axis once it passes the WARN threshold, so
// quiet nodes stay quiet. The Activity icon says "this is a stress signal"
// before the percentage is read; the tooltip carries the per-axis breakdown,
// so an operator hovering a yellow badge can tell CPU, IO and memory apart.
function PsiBadge({ stress }: { stress: NodeStress }) {
  const psi = classifyPSI(stress)
  if (!psi) return null
  const worstAxis = (() => {
    const m = Math.max(stress.psiCpu, stress.psiIo, stress.psiMemory)
    if (m === stress.psiCpu) return 'cpu'
    if (m === stress.psiIo) return 'io'
    return 'memory'
  })()
  const worstPct = Math.max(stress.psiCpu, stress.psiIo, stress.psiMemory) * 100
  const psiTooltip = (
    <>
      <TooltipHeader right={`${worstPct.toFixed(1)}% on ${worstAxis}`}>
        Pressure (PSI)
      </TooltipHeader>
      <div className="space-y-1">
        <TooltipRow
          color={psiColor(stress.psiCpu)}
          label="cpu"
          value={`${(stress.psiCpu * 100).toFixed(1)}%`}
        />
        <TooltipRow
          color={psiColor(stress.psiIo)}
          label="io"
          value={`${(stress.psiIo * 100).toFixed(1)}%`}
        />
        <TooltipRow
          color={psiColor(stress.psiMemory)}
          label="memory"
          value={`${(stress.psiMemory * 100).toFixed(1)}%`}
        />
      </div>
      <div className="mt-2 pt-2 border-t border-kb-border text-[10px] text-kb-text-tertiary leading-snug">
        Fraction of last 1m at least one task was waiting. {Math.round(PSI_WARN * 100)}% triggers watch, {Math.round(PSI_CRIT * 100)}% page.
      </div>
    </>
  )
  return (
    <HoverTooltip body={psiTooltip}>
      <span
        className={`flex items-center gap-1 px-1.5 py-0.5 rounded ${
          psi === 'crit'
            ? 'bg-status-error-dim text-status-error'
            : 'bg-status-warn-dim text-status-warn'
        }`}
        onClick={(e) => {
          // The card is a <Link> and the table row navigates on click. The
          // badge is purely informational: keep clicks local so hovering for
          // the tooltip doesn't drill in.
          e.preventDefault()
          e.stopPropagation()
        }}
      >
        <Activity className="w-3 h-3" />
        <span className="text-[9px] font-semibold uppercase tracking-[0.04em]">
          PSI {worstPct.toFixed(0)}%
        </span>
      </span>
    </HoverTooltip>
  )
}

function psiColor(v: number): string {
  if (v >= PSI_CRIT) return '#ef4056'
  if (v >= PSI_WARN) return '#f5a623'
  return '#555770'
}

// nodeMeta — pool · instance type · availability zone. The table has a Pool
// column of its own, so it leaves the pool out.
function nodeMeta(node: ResourceItem, withPool = true): string {
  const labels = (node.labels as Record<string, string>) ?? {}
  const instance = labels['node.kubernetes.io/instance-type'] || labels['beta.kubernetes.io/instance-type'] || ''
  const zone = labels['topology.kubernetes.io/zone'] || labels['failure-domain.beta.kubernetes.io/zone'] || ''
  const { pool } = nodePoolOf(node)
  return [withPool && pool ? `pool ${pool}` : '', instance, zone].filter(Boolean).join(' · ')
}

// NodeBadges — condition chips derived from data the card already has:
// memory pressure, PSI memory, and the page-flagged idle candidate.
function NodeBadges({
  node,
  memPercent,
  stress,
  isIdle,
  className = 'mb-2.5',
}: {
  node: ResourceItem
  memPercent: number
  stress?: NodeStress
  isIdle: boolean
  className?: string
}) {
  const badges: Array<{ text: string; tone: 'warn' | 'crit' | 'info' }> = []
  if (node.status === 'Ready') {
    if (memPercent >= 90) badges.push({ text: `mem ${Math.round(memPercent)}%`, tone: 'crit' })
    else if (memPercent >= 80) badges.push({ text: `mem ${Math.round(memPercent)}%`, tone: 'warn' })
    if (stress && stress.psiMemory >= PSI_CRIT) badges.push({ text: `PSI mem ${Math.round(stress.psiMemory * 100)}%`, tone: 'crit' })
    else if (stress && stress.psiMemory >= PSI_WARN) badges.push({ text: `PSI mem ${Math.round(stress.psiMemory * 100)}%`, tone: 'warn' })
    // "idle" is an observation, NOT "drain candidate" — draining needs
    // a scheduling-aware check we don't do yet.
    if (isIdle) badges.push({ text: 'idle', tone: 'info' })
  }
  if (badges.length === 0) return null

  const toneCls = {
    warn: 'bg-status-warn-dim text-status-warn',
    crit: 'bg-status-error-dim text-status-error',
    info: 'bg-status-info-dim text-status-info',
  }
  return (
    <div className={`flex flex-wrap gap-1.5 ${className}`}>
      {badges.map((b) => (
        <span
          key={b.text}
          className={`text-[9px] font-mono font-semibold uppercase tracking-[0.03em] px-1.5 py-0.5 rounded ${toneCls[b.tone]}`}
        >
          {b.text}
        </span>
      ))}
    </div>
  )
}

// NodesTable is the same nodes, one row each: what a card shows, in columns
// that compare down the page. Cards fit about six nodes on a laptop screen; a
// table fits three times that. The row opens the node; the name is its link
// for the keyboard.
function NodesTable({
  nodes,
  stress,
  idleName,
  onDrain,
}: {
  nodes: ResourceItem[]
  stress: Record<string, NodeStress>
  idleName: string
  onDrain: (node: ResourceItem) => void
}) {
  const navigate = useNavigate()
  const anyStress = nodes.some((n) => stress[String(n.name)])
  const anyPool = nodes.some((n) => nodePoolOf(n).pool)
  return (
    <div className="kb-panel overflow-x-auto mb-5">
      <table className="w-full text-left">
        <thead>
          <tr className="border-b border-kb-border">
            <Th>Node</Th>
            {anyPool && <Th>Pool</Th>}
            <Th>CPU</Th>
            <Th>Memory</Th>
            <Th>Pods</Th>
            {anyStress && <Th className="hidden lg:table-cell">Load 1m · 5m · 15m</Th>}
            <Th className="hidden xl:table-cell">Kubelet · runtime</Th>
            <Th>
              <span className="sr-only">Actions</span>
            </Th>
          </tr>
        </thead>
        <tbody>
          {nodes.map((node) => {
            const name = String(node.name)
            const st = stress[name]
            const cpuPercent = Number(node.cpuPercent ?? 0)
            const memPercent = Number(node.memoryPercent ?? 0)
            const cpuUsage = Number(node.cpuUsage ?? 0)
            const memUsage = Number(node.memoryUsage ?? 0)
            const hasMetrics = cpuUsage > 0 || memUsage > 0
            const podCount = Number(node.podCount ?? 0)
            const podCapacity = Number(node.podCapacity ?? 110)
            const unschedulable = (node as unknown as { unschedulable?: boolean }).unschedulable === true
            const meta = nodeMeta(node, false)
            const { pool } = nodePoolOf(node)
            const runtime = [node.kubeletVersion, node.containerRuntime].filter(Boolean).join(' · ')
            return (
              <tr key={name} onClick={() => navigate(`/nodes/_/${name}`)} className={TR}>
                <td className="px-3 py-2.5 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className={`w-2 h-2 rounded-full shrink-0 ${nodeDotClass(node, memPercent, st)}`} />
                    <Link
                      to={`/nodes/_/${name}`}
                      onClick={(e) => e.stopPropagation()}
                      className="text-xs font-semibold text-kb-text-primary hover:text-kb-accent truncate"
                    >
                      {name}
                    </Link>
                    {unschedulable && (
                      <span
                        className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-status-warn-dim text-status-warn uppercase tracking-wide whitespace-nowrap"
                        title="Node is cordoned — new pods will not be scheduled here"
                      >
                        SchedulingDisabled
                      </span>
                    )}
                    <NodeBadges node={node} memPercent={memPercent} stress={st} isIdle={name === idleName} className="" />
                  </div>
                  {meta && <div className="pl-4 text-[10px] font-mono text-kb-text-tertiary truncate">{meta}</div>}
                </td>
                {anyPool && (
                  <td className={`${TD} whitespace-nowrap`} title={poolTitle(node)}>
                    {pool ? <span className="font-mono text-kb-text-primary">{pool}</span> : <span className="text-kb-text-tertiary">—</span>}
                  </td>
                )}
                <td className={TD}>
                  <UsageCell
                    percent={cpuPercent}
                    text={hasMetrics ? `${formatCPU(cpuUsage)}/${formatCPU(Number(node.cpuAllocatable ?? 0))}` : `${formatCPU(Number(node.cpuAllocatable ?? 0))} alloc`}
                    hasMetrics={hasMetrics}
                  />
                </td>
                <td className={TD}>
                  <UsageCell
                    percent={memPercent}
                    text={hasMetrics ? `${formatMemory(memUsage)}/${formatMemory(Number(node.memoryAllocatable ?? 0))}` : `${formatMemory(Number(node.memoryAllocatable ?? 0))} alloc`}
                    hasMetrics={hasMetrics}
                  />
                </td>
                <td className={TD}>
                  <UsageCell
                    percent={podCapacity > 0 ? (podCount / podCapacity) * 100 : 0}
                    text={`${podCount}/${podCapacity}`}
                    hasMetrics
                    showPercent={false}
                  />
                </td>
                {anyStress && (
                  <td className={`${TD} hidden lg:table-cell`}>
                    {st ? (
                      <div className="flex items-center gap-2">
                        <span className="whitespace-nowrap">
                          <LoadNumbers stress={st} />
                        </span>
                        <PsiBadge stress={st} />
                      </div>
                    ) : (
                      <span className="text-kb-text-tertiary">—</span>
                    )}
                  </td>
                )}
                <td className={`${TD} text-kb-text-tertiary hidden xl:table-cell whitespace-nowrap`}>{runtime || '—'}</td>
                <td className="px-2 py-2.5 text-right">
                  <NodeActionMenu node={node} onDrain={onDrain} />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

// UsageCell: the figure over a thin bar, sized for a table row.
function UsageCell({ percent, text, hasMetrics, showPercent = true }: { percent: number; text: string; hasMetrics: boolean; showPercent?: boolean }) {
  return (
    <div className="w-32">
      <div className="flex items-baseline justify-between gap-2 mb-1 text-[10px] font-mono whitespace-nowrap">
        {showPercent && hasMetrics ? (
          <span className="text-kb-text-primary tabular-nums">{Math.round(percent)}%</span>
        ) : (
          <span />
        )}
        <span className="text-kb-text-tertiary tabular-nums">{text}</span>
      </div>
      <UsageBar percent={hasMetrics ? percent : 0} height={4} />
    </div>
  )
}

export function NodesPage() {
  const { data, isLoading, error, refetch, dataUpdatedAt, isFetching } = useResources('nodes')
  // Overview supplies the cluster-wide requested vs allocatable (the
  // bin-packing strip). Its own loading/error don't block the node
  // grid — the strip degrades gracefully when it's absent.
  const { data: overview } = useClusterOverview()
  // Stress data is fetched once at the page level so 3 VM queries
  // (load + PSI waiting) run for the whole list, not N. Each card
  // reads its own slice from the map. Returns an empty map when
  // node-exporter isn't shipping — cards gracefully drop the
  // load/PSI row.
  const { stress } = useNodeStress()
  // Drain modal lives at the page level rather than per-card so a
  // single instance can render even when the operator opens it from
  // any node card. Keeps state from leaking into NodeCard re-renders.
  const [drainTarget, setDrainTarget] = useState<ResourceItem | null>(null)
  const [view, chooseView] = useStoredView('kb-nodes-view')
  const [searchParams, setSearchParams] = useSearchParams()
  const poolParam = searchParams.get('pool') ?? ''
  const pickPool = (key: string) =>
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        if (key) next.set('pool', key)
        else next.delete('pool')
        return next
      },
      { replace: true },
    )

  if (isLoading) return <LoadingSpinner />
  if (error) return <ErrorState message={error.message} onRetry={() => refetch()} />

  const nodes = data?.items || []

  // Sort by pressure: highest memory usage first, least-loaded last —
  // so the nodes that need attention are at the top and the idle
  // consolidation candidate sits at the bottom (design mockup order).
  const sorted = [...nodes].sort((a, b) => Number(b.memoryPercent ?? 0) - Number(a.memoryPercent ?? 0))
  // With more than one pool, the list can be narrowed to one, kept in the
  // address (?pool=) so a filtered view can be shared. A pool that is gone
  // shows every node.
  const pools = poolCounts(nodes)
  const picked = pools.some((p) => p.key === poolParam) ? poolParam : ''
  const shown = sorted.filter((n) => inPool(n, picked))

  // Least-loaded schedulable node, flagged as the idle observation —
  // same criterion the summary strip's Consolidation card uses. Only
  // meaningful once there are enough nodes to consolidate.
  const idleName = idleCandidateName(nodes)

  return (
    <div>
      <div className="mb-4">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <ResourceTypeIcon type="nodes" />
            <h1 className="text-lg font-semibold text-kb-text-primary">Nodes</h1>
          </div>
          <span className="text-[10px] font-mono px-2.5 py-0.5 rounded bg-kb-elevated text-kb-text-tertiary">
            {nodes.length} total
          </span>
          <div className="ml-auto flex items-center gap-3">
            <ViewToggle value={view} onChange={chooseView} label="Nodes view" />
            <DataFreshnessIndicator dataUpdatedAt={dataUpdatedAt} isFetching={isFetching} />
          </div>
        </div>
        <p className="text-xs text-kb-text-secondary mt-1">{resourceTypeDescription('nodes')}</p>
      </div>

      <NodesSummaryStrip nodes={nodes} overview={overview} />

      {/* Section divider — separates the summary strip from the node
          grid so the two layers read as distinct, and labels the grid
          order. */}
      <div className="flex items-center gap-3 border-t border-kb-border pt-4 mb-3">
        <span className="text-[11px] font-mono uppercase tracking-[0.08em] text-kb-text-tertiary">
          {picked ? `${shown.length} of ${nodes.length} nodes` : 'All nodes'}
        </span>
        <span className="text-[10px] font-mono text-kb-text-tertiary">sorted by pressure</span>
        {pools.length > 0 && (
          <div role="group" aria-label="Filter by node pool" className="ml-auto flex flex-wrap items-center gap-1.5">
            <PoolChip label="All" count={nodes.length} active={!picked} onClick={() => pickPool('')} />
            {pools.map((p) => (
              <PoolChip key={p.key} label={p.label} count={p.count} active={picked === p.key} onClick={() => pickPool(p.key)} />
            ))}
          </div>
        )}
      </div>

      {view === 'table' ? (
        <NodesTable nodes={shown} stress={stress} idleName={idleName} onDrain={setDrainTarget} />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3 gap-4 mb-5">
          {shown.map((node) => (
            <NodeCard
              key={node.name}
              node={node}
              onDrain={setDrainTarget}
              stress={stress[String(node.name)]}
              isIdle={String(node.name) === idleName}
            />
          ))}
        </div>
      )}
      <NodeFleetCharts />
      {drainTarget && (
        <DrainModal node={drainTarget} onClose={() => setDrainTarget(null)} />
      )}
    </div>
  )
}

// poolTitle: the pool in words for a hover, «Pool ng-a · EKS node group».
function poolTitle(node: ResourceItem): string | undefined {
  const { pool, source } = nodePoolOf(node)
  return pool ? `Pool ${pool} · ${poolKind(source)}` : undefined
}

// PoolChip: one pool of the filter, with its node count.
function PoolChip({ label, count, active, onClick }: { label: string; count: number; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`text-[11px] font-mono px-2 py-0.5 rounded-md border transition-colors ${
        active ? 'border-kb-accent text-kb-accent bg-kb-accent-light' : 'border-kb-border text-kb-text-secondary hover:text-kb-text-primary'
      }`}
    >
      {label} <span className={active ? '' : 'text-kb-text-tertiary'}>{count}</span>
    </button>
  )
}

// idleCandidateName — mirror of the strip's leastLoadedNode logic so
// the card badge and the Consolidation card agree on the same node.
// Returns '' when no node clearly stands out.
function idleCandidateName(nodes: ResourceItem[]): string {
  const schedulable = nodes.filter(
    (n) => (n as unknown as { unschedulable?: boolean }).unschedulable !== true && n.status === 'Ready',
  )
  if (schedulable.length < 3) return ''
  const s = [...schedulable].sort((a, b) => Number(a.memoryPercent ?? 0) - Number(b.memoryPercent ?? 0))
  const lowest = s[0]
  const median = Number(s[Math.floor(s.length / 2)].memoryPercent ?? 0)
  return Number(lowest.memoryPercent ?? 0) < median - 20 ? String(lowest.name) : ''
}

// NodeFleetCharts renders per-node disk and network activity in two
// multi-series charts. The agent emits node_fs_used_bytes and
// node_network_{receive,transmit}_bytes_total with a `node` label,
// which MetricChart auto-picks up as one series per node without
// any extra config. When the agent is absent we fall back to the
// install prompt — same information, no misleading empty charts.
function NodeFleetCharts() {
  // One range for both charts, the dashboards' own: this page reads the
  // cluster at the altitude Capacity does.
  const [rangeMinutes, setRangeMinutes] = useDashboardRange()
  const { data: agent, isLoading } = useQuery({
    queryKey: ['integration', 'agent'],
    queryFn: () => api.getIntegration('agent'),
    refetchInterval: 10_000,
    staleTime: 5_000,
  })

  if (isLoading) return null

  const installed = agent && (agent.status === 'installed' || agent.status === 'degraded')
  if (!installed) {
    return (
      <AgentRequiredPlaceholder
        title="Disk I/O & Network per node"
        description="Detailed node metrics require the KubeBolt Agent. Install it from Administration → Integrations to unlock per-node disk and network charts on this page."
      />
    )
  }

  // Network chart mirrors the Overview's "RX up / TX down" layout
  // but scoped per-node. Using two separate queries (rather than
  // adding inside the rate()) avoids a PromQL vector-match failure
  // when RX and TX series carry different auxiliary labels: the
  // outer sum by (node) collapses each side to one series per node
  // first, after which the halves can share one chart cleanly with
  // TX negated below the axis.
  //
  // No accents override: with N nodes × 2 directions we'd end up
  // with all RX lines in one color and all TX in another, losing
  // the per-node distinction. The default palette picks a unique
  // hue per series ("RX worker", "TX worker", "RX control-plane",
  // "TX control-plane"), and the series label keeps the direction
  // visible in the tooltip and legend.
  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <RangeSelector value={rangeMinutes} onChange={setRangeMinutes} />
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <MetricChart
          controlledRangeMinutes={rangeMinutes}
          title="Filesystem used per node"
          unit="bytes"
          query="node_fs_used_bytes"
          chartType="area"
        />
        <MetricChart
          controlledRangeMinutes={rangeMinutes}
          title="Network activity per node (RX up / TX down)"
          unit="bytes/s"
          queries={[
            // device filter excludes virtual interfaces (cilium_*, lxc*,
            // veth*, cali*, flannel*, gre*, tunl*, lo) that double/triple-count
            // the same packet as it traverses the CNI overlay. eth0/ens5/eno1
            // is the physical NIC — what actually crosses the node boundary.
            // Without this filter the dashboard inflated 6-8× on kind/yagan
            // (verified against CloudWatch ENI metrics and per-device topk).
            // Keep in sync with apps/api/internal/copilot/workload_metrics.go's
            // nodeNetworkDeviceFilter constant.
            { query: 'sum by (node) (rate(node_network_receive_bytes_total{device=~"eth.*|ens.*|en[a-z].*"}[1m]))', prefix: 'RX' },
            { query: 'sum by (node) (rate(node_network_transmit_bytes_total{device=~"eth.*|ens.*|en[a-z].*"}[1m]))', prefix: 'TX', negate: true },
          ]}
          // Multi-node clusters produce one series per (RX, node) and
          // one per (TX, node). The default seriesLabel collapses by
          // prefix only, so two RX series would both label as "RX" and
          // the chart's collision resolver appends " (2)" — confusing
          // (legend reads "RX" + "RX (2)" with no node hint). Include
          // the node name explicitly so each line identifies its node.
          seriesLabel={(labels, prefix) => {
            const node = labels.node || 'node'
            return prefix ? `${prefix} ${node}` : node
          }}
          chartType="area"
        />
      </div>
    </div>
  )
}
