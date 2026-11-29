import { useState, useEffect } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useQuery, useQueryClient, useMutation } from '@tanstack/react-query'
import { Server, Check, ArrowRightLeft, Shield, Activity, Box, Layers, HardDrive, AlertTriangle, Pencil, Trash2, Upload, Eye, Wrench } from 'lucide-react'
import { ResourceTypeIcon } from '@/utils/resourceIcons'
import { api } from '@/services/api'
import { useAuth } from '@/contexts/AuthContext'
import { useSwitchCluster } from '@/hooks/useSwitchCluster'
import { Modal } from '@/components/shared/Modal'
import { AddClusterButton } from '@/components/admin/AddClusterButton'
import { AgentUpdateBadge, AgentUpdateModal } from '@/components/fleet/AgentUpdate'
import { parseClusterDisplayName } from '@/utils/cluster'
import { Th, TD, TD_NUM, TR_STATIC } from '@/components/shared/table/Th'
import { ViewToggle, useStoredView } from '@/components/shared/ViewToggle'
import { CloudProviderIcon, providerLabel } from '@/components/shared/CloudProviderIcon'
import { useFleetRollup, type FleetClusterRollup } from '@/hooks/useFleetRollup'
import type { ClusterInfo, ClusterOverview, ClusterHealth } from '@/types/kubernetes'

function HealthDot({ status }: { status: 'connected' | 'disconnected' | 'error' | string }) {
  const color = status === 'connected' ? 'bg-status-ok'
    : status === 'error' ? 'bg-status-error'
    : 'bg-kb-text-tertiary'
  return (
    <span className="relative flex h-2.5 w-2.5">
      {status === 'connected' && (
        <span className={`animate-ping absolute inline-flex h-full w-full rounded-full ${color} opacity-40`} />
      )}
      <span className={`relative inline-flex rounded-full h-2.5 w-2.5 ${color}`} />
    </span>
  )
}

function StatItem({ icon, label, value }: { icon: React.ReactNode; label: string; value: string | number }) {
  return (
    <div className="flex items-center gap-2">
      <div className="text-kb-text-tertiary">{icon}</div>
      <div>
        <div className="text-[9px] font-mono text-kb-text-tertiary uppercase tracking-wider">{label}</div>
        <div className="text-sm font-mono text-kb-text-primary">{value}</div>
      </div>
    </div>
  )
}

function SourceBadge({ source }: { source?: string }) {
  if (source === 'uploaded') {
    return (
      <span className="px-2 py-0.5 rounded-full bg-kb-accent-light text-kb-accent text-[9px] font-mono font-semibold uppercase tracking-wider">
        Uploaded
      </span>
    )
  }
  if (source === 'in-cluster') {
    return (
      <span className="px-2 py-0.5 rounded-full bg-status-info-dim text-status-info text-[9px] font-mono font-semibold uppercase tracking-wider">
        In-Cluster
      </span>
    )
  }
  return null
}

// ConnectionModeBadge surfaces HOW KubeBolt talks to an agent-proxy cluster: an
// "Operator" agent (write RBAC — restart/scale/delete/exec available), a read-only
// "Reader" agent, or a "Metrics-only" agent (ships metrics, no live-resource API).
// Derived server-side (cluster.mode) from a write-RBAC probe of the live connector,
// so it only renders once the agent is connected and the mode is known.
function ConnectionModeBadge({ mode }: { mode?: string }) {
  if (mode === 'operator') {
    return (
      <span
        title="Agent has write access — restart, scale, delete and exec are available"
        className="flex items-center gap-1 px-2 py-0.5 rounded-full bg-status-warn-dim text-status-warn text-[9px] font-mono font-semibold uppercase tracking-wider"
      >
        <Wrench className="w-2.5 h-2.5" />
        Operator
      </span>
    )
  }
  if (mode === 'reader') {
    return (
      <span
        title="Agent has read-only access — live resources are visible but cannot be changed"
        className="flex items-center gap-1 px-2 py-0.5 rounded-full bg-status-info-dim text-status-info text-[9px] font-mono font-semibold uppercase tracking-wider"
      >
        <Eye className="w-2.5 h-2.5" />
        Reader
      </span>
    )
  }
  if (mode === 'metrics-only') {
    return (
      <span
        title="Agent ships metrics only — dashboards work, but there is no live-resource API"
        className="flex items-center gap-1 px-2 py-0.5 rounded-full bg-kb-elevated text-kb-text-tertiary text-[9px] font-mono font-semibold uppercase tracking-wider"
      >
        <Activity className="w-2.5 h-2.5" />
        Metrics-only
      </span>
    )
  }
  return null
}

// shortAgo renders a compact "2h ago" for an RFC3339 timestamp; "" when unset.
function shortAgo(iso?: string): string {
  if (!iso) return ''
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000)
  if (s < 90) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 86400) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}

// LivenessBadge shows whether an agent-proxy cluster has a live agent right now.
// Distinct from the "Active" selection badge — this is about the cluster
// reporting, not which one is selected.
function LivenessBadge({ connected, lastSeen }: { connected?: boolean; lastSeen?: string }) {
  if (connected) {
    return (
      <span className="flex items-center gap-1 px-2 py-0.5 rounded-full bg-status-ok-dim text-status-ok text-[9px] font-mono font-semibold uppercase tracking-wider">
        <span className="w-1.5 h-1.5 rounded-full bg-status-ok" />
        Live
      </span>
    )
  }
  const ago = shortAgo(lastSeen)
  return (
    <span
      title={ago ? `Last seen ${ago}` : 'No agent connected'}
      className="flex items-center gap-1 px-2 py-0.5 rounded-full bg-kb-elevated text-kb-text-tertiary text-[9px] font-mono font-semibold uppercase tracking-wider"
    >
      <span className="w-1.5 h-1.5 rounded-full bg-kb-text-tertiary" />
      Offline
    </span>
  )
}

interface ClusterCardProps {
  cluster: ClusterInfo
  overview?: ClusterOverview
  health?: ClusterHealth
  onSwitch: (context: string) => void
  onRename: (cluster: ClusterInfo) => void
  onDelete: (cluster: ClusterInfo) => void
  onShowAgentUpdate: (cluster: ClusterInfo) => void
  isSwitching: boolean
  canManage: boolean
}

function ClusterCard({
  cluster,
  overview,
  health,
  onSwitch,
  onRename,
  onDelete,
  onShowAgentUpdate,
  isSwitching,
  canManage,
}: ClusterCardProps) {
  const isActive = cluster.active
  const isConnected = cluster.status === 'connected'
  const hasError = cluster.status === 'error'
  const isUploaded = cluster.source === 'uploaded'
  const isAgentProxy = cluster.source === 'agent-proxy'
  const displayName = parseClusterDisplayName(cluster)
  // Liveness chrome (agent-proxy): a green left bezel marks a cluster whose agent
  // is reporting; an offline one is dimmed so it reads as "not reporting" at a
  // glance — distinct from the "Active" (selected) state.
  const isLive = isAgentProxy && cluster.agentConnected
  const isOffline = isAgentProxy && !cluster.agentConnected

  return (
    <div
      className={`bg-kb-card border rounded-xl p-5 transition-all ${
        isActive && isConnected
          ? 'border-kb-accent/30 ring-1 ring-kb-accent/10'
          : hasError
          ? 'border-status-error/30'
          : 'border-kb-border hover:border-kb-border-active'
      } ${isLive ? 'border-l-[3px] border-l-status-ok' : ''} ${isOffline ? 'opacity-[0.55]' : ''}`}
    >
      {/* Header */}
      <div className="flex items-start justify-between mb-4 gap-2">
        <div className="flex items-center gap-3 min-w-0 flex-1">
          <div className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${
            isConnected ? 'bg-kb-accent-light' : hasError ? 'bg-status-error-dim' : 'bg-kb-elevated'
          }`}>
            <Server className={`w-4.5 h-4.5 ${
              isConnected ? 'text-kb-accent' : hasError ? 'text-status-error' : 'text-kb-text-tertiary'
            }`} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 flex-wrap min-w-0">
              <span className="text-sm font-semibold text-kb-text-primary truncate">{displayName}</span>
              <SourceBadge source={cluster.source} />
              {isAgentProxy && <LivenessBadge connected={cluster.agentConnected} lastSeen={cluster.lastSeen} />}
              {isAgentProxy && <ConnectionModeBadge mode={cluster.mode} />}
              <AgentUpdateBadge update={cluster.agentUpdate} onOpen={() => onShowAgentUpdate(cluster)} />
            </div>
            <div className="text-[10px] font-mono text-kb-text-tertiary truncate" title={cluster.context}>{cluster.context}</div>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {isActive && isConnected ? (
            <span className="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-kb-accent-light text-kb-accent text-[10px] font-mono">
              <Check className="w-3 h-3" />
              Active
            </span>
          ) : isActive && hasError ? (
            <span className="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-status-error-dim text-status-error text-[10px] font-mono">
              <AlertTriangle className="w-3 h-3" />
              Error
            </span>
          ) : (
            <button
              onClick={() => onSwitch(cluster.context)}
              disabled={isSwitching}
              className="flex items-center gap-1.5 px-3 py-1 rounded-lg border border-kb-border text-[11px] font-mono text-kb-text-secondary hover:bg-kb-elevated hover:text-kb-text-primary transition-colors disabled:opacity-50"
            >
              <ArrowRightLeft className="w-3 h-3" />
              Switch
            </button>
          )}
        </div>
      </div>

      {/* Server URL */}
      <div className="text-[10px] font-mono text-kb-text-tertiary mb-4 truncate" title={cluster.server}>
        {cluster.server}
      </div>

      {/* Connection error details */}
      {hasError && cluster.error && (
        <div className="flex items-start gap-2 px-3 py-2 rounded-lg bg-status-error-dim mb-4">
          <AlertTriangle className="w-3.5 h-3.5 text-status-error shrink-0 mt-0.5" />
          <span className="text-[10px] font-mono text-status-error break-all">{cluster.error}</span>
        </div>
      )}

      {/* Active + connected cluster details */}
      {isActive && isConnected && overview && (
        <>
          <div className="flex items-center gap-2 mb-4 px-3 py-2 rounded-lg bg-kb-bg">
            <HealthDot status={cluster.status} />
            <span className="text-[11px] font-mono text-kb-text-primary capitalize">
              {health?.status || overview?.health?.status || 'connected'}
            </span>
            {health?.score !== undefined && (
              <span className="text-[10px] font-mono text-kb-text-tertiary ml-auto">
                Score: {health.score}/100
              </span>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3 mb-4">
            {overview.kubernetesVersion && (
              <StatItem icon={<Shield className="w-3.5 h-3.5" />} label="Version" value={overview.kubernetesVersion} />
            )}
            {overview.nodes && (
              <StatItem icon={<Server className="w-3.5 h-3.5" />} label="Nodes" value={`${overview.nodes.ready}/${overview.nodes.total}`} />
            )}
            {overview.pods && (
              <StatItem icon={<Box className="w-3.5 h-3.5" />} label="Pods" value={`${overview.pods.ready}/${overview.pods.total}`} />
            )}
            {overview.deployments && (
              <StatItem icon={<Layers className="w-3.5 h-3.5" />} label="Deployments" value={`${overview.deployments.ready}/${overview.deployments.total}`} />
            )}
            {overview.namespaces && (
              <StatItem icon={<Activity className="w-3.5 h-3.5" />} label="Namespaces" value={overview.namespaces.total} />
            )}
            {overview.pvcs && (
              <StatItem icon={<HardDrive className="w-3.5 h-3.5" />} label="PVCs" value={overview.pvcs.total} />
            )}
          </div>
        </>
      )}

      {/* Disconnected cluster */}
      {cluster.status === 'disconnected' && (
        <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-kb-bg mb-3">
          <div className="w-1.5 h-1.5 rounded-full bg-kb-text-tertiary" />
          <span className="text-[11px] font-mono text-kb-text-tertiary">Disconnected</span>
        </div>
      )}

      {/* Management actions (admin only) */}
      {canManage && (
        // Wraps when the card is narrow (the Kobi panel open beside it).
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pt-3 border-t border-kb-border">
          <button
            onClick={() => onRename(cluster)}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[10px] font-mono text-kb-text-secondary hover:bg-kb-elevated hover:text-kb-text-primary transition-colors"
            title="Rename cluster (display name only)"
          >
            <Pencil className="w-3 h-3" />
            Rename
          </button>
          {(isUploaded || (isAgentProxy && cluster.clusterId)) && (
            <button
              onClick={() => onDelete(cluster)}
              className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[10px] font-mono text-status-error hover:bg-status-error-dim transition-colors ml-auto"
              title={isUploaded ? 'Remove uploaded cluster' : 'Remove this cluster from KubeBolt'}
            >
              <Trash2 className="w-3 h-3" />
              Delete
            </button>
          )}
        </div>
      )}
    </div>
  )
}

// ClustersTable is the same clusters, one row each. The card shows counts only
// for the active cluster (the overview is the active one's); the table reads
// nodes and pods for every cluster from the fleet roll-up, the same numbers
// Fleet shows. A row never switches on click: this is where clusters are
// managed, and switching stays the explicit Switch button, as on the card.
function ClustersTable({
  clusters,
  overview,
  rollup,
  onSwitch,
  onRename,
  onDelete,
  onShowAgentUpdate,
  isSwitching,
  canManage,
}: {
  clusters: ClusterInfo[]
  overview?: ClusterOverview
  rollup: Record<string, FleetClusterRollup>
  onSwitch: (context: string) => void
  onRename: (cluster: ClusterInfo) => void
  onDelete: (cluster: ClusterInfo) => void
  onShowAgentUpdate: (cluster: ClusterInfo) => void
  isSwitching: boolean
  canManage: boolean
}) {
  const count = (n: number | null | undefined) => (n == null ? '—' : n.toLocaleString())
  return (
    <div className="kb-panel overflow-x-auto">
      <table className="w-full text-left">
        <thead>
          <tr className="border-b border-kb-border">
            <Th>Cluster</Th>
            <Th className="hidden lg:table-cell">Platform</Th>
            <Th right>Nodes</Th>
            <Th right>Pods</Th>
            <Th>Status</Th>
            <Th>
              <span className="sr-only">Actions</span>
            </Th>
          </tr>
        </thead>
        <tbody>
          {clusters.map((cluster) => {
            const isActive = cluster.active
            const isConnected = cluster.status === 'connected'
            const hasError = cluster.status === 'error'
            const isUploaded = cluster.source === 'uploaded'
            const isAgentProxy = cluster.source === 'agent-proxy'
            const r = cluster.clusterId ? rollup[cluster.clusterId] : undefined
            // The active cluster's overview counts ready/total; elsewhere the
            // roll-up's figure, or a dash when VictoriaMetrics has none.
            const ov = isActive && isConnected ? overview : undefined
            const nodes = ov?.nodes ? `${ov.nodes.ready}/${ov.nodes.total}` : count(r?.nodes)
            const pods = ov?.pods ? `${ov.pods.ready}/${ov.pods.total}` : count(r?.pods)
            const platform = [providerLabel(cluster.cloudProvider), cluster.region, cluster.kubernetesVersion].filter(Boolean).join(' · ')
            return (
              <tr key={cluster.context} className={`${TR_STATIC} ${isAgentProxy && !cluster.agentConnected ? 'opacity-[0.55]' : ''}`}>
                <td className="px-3 py-2.5 min-w-0">
                  <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                    <HealthDot status={cluster.status} />
                    <span className="text-xs font-semibold text-kb-text-primary truncate">{parseClusterDisplayName(cluster)}</span>
                    <SourceBadge source={cluster.source} />
                    {isAgentProxy && <ConnectionModeBadge mode={cluster.mode} />}
                    <AgentUpdateBadge update={cluster.agentUpdate} onOpen={() => onShowAgentUpdate(cluster)} />
                  </div>
                  <div className="pl-3.5 text-[10px] font-mono text-kb-text-tertiary truncate max-w-[28rem]" title={cluster.context}>
                    {cluster.context}
                  </div>
                </td>
                <td className={`${TD} text-kb-text-secondary hidden lg:table-cell`}>
                  <div className="flex items-center gap-1.5">
                    {cluster.cloudProvider && <CloudProviderIcon provider={cluster.cloudProvider} className="w-3 h-3 shrink-0" />}
                    <span className="truncate">{platform || '—'}</span>
                  </div>
                </td>
                <td className={`${TD_NUM} text-kb-text-secondary`}>{nodes}</td>
                <td className={`${TD_NUM} text-kb-text-secondary`}>{pods}</td>
                <td className={TD}>
                  {hasError ? (
                    <span className="text-status-error" title={cluster.error}>error</span>
                  ) : isAgentProxy ? (
                    <LivenessBadge connected={cluster.agentConnected} lastSeen={cluster.lastSeen} />
                  ) : (
                    <span className={isConnected ? 'text-status-ok' : 'text-kb-text-tertiary'}>{isConnected ? 'connected' : 'disconnected'}</span>
                  )}
                </td>
                <td className="px-3 py-2.5">
                  <div className="flex items-center justify-end gap-1">
                    {isActive && isConnected ? (
                      <span className="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-kb-accent-light text-kb-accent text-[10px] font-mono">
                        <Check className="w-3 h-3" />
                        Active
                      </span>
                    ) : (
                      <button
                        onClick={() => onSwitch(cluster.context)}
                        disabled={isSwitching}
                        className="flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-kb-border text-[10px] font-mono text-kb-text-secondary hover:bg-kb-elevated hover:text-kb-text-primary transition-colors disabled:opacity-50"
                      >
                        <ArrowRightLeft className="w-3 h-3" />
                        Switch
                      </button>
                    )}
                    {canManage && (
                      <>
                        <IconAction label="Rename cluster (display name only)" onClick={() => onRename(cluster)}>
                          <Pencil className="w-3.5 h-3.5" />
                        </IconAction>
                        {(isUploaded || (isAgentProxy && cluster.clusterId)) && (
                          <IconAction
                            label={isUploaded ? 'Remove uploaded cluster' : 'Remove this cluster'}
                            onClick={() => onDelete(cluster)}
                            danger
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </IconAction>
                        )}
                      </>
                    )}
                  </div>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function IconAction({ label, onClick, danger = false, children }: { label: string; onClick: () => void; danger?: boolean; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className={`p-1.5 rounded-md transition-colors ${
        danger
          ? 'text-status-error hover:bg-status-error-dim'
          : 'text-kb-text-tertiary hover:bg-kb-elevated hover:text-kb-text-primary'
      }`}
    >
      {children}
    </button>
  )
}

// --- Rename Cluster Modal ---

function RenameClusterModal({ cluster, onClose }: { cluster: ClusterInfo; onClose: () => void }) {
  const queryClient = useQueryClient()
  const [displayName, setDisplayName] = useState(cluster.displayName || '')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  async function handleSubmit() {
    setSaving(true)
    setError(null)
    try {
      await api.renameCluster(cluster.context, displayName)
      queryClient.invalidateQueries({ queryKey: ['clusters'] })
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to rename cluster')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal badge="Rename cluster" title={cluster.context} onClose={onClose} size="sm">
        <div className="p-6 space-y-4">
          <div>
            <label className="text-[10px] font-mono text-kb-text-tertiary uppercase tracking-wider block mb-1.5">Context</label>
            <div className="text-[11px] font-mono text-kb-text-primary px-3 py-2 rounded-lg bg-kb-bg border border-kb-border">
              {cluster.context}
            </div>
          </div>

          <div>
            <label className="text-[10px] font-mono text-kb-text-tertiary uppercase tracking-wider block mb-1.5">Display Name</label>
            <input
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="e.g. Production EKS"
              maxLength={100}
              className="w-full px-3 py-2 rounded-lg bg-kb-bg border border-kb-border text-xs text-kb-text-primary placeholder:text-kb-text-tertiary focus:outline-none focus:border-kb-border-active"
              autoFocus
            />
            <p className="text-[10px] text-kb-text-tertiary mt-1.5">
              Leave blank to use the context name. This does not modify your kubeconfig file.
            </p>
          </div>

          {error && (
            <div className="flex items-start gap-2 px-3 py-2 rounded-lg bg-status-error-dim">
              <AlertTriangle className="w-3.5 h-3.5 text-status-error shrink-0 mt-0.5" />
              <span className="text-[11px] text-status-error">{error}</span>
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-6 py-4 border-t border-kb-border bg-kb-surface">
          <button onClick={onClose} className="px-4 py-1.5 rounded-lg text-xs text-kb-text-secondary hover:text-kb-text-primary transition-colors">
            Cancel
          </button>
          <button
            onClick={handleSubmit}
            disabled={saving}
            className="px-4 py-1.5 rounded-lg bg-kb-accent text-white text-xs font-medium hover:bg-kb-accent-bright transition-colors disabled:opacity-50"
          >
            {saving ? 'Saving...' : 'Save'}
          </button>
        </div>
    </Modal>
  )
}

// --- Delete Cluster Modal ---

function DeleteClusterModal({ cluster, onClose }: { cluster: ClusterInfo; onClose: () => void }) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const switchCluster = useSwitchCluster()
  const [confirmText, setConfirmText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)

  const isAgentProxy = cluster.source === 'agent-proxy'
  // Agent-proxy clusters aren't keyed by a context name; confirm by the friendly
  // display name (falls back to the context if unnamed).
  const confirmTarget = isAgentProxy ? (cluster.displayName || cluster.context) : cluster.context
  const isConfirmed = confirmText === confirmTarget

  async function handleDelete() {
    setDeleting(true)
    setError(null)
    try {
      if (isAgentProxy && cluster.clusterId) {
        await api.deleteAgentProxyCluster(cluster.clusterId)
        // The deleted cluster may be the active one — refresh the overview too.
        queryClient.invalidateQueries({ queryKey: ['cluster-overview'] })
      } else {
        await api.deleteCluster(cluster.context)
      }

      // Deleting the cluster you were VIEWING leaves the active context gone,
      // and the page froze on a 503-ing Overview until something re-selected.
      // Re-land the way sign-in does: move to a live cluster, or drop to
      // no-cluster scope (Home) when none remain. Non-active deletes keep the
      // current view.
      if (cluster.active) {
        const remaining = (queryClient.getQueryData<ClusterInfo[]>(['clusters']) ?? []).filter(
          (c) => c.context !== cluster.context,
        )
        if (remaining.length > 0) {
          // The canonical switch flow: paints the full-screen "Connecting"
          // overlay (which covers this modal), clears the Copilot transcript
          // and navigates to the new cluster's Overview. Awaited BEFORE onClose
          // so the observer + navigate stay on a mounted component.
          await switchCluster.mutateAsync(remaining[0].context)
        } else {
          await queryClient.invalidateQueries({ queryKey: ['clusters'] })
          navigate('/home')
        }
        onClose()
        return
      }

      queryClient.invalidateQueries({ queryKey: ['clusters'] })
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete cluster')
    } finally {
      setDeleting(false)
    }
  }

  return (
    <Modal badge="Delete cluster" title={confirmTarget} onClose={onClose} size="sm">
        <div className="p-6 space-y-4">
          <div className="px-3 py-2 rounded-lg bg-status-error-dim/50 border border-status-error/20">
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-3.5 h-3.5 text-status-error shrink-0 mt-0.5" />
              <p className="text-[11px] text-kb-text-primary">
                {isAgentProxy ? (
                  <>This removes <code className="text-status-error font-mono">{confirmTarget}</code> from KubeBolt, <b>including its stored security findings and runtime events</b>. The cluster itself is not affected. If its agent is still running, the cluster may reappear when it next reconnects.</>
                ) : (
                  <>This will remove the context <code className="text-status-error font-mono">{cluster.context}</code> from KubeBolt, <b>including its stored security findings and runtime events</b>. The cluster itself is not affected.</>
                )}
              </p>
            </div>
          </div>

          <div>
            <label className="text-[10px] font-mono text-kb-text-tertiary uppercase tracking-wider block mb-1.5">
              Type <code className="text-kb-text-primary">{confirmTarget}</code> to confirm
            </label>
            <input
              type="text"
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              className="w-full px-3 py-2 rounded-lg bg-kb-bg border border-kb-border text-xs text-kb-text-primary focus:outline-none focus:border-status-error font-mono"
              autoFocus
            />
          </div>

          {error && (
            <div className="flex items-start gap-2 px-3 py-2 rounded-lg bg-status-error-dim">
              <AlertTriangle className="w-3.5 h-3.5 text-status-error shrink-0 mt-0.5" />
              <span className="text-[11px] text-status-error">{error}</span>
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-6 py-4 border-t border-kb-border bg-kb-surface">
          <button onClick={onClose} className="px-4 py-1.5 rounded-lg text-xs text-kb-text-secondary hover:text-kb-text-primary transition-colors">
            Cancel
          </button>
          <button
            onClick={handleDelete}
            disabled={!isConfirmed || deleting}
            className="flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-status-error text-white text-xs font-medium hover:bg-status-error/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Trash2 className="w-3 h-3" />
            {deleting ? 'Deleting...' : 'Delete'}
          </button>
        </div>
    </Modal>
  )
}

export function ClustersPage() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { hasRole } = useAuth()
  const canManage = hasRole('admin')

  // Add-cluster has two paths and they're not mutually exclusive: either
  // KubeBolt dials the apiserver via uploaded kubeconfig, or the remote
  // cluster's agent dials back via gRPC. Both are valid in any
  // deployment mode (in-cluster Helm, desktop binary, Compose), so we
  // always offer both and let the operator pick.
  const [renaming, setRenaming] = useState<ClusterInfo | null>(null)
  const [deleting, setDeleting] = useState<ClusterInfo | null>(null)
  // The agent-update dialog. `?agent=<clusterId>` opens it on arrival: Home's
  // «agent out of date» row links here with it.
  const [searchParams, setSearchParams] = useSearchParams()
  const [agentUpdateFor, setAgentUpdateFor] = useState<ClusterInfo | null>(null)

  const { data: clusters } = useQuery({
    queryKey: ['clusters'],
    queryFn: api.listClusters,
    refetchInterval: 30_000,
  })

  const { data: overview } = useQuery({
    queryKey: ['cluster-overview'],
    queryFn: api.getOverview,
  })

  const { data: health } = useQuery({
    queryKey: ['cluster-health'],
    queryFn: api.getHealth,
  })
  const [view, chooseView] = useStoredView('kb-clusters-view')

  const switchMutation = useMutation({
    mutationKey: ['switch-cluster'],
    // Stay pending until the new cluster's overview is loaded — single
    // centered overlay, no page-spinner double, no stale name flash.
    mutationFn: async (context: string) => {
      // Cancel any in-flight overview (a slow agent-proxy reply for the
      // PREVIOUS cluster) before refetching, so the stale response can't be
      // deduped onto our refetch, then settle to a terminal state (fresh data
      // or 503) before resolving — even on a failed switch. See Topbar for the
      // full rationale.
      let switchErr: unknown = null
      try {
        await api.switchCluster(context)
      } catch (e) {
        switchErr = e
      }
      await queryClient.cancelQueries({ queryKey: ['cluster-overview'] })
      await queryClient.refetchQueries({ queryKey: ['cluster-overview'] })
      if (switchErr) throw switchErr
    },
    onMutate: (context: string) => {
      queryClient.setQueryData(['clusters'], (old: ClusterInfo[] | undefined) =>
        old?.map(c => ({ ...c, active: c.context === context }))
      )
    },
    onSuccess: () => {
      queryClient.invalidateQueries()
      navigate('/')
    },
    onError: () => {
      queryClient.invalidateQueries()
    },
  })

  const agentParam = searchParams.get('agent')
  useEffect(() => {
    if (!agentParam || !clusters) return
    const c = clusters.find((x) => x.clusterId === agentParam)
    if (c?.agentUpdate && c.agentUpdate.level !== 'current') setAgentUpdateFor(c)
    const next = new URLSearchParams(searchParams)
    next.delete('agent')
    setSearchParams(next, { replace: true })
  }, [agentParam, clusters, searchParams, setSearchParams])

  const sorted = [...(clusters || [])].sort((a, b) => {
    if (a.active) return -1
    if (b.active) return 1
    return a.context.localeCompare(b.context)
  })

  // Nodes and pods for every cluster, as Fleet reads them; only the table
  // shows them, so only the table asks.
  const rollup = useFleetRollup(
    view === 'table' && sorted.length > 0,
    sorted.map((c) => c.clusterId).filter((id): id is string => !!id),
  )

  const connectedCount = clusters?.filter(c => c.status === 'connected').length || 0
  const uploadedCount = clusters?.filter(c => c.source === 'uploaded').length || 0

  return (
    <div>
      <div className="flex items-center justify-between mb-6">
        <div>
          <div className="flex items-center gap-2">
            <ResourceTypeIcon type="clusters" />
            <h1 className="text-lg font-semibold text-kb-text-primary">Clusters</h1>
          </div>
          <p className="text-xs text-kb-text-tertiary mt-0.5">
            {connectedCount} connected · {clusters?.length || 0} available
            {uploadedCount > 0 && ` · ${uploadedCount} uploaded`}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <ViewToggle value={view} onChange={chooseView} label="Clusters view" />
          <AddClusterButton canManage={canManage} label="Add cluster" />
        </div>
      </div>

      {/* Columns from the width the page actually has, not the viewport's: with
          the Kobi panel open a wide screen still left three cards too narrow
          for their badges and actions. */}
      {view === 'table' && sorted.length > 0 && (
        <ClustersTable
          clusters={sorted}
          overview={overview}
          rollup={rollup.byCluster}
          onSwitch={(ctx) => switchMutation.mutate(ctx)}
          onRename={setRenaming}
          onDelete={setDeleting}
          onShowAgentUpdate={setAgentUpdateFor}
          isSwitching={switchMutation.isPending}
          canManage={canManage}
        />
      )}

      {view === 'grid' && (
        <div className="grid gap-4 grid-cols-[repeat(auto-fill,minmax(min(22rem,100%),1fr))]">
          {sorted.map((cluster) => (
            <ClusterCard
              key={cluster.context}
              cluster={cluster}
              overview={cluster.active ? overview : undefined}
              health={cluster.active ? health : undefined}
              onSwitch={(ctx) => switchMutation.mutate(ctx)}
              onRename={setRenaming}
              onDelete={setDeleting}
              onShowAgentUpdate={setAgentUpdateFor}
              isSwitching={switchMutation.isPending}
              canManage={canManage}
            />
          ))}
        </div>
      )}

      {renaming && <RenameClusterModal cluster={renaming} onClose={() => setRenaming(null)} />}
      {deleting && <DeleteClusterModal cluster={deleting} onClose={() => setDeleting(null)} />}
      {agentUpdateFor?.agentUpdate && (
        <AgentUpdateModal
          clusterName={parseClusterDisplayName(agentUpdateFor)}
          update={agentUpdateFor.agentUpdate}
          onClose={() => setAgentUpdateFor(null)}
        />
      )}
    </div>
  )
}
