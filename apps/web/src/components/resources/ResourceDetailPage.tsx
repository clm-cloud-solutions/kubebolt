import React, { createContext, useContext, useState, useEffect, useRef, useLayoutEffect, type ComponentProps } from 'react'
import { createPortal } from 'react-dom'
import { EditorView, lineNumbers } from '@codemirror/view'
import { yaml } from '@codemirror/lang-yaml'
import { YamlViewer } from '@/components/shared/YamlViewer'
import { oneDark } from '@codemirror/theme-one-dark'
import { managedSliceOf } from '@/utils/managedSlice'
import { useParams, Link, useNavigate, useSearchParams } from 'react-router-dom'
import { canonicalListRoute } from '@/utils/routes'
import { buildCpuRefs, buildMemRefs, formatMemoryShort } from '@/utils/metricRefs'
import { getDotColor } from '@/utils/colors'
import { ChevronRight, Lock, RotateCw, ArrowUpDown, ArrowRight, ChevronDown, Image as ImageIcon, Play, Pause, AlertCircle, Cpu, Variable, Tag, Eye, Trash2, RefreshCw, FileText, Search, Clock, X, LogOut, Bug } from 'lucide-react'
import { SetImageModal } from '@/components/resources/SetImageModal'
import { SetResourcesModal } from '@/components/resources/SetResourcesModal'
import { SetEnvModal } from '@/components/resources/SetEnvModal'
import { EditMetadataModal } from '@/components/resources/EditMetadataModal'
import { DebugPodModal } from '@/components/resources/DebugPodModal'
import { SecretRevealModal } from '@/components/resources/SecretRevealModal'
import { ScaleModal } from '@/components/resources/ScaleModal'
import { ResourceActionsMenu, type ActionItem } from '@/components/resources/ResourceActionsMenu'
import { RevisionTimeline } from '@/components/resources/RevisionTimeline'
import { RestartHistorySparkline } from '@/components/resources/RestartHistorySparkline'
import { EndpointHealthCell } from '@/components/resources/EndpointHealthCell'
import { RollbackModal } from '@/components/resources/RollbackModal'
import { CronJobTriggerModal } from '@/components/resources/CronJobTriggerModal'
import { DrainModal } from '@/components/resources/DrainModal'
import { NodeSchedulabilityToolbarButton } from '@/components/resources/NodeSchedulabilityToolbarButton'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { api, ApiError, binaryValuesOf } from '@/services/api'
import { useResources, useResourceDetail, useResourceDescribe, useResourceYAML, useResourceEvents, useTopology, usePodLogs, useDeploymentPods, useDeploymentHistory, useStatefulSetPods, useDaemonSetPods, useJobPods, useCronJobJobs, useWorkloadHistory } from '@/hooks/useResources'
import { LoadingSpinner } from '@/components/shared/LoadingSpinner'
import { ErrorState } from '@/components/shared/ErrorState'
import { NotFoundPage } from '@/pages/NotFoundPage'
import { isResourceDetailType } from '@/utils/scope'
import { DataFreshnessIndicator } from '@/components/shared/DataFreshnessIndicator'
import { MutationErrorToast, classifyMutationError, type MutationErrorVariant } from '@/components/shared/MutationErrorToast'
import { StatusBadge } from './StatusBadge'
import { ResourceUsageCell } from '@/components/shared/ResourceUsageCell'
import { HoverTooltip } from '@/components/shared/Tooltip'
import { MetricChart, METRIC_ACCENTS } from '@/components/shared/MetricChart'
import { gaugeMax1m, peakPerStep } from '@/utils/promql'
import { RangeSelector } from '@/components/shared/RangeSelector'
import { useMonitorRange } from '@/hooks/useDashboardRange'
import { TerminalTab, DeploymentTerminalTab, StatefulSetTerminalTab, DaemonSetTerminalTab } from './TerminalTab'
import { FilesTab } from './FilesTab'
import { PortForwardButton, PortForwardNote } from './PortForwardButton'
import { AskCopilotButton } from '@/components/copilot/AskCopilotButton'
import { useAuth } from '@/contexts/AuthContext'
import { formatAge, formatCPU, formatMemory } from '@/utils/formatters'
import { nodePoolOf, poolKind } from '@/utils/nodePool'
import type { ResourceItem } from '@/types/kubernetes'
import { NodeNetworkNote, WorkloadNodeNetworkNote } from './NodeNetworkNote'
import { PodsPager, usePodPages } from './WorkloadPodsPages'
import { localRect } from '@/utils/zoom'

// ─── Keys Display ───────────────────────────────────────────────

function KeysList({ value }: { value: string }) {
  const keys = value.split(',').map(k => k.trim()).filter(Boolean)
  if (keys.length === 0) return <span className="text-kb-text-tertiary">—</span>
  return (
    <div className="flex flex-wrap gap-1">
      {keys.map((key) => (
        <span key={key} className="px-1.5 py-0.5 rounded bg-kb-elevated text-[10px] font-mono text-kb-text-secondary">
          {key}
        </span>
      ))}
    </div>
  )
}

// ─── Shared Helpers ──────────────────────────────────────────────

const kindToRoute: Record<string, string> = {
  Deployment: 'deployments', StatefulSet: 'statefulsets', DaemonSet: 'daemonsets',
  ReplicaSet: 'replicasets', Pod: 'pods', Service: 'services', Node: 'nodes',
  Ingress: 'ingresses', Job: 'jobs', CronJob: 'cronjobs', ConfigMap: 'configmaps',
  Secret: 'secrets', PersistentVolumeClaim: 'pvcs', PersistentVolume: 'pvs',
  HorizontalPodAutoscaler: 'hpas', HPA: 'hpas', StorageClass: 'storageclasses',
  Gateway: 'gateways', HTTPRoute: 'httproutes', Namespace: 'namespaces',
  PVC: 'pvcs', PV: 'pvs', PodDisruptionBudget: 'pdbs',
  Certificate: 'certificates', Application: 'argocdapps', VerticalPodAutoscaler: 'vpas',
  ServiceAccount: 'serviceaccounts',
  CiliumNetworkPolicy: 'ciliumnetworkpolicies', CiliumClusterwideNetworkPolicy: 'ciliumclusterwidenetworkpolicies',
}

const routeToKind: Record<string, string> = Object.fromEntries(
  Object.entries(kindToRoute).map(([k, v]) => [v, k])
)

const resourceLabels: Record<string, string> = {
  pods: 'Pods', deployments: 'Deployments', statefulsets: 'StatefulSets',
  daemonsets: 'DaemonSets', jobs: 'Jobs', cronjobs: 'CronJobs', services: 'Services',
  ingresses: 'Ingresses', gateways: 'Gateways', httproutes: 'HTTPRoutes',
  endpoints: 'Endpoints', pvcs: 'PVCs', pvs: 'PVs', storageclasses: 'Storage Classes',
  configmaps: 'ConfigMaps', secrets: 'Secrets', hpas: 'HPAs', nodes: 'Nodes',
  namespaces: 'Namespaces', replicasets: 'ReplicaSets', pdbs: 'Pod Disruption Budgets',
  networkpolicies: 'Network Policies',
  certificates: 'Certificates', argocdapps: 'ArgoCD Applications', vpas: 'Vertical Pod Autoscalers',
  serviceaccounts: 'Service Accounts',
  ciliumnetworkpolicies: 'Cilium Network Policies', ciliumclusterwidenetworkpolicies: 'Cilium Clusterwide Network Policies',
}

function ResourceLink({ name, namespace, resourceType }: { name: string; namespace?: string; resourceType: string }) {
  return (
    <Link to={`/${resourceType}/${namespace || '_'}/${name}`} className="text-status-info hover:underline font-mono text-[11px]">
      {name}
    </Link>
  )
}

function KindNameLink({ value, namespace }: { value: string; namespace?: string }) {
  const parts = value.split('/')
  if (parts.length !== 2) return <span className="font-mono text-[11px]">{value}</span>
  const [kind, name] = parts
  const route = kindToRoute[kind]
  if (!route) return <span className="font-mono text-[11px]">{value}</span>
  return (
    <span className="text-[11px]">
      <span className="text-kb-text-tertiary">{kind}/</span>
      <ResourceLink name={name} namespace={namespace} resourceType={route} />
    </span>
  )
}

function Section({ title, children, className }: { title: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={`bg-kb-card border border-kb-border rounded-[10px] p-5 ${className ?? ''}`}>
      <div className="text-sm font-semibold text-kb-text-primary mb-4">{title}</div>
      {children}
    </div>
  )
}

function renderValue(value: React.ReactNode): React.ReactNode {
  if (typeof value === 'object' && value !== null && !React.isValidElement(value)) return JSON.stringify(value)
  return value
}

function InfoField({ label, children }: { label: string; children: React.ReactNode }) {
  if (children === undefined || children === null || children === '') return null
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wide text-kb-text-tertiary mb-0.5">{label}</div>
      <div className="text-[12px] text-kb-text-primary">{renderValue(children)}</div>
    </div>
  )
}

function Labels({ labels }: { labels: Record<string, string> | undefined }) {
  if (!labels || Object.keys(labels).length === 0) return <span className="text-[11px] text-kb-text-tertiary">None</span>
  return (
    <div className="flex flex-wrap gap-1.5 overflow-hidden">
      {Object.entries(labels).map(([k, v]) => {
        const display = v.length > 80 ? v.slice(0, 80) + '\u2026' : v
        return (
          <span key={k} className="inline-flex px-2 py-0.5 rounded text-[10px] font-mono bg-kb-elevated text-kb-text-secondary max-w-full truncate" title={`${k}: ${v}`}>
            {k}: {display}
          </span>
        )
      })}
    </div>
  )
}

function extractSelector(selector: unknown): Record<string, string> | undefined {
  if (!selector || typeof selector !== 'object') return undefined
  const s = selector as Record<string, unknown>
  if (s.matchLabels && typeof s.matchLabels === 'object') return s.matchLabels as Record<string, string>
  const flat: Record<string, string> = {}
  for (const [k, v] of Object.entries(s)) { if (typeof v === 'string') flat[k] = v }
  return Object.keys(flat).length > 0 ? flat : undefined
}

function ComingSoon({ title, description }: { title: string; description: string }) {
  return (
    <div className="flex flex-col items-center justify-center py-16 text-kb-text-tertiary">
      <Lock className="w-8 h-8 mb-3" />
      <div className="text-sm font-medium text-kb-text-secondary mb-1">{title}</div>
      <div className="text-xs">{description}</div>
    </div>
  )
}

// ─── Tab Definitions ─────────────────────────────────────────────

interface TabDef { id: string; label: string; count?: number; soon?: boolean }

function getTabsForResource(type: string, item: ResourceItem): TabDef[] {
  const containers = Array.isArray(item.containers) ? item.containers.length : 0
  const volumes = Array.isArray(item.volumes) ? item.volumes.length : 0
  const base: TabDef[] = [{ id: 'overview', label: 'Overview' }]

  switch (type) {
    case 'pods':
      base.push(
        { id: 'containers', label: 'Containers', count: containers },
        { id: 'yaml', label: 'YAML' },
        { id: 'logs', label: 'Logs' },
        { id: 'terminal', label: 'Terminal' },
        { id: 'files', label: 'Files' },
        { id: 'volumes', label: 'Volumes', count: volumes },
        { id: 'related', label: 'Related' },
        { id: 'events', label: 'Events' },
        { id: 'monitor', label: 'Monitor' },
      )
      break
    case 'deployments':
      base.push(
        { id: 'yaml', label: 'YAML' },
        { id: 'deploy-pods', label: 'Pods' },
        { id: 'deploy-logs', label: 'Logs' },
        { id: 'terminal', label: 'Terminal' },
        { id: 'related', label: 'Related' },
        { id: 'history', label: 'History' },
        { id: 'events', label: 'Events' },
        { id: 'monitor', label: 'Monitor' },
      )
      break
    case 'statefulsets':
      base.push(
        { id: 'yaml', label: 'YAML' },
        { id: 'sts-pods', label: 'Pods' },
        { id: 'sts-logs', label: 'Logs' },
        { id: 'terminal', label: 'Terminal' },
        { id: 'related', label: 'Related' },
        { id: 'history', label: 'History' },
        { id: 'events', label: 'Events' },
        { id: 'monitor', label: 'Monitor' },
      )
      break
    case 'daemonsets':
      base.push(
        { id: 'yaml', label: 'YAML' },
        { id: 'ds-pods', label: 'Pods' },
        { id: 'ds-logs', label: 'Logs' },
        { id: 'terminal', label: 'Terminal' },
        { id: 'related', label: 'Related' },
        { id: 'history', label: 'History' },
        { id: 'events', label: 'Events' },
        { id: 'monitor', label: 'Monitor' },
      )
      break
    case 'jobs':
      base.push(
        { id: 'yaml', label: 'YAML' },
        { id: 'job-pods', label: 'Pods' },
        { id: 'job-logs', label: 'Logs' },
        { id: 'related', label: 'Related' },
        { id: 'events', label: 'Events' },
      )
      break
    case 'cronjobs':
      base.push(
        { id: 'yaml', label: 'YAML' },
        { id: 'cronjob-jobs', label: 'Jobs' },
        { id: 'related', label: 'Related' },
        { id: 'events', label: 'Events' },
      )
      break
    case 'services':
      base.push(
        { id: 'yaml', label: 'YAML' },
        { id: 'related', label: 'Related' },
        { id: 'events', label: 'Events' },
      )
      break
    case 'nodes':
      base.push(
        { id: 'yaml', label: 'YAML' },
        { id: 'node-pods', label: 'Pods' },
        { id: 'events', label: 'Events' },
        { id: 'monitor', label: 'Monitor' },
      )
      break
    case 'networkpolicies':
      // matched-pods tab carries the match-status the policy
      // actually applies to right now. The count goes in the tab
      // label so the operator sees the "is this policy doing
      // anything?" answer without navigating in.
      base.push(
        { id: 'yaml', label: 'YAML' },
        { id: 'np-matched-pods', label: 'Matched Pods', count: typeof item.matchedPodCount === 'number' ? item.matchedPodCount : 0 },
        { id: 'related', label: 'Related' },
        { id: 'events', label: 'Events' },
      )
      break
    case 'pdbs':
      // PDB carries the same matched-pods affordance as NetworkPolicy —
      // "which pods does this budget actually protect?" is the question
      // operators ask when an Evict 429s.
      base.push(
        { id: 'yaml', label: 'YAML' },
        { id: 'np-matched-pods', label: 'Matched Pods', count: typeof item.matchedPodCount === 'number' ? item.matchedPodCount : 0 },
        { id: 'related', label: 'Related' },
        { id: 'events', label: 'Events' },
      )
      break
    case 'ciliumnetworkpolicies':
    case 'ciliumclusterwidenetworkpolicies':
      // Same matched-pods affordance as NetworkPolicy — which endpoints does
      // this policy's endpointSelector actually select right now.
      base.push(
        { id: 'yaml', label: 'YAML' },
        { id: 'np-matched-pods', label: 'Matched Pods', count: typeof item.matchedPodCount === 'number' ? item.matchedPodCount : 0 },
        { id: 'related', label: 'Related' },
        { id: 'events', label: 'Events' },
      )
      break
    case 'pvcs':
      // Monitor here answers the one question a PVC provokes and the object
      // itself cannot: how full is it. `status.capacity` says how big the
      // volume is, never how much of it is left.
      base.push(
        { id: 'yaml', label: 'YAML' },
        { id: 'events', label: 'Events' },
        { id: 'monitor', label: 'Monitor' },
      )
      break
    default:
      base.push(
        { id: 'yaml', label: 'YAML' },
        { id: 'events', label: 'Events' },
      )
  }
  return base
}

// ─── Status Overview Cards ───────────────────────────────────────

// LastTerminationField surfaces the previous run's termination
// reason on a pod's status overview. The visual weight is tuned by
// reason: OOMKilled goes red because it's actionable (memory limit
// or leak); Error goes amber because it could be transient; Completed
// reads neutral (Job-style). The relative time tail anchors "is this
// still relevant?" — a finishedAt from 4 days ago carries different
// urgency than one from 30 seconds ago.
function LastTerminationField({
  termination,
  containerName,
}: {
  termination: { reason?: string; finishedAt?: string; exitCode?: number }
  containerName?: string
}) {
  const reason = termination.reason || 'Unknown'
  const isOOM = reason === 'OOMKilled'
  const isError = reason === 'Error' || (termination.exitCode != null && termination.exitCode !== 0 && !isOOM && reason !== 'Completed')
  const tone = isOOM
    ? 'bg-status-error-dim text-status-error'
    : isError
      ? 'bg-status-warn-dim text-status-warn'
      : 'bg-kb-elevated text-kb-text-secondary'
  const ago = termination.finishedAt ? formatAge(termination.finishedAt) : null
  return (
    <div className="flex items-center gap-2 flex-wrap">
      <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-[10px] font-mono uppercase tracking-[0.04em] font-semibold ${tone}`}>
        {reason}
      </span>
      {termination.exitCode != null && (
        <span className="text-[10px] font-mono text-kb-text-tertiary">
          exit {termination.exitCode}
        </span>
      )}
      {ago && (
        <span className="text-[10px] font-mono text-kb-text-tertiary">
          {ago} ago{containerName ? ` · ${containerName}` : ''}
        </span>
      )}
    </div>
  )
}

function StatusOverview({ type, item }: { type: string; item: ResourceItem }) {
  const metrics: { label: string; value: React.ReactNode }[] = []

  switch (type) {
    case 'pods': {
      // Walk the pod's containers to find the most recent termination
      // across them. The k8s API only retains the previous run's outcome
      // per container (LastTerminationState), so this is a "what just
      // killed me" snapshot rather than a full history. The CapacityPage
      // OOMKill panel covers cluster-wide trend; here we surface the
      // pod-local signal so opening a crashlooping pod tells the
      // operator the cause without diving into kubectl describe.
      type LastTermination = {
        reason?: string
        finishedAt?: string
        exitCode?: number
      }
      type ContainerSlim = {
        name?: string
        state?: { lastTermination?: LastTermination }
      }
      const containers = (item.containers as ContainerSlim[] | undefined) ?? []
      type Pair = { name?: string; lt: LastTermination }
      const pairs: Pair[] = []
      for (const c of containers) {
        if (c.state?.lastTermination) {
          pairs.push({ name: c.name, lt: c.state.lastTermination })
        }
      }
      pairs.sort((a, b) => {
        const ta = a.lt.finishedAt ? new Date(a.lt.finishedAt).getTime() : 0
        const tb = b.lt.finishedAt ? new Date(b.lt.finishedAt).getTime() : 0
        return tb - ta
      })
      const lastTerm = pairs[0]

      metrics.push(
        { label: 'Phase', value: <div className="flex items-center gap-2"><span className={`w-2.5 h-2.5 rounded-full ${item.status === 'Running' ? 'bg-status-ok' : 'bg-status-warn'}`} />{item.status}</div> },
        { label: 'Ready Containers', value: String(item.ready ?? '-') },
        {
          // Mirror the Containers tab's per-container Restart Count cell, but
          // pod-level here: no `container` prop → the sparkline sums restarts
          // across every container, matching `item.restarts` (the pod total).
          label: 'Restart Count',
          value: (
            <div className="flex items-center gap-3">
              <span>{String(item.restarts ?? 0)}</span>
              <RestartHistorySparkline
                namespace={String(item.namespace ?? '')}
                pod={String(item.name ?? '')}
              />
            </div>
          ),
        },
        { label: 'Node', value: item.nodeName ? <ResourceLink name={String(item.nodeName)} resourceType="nodes" /> : '-' },
      )
      if (lastTerm) {
        metrics.push({
          label: 'Last Termination',
          value: <LastTerminationField termination={lastTerm.lt} containerName={lastTerm.name} />,
        })
      }
      break
    }
    case 'deployments':
      metrics.push(
        { label: 'Status', value: <div className="flex items-center gap-2"><span className={`w-2.5 h-2.5 rounded-full ${getDotColor(item.status ?? '')}`} />{item.status}</div> },
        { label: 'Ready Replicas', value: `${item.readyReplicas ?? 0} / ${item.specReplicas ?? item.replicas ?? 0}` },
        { label: 'Updated Replicas', value: String(item.updatedReplicas ?? 0) },
        { label: 'Available Replicas', value: String(item.availableReplicas ?? 0) },
      )
      break
    case 'services':
      metrics.push(
        { label: 'Type', value: String(item.type ?? '-') },
        { label: 'Cluster IP', value: <span className="font-mono">{String(item.clusterIP ?? '-')}</span> },
        { label: 'Ports', value: Array.isArray(item.ports) ? (item.ports as Array<Record<string, unknown>>).map(p => `${p.port}/${p.protocol ?? 'TCP'}`).join(', ') : '-' },
        // Endpoints field hovers a tooltip with the ready/notReady
        // breakdown — it's the most operator-actionable signal on
        // this page (more so than ports), so it earns a status-overview
        // slot. Cell handles the gated cases (ExternalName / Headless /
        // KSM-not-scraping) inline so the field just always works.
        {
          label: 'Endpoints',
          value: (
            <EndpointHealthCell
              namespace={String(item.namespace ?? '')}
              name={String(item.name ?? '')}
              serviceType={String(item.type ?? '')}
              clusterIP={String(item.clusterIP ?? '')}
              variant="inline"
            />
          ),
        },
      )
      break
    case 'nodes':
      metrics.push(
        { label: 'Status', value: <div className="flex items-center gap-2"><span className={`w-2.5 h-2.5 rounded-full ${item.status === 'Ready' ? 'bg-status-ok' : 'bg-status-error'}`} />{item.status}</div> },
        { label: 'Kubelet', value: <span className="font-mono text-[11px]">{String(item.kubeletVersion ?? '-')}</span> },
        { label: 'CPU', value: item.cpuCapacity != null ? `${item.cpuCapacity} cores` : '-' },
        { label: 'Memory', value: item.memoryCapacity != null ? formatMemory(Number(item.memoryCapacity)) : '-' },
      )
      break
    default:
      metrics.push(
        { label: 'Status', value: <StatusBadge status={item.status} /> },
      )
  }

  return (
    <Section title="Status Overview">
      <div className={`grid grid-cols-${Math.min(metrics.length, 4)} gap-6`}>
        {metrics.map(m => (
          <div key={m.label}>
            <div className="text-[10px] uppercase tracking-wide text-kb-text-tertiary mb-1">{m.label}</div>
            <div className="text-sm text-kb-text-primary font-medium">{renderValue(m.value)}</div>
          </div>
        ))}
      </div>
    </Section>
  )
}

// ─── Overview Tab ────────────────────────────────────────────────

function OverviewTab({ type, item }: { type: string; item: ResourceItem }) {
  const { hasRole } = useAuth()
  const canEdit = hasRole('editor')
  const ownerRefs = Array.isArray(item.ownerReferences) ? item.ownerReferences as Array<Record<string, string>> : []

  return (
    <div className="space-y-4">
      <StatusOverview type={type} item={item} />

      {/* Resource Info */}
      <Section title={`${resourceLabels[type] ?? type} Information`}>
        <div className="grid grid-cols-2 gap-x-8 gap-y-4">
          <InfoField label="Created">
            {item.createdAt ? `${new Date(item.createdAt).toLocaleString()} (${formatAge(item.createdAt)})` : '-'}
          </InfoField>
          {type === 'pods' && (
            <InfoField label="Started">
              {item.startTime ? new Date(String(item.startTime)).toLocaleString() : '-'}
            </InfoField>
          )}
          {type === 'pods' && <InfoField label="Pod IP"><span className="font-mono">{String(item.ip ?? '-')}</span></InfoField>}
          {type === 'pods' && <InfoField label="Host IP"><span className="font-mono">{String(item.hostIP ?? '-')}</span></InfoField>}
          {ownerRefs.length > 0 && (
            <InfoField label="Owner">
              <KindNameLink value={`${ownerRefs[0].kind}/${ownerRefs[0].name}`} namespace={item.namespace} />
            </InfoField>
          )}
          {type === 'pods' && Array.isArray(item.containers) && (() => {
            const ports = (item.containers as Array<Record<string, unknown>>)
              .flatMap(c => Array.isArray(c.ports)
                ? (c.ports as Array<Record<string, unknown>>).map(p => ({
                    port: Number(p.containerPort),
                    container: String(c.name),
                  }))
                : []
              )
            return ports.length > 0 ? (
              <InfoField label="Ports">
                <div className="space-y-2">
                  <div className="flex flex-wrap gap-1.5">
                    {ports.map(({ port, container: ctr }) => (
                      <PortForwardButton key={`${ctr}-${port}`} namespace={item.namespace} pod={item.name} container={ctr} remotePort={port} disabled={!canEdit} />
                    ))}
                  </div>
                  <PortForwardNote />
                </div>
              </InfoField>
            ) : null
          })()}
          {type === 'pods' && <InfoField label="QoS Class">{String(item.qosClass ?? '-')}</InfoField>}

          {type === 'deployments' && <InfoField label="Strategy">{String(item.strategy ?? '-')}</InfoField>}
          {type === 'deployments' && <InfoField label="Replicas">{String(item.replicas ?? '-')}</InfoField>}
          {type === 'deployments' && item.selector != null && (
            <InfoField label="Selector">
              <Labels labels={extractSelector(item.selector)} />
            </InfoField>
          )}

          {type === 'services' && <InfoField label="Type">{String(item.type ?? '-')}</InfoField>}
          {type === 'services' && <InfoField label="Cluster IP"><span className="font-mono">{String(item.clusterIP ?? '-')}</span></InfoField>}
          {type === 'services' && item.selector != null && (
            <InfoField label="Selector"><Labels labels={extractSelector(item.selector)} /></InfoField>
          )}

          {type === 'nodes' && nodePoolOf(item).pool && (
            <InfoField label="Node pool">
              <span className="font-mono">{nodePoolOf(item).pool}</span>
              <span className="text-kb-text-tertiary"> · {poolKind(nodePoolOf(item).source)}</span>
            </InfoField>
          )}
          {type === 'nodes' && <InfoField label="OS Image">{String(item.osImage ?? '-')}</InfoField>}
          {type === 'nodes' && <InfoField label="Runtime">{String(item.containerRuntime ?? '-')}</InfoField>}
          {type === 'nodes' && <InfoField label="CPU Allocatable">{item.cpuAllocatable != null ? `${item.cpuAllocatable} cores` : '-'}</InfoField>}
          {type === 'nodes' && <InfoField label="Memory Allocatable">{item.memoryAllocatable != null ? formatMemory(Number(item.memoryAllocatable)) : '-'}</InfoField>}

          {type === 'statefulsets' && <InfoField label="Replicas">{`${item.readyReplicas ?? 0}/${item.replicas ?? 0} ready`}</InfoField>}
          {type === 'daemonsets' && <InfoField label="Desired / Ready">{`${item.desired ?? 0} / ${item.ready ?? 0}`}</InfoField>}
          {type === 'jobs' && <InfoField label="Succeeded / Failed">{`${item.succeeded ?? 0} / ${item.failed ?? 0}`}</InfoField>}
          {type === 'cronjobs' && <InfoField label="Schedule"><span className="font-mono">{String(item.schedule ?? '-')}</span></InfoField>}
          {type === 'cronjobs' && <InfoField label="Suspend">{String(item.suspend ?? false)}</InfoField>}
          {type === 'ingresses' && <InfoField label="Hosts"><span className="font-mono">{String(item.hosts ?? '-')}</span></InfoField>}
          {type === 'configmaps' && <InfoField label="Keys"><KeysList value={String(item.keys ?? '-')} /></InfoField>}
          {type === 'configmaps' && <InfoField label="Data Count">{String(item.dataCount ?? 0)}</InfoField>}
          {type === 'secrets' && <InfoField label="Type"><span className="font-mono">{String(item.type ?? '-')}</span></InfoField>}
          {type === 'secrets' && <InfoField label="Keys"><KeysList value={String(item.keys ?? '-')} /></InfoField>}
          {type === 'pvcs' && item.volumeName != null && <InfoField label="Volume"><ResourceLink name={String(item.volumeName)} resourceType="pvs" /></InfoField>}
          {type === 'pvcs' && item.storageClass != null && <InfoField label="Storage Class"><ResourceLink name={String(item.storageClass)} resourceType="storageclasses" /></InfoField>}
          {type === 'pvcs' && <InfoField label="Capacity">{String(item.capacity ?? '-')}</InfoField>}
          {type === 'pvs' && <InfoField label="Capacity">{String(item.capacity ?? '-')}</InfoField>}
          {type === 'pvs' && item.storageClass != null && <InfoField label="Storage Class"><ResourceLink name={String(item.storageClass)} resourceType="storageclasses" /></InfoField>}
          {type === 'pvs' && <InfoField label="Reclaim Policy">{String(item.reclaimPolicy ?? '-')}</InfoField>}
          {type === 'hpas' && <InfoField label="Min / Max Replicas">{`${item.minReplicas ?? '-'} / ${item.maxReplicas ?? '-'}`}</InfoField>}
          {type === 'hpas' && item.targetRef != null && <InfoField label="Target"><KindNameLink value={String(item.targetRef)} namespace={item.namespace} /></InfoField>}
          {type === 'storageclasses' && <InfoField label="Provisioner"><span className="font-mono">{String(item.provisioner ?? '-')}</span></InfoField>}
          {type === 'storageclasses' && <InfoField label="Reclaim Policy">{String(item.reclaimPolicy ?? '-')}</InfoField>}
          {type === 'gateways' && <InfoField label="Class">{String(item.class ?? '-')}</InfoField>}
          {type === 'httproutes' && item.gateway != null && <InfoField label="Gateway"><ResourceLink name={String(item.gateway)} namespace={String(item.gatewayNamespace ?? item.namespace)} resourceType="gateways" /></InfoField>}
          {(type === 'ciliumnetworkpolicies' || type === 'ciliumclusterwidenetworkpolicies') && (
            <>
              <InfoField label="Endpoint Selector"><span className="font-mono">{String(item.endpointSelector ?? '-')}</span></InfoField>
              <InfoField label="Ingress / Egress Rules">{`${item.ingressRules ?? 0} / ${item.egressRules ?? 0}`}</InfoField>
              {Array.isArray(item.l7Protocols) && (item.l7Protocols as string[]).length > 0 && (
                <InfoField label="L7"><span className="font-mono">{(item.l7Protocols as string[]).join(', ')}</span></InfoField>
              )}
            </>
          )}
        </div>

        {/* Labels & Annotations */}
        <div className="grid grid-cols-2 gap-x-8 gap-y-4 mt-5 pt-4 border-t border-kb-border">
          <InfoField label="Labels"><Labels labels={item.labels} /></InfoField>
          <InfoField label="Annotations"><Labels labels={item.annotations} /></InfoField>
        </div>
      </Section>

      {/* Node load — the two views of the same node belong together:
          (1) Allocation: what the scheduler reserved (sum of pod
              requests / limits vs allocatable). Answers "can a new pod
              fit?" and "is this node oversubscribed?".
          (2) Resource Usage: what's actually being consumed right now
              from metrics-server / kubelet. Answers "is the node hot?".
          Top consumers comes after because it's the drill-down: "who's
          behind those numbers?". */}
      {type === 'nodes' && <NodeAllocationSection item={item} />}
      <MetricsBar item={item} />
      {type === 'nodes' && <NodeTopConsumersSection item={item} />}

      {(type === 'ciliumnetworkpolicies' || type === 'ciliumclusterwidenetworkpolicies') && (
        <CiliumPolicyRulesSection item={item} />
      )}

      {/* Conditions */}
      <ConditionsSection conditions={item.conditions} />
    </div>
  )
}

// CiliumPolicyRulesSection renders the structured ingress/egress breakdown
// (peers, ports, L7) the backend derives from a CNP/CCNP spec — the L3-L7 view
// a standard NetworkPolicy can't express. Full edit happens in the YAML tab.
function CiliumPolicyRulesSection({ item }: { item: ResourceItem }) {
  const rules = Array.isArray(item.policyRules) ? (item.policyRules as Array<Record<string, unknown>>) : []
  if (rules.length === 0) {
    return (
      <Section title="Policy Rules">
        <p className="text-[12px] text-kb-text-tertiary">
          No explicit ingress/egress rules — this policy selects endpoints without restricting traffic.
        </p>
      </Section>
    )
  }
  return (
    <Section title="Policy Rules">
      <div className="space-y-2">
        {rules.map((r, i) => {
          const direction = String(r.direction ?? 'ingress')
          const deny = Boolean(r.deny)
          const peers = Array.isArray(r.peers) ? (r.peers as string[]) : []
          const ports = Array.isArray(r.ports) ? (r.ports as string[]) : []
          const l7 = Array.isArray(r.l7) ? (r.l7 as string[]) : []
          return (
            <div key={i} className="rounded border border-kb-border bg-kb-bg/60 p-3 text-[11px] font-mono space-y-1.5">
              <div className="flex items-center gap-2">
                <span className={`text-[9px] uppercase tracking-wider px-1.5 py-0.5 rounded ${direction === 'ingress' ? 'bg-kb-accent-light text-kb-accent' : 'bg-kb-elevated text-kb-text-secondary'}`}>
                  {direction}
                </span>
                {deny && (
                  <span className="text-[9px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-status-error/15 text-status-error">deny</span>
                )}
                {l7.length > 0 && (
                  <span className="text-[9px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-status-warn/15 text-status-warn">L7</span>
                )}
              </div>
              <div><span className="text-kb-text-tertiary">{direction === 'ingress' ? 'from' : 'to'}:</span> <span className="text-kb-text-secondary">{peers.join(' · ')}</span></div>
              {ports.length > 0 && (
                <div><span className="text-kb-text-tertiary">ports:</span> <span className="text-kb-text-secondary">{ports.join(', ')}</span></div>
              )}
              {l7.map((rule, j) => (
                <div key={j} className="text-kb-text-secondary pl-3 border-l border-kb-border">{rule}</div>
              ))}
            </div>
          )
        })}
      </div>
    </Section>
  )
}

function NodeAllocationSection({ item }: { item: ResourceItem }) {
  const cpuReq = Number(item.cpuRequested ?? 0)
  const cpuAlloc = Number(item.cpuAllocatable ?? 0)
  const cpuLim = Number(item.cpuLimitSum ?? 0)
  const memReq = Number(item.memoryRequested ?? 0)
  const memAlloc = Number(item.memoryAllocatable ?? 0)
  const memLim = Number(item.memoryLimitSum ?? 0)
  const podCount = Number(item.podCount ?? 0)
  const maxPods = Number(item.maxPods ?? 110)
  const unschedulable = Boolean(item.unschedulable)
  if (cpuAlloc === 0 && memAlloc === 0) return null

  const cpuReqPct = cpuAlloc > 0 ? (cpuReq / cpuAlloc) * 100 : 0
  const cpuLimPct = cpuAlloc > 0 ? (cpuLim / cpuAlloc) * 100 : 0
  const memReqPct = memAlloc > 0 ? (memReq / memAlloc) * 100 : 0
  const memLimPct = memAlloc > 0 ? (memLim / memAlloc) * 100 : 0
  const podPct = maxPods > 0 ? (podCount / maxPods) * 100 : 0

  return (
    <Section title="Allocation">
      <div className="space-y-4">
        <AllocationBar
          label="CPU"
          reqLabel={`${cpuReq}m`}
          allocLabel={`${cpuAlloc}m`}
          limLabel={cpuLim > 0 ? `${cpuLim}m` : ''}
          reqPct={cpuReqPct}
          limPct={cpuLimPct}
        />
        <AllocationBar
          label="Memory"
          reqLabel={formatMemory(memReq)}
          allocLabel={formatMemory(memAlloc)}
          limLabel={memLim > 0 ? formatMemory(memLim) : ''}
          reqPct={memReqPct}
          limPct={memLimPct}
        />
        <div className="flex items-center gap-3 text-[11px] pt-2 border-t border-kb-border">
          <span className="text-kb-text-tertiary uppercase tracking-wider text-[10px]">Pods</span>
          <span className={`font-mono ${podPct > 90 ? 'text-status-warn' : 'text-kb-text-primary'}`}>
            {podCount} / {maxPods} <span className="text-kb-text-tertiary">({podPct.toFixed(0)}%)</span>
          </span>
          <span className="ml-auto text-kb-text-tertiary uppercase tracking-wider text-[10px]">Schedulable</span>
          {unschedulable
            ? <span className="font-mono text-status-warn">cordoned</span>
            : <span className="font-mono text-status-ok">yes</span>
          }
        </div>
      </div>
    </Section>
  )
}

function AllocationBar({
  label, reqLabel, allocLabel, limLabel, reqPct, limPct,
}: {
  label: string
  reqLabel: string
  allocLabel: string
  limLabel: string
  reqPct: number
  limPct: number
}) {
  // Color the request bar by % of allocatable: green<75, amber 75–90, red >90.
  // A node at 100% requests can't accept new schedulable pods regardless of
  // actual usage, so the threshold is on requests, not measured load.
  const reqColor = reqPct >= 90 ? 'bg-status-error' : reqPct >= 75 ? 'bg-status-warn' : 'bg-status-info'
  // Limits over 100% indicate overcommit — render the overage as a faded
  // red overlay extending past the bar end.
  const overcommit = Math.max(0, limPct - 100)
  return (
    <div>
      <div className="flex justify-between items-baseline text-[11px] mb-1.5">
        <span className="text-kb-text-tertiary uppercase tracking-wider text-[10px]">{label}</span>
        <span className="font-mono text-kb-text-secondary">
          {reqLabel} / {allocLabel} requested
          <span className={reqPct >= 90 ? 'text-status-error font-semibold ml-1' : 'text-kb-text-tertiary ml-1'}>
            ({reqPct.toFixed(0)}%)
          </span>
          {limLabel && (
            <>
              <span className="text-kb-text-tertiary mx-2">·</span>
              limits {limLabel}
              <span className={limPct > 100 ? 'text-status-error font-semibold ml-1' : 'text-kb-text-tertiary ml-1'}>
                ({limPct.toFixed(0)}%)
              </span>
            </>
          )}
        </span>
      </div>
      <div className="relative h-2 rounded-full bg-kb-elevated overflow-hidden">
        <div
          className={`absolute left-0 top-0 h-full ${reqColor} transition-all`}
          style={{ width: `${Math.min(100, reqPct)}%` }}
        />
        {overcommit > 0 && (
          <div className="absolute inset-y-0 right-0 left-0 pointer-events-none">
            <div className="absolute right-0 top-0 h-full bg-status-error/25" style={{ width: `${Math.min(40, overcommit / 5)}%` }} />
          </div>
        )}
      </div>
    </div>
  )
}

function NodeTopConsumersSection({ item }: { item: ResourceItem }) {
  const topCpu = Array.isArray(item.topCpuConsumers) ? item.topCpuConsumers as Array<Record<string, unknown>> : []
  const topMem = Array.isArray(item.topMemConsumers) ? item.topMemConsumers as Array<Record<string, unknown>> : []
  if (topCpu.length === 0 && topMem.length === 0) return null

  return (
    <Section title="Top consumers (by request)">
      <div className="grid grid-cols-2 gap-8">
        <div>
          <div className="text-[10px] text-kb-text-tertiary uppercase tracking-wider mb-2">CPU</div>
          {topCpu.length === 0
            ? <div className="text-[11px] text-kb-text-tertiary italic">— no requests set</div>
            : topCpu.map((p, i) => (
              <div key={i} className="flex items-center justify-between text-[11px] py-1 border-b border-kb-border last:border-b-0">
                <ResourceLink name={String(p.name)} namespace={String(p.namespace)} resourceType="pods" />
                <span className="font-mono text-kb-text-secondary">{Number(p.cpuRequest)}m</span>
              </div>
            ))
          }
        </div>
        <div>
          <div className="text-[10px] text-kb-text-tertiary uppercase tracking-wider mb-2">Memory</div>
          {topMem.length === 0
            ? <div className="text-[11px] text-kb-text-tertiary italic">— no requests set</div>
            : topMem.map((p, i) => (
              <div key={i} className="flex items-center justify-between text-[11px] py-1 border-b border-kb-border last:border-b-0">
                <ResourceLink name={String(p.name)} namespace={String(p.namespace)} resourceType="pods" />
                <span className="font-mono text-kb-text-secondary">{formatMemory(Number(p.memoryRequest))}</span>
              </div>
            ))
          }
        </div>
      </div>
    </Section>
  )
}

function MetricsBar({ item }: { item: ResourceItem }) {
  const cpuUsage = Number(item.cpuUsage ?? 0)
  const cpuRequest = Number(item.cpuRequest ?? 0)
  const cpuLimit = Number(item.cpuLimit ?? 0)
  const cpuPercent = Number(item.cpuPercent ?? 0)
  const memUsage = Number(item.memoryUsage ?? 0)
  const memRequest = Number(item.memoryRequest ?? 0)
  const memLimit = Number(item.memoryLimit ?? 0)
  const memPercent = Number(item.memoryPercent ?? 0)

  const hasCpu = cpuUsage > 0 || cpuRequest > 0
  const hasMem = memUsage > 0 || memRequest > 0
  if (!hasCpu && !hasMem) return null

  return (
    <Section title="Resource Usage">
      <div className="grid grid-cols-2 gap-6">
        {hasCpu && (
          <div>
            <div className="flex justify-between mb-2">
              <span className="text-[10px] text-kb-text-tertiary">CPU</span>
            </div>
            <ResourceUsageCell usage={cpuUsage} request={cpuRequest} limit={cpuLimit} percent={cpuPercent} type="cpu" size="lg" />
          </div>
        )}
        {hasMem && (
          <div>
            <div className="flex justify-between mb-2">
              <span className="text-[10px] text-kb-text-tertiary">Memory</span>
            </div>
            <ResourceUsageCell usage={memUsage} request={memRequest} limit={memLimit} percent={memPercent} type="memory" size="lg" />
          </div>
        )}
      </div>
    </Section>
  )
}

function ConditionsSection({ conditions }: { conditions: unknown }) {
  if (!conditions || !Array.isArray(conditions) || conditions.length === 0) return null
  return (
    <Section title="Conditions">
      <div className="space-y-2">
        {(conditions as Array<Record<string, unknown>>).map((c, i) => (
          <div key={i} className="flex items-center gap-3 py-1.5">
            <StatusBadge
              status={c.status === 'True' ? 'Running' : 'Warning'}
              label={String(c.type)}
            />
            <span className="flex-1 text-[11px] text-kb-text-secondary truncate">
              {c.message ? String(c.message) : ''}
            </span>
            <span className="text-[10px] font-mono text-kb-text-tertiary shrink-0">
              {c.lastTransitionTime ? new Date(String(c.lastTransitionTime)).toLocaleString() : ''}
            </span>
          </div>
        ))}
      </div>
    </Section>
  )
}

// ─── Containers Tab ──────────────────────────────────────────────

function ContainersTab({ item }: { item: ResourceItem }) {
  const containers = Array.isArray(item.containers) ? item.containers as Array<Record<string, unknown>> : []
  if (containers.length === 0) return <div className="text-sm text-kb-text-tertiary text-center py-12">No containers</div>

  return (
    <div className="space-y-4">
      {containers.map((c, i) => {
        const state = c.state as Record<string, unknown> | undefined
        const stateLabel = state?.state ? String(state.state) : 'unknown'
        const ready = state?.ready === true
        const resources = c.resources as Record<string, unknown> | undefined
        const mounts = Array.isArray(c.volumeMounts) ? c.volumeMounts as Array<Record<string, unknown>> : []

        return (
          <Section key={String(c.name ?? i)} title="">
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-2">
                <span className="px-2.5 py-1 rounded text-xs font-medium bg-status-info text-white">{String(c.name)}</span>
                <span className="text-[11px] font-mono text-kb-text-secondary">{String(c.image ?? '')}</span>
              </div>
              <StatusBadge status={ready ? 'Running' : 'Warning'} label={ready ? 'Ready' : 'Not Ready'} />
            </div>

            <div className="grid grid-cols-2 gap-x-8 gap-y-3">
              <InfoField label="Image"><span className="font-mono text-[11px]">{String(c.image ?? '-')}</span></InfoField>
              <InfoField label="Image Pull Policy">{String(c.imagePullPolicy ?? '-')}</InfoField>
              <InfoField label="State">
                <div className="flex items-center gap-2">
                  <StatusBadge status={stateLabel === 'running' ? 'Running' : stateLabel === 'waiting' ? 'Warning' : 'Terminated'} label={stateLabel} />
                  {state?.startedAt != null && <span className="text-[10px] text-kb-text-tertiary">since {new Date(String(state.startedAt)).toLocaleString()}</span>}
                </div>
              </InfoField>
              <InfoField label="Restart Count">
                <div className="flex items-center gap-3">
                  <span>{String(state?.restartCount ?? 0)}</span>
                  <RestartHistorySparkline
                    namespace={String(item.namespace)}
                    pod={String(item.name)}
                    container={String(c.name)}
                  />
                </div>
              </InfoField>
            </div>

            {resources && (
              <div className="mt-4 pt-3 border-t border-kb-border">
                <div className="text-[10px] uppercase tracking-wide text-kb-text-tertiary mb-2">Resources</div>
                <div className="grid grid-cols-4 gap-3">
                  <InfoField label="CPU Request">{resources.cpuRequest != null ? formatCPU(Number(resources.cpuRequest)) : '-'}</InfoField>
                  <InfoField label="CPU Limit">{resources.cpuLimit != null ? formatCPU(Number(resources.cpuLimit)) : '-'}</InfoField>
                  <InfoField label="Memory Request">{resources.memoryRequest != null ? formatMemory(Number(resources.memoryRequest)) : '-'}</InfoField>
                  <InfoField label="Memory Limit">{resources.memoryLimit != null ? formatMemory(Number(resources.memoryLimit)) : '-'}</InfoField>
                </div>
              </div>
            )}

            {mounts.length > 0 && (
              <div className="mt-4 pt-3 border-t border-kb-border">
                <div className="text-[10px] uppercase tracking-wide text-kb-text-tertiary mb-2">Volume Mounts</div>
                <table className="w-full text-[11px]">
                  <thead>
                    <tr className="text-kb-text-tertiary text-left">
                      <th className="pb-1.5 font-normal">Name</th>
                      <th className="pb-1.5 font-normal">Mount Path</th>
                      <th className="pb-1.5 font-normal">Read Only</th>
                    </tr>
                  </thead>
                  <tbody className="font-mono text-kb-text-secondary">
                    {mounts.map((m, mi) => (
                      <tr key={mi} className="border-t border-kb-border">
                        <td className="py-1.5">{String(m.name ?? '-')}</td>
                        <td className="py-1.5">{String(m.mountPath ?? '-')}</td>
                        <td className="py-1.5">{m.readOnly ? <span className="text-status-warn">RO</span> : 'RW'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>
        )
      })}
    </div>
  )
}

// ─── YAML Tab ────────────────────────────────────────────────────

function highlightLogLine(line: string): React.ReactNode {
  // Error levels in red
  if (/\b(ERROR|FATAL|PANIC|error|fatal|panic)\b/.test(line)) {
    return <span className="text-[#f97583]">{line}</span>
  }
  // Warnings in yellow
  if (/\b(WARN|WARNING|warn|warning)\b/.test(line)) {
    return <span className="text-[#f0b72f]">{line}</span>
  }
  // Debug in dim
  if (/\b(DEBUG|TRACE|debug|trace)\b/.test(line)) {
    return <span className="text-[#6a737d]">{line}</span>
  }
  // Highlight timestamps at start of line
  const tsMatch = line.match(/^(\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}[^\s]*)(.*)$/)
  if (tsMatch) {
    return <><span className="text-[#79c0ff]">{tsMatch[1]}</span><span className="text-[#b5e5a4]">{tsMatch[2]}</span></>
  }
  // Default: green tint for terminal feel
  return <span className="text-[#b5e5a4]">{line}</span>
}

function LogOutput({ logs, grep }: { logs: string | undefined; grep?: string }) {
  if (logs === undefined) return null
  if (!logs) return <pre className="p-4 text-[11px] font-mono text-kb-text-tertiary">No logs available</pre>

  let lines = logs.split('\n')
  let filteredOut = 0
  if (grep) {
    try {
      const re = new RegExp(grep, 'i')
      const before = lines.length
      lines = lines.filter(l => l === '' || re.test(l))
      filteredOut = before - lines.length
    } catch {
      // Invalid regex — fall through and render unfiltered.
    }
  }

  const matchCount = lines.filter(l => l !== '').length

  return (
    <>
      {grep && (
        <div className="px-4 py-1.5 text-[10px] font-mono text-kb-text-tertiary border-b border-kb-border bg-kb-card/40">
          filter: /{grep}/i · matched {matchCount} line{matchCount === 1 ? '' : 's'}
          {filteredOut > 0 ? ` · hid ${filteredOut}` : ''}
        </div>
      )}
      <VirtualLogList lines={lines} />
    </>
  )
}

// Manual viewport-clipping for log lines. Renders only the rows currently
// visible (plus a small overscan buffer) instead of the full N-row DOM —
// keeps scroll smooth at 50K+ lines without introducing a windowing dep.
//
// Sticky-bottom: if the user is at (or near) the bottom, new data keeps
// the view pinned to the latest line; if they've scrolled up to read,
// incoming refreshes don't yank them back.
const LOG_LINE_HEIGHT = 20  // matches text-[11px] + leading-5

function VirtualLogList({ lines }: { lines: string[] }) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportH, setViewportH] = useState(600)
  const stickyBottomRef = useRef(true)
  const [, forceTick] = useState(0)

  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el) return
    const measure = () => setViewportH(el.clientHeight)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const onScroll = () => {
      setScrollTop(el.scrollTop)
      const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
      stickyBottomRef.current = distFromBottom < 30
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [])

  // After each render with a new line count, snap to bottom if the user
  // was already there (live-tail follow). Otherwise leave their scroll
  // position alone so they can read older lines without being yanked.
  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el) return
    if (stickyBottomRef.current) {
      el.scrollTop = el.scrollHeight
      // Sync scrollTop state so the overscan window updates immediately.
      setScrollTop(el.scrollTop)
      forceTick(n => n + 1)
    }
  }, [lines.length])

  const overscan = 30
  const startIdx = Math.max(0, Math.floor(scrollTop / LOG_LINE_HEIGHT) - overscan)
  const endIdx = Math.min(lines.length, Math.ceil((scrollTop + viewportH) / LOG_LINE_HEIGHT) + overscan)
  const visible = lines.slice(startIdx, endIdx)
  const totalH = lines.length * LOG_LINE_HEIGHT
  const offsetY = startIdx * LOG_LINE_HEIGHT

  return (
    <div
      ref={containerRef}
      className="overflow-auto h-[calc(100vh/var(--kzv,1)-280px)] min-h-[320px] text-[11px] font-mono leading-5"
    >
      <div style={{ height: totalH, position: 'relative' }}>
        <div style={{ position: 'absolute', top: offsetY, left: 0, right: 0 }}>
          {visible.map((line, i) => (
            <div key={startIdx + i} style={{ height: LOG_LINE_HEIGHT }} className="px-4 whitespace-pre">
              {highlightLogLine(line)}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

// Local datetime input value (YYYY-MM-DDTHH:MM in browser locale) → RFC3339 UTC.
// Returns undefined for empty input.
function localDateTimeToRFC3339(v: string): string | undefined {
  if (!v) return undefined
  const d = new Date(v)
  if (isNaN(d.getTime())) return undefined
  return d.toISOString()
}

// "now − minutesAgo" formatted as the value an <input type=datetime-local>
// expects (YYYY-MM-DDTHH:MM in browser local time).
function minutesAgoToLocalInput(minutesAgo: number): string {
  const d = new Date(Date.now() - minutesAgo * 60_000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

type LogPreset = '15m' | '1h' | '4h' | '24h'
const LOG_PRESETS: ReadonlyArray<{ key: LogPreset; label: string; minutes: number }> = [
  { key: '15m', label: 'Last 15m', minutes: 15 },
  { key: '1h',  label: 'Last 1h',  minutes: 60 },
  { key: '4h',  label: 'Last 4h',  minutes: 240 },
  { key: '24h', label: 'Last 24h', minutes: 1440 },
]

function browserTimezone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone } catch { return 'local' }
}

function validateRegex(pattern: string): { ok: true } | { ok: false; error: string } {
  if (!pattern) return { ok: true }
  try { new RegExp(pattern, 'i'); return { ok: true } }
  catch (e) { return { ok: false, error: (e as Error).message } }
}

interface LogFiltersState {
  open: boolean
  preset?: LogPreset      // undefined = custom / none — chips inactive
  sinceTime: string       // datetime-local string ("" = unset)
  endTime: string         // datetime-local string ("" = unset)
  previous: boolean
  grep: string
}

function emptyLogFilters(): LogFiltersState {
  return { open: false, preset: undefined, sinceTime: '', endTime: '', previous: false, grep: '' }
}

// True only when both endpoints are set AND endTime is at least as late
// as sinceTime. Either endpoint missing is also "valid" (means open-ended).
function dateRangeValid(s: LogFiltersState): boolean {
  if (!s.sinceTime || !s.endTime) return true
  const a = new Date(s.sinceTime).getTime()
  const b = new Date(s.endTime).getTime()
  if (isNaN(a) || isNaN(b)) return true
  return b >= a
}

// Compact chip showing the active time scope. Click opens a popover with
// presets + an optional Custom-range section. Keeps the toolbar tight —
// most users click a preset and never expand the manual inputs.
// The custom range's native date-time fields. color-scheme tells the browser
// the page is dark, so the calendar icon is drawn light (dark on dark it
// vanished) and the picker it opens follows the theme.
const DATETIME_SCHEME = '[color-scheme:light] dark:[color-scheme:dark] [&::-webkit-calendar-picker-indicator]:cursor-pointer'

function TimeWindowChip({
  filters,
  setFilters,
}: {
  filters: LogFiltersState
  setFilters: (s: LogFiltersState) => void
}) {
  const [open, setOpen] = useState(false)
  const [showCustom, setShowCustom] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)

  const rangeOk = dateRangeValid(filters)
  const active = !!(filters.sinceTime || filters.endTime)
  const presetLabel = filters.preset ? LOG_PRESETS.find(p => p.key === filters.preset)?.label : undefined
  const chipLabel = presetLabel ?? (active ? 'Custom range' : 'Time')

  // Reveal the manual inputs automatically when opening on a custom range.
  useEffect(() => {
    if (open && active && filters.preset === undefined) setShowCustom(true)
  }, [open, active, filters.preset])

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return
    const update = () => {
      const rect = localRect(triggerRef.current!)
      setPos({ top: rect.bottom + 4, left: rect.left })
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    function onDocClick(e: MouseEvent) {
      const t = e.target as Node
      if (triggerRef.current?.contains(t)) return
      if (popoverRef.current?.contains(t)) return
      setOpen(false)
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const applyPreset = (p: typeof LOG_PRESETS[number]) => {
    setFilters({
      ...filters,
      preset: p.key,
      sinceTime: minutesAgoToLocalInput(p.minutes),
      endTime: '',
    })
    setShowCustom(false)
    setOpen(false)
  }
  const clearTime = () => {
    setFilters({ ...filters, preset: undefined, sinceTime: '', endTime: '' })
    setShowCustom(false)
  }
  const onFromChange = (v: string) => setFilters({ ...filters, sinceTime: v, preset: undefined })
  const onToChange   = (v: string) => setFilters({ ...filters, endTime: v, preset: undefined })

  const triggerClass = active
    ? 'bg-kb-accent/10 border-kb-accent/40 text-kb-accent'
    : 'bg-kb-card border-kb-border text-kb-text-secondary hover:bg-kb-card-hover'

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen(v => !v)}
        className={`px-2.5 py-1.5 text-xs border rounded-lg transition-colors flex items-center gap-1.5 ${triggerClass}`}
      >
        <Clock className="w-3 h-3" />
        {chipLabel}
        <ChevronDown className={`w-3 h-3 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && pos && createPortal(
        <div
          ref={popoverRef}
          className="fixed z-[9999] w-[280px] bg-kb-card border border-kb-border rounded-lg shadow-2xl overflow-hidden"
          style={{ top: pos.top, left: pos.left }}
          role="menu"
        >
          <div className="p-2 grid grid-cols-4 gap-1.5">
            {LOG_PRESETS.map(p => {
              const isActive = filters.preset === p.key
              return (
                <button
                  key={p.key}
                  onClick={() => applyPreset(p)}
                  className={`px-2 py-1.5 text-[11px] rounded-md border transition-colors ${
                    isActive
                      ? 'bg-kb-accent/10 border-kb-accent/40 text-kb-accent'
                      : 'bg-kb-card-hover border-kb-border text-kb-text-secondary hover:border-kb-border-active'
                  }`}
                >
                  {p.label.replace('Last ', '')}
                </button>
              )
            })}
          </div>

          <div className="border-t border-kb-border">
            {!showCustom && (
              <button
                onClick={() => setShowCustom(true)}
                className="w-full px-3 py-2 text-[11px] text-left text-kb-text-secondary hover:bg-kb-card-hover transition-colors flex items-center justify-between"
              >
                Custom range…
                <ChevronDown className="w-3 h-3" />
              </button>
            )}
            {showCustom && (
              <div className="p-3 space-y-2">
                <label className="flex flex-col gap-1 text-[10px] text-kb-text-tertiary">
                  From
                  <input
                    type="datetime-local"
                    value={filters.sinceTime}
                    onChange={(e) => onFromChange(e.target.value)}
                    className={`px-2 py-1.5 text-xs bg-kb-card-hover border border-kb-border rounded-md text-kb-text-primary ${DATETIME_SCHEME}`}
                  />
                </label>
                <label className="flex flex-col gap-1 text-[10px] text-kb-text-tertiary">
                  To
                  <input
                    type="datetime-local"
                    value={filters.endTime}
                    onChange={(e) => onToChange(e.target.value)}
                    min={filters.sinceTime || undefined}
                    title={!rangeOk ? '"To" must be the same as or later than "From"' : undefined}
                    className={`px-2 py-1.5 text-xs bg-kb-card-hover border rounded-md text-kb-text-primary ${DATETIME_SCHEME} ${
                      rangeOk ? 'border-kb-border' : 'border-status-error'
                    }`}
                  />
                </label>
                {!rangeOk && (
                  <p className="text-[10px] text-status-error">End time must be at or after the start time.</p>
                )}
                <p className="text-[10px] text-kb-text-tertiary">Times are in your local time zone.</p>
              </div>
            )}
          </div>

          {active && (
            <div className="border-t border-kb-border p-2">
              <button
                onClick={clearTime}
                className="w-full px-2 py-1 text-[11px] rounded-md text-kb-text-secondary hover:bg-kb-card-hover transition-colors"
              >
                Clear time window
              </button>
            </div>
          )}
        </div>,
        document.body,
      )}
    </>
  )
}

// Compact "Previous" toggle button. Active = filled accent. Disabled
// (no restarts on the container) silently grays out — the title attr
// carries the reason for hover discovery.
function PreviousToggle({
  filters,
  setFilters,
  hasRestarts,
}: {
  filters: LogFiltersState
  setFilters: (s: LogFiltersState) => void
  hasRestarts: boolean
}) {
  const active = filters.previous
  const cls = !hasRestarts
    ? 'bg-kb-card border-kb-border text-kb-text-tertiary cursor-not-allowed opacity-60'
    : active
      ? 'bg-kb-accent/10 border-kb-accent/40 text-kb-accent'
      : 'bg-kb-card border-kb-border text-kb-text-secondary hover:bg-kb-card-hover'
  return (
    <button
      type="button"
      onClick={() => hasRestarts && setFilters({ ...filters, previous: !active })}
      disabled={!hasRestarts}
      title={!hasRestarts ? 'No previous container — this pod has not restarted yet' : 'Show logs from the previous container instance'}
      className={`px-2.5 py-1.5 text-xs border rounded-lg transition-colors flex items-center gap-1.5 ${cls}`}
    >
      <RotateCw className="w-3 h-3" />
      Previous
    </button>
  )
}

// Slim regex highlight input. Red border on invalid pattern; the rich
// hover tooltip (solid panel, no blur) carries the help body and the
// specific parser error so the toolbar itself stays quiet.
const REGEX_EXAMPLES: ReadonlyArray<{ pattern: string; meaning: string }> = [
  { pattern: 'error|timeout',    meaning: 'matches "error" or "timeout"' },
  { pattern: '5\\d{2}',          meaning: 'any HTTP 5xx status (500–599)' },
  { pattern: 'GET /api/v1',      meaning: 'literal substring' },
  { pattern: 'WARN.+connection', meaning: '"WARN" followed by "connection"' },
  { pattern: '^\\[ERROR\\]',     meaning: 'lines starting with [ERROR]' },
]

function RegexHelpBody({ error }: { error?: string }) {
  return (
    <div className="space-y-2">
      <div className="text-kb-text-primary font-semibold text-[12px]">
        Highlight matching log lines
      </div>
      <div className="text-[11px] text-kb-text-secondary leading-snug">
        Case-insensitive regular expression. Matches stay highlighted while you scroll.
      </div>
      {error && (
        <div className="text-[11px] text-status-error font-mono pt-2 border-t border-kb-border-active">
          {error}
        </div>
      )}
      <div className="pt-2 border-t border-kb-border-active space-y-1.5">
        <div className="text-[10px] uppercase tracking-wider text-kb-text-secondary font-semibold">Examples</div>
        {REGEX_EXAMPLES.map(ex => (
          <div key={ex.pattern} className="flex items-baseline gap-2 text-[11px]">
            <code className="font-mono text-kb-accent shrink-0">{ex.pattern}</code>
            <span className="text-kb-text-primary">— {ex.meaning}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

function RegexFilterInput({
  filters,
  setFilters,
}: {
  filters: LogFiltersState
  setFilters: (s: LogFiltersState) => void
}) {
  const check = validateRegex(filters.grep)
  return (
    <HoverTooltip
      body={<RegexHelpBody error={check.ok ? undefined : `Not a valid pattern: ${check.error}`} />}
      minWidth={300}
      maxWidth={360}
      solid
    >
      <div className="relative">
        <Search className="absolute left-2 top-1/2 -translate-y-1/2 w-3 h-3 text-kb-text-tertiary pointer-events-none" />
        <input
          type="text"
          placeholder="Highlight matches…"
          value={filters.grep}
          onChange={(e) => setFilters({ ...filters, grep: e.target.value })}
          className={`w-[180px] pl-7 pr-2 py-1.5 text-xs font-mono bg-kb-card border rounded-lg text-kb-text-primary placeholder:text-kb-text-tertiary focus:outline-none focus:border-kb-border-active ${
            check.ok ? 'border-kb-border' : 'border-status-error'
          }`}
        />
      </div>
    </HoverTooltip>
  )
}

// highlightYAMLLine + the read-only YamlViewer now live in
// components/shared/YamlViewer.tsx (imported above) so the Helm manifest tab
// renders identically. highlightDescribeLine (below) stays local — it's a
// different syntax (kubectl describe output, not YAML).

function highlightDescribeLine(line: string): React.ReactNode {
  const trimmed = line.trimStart()
  const indent = line.slice(0, line.length - trimmed.length)

  // Empty lines
  if (trimmed.length === 0) return <span>{line}</span>

  // Event lines (table rows with Normal/Warning)
  if (/^\s*(Normal|Warning)\s/.test(line)) {
    const isWarning = line.includes('Warning')
    return <span className={isWarning ? 'text-status-warn' : 'text-status-ok'}>{line}</span>
  }

  // Key-only lines (end with ":" and optional whitespace, no value)
  // e.g., "Containers:", "  application-controller:", "  Args:", "  Environment:"
  const keyOnlyMatch = line.match(/^(\s*)([\w][\w\s/.-]*?)(:\s*)$/)
  if (keyOnlyMatch) {
    const [, ind, key, colon] = keyOnlyMatch
    const isBold = ind.length <= 2
    return (
      <>
        <span>{ind}</span>
        <span className={`yaml-key ${isBold ? 'font-semibold' : ''}`}>{key}</span>
        <span>{colon}</span>
      </>
    )
  }

  // Key: value — kubectl describe uses aligned columns.
  // Top-level fields (0-2 indent): match "Key: value" with 1+ space after colon
  // Deeper fields (3+ indent): require 2+ spaces after colon to avoid matching
  // annotation continuations like "meta.helm.sh/release-name: value"
  const minSpaces = indent.length <= 2 ? 1 : 2
  const kvRegex = new RegExp(`^(\\s*)(\\w[\\w\\s/.-]*?)(:\\s{${minSpaces},})(.*)$`)
  const kvMatch = line.match(kvRegex)
  if (kvMatch) {
    const [, ind, key, colon, value] = kvMatch
    const isBold = ind.length <= 2
    return (
      <>
        <span>{ind}</span>
        <span className={`yaml-key ${isBold ? 'font-semibold' : ''}`}>{key}</span>
        <span>{colon}</span>
        {value && <span className="yaml-string">{value}</span>}
      </>
    )
  }

  // Continuation/value lines (indented, not matching key: pattern)
  if (indent.length >= 2) {
    return <span className="yaml-string">{line}</span>
  }

  return <span>{line}</span>
}

function DeleteModal({ type, namespace, name, onClose, onDeleted }: {
  type: string; namespace: string; name: string; onClose: () => void; onDeleted: () => void
}) {
  const [confirmText, setConfirmText] = useState('')
  const [forceDelete, setForceDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<MutationErrorVariant | null>(null)

  const resourceLabel = resourceLabels[type] ? resourceLabels[type].replace(/s$/, '') : type
  const canDelete = confirmText === name

  useEffect(() => {
    function handleEsc(e: KeyboardEvent) { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', handleEsc)
    return () => document.removeEventListener('keydown', handleEsc)
  }, [onClose])

  async function handleDelete() {
    setDeleting(true)
    setError(null)
    try {
      await api.deleteResource(type, namespace, name, { force: forceDelete })
      onDeleted()
    } catch (err) {
      setError(classifyMutationError(err))
      setDeleting(false)
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-[99999] flex items-center justify-center" onClick={onClose}>
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" />
      <div
        className="relative w-[90vw] max-w-md bg-kb-card border border-kb-border rounded-xl shadow-2xl flex flex-col overflow-hidden"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 flex items-start justify-between">
          <div className="flex items-start gap-3">
            <div className="w-8 h-8 rounded-lg bg-status-error-dim flex items-center justify-center shrink-0 mt-0.5">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-status-error">
                <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
              </svg>
            </div>
            <div>
              <h4 className="text-sm font-semibold text-kb-text-primary">Delete {resourceLabel}</h4>
              <p className="text-[11px] text-kb-text-tertiary">This action cannot be undone.</p>
            </div>
          </div>
          <button onClick={onClose} className="p-1 rounded hover:bg-kb-elevated text-kb-text-tertiary hover:text-kb-text-primary transition-colors">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
          </button>
        </div>

        {/* Resource info */}
        <div className="mx-5 px-3 py-2.5 rounded-lg bg-status-error-dim/30 border border-status-error/10">
          <div className="text-[11px] font-semibold text-status-error mb-1">You are about to delete:</div>
          <div className="text-[11px] font-mono text-kb-text-secondary space-y-0.5">
            <div>Name: <span className="text-kb-text-primary">{name}</span></div>
            <div>Type: <span className="text-kb-text-primary">{type}</span></div>
            {namespace && namespace !== '_' && <div>Namespace: <span className="text-kb-text-primary">{namespace}</span></div>}
          </div>
        </div>

        {/* Confirmation input */}
        <div className="px-5 pt-4">
          <label className="text-[11px] text-kb-text-secondary block mb-1.5">
            Type <span className="font-mono font-semibold text-kb-text-primary">{name}</span> to confirm:
          </label>
          <input
            type="text"
            value={confirmText}
            onChange={e => setConfirmText(e.target.value)}
            placeholder={name}
            autoFocus
            className="w-full px-3 py-2 text-xs font-mono bg-kb-bg border border-kb-border rounded-lg text-kb-text-primary outline-none focus:border-status-error/50 transition-colors"
          />
        </div>

        {/* Options */}
        <div className="px-5 pt-3 space-y-2">
          <label className="flex items-start gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={forceDelete}
              onChange={e => setForceDelete(e.target.checked)}
              className="mt-0.5 rounded"
            />
            <div>
              <div className="text-[11px] text-kb-text-secondary">Force delete (grace period = 0)</div>
              <div className="text-[10px] text-kb-text-tertiary">If finalizers exist and resource is not deleted after 3 seconds, finalizers will be removed automatically</div>
            </div>
          </label>
        </div>

        {/* Error — classified so reader-mode 403s render a friendly
            tier hint with a link to Configure instead of raw apiserver
            text. */}
        {error && (
          <div className="mx-5 mt-3 px-3 py-2.5 rounded-lg bg-status-error-dim border border-status-error/20 text-xs text-kb-text-primary">
            {error.title && <div className="font-semibold text-status-error mb-1">{error.title}</div>}
            <div className="text-kb-text-secondary leading-relaxed">{error.body}</div>
            {error.cta && (
              <Link
                to={error.cta.to}
                onClick={onClose}
                className="inline-flex items-center gap-1.5 mt-2 px-2.5 py-1 rounded bg-kb-accent text-kb-on-accent text-[11px] font-medium hover:bg-kb-accent-hover transition-colors"
              >
                {error.cta.label}
              </Link>
            )}
            {error.detail && (
              <details className="mt-1.5">
                <summary className="text-[10px] font-mono text-kb-text-tertiary cursor-pointer">Server error</summary>
                <pre className="mt-1 text-[10px] font-mono text-kb-text-tertiary whitespace-pre-wrap break-all">{error.detail}</pre>
              </details>
            )}
          </div>
        )}

        {/* Actions */}
        <div className="px-5 py-4 flex gap-2 justify-end">
          <button
            onClick={onClose}
            className="px-4 py-2 text-xs bg-kb-card border border-kb-border rounded-lg text-kb-text-secondary hover:bg-kb-card-hover transition-colors"
          >
            Cancel
          </button>
          <button
            onClick={handleDelete}
            disabled={!canDelete || deleting}
            className="px-4 py-2 text-xs font-medium bg-status-error text-white rounded-lg hover:bg-status-error/90 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {deleting ? 'Deleting...' : 'Delete'}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}

// EvictPodModal — graceful pod removal via policy/v1 Eviction API.
// Distinct from DeleteModal: this respects PodDisruptionBudgets, so
// the apiserver may return 429 when the disruption budget would be
// violated. The backend tags that case with `pdbBlocked: true` in the
// 429 payload; we render dedicated copy for it instead of a generic
// rate-limit error. No name-confirmation typing because the PDB
// guardrail already prevents the dangerous case (over-evicting from a
// protected workload).
function EvictPodModal({ namespace, name, onClose, onEvicted }: {
  namespace: string; name: string; onClose: () => void; onEvicted: () => void
}) {
  const [evicting, setEvicting] = useState(false)
  const [error, setError] = useState<MutationErrorVariant | null>(null)
  const [pdbBlocked, setPdbBlocked] = useState(false)

  useEffect(() => {
    function handleEsc(e: KeyboardEvent) { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', handleEsc)
    return () => document.removeEventListener('keydown', handleEsc)
  }, [onClose])

  async function handleEvict() {
    setEvicting(true)
    setError(null)
    setPdbBlocked(false)
    try {
      await api.evictPod(namespace, name)
      onEvicted()
    } catch (err) {
      // PDB-protected — switch to the specific blocked-state copy.
      // The backend attaches `pdbBlocked: true` to the 429 payload so
      // we don't have to parse the apiserver message; structured flag
      // wins over string-match.
      if (err instanceof ApiError && err.status === 429 && err.payload?.pdbBlocked === true) {
        setPdbBlocked(true)
        setEvicting(false)
        return
      }
      setError(classifyMutationError(err))
      setEvicting(false)
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-[99999] flex items-center justify-center" onClick={onClose}>
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" />
      <div
        className="relative w-[90vw] max-w-md bg-kb-card border border-kb-border rounded-xl shadow-2xl flex flex-col overflow-hidden"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 flex items-start justify-between">
          <div className="flex items-start gap-3">
            <div className="w-8 h-8 rounded-lg bg-status-warn-dim flex items-center justify-center shrink-0 mt-0.5">
              <LogOut className="w-4 h-4 text-status-warn" />
            </div>
            <div>
              <h4 className="text-sm font-semibold text-kb-text-primary">Evict pod</h4>
              <p className="text-[11px] text-kb-text-tertiary">Graceful removal — respects PodDisruptionBudgets.</p>
            </div>
          </div>
          <button onClick={onClose} className="p-1 rounded hover:bg-kb-elevated text-kb-text-tertiary hover:text-kb-text-primary transition-colors">
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Pod info */}
        <div className="mx-5 px-3 py-2.5 rounded-lg bg-status-warn-dim/30 border border-status-warn/10">
          <div className="text-[11px] font-semibold text-status-warn mb-1">You are about to evict:</div>
          <div className="text-[11px] font-mono text-kb-text-secondary space-y-0.5">
            <div>Name: <span className="text-kb-text-primary">{name}</span></div>
            <div>Namespace: <span className="text-kb-text-primary">{namespace}</span></div>
          </div>
        </div>

        {/* Explanation */}
        <div className="px-5 pt-4 text-[11px] text-kb-text-secondary leading-relaxed">
          Eviction uses the <code className="font-mono text-kb-text-primary">policy/v1.Eviction</code> API.
          If a PodDisruptionBudget would be violated by removing this pod, the request will be
          blocked and you'll see a "PDB blocked" message — try again later or evict a different pod.
        </div>

        {/* PDB blocked state — distinct from generic error */}
        {pdbBlocked && (
          <div className="mx-5 mt-3 px-3 py-2.5 rounded-lg bg-status-warn-dim border border-status-warn/30">
            <div className="text-[11px] font-semibold text-status-warn mb-1">Blocked by PodDisruptionBudget</div>
            <div className="text-[11px] text-kb-text-secondary leading-relaxed">
              A PodDisruptionBudget protecting this workload would be violated by removing this pod.
              Wait for the disruption window to open, or evict a different pod from the same workload.
            </div>
          </div>
        )}

        {/* Generic error — only when not the PDB case */}
        {error && !pdbBlocked && (
          <div className="mx-5 mt-3 px-3 py-2.5 rounded-lg bg-status-error-dim border border-status-error/20 text-xs">
            {error.title && <div className="font-semibold text-status-error mb-1">{error.title}</div>}
            <div className="text-kb-text-secondary leading-relaxed">{error.body}</div>
            {error.cta && (
              <Link
                to={error.cta.to}
                onClick={onClose}
                className="inline-flex items-center gap-1.5 mt-2 px-2.5 py-1 rounded bg-kb-accent text-kb-on-accent text-[11px] font-medium hover:bg-kb-accent-hover transition-colors"
              >
                {error.cta.label}
              </Link>
            )}
            {error.detail && (
              <details className="mt-1.5">
                <summary className="text-[10px] font-mono text-kb-text-tertiary cursor-pointer">Server error</summary>
                <pre className="mt-1 text-[10px] font-mono text-kb-text-tertiary whitespace-pre-wrap break-all">{error.detail}</pre>
              </details>
            )}
          </div>
        )}

        {/* Actions */}
        <div className="px-5 py-4 flex gap-2 justify-end">
          <button
            onClick={onClose}
            className="px-4 py-2 text-xs bg-kb-card border border-kb-border rounded-lg text-kb-text-secondary hover:bg-kb-card-hover transition-colors"
          >
            {pdbBlocked ? 'Close' : 'Cancel'}
          </button>
          {!pdbBlocked && (
            <button
              onClick={handleEvict}
              disabled={evicting}
              className="px-4 py-2 text-xs font-medium bg-status-warn text-status-warn-ink rounded-lg hover:bg-status-warn/90 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {evicting ? 'Evicting...' : 'Evict'}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  )
}

function DescribeModal({ type, namespace, name, onClose }: { type: string; namespace: string; name: string; onClose: () => void }) {
  const { data: output, isLoading, error } = useResourceDescribe(type, namespace, name, true)

  useEffect(() => {
    function handleEsc(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', handleEsc)
    return () => document.removeEventListener('keydown', handleEsc)
  }, [onClose])

  return createPortal(
    <div className="fixed inset-0 z-[99999] flex items-center justify-center" onClick={onClose}>
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" />
      <div
        className="relative w-[90vw] max-w-5xl max-h-[85vh] bg-kb-card border border-kb-border rounded-xl shadow-2xl flex flex-col overflow-hidden"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-3 border-b border-kb-border flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3">
            <span className="text-[10px] font-mono uppercase tracking-[0.08em] text-kb-text-tertiary bg-kb-elevated px-2 py-0.5 rounded">kubectl describe</span>
            <span className="text-sm text-kb-text-primary font-medium">{name}</span>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded hover:bg-kb-elevated text-kb-text-tertiary hover:text-kb-text-primary transition-colors"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-auto p-4" style={{ backgroundColor: '#0d1117', color: '#c9d1d9' }}>
          {isLoading && (
            <div className="py-12 text-center text-sm text-kb-text-tertiary">Loading describe output...</div>
          )}
          {error && (
            <div className="py-12 text-center text-sm text-status-error">{(error as Error).message}</div>
          )}
          {output && (
            <pre className="text-[11px] font-mono leading-5">
              {output.split('\n').map((line, i) => (
                <div key={i} className="flex">
                  <span className="w-10 text-right pr-3 select-none shrink-0" style={{ color: '#484f58' }}>{i + 1}</span>
                  <span className="flex-1">{highlightDescribeLine(line)}</span>
                </div>
              ))}
            </pre>
          )}
        </div>
      </div>
    </div>,
    document.body
  )
}

function YAMLEditor({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const editorRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)

  useEffect(() => {
    if (!editorRef.current) return

    const view = new EditorView({
      doc: value,
      extensions: [
        yaml(),
        oneDark,
        EditorView.updateListener.of(update => {
          if (update.docChanged) {
            onChange(update.state.doc.toString())
          }
        }),
        EditorView.theme({
          // Match the read-only viewer sizing — fills the tab's vertical
          // space minus page chrome AND the Section wrapper's own overhead
          // (p-5 padding + title + mb-4 = ~80px). 320px floor for short
          // viewports.
          '&': { fontSize: '11px', height: 'calc(100vh / var(--kzv, 1) - 360px)', minHeight: '320px' },
          '.cm-scroller': { overflow: 'auto', fontFamily: "'JetBrains Mono', 'Fira Code', Menlo, monospace" },
          '.cm-content': { padding: '12px 0' },
          '.cm-gutters': { backgroundColor: '#0d1117', border: 'none' },
          '&.cm-editor': { backgroundColor: '#0d1117', borderRadius: '8px' },
        }),
        lineNumbers(),
      ],
      parent: editorRef.current,
    })

    viewRef.current = view

    return () => {
      view.destroy()
      viewRef.current = null
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return <div ref={editorRef} className="rounded-lg overflow-hidden border border-kb-border" />
}

function YAMLTab({
  type,
  namespace,
  name,
  canEdit,
  title = 'YAML Configuration',
}: {
  type: string
  namespace: string
  name: string
  canEdit: boolean
  title?: string
}) {
  const { data: yaml, isLoading, error, refetch } = useResourceYAML(type, namespace, name)
  const [editing, setEditing] = useState(false)
  // A mirrored EndpointSlice is edited through the Endpoints it copies: the
  // tab opens that object in its place (debt-20).
  const [sourceOpen, setSourceOpen] = useState(false)
  const [editValue, setEditValue] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  // The keys the server refused because their value decodes to binary; the
  // error then offers to apply them as binary. Cleared on any change to the
  // text, so the confirmation never covers an edit it did not see.
  const [binaryKeys, setBinaryKeys] = useState<string[] | null>(null)
  const [copied, setCopied] = useState(false)

  if (isLoading) return <LoadingSpinner />
  if (error) return <ErrorState message={error.message} />

  // A slice a controller rewrites: an edit would be undone within seconds, so
  // the tab says where the edit goes and does not offer one here.
  const managed = type === 'endpoints' ? managedSliceOf(yaml ?? '') : null
  if (managed?.source === 'endpoints' && managed.service && sourceOpen) {
    return (
      <div className="space-y-2">
        <button
          onClick={() => {
            setSourceOpen(false)
            refetch()
          }}
          className="text-[11px] font-mono text-kb-text-secondary hover:text-kb-accent transition-colors"
        >
          ← Back to the EndpointSlice {name}
        </button>
        <YAMLTab
          type="coreendpoints"
          namespace={namespace}
          name={managed.service}
          canEdit={canEdit}
          title={`Endpoints ${managed.service} · the source this slice mirrors`}
        />
      </div>
    )
  }

  const lines = (yaml ?? '').split('\n')
  // On apply the server puts back every value that still reads REDACTED
  // (cluster/yaml_roundtrip.go); the hint says how to change one instead.
  const hiddenHint = !(yaml ?? '').includes(': REDACTED')
    ? null
    : type === 'secrets'
      ? 'Hidden values are kept when you apply. To change one, keep data as it is and add a stringData section with the new value in plain text. Values under data must be base64.'
      : type === 'configmaps'
        ? 'Hidden values are kept when you apply. To change one, replace REDACTED with the new value.'
        : null

  function startEdit() {
    setEditValue(yaml ?? '')
    setSaveError(null)
    setBinaryKeys(null)
    setEditing(true)
  }

  function cancelEdit() {
    setEditing(false)
    setSaveError(null)
    setBinaryKeys(null)
  }

  async function saveEdit(keepBinary = false) {
    setSaving(true)
    setSaveError(null)
    setBinaryKeys(null)
    try {
      await api.applyResourceYAML(type, namespace, name, editValue, { keepBinary })
      setEditing(false)
      refetch()
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Failed to apply YAML')
      setBinaryKeys(binaryValuesOf(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Section title={title} className="relative">
      <div className="absolute top-4 right-5 flex gap-2">
        {editing ? (
          <>
            <button
              onClick={cancelEdit}
              className="px-3 py-1.5 text-[10px] font-mono bg-kb-elevated text-kb-text-secondary rounded hover:bg-kb-card-hover transition-colors"
            >
              Cancel
            </button>
            <button
              onClick={() => saveEdit()}
              disabled={saving || !canEdit}
              title={!canEdit ? 'Editor role required' : undefined}
              className="px-3 py-1.5 text-[10px] font-mono bg-status-info text-white rounded hover:bg-status-info/90 transition-colors disabled:opacity-50 flex items-center gap-1"
            >
              {saving ? 'Applying...' : 'Apply'}
            </button>
          </>
        ) : (
          <>
            <button
              onClick={() => {
                navigator.clipboard.writeText(yaml ?? '')
                setCopied(true)
                setTimeout(() => setCopied(false), 2000)
              }}
              className="px-3 py-1.5 text-[10px] font-mono bg-kb-elevated text-kb-text-secondary rounded hover:bg-kb-card-hover transition-colors"
            >
              {copied ? 'Copied!' : 'Copy'}
            </button>
            <button
              onClick={() => {
                const blob = new Blob([yaml ?? ''], { type: 'application/yaml' })
                const url = URL.createObjectURL(blob)
                const a = document.createElement('a')
                a.href = url
                a.download = `${name}.yaml`
                a.click()
                URL.revokeObjectURL(url)
              }}
              className="px-3 py-1.5 text-[10px] font-mono bg-kb-elevated text-kb-text-secondary rounded hover:bg-kb-card-hover transition-colors"
            >
              Download
            </button>
            <button
              onClick={startEdit}
              disabled={!canEdit || managed !== null}
              title={!canEdit ? 'Editor role required' : managed ? 'Kubernetes rewrites this EndpointSlice: see the note below' : undefined}
              className="px-3 py-1.5 text-[10px] font-mono bg-kb-elevated text-kb-text-secondary rounded hover:bg-kb-card-hover transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-kb-elevated"
            >
              Edit
            </button>
          </>
        )}
      </div>

      {managed && (
        <div className="mb-2 px-3 py-2 rounded bg-status-info-dim border border-status-info/20 text-xs text-status-info flex flex-wrap items-center gap-x-3 gap-y-1.5">
          {managed.source === 'endpoints' ? (
            <>
              <span>
                This EndpointSlice is a copy of the Endpoints {managed.service || 'of its Service'}: Kubernetes copies it
                back within seconds, so an edit here would be undone. Edit the Endpoints instead.
              </span>
              {managed.service && (
                <button
                  onClick={() => setSourceOpen(true)}
                  className="px-2.5 py-1 text-[10px] font-mono rounded bg-kb-elevated text-kb-text-secondary hover:text-kb-accent transition-colors"
                >
                  Open Endpoints {managed.service}
                </button>
              )}
            </>
          ) : (
            <>
              <span>
                Kubernetes rebuilds this EndpointSlice from the selector of Service {managed.service || '(unnamed)'} within
                seconds, so an edit here would be undone. Change the Service's selector or its Pods instead.
              </span>
              {managed.service && (
                <Link
                  to={`/services/${namespace}/${managed.service}`}
                  className="px-2.5 py-1 text-[10px] font-mono rounded bg-kb-elevated text-kb-text-secondary hover:text-kb-accent transition-colors"
                >
                  Open Service {managed.service}
                </Link>
              )}
            </>
          )}
        </div>
      )}

      {saveError && (
        <div className="mb-2 px-3 py-2 rounded bg-status-error-dim border border-status-error/20 text-xs text-status-error font-mono whitespace-pre-wrap break-words">
          {saveError}
          {binaryKeys && (
            <div className="mt-2">
              <button
                onClick={() => saveEdit(true)}
                disabled={saving}
                className="px-3 py-1.5 text-[10px] font-mono bg-kb-elevated text-kb-text-secondary rounded hover:bg-kb-card-hover transition-colors disabled:opacity-40"
              >
                Keep as binary
              </button>
            </div>
          )}
        </div>
      )}

      {editing && hiddenHint && (
        <div className="mb-2 px-3 py-2 rounded bg-status-info-dim border border-status-info/20 text-xs text-status-info">
          {hiddenHint}
        </div>
      )}

      {editing ? (
        <YAMLEditor
          value={editValue}
          onChange={(v) => {
            setEditValue(v)
            setBinaryKeys(null)
          }}
        />
      ) : (
        <YamlViewer text={lines.join('\n')} />
      )}
    </Section>
  )
}

// ─── Volumes Tab ─────────────────────────────────────────────────

function VolumesTab({ item }: { item: ResourceItem }) {
  const volumes = Array.isArray(item.volumes) ? item.volumes as Array<Record<string, unknown>> : []
  if (volumes.length === 0) return <div className="text-sm text-kb-text-tertiary text-center py-12">No volumes</div>

  const containers = Array.isArray(item.containers) ? item.containers as Array<Record<string, unknown>> : []

  return (
    <Section title="Volumes">
      <table className="w-full text-[11px]">
        <thead>
          <tr className="text-kb-text-tertiary text-left">
            <th className="pb-2 font-normal">Name</th>
            <th className="pb-2 font-normal">Type</th>
            <th className="pb-2 font-normal">Details</th>
            <th className="pb-2 font-normal">Volume Mounts</th>
          </tr>
        </thead>
        <tbody className="text-kb-text-secondary">
          {volumes.map((vol, i) => {
            const mounts: string[] = []
            containers.forEach(c => {
              const vm = Array.isArray(c.volumeMounts) ? c.volumeMounts as Array<Record<string, unknown>> : []
              vm.forEach(m => {
                if (m.name === vol.name) {
                  mounts.push(`${String(c.name)} \u2192 ${String(m.mountPath)}${m.readOnly ? ' (RO)' : ''}`)
                }
              })
            })
            return (
              <tr key={i} className="border-t border-kb-border">
                <td className="py-2 font-mono">{String(vol.name ?? '-')}</td>
                <td className="py-2">
                  <span className="px-1.5 py-0.5 rounded text-[9px] font-mono bg-kb-elevated">{String(vol.type ?? '-')}</span>
                </td>
                <td className="py-2 font-mono text-kb-text-tertiary">{String(vol.details ?? '-')}</td>
                <td className="py-2 font-mono">{mounts.length > 0 ? mounts.join(', ') : '-'}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </Section>
  )
}

// ─── Related Tab ─────────────────────────────────────────────────

function RelatedTab({ type, item }: { type: string; item: ResourceItem }) {
  const { data: topology, isLoading } = useTopology()
  const ownerRefs = Array.isArray(item.ownerReferences) ? item.ownerReferences as Array<Record<string, string>> : []

  // Build the topology node ID for this resource
  const kind = routeToKind[type] ?? type
  const ns = item.namespace || ''
  const nodeId = ns ? `${kind}/${ns}/${item.name}` : `${kind}/${item.name}`

  // Find related resources from topology edges
  const related: Array<{ kind: string; name: string; namespace: string; relation: string }> = []

  // Add owner references (parents)
  ownerRefs.forEach(ref => {
    related.push({ kind: ref.kind, name: ref.name, namespace: item.namespace || '', relation: 'Owner' })
  })

  // Find children and connections from topology
  if (topology) {
    const { edges, nodes } = topology
    const nodeMap = new Map(nodes.map(n => [n.id, n]))

    edges.forEach(edge => {
      if (edge.source === nodeId && !ownerRefs.some(r => `${r.kind}/${ns}/${r.name}` === edge.target)) {
        const target = nodeMap.get(edge.target)
        if (target) {
          related.push({ kind: target.kind, name: target.name, namespace: target.namespace, relation: edge.type || 'related' })
        }
      }
      if (edge.target === nodeId && !ownerRefs.some(r => `${r.kind}/${ns}/${r.name}` === edge.source)) {
        const source = nodeMap.get(edge.source)
        if (source) {
          related.push({ kind: source.kind, name: source.name, namespace: source.namespace, relation: edge.type || 'related' })
        }
      }
    })
  }

  if (isLoading) return <LoadingSpinner />

  if (related.length === 0) {
    return <div className="text-sm text-kb-text-tertiary text-center py-12">No related resources found</div>
  }

  return (
    <Section title="Related">
      <table className="w-full text-[11px]">
        <thead>
          <tr className="text-kb-text-tertiary text-left">
            <th className="pb-2 font-normal">Kind</th>
            <th className="pb-2 font-normal">Name</th>
            <th className="pb-2 font-normal">Relation</th>
          </tr>
        </thead>
        <tbody>
          {related.map((ref, i) => {
            const route = kindToRoute[ref.kind]
            return (
              <tr key={`${ref.kind}-${ref.name}-${i}`} className="border-t border-kb-border">
                <td className="py-2">
                  <span className="px-2 py-0.5 rounded text-[9px] font-medium bg-status-info text-white">{ref.kind}</span>
                </td>
                <td className="py-2">
                  {route ? (
                    <ResourceLink name={ref.name} namespace={ref.namespace} resourceType={route} />
                  ) : (
                    <span className="font-mono text-kb-text-secondary">{ref.name}</span>
                  )}
                </td>
                <td className="py-2 text-kb-text-tertiary capitalize">{ref.relation}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </Section>
  )
}

// ─── Events Tab ──────────────────────────────────────────────────

function EventsTab({ type, namespace, name }: { type: string; namespace: string; name: string }) {
  const kind = routeToKind[type] ?? ''
  const { data, isLoading, error } = useResourceEvents(kind, namespace, name)

  if (isLoading) return <LoadingSpinner />
  if (error) return <ErrorState message={error.message} />

  const events = data?.items ?? []

  return (
    <Section title="Events">
      {events.length === 0 ? (
        <div className="text-sm text-kb-text-tertiary text-center py-8">No events found</div>
      ) : (
        <table className="w-full text-[11px]">
          <thead>
            <tr className="text-kb-text-tertiary text-left">
              <th className="pb-2 font-normal">Type</th>
              <th className="pb-2 font-normal">Reason</th>
              <th className="pb-2 font-normal">Message</th>
              <th className="pb-2 font-normal">Source</th>
              <th className="pb-2 font-normal">Last Seen</th>
            </tr>
          </thead>
          <tbody className="text-kb-text-secondary">
            {events.map((evt, i) => (
              <tr key={i} className="border-t border-kb-border">
                <td className="py-2">
                  <StatusBadge status={String(evt.type) === 'Warning' ? 'Warning' : 'Running'} label={String(evt.type ?? 'Normal')} />
                </td>
                <td className="py-2 font-mono">{String(evt.reason ?? '-')}</td>
                <td className="py-2 max-w-md truncate">{String(evt.message ?? '-')}</td>
                <td className="py-2 font-mono text-kb-text-tertiary">{String(evt.source ?? '-')}</td>
                <td className="py-2 font-mono text-kb-text-tertiary shrink-0">
                  {evt.lastSeen ? formatAge(String(evt.lastSeen)) : '-'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Section>
  )
}

// ─── Logs Tab (Pod) ──────────────────────────────────────────────

function LogsTab({ namespace, name, item }: { namespace: string; name: string; item: ResourceItem }) {
  const containers = Array.isArray(item.containers) ? item.containers as Array<Record<string, unknown>> : []
  const containerNames = containers.map(c => String(c.name ?? ''))
  const hasRestarts = containers.some(c => {
    const state = (c.state ?? {}) as Record<string, unknown>
    return Number(state.restartCount ?? 0) > 0
  })
  const [selectedContainer, setSelectedContainer] = useState(containerNames[0] ?? '')
  const [tailLines, setTailLines] = useState(100)
  const [liveTail, setLiveTail] = useState(false) // auto-refresh opt-in (finding #13)
  const [filters, setFilters] = useState<LogFiltersState>(emptyLogFilters())

  const sinceTimeRFC = localDateTimeToRFC3339(filters.sinceTime)
  const endTimeRFC = localDateTimeToRFC3339(filters.endTime)
  const rangeActive = !!(sinceTimeRFC || endTimeRFC)
  // Hold the query (keeping last data on screen) while the user types an
  // inverted window — refetches automatically once the range becomes valid.
  const rangeOk = dateRangeValid(filters)
  // When a time window is active, drop the tail bound entirely so the
  // server returns the full window (capped only by the 10 MiB hardcap).
  // Otherwise the kubelet slices to the last N lines BEFORE applying the
  // window, and the intersection is often empty for older windows.
  const effectiveTailLines = rangeActive ? 0 : tailLines

  const { data: logs, isLoading, error, refetch } = usePodLogs(
    namespace,
    name,
    selectedContainer,
    effectiveTailLines,
    {
      sinceTime: sinceTimeRFC,
      endTime: endTimeRFC,
      previous: filters.previous || undefined,
      timestamps: rangeActive || undefined,
      enabled: rangeOk,
      live: liveTail,
    },
  )
  const historical = rangeActive || filters.previous

  const activeFilterCount =
    (sinceTimeRFC ? 1 : 0) +
    (endTimeRFC ? 1 : 0) +
    (filters.previous ? 1 : 0) +
    (filters.grep ? 1 : 0)

  return (
    <div className="space-y-3">
      {/* Controls */}
      <div className="flex items-center gap-3 flex-wrap">
        {containerNames.length > 1 && (
          <select
            value={selectedContainer}
            onChange={(e) => setSelectedContainer(e.target.value)}
            className="px-2 py-1.5 text-xs bg-kb-card border border-kb-border rounded-lg text-kb-text-primary"
          >
            {containerNames.map(cn => (
              <option key={cn} value={cn}>{cn}</option>
            ))}
          </select>
        )}
        {containerNames.length === 1 && (
          <span className="text-xs font-mono text-kb-text-secondary">{containerNames[0]}</span>
        )}
        <select
          value={tailLines}
          onChange={(e) => setTailLines(Number(e.target.value))}
          disabled={rangeActive}
          title={rangeActive ? 'The time window controls how many lines are shown.' : undefined}
          className="px-2 py-1.5 text-xs bg-kb-card border border-kb-border rounded-lg text-kb-text-primary disabled:opacity-50"
        >
          <option value={100}>Last 100 lines</option>
          <option value={500}>Last 500 lines</option>
          <option value={1000}>Last 1000 lines</option>
          <option value={5000}>Last 5000 lines</option>
        </select>
        <button
          onClick={() => setFilters({ ...filters, open: !filters.open })}
          className={`px-3 py-1.5 text-xs border rounded-lg transition-colors flex items-center gap-1.5 ${
            filters.open || activeFilterCount > 0
              ? 'bg-kb-accent/10 border-kb-accent/40 text-kb-accent'
              : 'bg-kb-card border-kb-border text-kb-text-secondary hover:bg-kb-card-hover'
          }`}
        >
          Filters{activeFilterCount > 0 ? ` · ${activeFilterCount}` : ''}
        </button>
        {filters.open && (
          <>
            <TimeWindowChip filters={filters} setFilters={setFilters} />
            <PreviousToggle filters={filters} setFilters={setFilters} hasRestarts={hasRestarts} />
            <RegexFilterInput filters={filters} setFilters={setFilters} />
          </>
        )}
        {activeFilterCount > 0 && (
          <button
            onClick={() => setFilters({ ...emptyLogFilters(), open: filters.open })}
            title="Clear all filters"
            className="p-1.5 text-kb-text-tertiary hover:text-kb-text-primary transition-colors"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
        <button
          onClick={() => refetch()}
          className="px-3 py-1.5 text-xs bg-kb-card border border-kb-border rounded-lg hover:bg-kb-card-hover transition-colors text-kb-text-secondary"
        >
          Refresh
        </button>
        <div className="flex items-center gap-1.5 ml-auto">
          {historical ? (
            <span className="text-[10px] text-kb-text-tertiary">Static — historical window</span>
          ) : (
            <button
              type="button"
              onClick={() => setLiveTail((v) => !v)}
              title={
                liveTail
                  ? 'Live tail on — auto-refreshing every 10s. Click to pause.'
                  : 'Start a live tail (auto-refresh every 10s). Off by default so reading a log is not interrupted.'
              }
              className={`flex items-center gap-1.5 px-2 py-1 rounded-lg border text-[10px] transition-colors ${
                liveTail
                  ? 'border-status-ok/30 bg-status-ok-dim text-status-ok'
                  : 'border-kb-border text-kb-text-tertiary hover:text-kb-text-secondary hover:bg-kb-card-hover'
              }`}
            >
              {liveTail && (
                <span className="relative flex h-2 w-2">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-status-ok opacity-75" />
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-status-ok" />
                </span>
              )}
              {liveTail ? 'Live 10s' : 'Live'}
            </button>
          )}
        </div>
      </div>

      {/* Log output */}
      <div className="bg-[#0d1117] rounded-[10px] border border-kb-border overflow-hidden">
        {isLoading && !logs && (
          <div className="p-8 text-center text-sm text-kb-text-tertiary">Loading logs...</div>
        )}
        {error && (
          <div className="p-8 text-center text-sm text-status-error">{(error as Error).message}</div>
        )}
        <LogOutput logs={logs} grep={filters.grep} />
      </div>
    </div>
  )
}

// ─── Monitor Tab ─────────────────────────────────────────────────

// One range for every chart of a Monitor tab, chosen once at the top of it:
// CPU, memory and network read over the same stretch, so a spike lines up
// across them (each chart used to carry its own row of range buttons).
const MonitorRange = createContext(15)

function MonitorChart(props: ComponentProps<typeof MetricChart>) {
  return <MetricChart {...props} controlledRangeMinutes={useContext(MonitorRange)} />
}

function MonitorTab({ type, item }: { type: string; item: ResourceItem }) {
  // Trend charts read from VictoriaMetrics, which is fed by the
  // KubeBolt Agent (and, in the future, by other metrics-providing
  // integrations). When no such integration is installed in this
  // cluster, all per-type charts would render empty — so we fall
  // back to the snapshot donuts (Metrics Server) for every type
  // and surface an inline CTA pointing operators at the install
  // path. Same component shape as the existing Services/Jobs
  // fallback, just with a more actionable banner.
  const { data: agent, isLoading } = useQuery({
    queryKey: ['integration', 'agent'],
    queryFn: () => api.getIntegration('agent'),
    refetchInterval: 10_000,
    staleTime: 5_000,
  })

  const [rangeMinutes, setRangeMinutes] = useMonitorRange()

  if (isLoading) return <LoadingSpinner />

  const trendSourceInstalled =
    agent && (agent.status === 'installed' || agent.status === 'degraded')

  if (!trendSourceInstalled) {
    return <MonitorDonuts item={item} agentInstalled={false} />
  }

  const charts = (() => {
    switch (type) {
      case 'pods':
        return <PodMonitorCharts item={item} />
      case 'deployments':
        return <DeploymentMonitorCharts item={item} />
      case 'statefulsets':
        return <StatefulSetMonitorCharts item={item} />
      case 'daemonsets':
        return <DaemonSetMonitorCharts item={item} />
      case 'nodes':
        return <NodeMonitorCharts item={item} />
      case 'pvcs':
        return <PVCMonitorCharts item={item} />
      default:
        return null
    }
  })()
  // Types without trend charts keep the snapshot donuts, and no range.
  if (!charts) return <MonitorDonuts item={item} agentInstalled />

  return (
    <MonitorRange.Provider value={rangeMinutes}>
      <div className="space-y-4">
        <div className="flex justify-end">
          <RangeSelector value={rangeMinutes} onChange={setRangeMinutes} />
        </div>
        {charts}
      </div>
    </MonitorRange.Provider>
  )
}

const MONITOR_BANNER_DISMISSED_KEY = 'kb-monitor-banner-dismissed'

// The agent sends a pod's network twice: its stats collector with pod_uid
// and the workload labels, its cAdvisor collector without them. The label
// sets never match, so VictoriaMetrics keeps both and a plain sum doubles
// every interface (finding #70). Take the enriched copy and fall back to
// cAdvisor's per interface, for the pods only cAdvisor saw (short-lived
// ones) and for agents that send only that copy. The key keeps the
// interface: a second interface is real traffic, never a duplicate.
function podNetworkRate(metric: string, selector: string): string {
  const series = `${metric}{${selector},job="",container="",interface=~"eth.*|en.*|cilium_.*"`
  return `sum by (interface) (rate(${series},pod_uid!=""}[1m]) or on (cluster_id, namespace, pod, interface) rate(${series},pod_uid=""}[1m]))`
}

function PodMonitorCharts({ item }: { item: ResourceItem }) {
  const ns = String(item.namespace)
  const name = String(item.name)
  // Both labels are emitted by the agent's stats collector on every sample.
  // Filtering by namespace+name (rather than UID) keeps the chart continuous
  // across pod recreations with the same name — useful for debugging.
  const selector = `namespace="${ns}",pod="${name}"`

  const sums = podResourceSums(item)

  const [bannerDismissed, setBannerDismissed] = useState(
    () => typeof window !== 'undefined' && window.localStorage.getItem(MONITOR_BANNER_DISMISSED_KEY) === 'true',
  )
  const dismissBanner = () => {
    try {
      window.localStorage.setItem(MONITOR_BANNER_DISMISSED_KEY, 'true')
    } catch {
      // Ignore storage errors (private mode, quota, etc.) — UI still dismisses.
    }
    setBannerDismissed(true)
  }

  const cpuRefs = buildCpuRefs(sums.cpuRequest, sums.cpuLimit)
  const memRefs = buildMemRefs(sums.memoryRequest, sums.memoryLimit)

  return (
    <div className="space-y-4">
      {!bannerDismissed && (
        <div className="bg-kb-elevated border border-kb-border rounded-lg px-4 py-2 text-[11px] text-kb-text-secondary flex items-center gap-3">
          <span className="flex-1">
            Historical time-series from KubeBolt Agent (sampled every 15s). If the charts are empty, confirm the agent DaemonSet is running.
          </span>
          <button
            onClick={dismissBanner}
            className="text-kb-text-tertiary hover:text-kb-text-primary transition-colors p-0.5 rounded hover:bg-kb-surface"
            title="Dismiss"
            aria-label="Dismiss banner"
          >
            <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <MonitorChart
          title="CPU by container"
          unit="cores"
          // sum by (container) collapses historical pod_uid instances
          // (e.g. pod restarts) into one line per container. If the pod
          // has never been recreated the query behaves identically.
          //
          // `job=""` selects the agent's own emission. When an external
          // Prometheus also scrapes the kubelet (kube-prom-stack), Prom's
          // series carry `job="kubelet"` and would otherwise double-count
          // the rate AND inject `container=""` pod-level cAdvisor rows
          // that render as a phantom "Series" legend entry. The agent's
          // emission carries `workload_kind` + `workload_name` labels
          // (PodsCache enrichment) that the chart's parent Workload
          // Monitor depends on, so the agent stays the primary source
          // and this filter excludes Prom's overlap entirely.
          //
          // On ranges whose step is over a minute every point is the step's
          // peak (peakPerStep), so a burst between two points still shows.
          queries={[{
            query: `sum by (container) (rate(container_cpu_usage_seconds_total{${selector},job="",container!=""}[1m]))`,
            peak: peakPerStep(`sum by (container) (rate(container_cpu_usage_seconds_total{${selector},job="",container!=""}[1m]))`),
          }]}
          referenceLines={cpuRefs}
          accents={METRIC_ACCENTS.cpu}
          chartType="area"
        />
        <MonitorChart
          title="Memory working set by container"
          unit="bytes"
          // Same job=""/container!="" filter pattern as CPU above —
          // agent-only, excludes Prom kubelet scrape's overlap. Peaks on
          // long ranges as well: a spike of a few minutes is what an OOM
          // kill looks like, and an hourly sample skipped it.
          queries={[{
            query: `sum by (container) (container_memory_working_set_bytes{${selector},job="",container!=""})`,
            peak: peakPerStep(`sum by (container) (${gaugeMax1m(`container_memory_working_set_bytes{${selector},job="",container!=""}`)})`),
          }]}
          referenceLines={memRefs}
          accents={METRIC_ACCENTS.memory}
          chartType="area"
        />
      </div>

      {item.hostNetwork === true ? (
        <NodeNetworkNote title="Network traffic" scope="pod" nodeNames={item.nodeName ? [String(item.nodeName)] : []} />
      ) : (
      <MonitorChart
        title="Network traffic (RX up / TX down)"
        unit="bytes/s"
        queries={[
          // container_network_* with container="" is the cAdvisor pod-level
          // row (the pause container owns the pod's network namespace).
          // Without the filter the per-container rows duplicate the counters
          // and inflate the rate.
          //
          // `interface=~"eth.*|en.*|cilium_.*"` drops the kernel default
          // pseudo-interfaces (gre0, sit0, ip6_vti0, etc.) that exist in
          // every Linux network namespace with all-zero counters. Without
          // this filter, Prom kubelet scrape's per-interface emission
          // renders 9+ flat lines at zero — the agent stamped fewer of
          // these because /stats/summary collapses by default, but Prom's
          // /metrics/cadvisor surfaces every interface the kernel reports.
          //
          // `job=""` keeps the agent-first convention from CPU/Memory
          // above: a customer Prometheus forwarding its own cAdvisor scrape
          // carries `job` and stays out. podNetworkRate picks one of the
          // agent's two copies of each interface (finding #70).
          { query: podNetworkRate('container_network_receive_bytes_total', selector), prefix: 'RX' },
          { query: podNetworkRate('container_network_transmit_bytes_total', selector), prefix: 'TX', negate: true },
        ]}
        accents={METRIC_ACCENTS.networkRxTx}
        chartType="area"
        height={200}
      />
      )}
    </div>
  )
}

// ─── Workload Monitor Charts ─────────────────────────────────────────────
// Shared by Deployment / StatefulSet / DaemonSet. Each wrapper below builds
// the right PromQL selector and passes the replica count so reference lines
// can be multiplied out to the workload-level budget.

interface WorkloadChartsProps {
  item: ResourceItem
  selector: string
  replicas: number
  kindLabel: string // "Deployment", "StatefulSet", etc. — used in chart titles
}

function WorkloadMonitorCharts({ item, selector, replicas, kindLabel }: WorkloadChartsProps) {
  const perPod = podResourceSums(item)
  const mul = (v: number | null) => (v != null ? v * replicas : null)

  const cpuRefs = buildCpuRefs(mul(perPod.cpuRequest), mul(perPod.cpuLimit))
  const memRefs = buildMemRefs(mul(perPod.memoryRequest), mul(perPod.memoryLimit))

  // Coverage-gap detection — count pods that have data in VM and compare
  // to declared replicas. The chart sums whatever VM has; the reference
  // lines multiply per-pod budget × declared replicas. If the agent isn't
  // on every node hosting a replica (Pending pod due to node pressure,
  // NoSchedule taint, namespace-scoped agent), the chart shows healthy
  // headroom while individual pods may be at limit. The banner makes
  // that gap visible.
  //
  // DaemonSet skipped: `replicas` for DS comes from specReplicas which
  // doesn't reflect the cluster's actual node count, so the comparison
  // wouldn't be meaningful. A future iteration could query the node
  // count separately for DS coverage.
  const coverageEnabled = kindLabel !== 'DaemonSet' && replicas > 1
  const { data: coverageResp } = useQuery({
    queryKey: ['workload-coverage', selector],
    queryFn: () =>
      api.queryMetrics({
        // Group by `pod` (canonical label since v1.0). Grouping by a
        // non-existent label collapses every matching series into one
        // bucket, returning count=1 regardless of how many replicas are
        // observed — false-positive coverage banner.
        query: `count(group(rate(container_cpu_usage_seconds_total{${selector}}[1m])) by (pod))`,
      }),
    enabled: coverageEnabled,
    staleTime: 30_000,
    refetchInterval: 60_000,
  })
  const observedPods = (() => {
    if (!coverageResp?.data?.result?.length) return null
    const v = Number(coverageResp.data.result[0].value[1])
    return Number.isFinite(v) ? v : null
  })()
  const coverageGap = coverageEnabled && observedPods != null && observedPods < replicas

  const [bannerDismissed, setBannerDismissed] = useState(
    () => typeof window !== 'undefined' && window.localStorage.getItem(MONITOR_BANNER_DISMISSED_KEY) === 'true',
  )
  const dismissBanner = () => {
    try { window.localStorage.setItem(MONITOR_BANNER_DISMISSED_KEY, 'true') } catch { /* ignore */ }
    setBannerDismissed(true)
  }

  const replicaWord = kindLabel === 'DaemonSet' ? 'node' : 'replica'
  const replicaLabel = `${replicas} ${replicaWord}${replicas !== 1 ? 's' : ''}`

  return (
    <div className="space-y-4">
      {!bannerDismissed && (
        <div className="bg-kb-elevated border border-kb-border rounded-lg px-4 py-2 text-[11px] text-kb-text-secondary flex items-center gap-3">
          <span className="flex-1">
            Historical time-series from KubeBolt Agent, aggregated across {replicaLabel}. Reference lines show the {kindLabel}-level request and limit budget (per-pod request × replicas).
          </span>
          <button
            onClick={dismissBanner}
            className="text-kb-text-tertiary hover:text-kb-text-primary transition-colors p-0.5 rounded hover:bg-kb-surface"
            title="Dismiss"
            aria-label="Dismiss banner"
          >
            <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
      )}

      {coverageGap && (
        <div className="bg-status-warn-dim border border-status-warn/30 rounded-lg px-4 py-2.5 text-[11px] text-kb-text-primary flex items-start gap-3">
          <svg className="w-4 h-4 text-status-warn shrink-0 mt-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
          <div className="flex-1">
            <div className="font-semibold text-status-warn mb-0.5">Partial coverage — KubeBolt Agent has data for {observedPods} of {replicas} {replicaWord}s</div>
            <div className="text-kb-text-secondary leading-relaxed">
              The chart sums what the agent observes; the reference lines multiply per-pod budget × declared {replicaWord}s. With {(replicas ?? 0) - (observedPods ?? 0)} {replicaWord}{(replicas ?? 0) - (observedPods ?? 0) === 1 ? '' : 's'} unobserved, an individual pod can be near limit while the workload-level sum looks healthy.
            </div>
            <div className="text-kb-text-tertiary mt-1">
              Common causes: agent pod Pending due to node resource pressure, taint without matching toleration, namespace-scoped agent, or agent not yet rolled to a new node. See the <code className="font-mono text-[10px] px-1 py-0.5 rounded bg-kb-card">priority</code> + <code className="font-mono text-[10px] px-1 py-0.5 rounded bg-kb-card">tolerations</code> values in the agent helm chart for full-coverage installs.
            </div>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <MonitorChart
          title={`CPU by container (sum across ${replicaLabel})`}
          unit="cores"
          // Peak per step on long ranges, as in the pod's Monitor tab. The
          // sum runs every minute, so it is the busiest minute of the
          // replicas together, not each replica's own peak added up.
          queries={[{
            query: `sum by (container) (rate(container_cpu_usage_seconds_total{${selector}}[1m]))`,
            peak: peakPerStep(`sum by (container) (rate(container_cpu_usage_seconds_total{${selector}}[1m]))`),
          }]}
          referenceLines={cpuRefs}
          accents={METRIC_ACCENTS.cpu}
          chartType="area"
        />
        <MonitorChart
          title={`Memory working set by container (sum across ${replicaLabel})`}
          unit="bytes"
          queries={[{
            query: `sum by (container) (container_memory_working_set_bytes{${selector}})`,
            peak: peakPerStep(`sum by (container) (${gaugeMax1m(`container_memory_working_set_bytes{${selector}}`)})`),
          }]}
          referenceLines={memRefs}
          accents={METRIC_ACCENTS.memory}
          chartType="area"
        />
      </div>

      {item.hostNetwork === true ? (
        <WorkloadNodeNetworkNote item={item} kindLabel={kindLabel} title={`Network traffic — total across ${replicaLabel}`} />
      ) : (
      <MonitorChart
        title={`Network traffic — total across ${replicaLabel} (RX up / TX down)`}
        unit="bytes/s"
        queries={[
          { query: `sum(rate(container_network_receive_bytes_total{${selector},container=""}[1m]))`, prefix: 'RX' },
          { query: `sum(rate(container_network_transmit_bytes_total{${selector},container=""}[1m]))`, prefix: 'TX', negate: true },
        ]}
        seriesLabel={(_labels, prefix) => prefix ?? 'total'}
        accents={METRIC_ACCENTS.networkRxTx}
        chartType="area"
        height={200}
      />
      )}
    </div>
  )
}

function DeploymentMonitorCharts({ item }: { item: ResourceItem }) {
  const ns = String(item.namespace)
  const name = String(item.name)
  const replicas = Math.max(1, Number(item.specReplicas ?? 1) || 1)
  // Pods of a Deployment carry workload_kind=ReplicaSet with a name that is
  // the deployment name plus a hash suffix (e.g. my-app-7b4d5f6c89). We match
  // by prefix anchored at end to avoid overlap with sibling deployments that
  // share a prefix.
  const selector = `namespace="${ns}",workload_kind="ReplicaSet",workload_name=~"${escapeRegex(name)}-[a-z0-9]+$"`
  return <WorkloadMonitorCharts item={item} selector={selector} replicas={replicas} kindLabel="Deployment" />
}

function StatefulSetMonitorCharts({ item }: { item: ResourceItem }) {
  const ns = String(item.namespace)
  const name = String(item.name)
  const replicas = Math.max(1, Number(item.specReplicas ?? 1) || 1)
  const selector = `namespace="${ns}",workload_kind="StatefulSet",workload_name="${name}"`
  return <WorkloadMonitorCharts item={item} selector={selector} replicas={replicas} kindLabel="StatefulSet" />
}

function DaemonSetMonitorCharts({ item }: { item: ResourceItem }) {
  const ns = String(item.namespace)
  const name = String(item.name)
  const replicas = Math.max(1, Number(item.specReplicas ?? 0) || 1)
  const selector = `namespace="${ns}",workload_kind="DaemonSet",workload_name="${name}"`
  return <WorkloadMonitorCharts item={item} selector={selector} replicas={replicas} kindLabel="DaemonSet" />
}

// ─── Node Monitor Charts ─────────────────────────────────────────────────

function NodeMonitorCharts({ item }: { item: ResourceItem }) {
  const name = String(item.name)
  const selector = `node="${name}"`

  // The node detail exposes total capacity (millicores + bytes). We surface
  // it as a reference line so the chart conveys "how close are we to full".
  const cpuCapacity = Number(item.cpuCapacity ?? 0) / 1000 // millicores → cores
  const memCapacity = Number(item.memoryCapacity ?? 0)

  const cpuRefs = cpuCapacity > 0
    ? [{ y: cpuCapacity, label: `capacity ${cpuCapacity.toFixed(1)} cores`, color: '#ef4444' }]
    : []
  const memRefs = memCapacity > 0
    ? [{ y: memCapacity, label: `capacity ${formatMemoryShort(memCapacity)}`, color: '#ef4444' }]
    : []

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <MonitorChart
          title="CPU usage"
          unit="cores"
          queries={[{
            query: `sum(rate(node_cpu_usage_seconds_total{${selector}}[1m]))`,
            peak: peakPerStep(`sum(rate(node_cpu_usage_seconds_total{${selector}}[1m]))`),
          }]}
          referenceLines={cpuRefs}
          accents={METRIC_ACCENTS.cpu}
          chartType="area"
        />
        <MonitorChart
          title="Memory working set"
          unit="bytes"
          queries={[{
            query: `node_memory_working_set_bytes{${selector}}`,
            peak: peakPerStep(gaugeMax1m(`node_memory_working_set_bytes{${selector}}`)),
          }]}
          referenceLines={memRefs}
          accents={METRIC_ACCENTS.memory}
          chartType="area"
        />
        <MonitorChart
          title="Filesystem usage"
          unit="percent"
          // Per-mountpoint % used, with OSS-minimal fallback.
          //
          // Primary branch — node-exporter naming
          //   (node_filesystem_avail_bytes / node_filesystem_size_bytes):
          //   one series per mountpoint, the rich view P25-04 introduced.
          //   Filters drop pseudo-filesystems (tmpfs, overlay, cgroup,
          //   etc. — memory/kernel artifacts) and high-cardinality
          //   ephemeral mounts (kubelet per-pod volumes, /etc/* and
          //   /run/* bind-mounts) that would explode cardinality
          //   without adding operator signal.
          //
          // Fallback branch — kubelet stats summary naming
          //   (node_fs_used_bytes / node_fs_capacity_bytes):
          //   single coarse series per node, emitted unconditionally
          //   by the agent's StatsCollector. Guarded with
          //   `unless on(node) node_filesystem_avail_bytes{selector}`
          //   so it ONLY fires when no node-exporter series exist for
          //   this node — otherwise the two branches would both
          //   return (left=per-mountpoint, right=coarse) and the
          //   chart would show one phantom extra series with no
          //   mountpoint label per node. The `unless ... on(node)`
          //   eliminates that overlap cleanly.
          //
          // Why this matters: P25-04 silently traded the agent's
          // built-in metric for node-exporter's, leaving OSS-minimal
          // installs (agent only, no vmagent sidecar) with an empty
          // Filesystem panel — surfaced in cluster-validation when a
          // freshly-installed humo-1 had no node-exporter and the
          // chart went blank. The fallback restores the OSS-default
          // experience without sacrificing the Prom-mature operator's
          // per-mountpoint view.
          //
          // Reference lines at the two operator-meaningful thresholds:
          // 80% (start watching), 95% (page someone). Same thresholds
          // apply to both branches.
          query={`(100 * (1 - node_filesystem_avail_bytes{${selector},fstype!~"tmpfs|overlay|ramfs|squashfs|devtmpfs|cgroup|cgroup2|proc|sysfs|nsfs|mqueue|securityfs|tracefs|configfs|debugfs|fuse|fusectl|hugetlbfs|pstore|bpf|autofs|binfmt_misc|rpc_pipefs|none",mountpoint!~"^/etc/.*|^/run/.*|^/var/lib/kubelet/.*|^/dev/.*|^/sys/.*|^/proc/.*"} / node_filesystem_size_bytes{${selector},fstype!~"tmpfs|overlay|ramfs|squashfs|devtmpfs|cgroup|cgroup2|proc|sysfs|nsfs|mqueue|securityfs|tracefs|configfs|debugfs|fuse|fusectl|hugetlbfs|pstore|bpf|autofs|binfmt_misc|rpc_pipefs|none",mountpoint!~"^/etc/.*|^/run/.*|^/var/lib/kubelet/.*|^/dev/.*|^/sys/.*|^/proc/.*"})) or ((100 * node_fs_used_bytes{${selector}} / node_fs_capacity_bytes{${selector}}) unless on(node) node_filesystem_avail_bytes{${selector}})`}
          seriesLabel={(labels) => labels.mountpoint || labels.device || 'fs'}
          referenceLines={[
            { y: 80, label: '80%', color: '#f5a623', shortLabel: '80%' },
            { y: 95, label: '95%', color: '#ef4444', shortLabel: '95%' },
          ]}
          accents={METRIC_ACCENTS.filesystem}
          chartType="area"
        />
        <MonitorChart
          title="Network traffic (RX up / TX down)"
          unit="bytes/s"
          queries={[
            // device filter — physical NIC only. See NodesPage.tsx for the
            // full rationale. Without it the per-node detail panel inflated
            // 6-8× by summing veth/cilium overlay traffic.
            { query: `sum(rate(node_network_receive_bytes_total{${selector},device=~"eth.*|ens.*|en[a-z].*"}[1m]))`, prefix: 'RX' },
            { query: `sum(rate(node_network_transmit_bytes_total{${selector},device=~"eth.*|ens.*|en[a-z].*"}[1m]))`, prefix: 'TX', negate: true },
          ]}
          seriesLabel={(_labels, prefix) => prefix ?? 'total'}
          accents={METRIC_ACCENTS.networkRxTx}
          chartType="area"
        />
        {/* Load average — three series (1m / 5m / 15m). The 1m line
            tracks the immediate "right now" load; 5m and 15m smooth
            out spikes and surface sustained pressure. Operators
            comparing the three see whether load is climbing,
            falling, or steady — a single line wouldn't tell that
            story. No reference line: the right "high load" value
            depends on core count (load == cores ≈ saturated) and
            we don't have core count plumbed into this component
            cheaply enough to justify the wiring for a hint. */}
        <MonitorChart
          title="Load average"
          unit="count"
          queries={[
            { query: `node_load1{${selector}}`, prefix: '1m' },
            { query: `node_load5{${selector}}`, prefix: '5m' },
            { query: `node_load15{${selector}}`, prefix: '15m' },
          ]}
          seriesLabel={(_labels, prefix) => prefix ?? 'load'}
          chartType="line"
        />
        {/* PSI pressure — % of time at least one task was waiting on
            cpu / io / memory in the last minute. Raw rate() is
            dimensionless 0-1; we multiply by 100 to render as a
            percentage so MetricChart's `percent` axis can do the
            formatting and the operator reads "12% blocked" instead
            of "0.12". Reference lines at 10% (watch) / 30% (page)
            match the WARN/CRIT bands the list-view PSI badge
            uses. Three series keep cpu/io/memory separable so the
            binding axis is obvious at a glance. */}
        <MonitorChart
          title="PSI pressure (waiting)"
          unit="percent"
          queries={[
            { query: `100 * rate(node_pressure_cpu_waiting_seconds_total{${selector}}[1m])`, prefix: 'cpu' },
            { query: `100 * rate(node_pressure_io_waiting_seconds_total{${selector}}[1m])`, prefix: 'io' },
            { query: `100 * rate(node_pressure_memory_waiting_seconds_total{${selector}}[1m])`, prefix: 'memory' },
          ]}
          seriesLabel={(_labels, prefix) => prefix ?? 'psi'}
          referenceLines={[
            { y: 10, label: '10% watch', color: '#f5a623', shortLabel: '10%' },
            { y: 30, label: '30% page', color: '#ef4444', shortLabel: '30%' },
          ]}
          chartType="line"
        />
      </div>
    </div>
  )
}

// ─── PVC Monitor Charts ─────────────────────────────────────────────────
//
// The kubelet has always reported these — `kubelet_volume_stats_*` reaches
// VictoriaMetrics with the volume's used/capacity bytes and its inode counts —
// and nothing in the product read them. The cluster card counted PVCs
// (`count(kube_persistentvolumeclaim_info)`); how full any of them was could
// only be answered by exec'ing into a pod and running `df`.
//
// WHY INODES GET EQUAL BILLING with space: a volume can be 3% full and still
// fail every write, because inodes ran out. That failure looks like a broken
// application — writes error, `df` shows plenty of room — and nothing else in
// the product would have shown the cause. It is the one number here an operator
// cannot get any other way.
//
// EVERY query aggregates with `max by (namespace, persistentvolumeclaim)` before
// doing anything else, and that is not decoration — the ratios are a hard error
// without it. PromQL refuses to divide when either side has more than one series
// per match group, and a PVC produces several for two independent reasons:
//
//   - TWO INGEST PATHS. A cluster running its own kube-prometheus-stack scrapes
//     the same kubelet endpoint the KubeBolt agent already reports, so the same
//     volume arrives twice under one cluster_id, distinguishable only by labels
//     nobody should have to know about (`job="kubelet"`, `prometheus="…"`).
//     Found exactly this way on a dev cluster: "duplicate time series on the
//     left side of /".
//   - RWX VOLUMES. One claim mounted by several pods emits one series per pod,
//     which breaks identically and has nothing to do with the above.
//
// Collapsing to one series per claim fixes both, and it is what the chart wants
// anyway: this panel is about the CLAIM, not about who mounted it.
//
// `max` rather than `avg` because the two sources scrape at different instants
// and a fullness reading should err toward the fuller answer. Averaging a fresh
// sample with a stale one invents a number neither source reported.
function PVCMonitorCharts({ item }: { item: ResourceItem }) {
  const name = String(item.name)
  const namespace = String(item.namespace ?? '')
  const sel = `persistentvolumeclaim="${name}",namespace="${namespace}"`
  // One series per claim, whatever the ingest topology upstream looks like.
  //
  // Two label choices here are about READING the chart, not about correctness:
  //
  // `namespace` is left out of the grouping even though it identifies the claim,
  // because the selector already pins it — one namespace can only contribute one
  // claim of this name. Keeping it would put `namespace=…, persistentvolumeclaim=…`
  // in every legend entry and every tooltip row, on a page whose header already
  // says both. Long enough to be unreadable, and it repeats what the reader is
  // looking at.
  //
  // The result is then relabelled to `volume`, which MetricChart's
  // defaultSeriesLabel prefers over the generic key=value join. So a series reads
  // `used demo-data` instead of
  // `used namespace=pvc-demo, persistentvolumeclaim=demo-data`.
  const byClaim = (metric: string) =>
    `label_replace(max by (persistentvolumeclaim) (${metric}{${sel}}),` +
    ` "volume", "$1", "persistentvolumeclaim", "(.*)")`

  // 85% is "plan the expansion", 95% is "you have hours". Both default to
  // visible: on a chart that spends its life near the bottom, thresholds ARE
  // the context — hiding them would leave a flat line with no sense of scale.
  const fullnessRefs = [
    { y: 85, label: '85% — plan an expansion', color: '#eab308' },
    { y: 95, label: '95% — running out', color: '#ef4444' },
  ]

  return (
    <div className="space-y-4">
      <p className="text-[11px] font-mono text-kb-text-secondary">
        Reported by the kubelet while the volume is mounted. A PVC no running
        pod has mounted publishes nothing, so the charts stay empty — the
        honest answer, rather than a zero that would read as "not full".
      </p>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <MonitorChart
          title="Space used"
          unit="bytes"
          queries={[
            {
              query: byClaim('kubelet_volume_stats_used_bytes'),
              prefix: 'used',
              accent: METRIC_ACCENTS.filesystem[0],
            },
            {
              // Capacity as a SERIES, not a reference line: a volume that gets
              // expanded steps up mid-chart, and a flat line drawn from a
              // single current reading would quietly misrepresent the past.
              query: byClaim('kubelet_volume_stats_capacity_bytes'),
              prefix: 'capacity',
              accent: '#64748b',
            },
          ]}
          chartType="area"
        />
        <MonitorChart
          title="Space used"
          unit="percent"
          query={`100 * (${byClaim('kubelet_volume_stats_used_bytes')} / ${byClaim('kubelet_volume_stats_capacity_bytes')})`}
          referenceLines={fullnessRefs}
          accents={METRIC_ACCENTS.filesystem}
          chartType="area"
        />
        <MonitorChart
          title="Inodes used"
          unit="percent"
          query={`100 * (${byClaim('kubelet_volume_stats_inodes_used')} / ${byClaim('kubelet_volume_stats_inodes')})`}
          referenceLines={fullnessRefs}
          accents={METRIC_ACCENTS.memory}
          chartType="area"
        />
        <MonitorChart
          title="Inodes used"
          unit="count"
          queries={[
            {
              query: byClaim('kubelet_volume_stats_inodes_used'),
              prefix: 'used',
              accent: METRIC_ACCENTS.memory[0],
            },
            {
              query: byClaim('kubelet_volume_stats_inodes'),
              prefix: 'total',
              accent: '#64748b',
            },
          ]}
          chartType="area"
        />
      </div>
    </div>
  )
}

// ─── Helpers ────────────────────────────────────────────────────────────
// buildCpuRefs / buildMemRefs / formatMemoryShort moved to
// utils/metricRefs.ts — shared with the Capacity dashboard so both
// surfaces render identical request/limit overlays.

// escapeRegex quotes characters that are special in PromQL =~ matchers.
// Resource names follow DNS-1123 (alphanumeric + dashes), but we still
// escape defensively in case a name includes a dot or other regex glyph.
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// podResourceSums aggregates requests/limits across all containers in the pod.
// Returns null for any field that no container defined. CPU is returned in
// cores (the backend exposes cpuRequest/cpuLimit as millicores).
function podResourceSums(item: ResourceItem): {
  cpuRequest: number | null
  cpuLimit: number | null
  memoryRequest: number | null
  memoryLimit: number | null
} {
  const containers = Array.isArray(item.containers) ? (item.containers as Array<Record<string, unknown>>) : []
  let cpuReq = 0, cpuLim = 0, memReq = 0, memLim = 0
  let anyCpuReq = false, anyCpuLim = false, anyMemReq = false, anyMemLim = false

  for (const c of containers) {
    const r = c?.resources as Record<string, unknown> | undefined
    if (!r) continue
    const cpuR = typeof r.cpuRequest === 'number' ? r.cpuRequest : 0
    const cpuL = typeof r.cpuLimit === 'number' ? r.cpuLimit : 0
    const memR = typeof r.memoryRequest === 'number' ? r.memoryRequest : 0
    const memL = typeof r.memoryLimit === 'number' ? r.memoryLimit : 0
    if (cpuR > 0) { cpuReq += cpuR; anyCpuReq = true }
    if (cpuL > 0) { cpuLim += cpuL; anyCpuLim = true }
    if (memR > 0) { memReq += memR; anyMemReq = true }
    if (memL > 0) { memLim += memL; anyMemLim = true }
  }

  return {
    cpuRequest: anyCpuReq ? cpuReq / 1000 : null,
    cpuLimit: anyCpuLim ? cpuLim / 1000 : null,
    memoryRequest: anyMemReq ? memReq : null,
    memoryLimit: anyMemLim ? memLim : null,
  }
}

// MonitorDonuts renders the snapshot view (current CPU/Memory from
// Metrics Server). Used in two cases:
//
//   - Resource types that simply don't have agent-side trend metrics
//     (Services, Jobs, etc.) — banner reads as "this type has no
//     trends".
//   - Any resource type when no metrics-providing integration is
//     installed in the cluster — banner reads as "install the agent
//     for trends" with an inline CTA. Caller passes `agentInstalled
//     = false` for this case.
function MonitorDonuts({
  item,
  agentInstalled = true,
}: {
  item: ResourceItem
  agentInstalled?: boolean
}) {
  const cpuUsage = Number(item.cpuUsage ?? 0)
  const cpuPercent = Number(item.cpuPercent ?? 0)
  const memUsage = Number(item.memoryUsage ?? 0)
  const memPercent = Number(item.memoryPercent ?? 0)

  if (cpuUsage === 0 && memUsage === 0) {
    return (
      <div className="space-y-4">
        {!agentInstalled && <AgentTrendsCTA />}
        <div className="text-sm text-kb-text-tertiary text-center py-12">
          No metrics available. Metrics Server may not be installed or this resource type does not report metrics.
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {agentInstalled ? (
        <div className="bg-status-warn-dim border border-status-warn/20 rounded-lg px-4 py-2 text-[11px] text-status-warn">
          Current data is from metrics-server (point-in-time snapshot). Historical time-series for this resource type will land in a later iteration.
        </div>
      ) : (
        <AgentTrendsCTA />
      )}

      <div className="grid grid-cols-2 gap-4">
        {/* CPU */}
        <Section title="CPU Usage">
          <div className="flex flex-col items-center py-8">
            <div className="relative w-32 h-32">
              <svg className="w-32 h-32 -rotate-90" viewBox="0 0 120 120">
                <circle cx="60" cy="60" r="52" fill="none" stroke="var(--kb-border)" strokeWidth="10" />
                <circle cx="60" cy="60" r="52" fill="none" stroke="var(--kb-accent)" strokeWidth="10"
                  strokeDasharray={`${cpuPercent * 3.267} 326.7`} strokeLinecap="round" />
              </svg>
              <div className="absolute inset-0 flex flex-col items-center justify-center">
                <span className="text-2xl font-semibold text-kb-text-primary">{Math.round(cpuPercent)}%</span>
              </div>
            </div>
            <div className="mt-4 text-center">
              <div className="text-sm font-mono text-kb-text-primary">{formatCPU(cpuUsage)}</div>
              <div className="text-[10px] text-kb-text-tertiary">current usage</div>
            </div>
          </div>
        </Section>

        {/* Memory */}
        <Section title="Memory Usage">
          <div className="flex flex-col items-center py-8">
            <div className="relative w-32 h-32">
              <svg className="w-32 h-32 -rotate-90" viewBox="0 0 120 120">
                <circle cx="60" cy="60" r="52" fill="none" stroke="var(--kb-border)" strokeWidth="10" />
                <circle cx="60" cy="60" r="52" fill="none" stroke="#22d68a" strokeWidth="10"
                  strokeDasharray={`${memPercent * 3.267} 326.7`} strokeLinecap="round" />
              </svg>
              <div className="absolute inset-0 flex flex-col items-center justify-center">
                <span className="text-2xl font-semibold text-kb-text-primary">{Math.round(memPercent)}%</span>
              </div>
            </div>
            <div className="mt-4 text-center">
              <div className="text-sm font-mono text-kb-text-primary">{formatMemory(memUsage)}</div>
              <div className="text-[10px] text-kb-text-tertiary">current usage</div>
            </div>
          </div>
        </Section>
      </div>

      {/* Network & Disk placeholders — Metrics Server has no
          equivalent for these, so they stay locked until the agent
          ships per-pod RX/TX byte counters and per-container disk
          I/O samples. */}
      <div className="grid grid-cols-2 gap-4">
        <AgentLockedTile
          title="Network Usage"
          description="The agent samples per-resource RX and TX bytes every 15s and renders them as a single chart with TX below the zero line — at a glance you see direction, peak, and ratio. Anomaly hooks (Ask Kobi) plug into it too."
        />
        <AgentLockedTile
          title="Disk I/O Usage"
          description="Per-container read/write throughput plus filesystem usage trends, scoped to the resource you're viewing. Catches noisy-neighbor PVCs and runaway log rotations before they fill the node."
        />
      </div>
    </div>
  )
}

const MONITOR_CTA_EXPANDED_KEY = 'kb-monitor-cta-expanded'

// AgentTrendsCTA — banner shown above the snapshot donuts when no
// trend-providing integration is installed. Same accent-tinted card
// used on other "agent unlocks more" affordances. Collapses to a
// single row by default so it doesn't dominate the Monitor tab on
// every visit; the chevron expands a richer pitch (description,
// feature bullets, helm one-liner). Preference is persisted so the
// user's choice carries across navigations within the session.
function AgentTrendsCTA() {
  const [expanded, setExpanded] = useState(
    () =>
      typeof window !== 'undefined' &&
      window.localStorage.getItem(MONITOR_CTA_EXPANDED_KEY) === 'true',
  )

  const toggle = () => {
    const next = !expanded
    setExpanded(next)
    try {
      window.localStorage.setItem(MONITOR_CTA_EXPANDED_KEY, next ? 'true' : 'false')
    } catch {
      // Ignore storage errors (private mode, quota); UI still toggles.
    }
  }

  return (
    <div className="rounded-lg border border-kb-border bg-kb-card border-l-4 border-l-kb-accent">
      {/* Header row — clickable to toggle. The Install button sits
          inside the header but stops propagation so its click
          navigates instead of toggling. */}
      <button
        type="button"
        onClick={toggle}
        aria-expanded={expanded}
        className="w-full flex items-center gap-3 p-3 text-left hover:bg-kb-elevated/30 transition-colors rounded-lg"
      >
        <div className="w-7 h-7 rounded-md bg-kb-accent-light flex items-center justify-center shrink-0">
          <Lock className="w-3.5 h-3.5 text-kb-accent" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="text-[13px] font-semibold text-kb-text-primary truncate">
            Time-series trends require the KubeBolt Agent
          </div>
          {!expanded && (
            <div className="text-[11px] text-kb-text-tertiary truncate">
              Click to learn what the agent unlocks
            </div>
          )}
        </div>
        <Link
          to="/admin/agents?tab=integrations"
          onClick={(e) => e.stopPropagation()}
          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-kb-accent text-white text-xs font-semibold shadow-sm shadow-kb-accent/30 ring-1 ring-inset ring-white/15 hover:opacity-95 hover:shadow-md hover:shadow-kb-accent/40 active:scale-[0.98] transition-all shrink-0"
        >
          Install agent
          <ArrowRight className="w-3.5 h-3.5" strokeWidth={2.5} />
        </Link>
        <ChevronDown
          className={`w-4 h-4 text-kb-text-tertiary shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`}
        />
      </button>

      {/* Expanded body — the rich pitch. Indented so it aligns with
          the title text in the header rather than the icon. */}
      {expanded && (
        <div className="px-4 pb-4 pl-[60px]">
          <p className="text-[12px] text-kb-text-secondary leading-relaxed">
            The donuts below show <strong className="text-kb-text-primary font-medium">current</strong> CPU and memory from the Kubernetes Metrics Server — that's everything this cluster exposes today. Install the agent (or another metrics integration when available) to unlock:
          </p>
          <ul className="text-[12px] text-kb-text-secondary mt-2 space-y-1 ml-1">
            <li className="flex items-start gap-2">
              <span className="text-kb-accent mt-1.5 shrink-0">•</span>
              <span>Historical CPU and memory trends with selectable range (5m → 24h)</span>
            </li>
            <li className="flex items-start gap-2">
              <span className="text-kb-accent mt-1.5 shrink-0">•</span>
              <span>Network traffic charts (RX up / TX down) per resource</span>
            </li>
            <li className="flex items-start gap-2">
              <span className="text-kb-accent mt-1.5 shrink-0">•</span>
              <span>Filesystem and disk I/O activity</span>
            </li>
          </ul>
          <div className="mt-3 pt-3 border-t border-kb-border flex items-center gap-2 text-[10px]">
            <span className="text-kb-text-tertiary font-mono uppercase tracking-wider shrink-0">Or via Helm</span>
            <code className="font-mono text-kb-text-secondary bg-kb-bg border border-kb-border rounded px-2 py-1 truncate flex-1">
              helm install kubebolt-agent oci://ghcr.io/clm-cloud-solutions/kubebolt/helm/kubebolt-agent --namespace kubebolt-system --create-namespace
            </code>
          </div>
        </div>
      )}
    </div>
  )
}

// AgentLockedTile — placeholder used inside MonitorDonuts where a
// metric (Network, Disk I/O) only exists with the agent installed.
// Shows a lock badge, a one-line "what's missing" headline, and a
// short paragraph explaining what the agent would have shown here
// instead of just the bare "Requires Agent" line.
function AgentLockedTile({
  title,
  description,
}: {
  title: string
  description: string
}) {
  return (
    <Section title={title}>
      <div className="flex flex-col items-center justify-center text-center py-7 px-4 gap-2">
        <div className="w-9 h-9 rounded-full bg-kb-accent-light flex items-center justify-center">
          <Lock className="w-4 h-4 text-kb-accent" />
        </div>
        <div className="text-xs font-semibold text-kb-text-primary">
          Available with the KubeBolt Agent
        </div>
        <p className="text-[11px] text-kb-text-tertiary leading-relaxed max-w-xs">
          {description}
        </p>
      </div>
    </Section>
  )
}

// ─── Workload Pods Tabs ──────────────────────────────────────────

function DeploymentPodsTab({ namespace, name }: { namespace: string; name: string }) {
  const { data, isLoading, error } = useDeploymentPods(namespace, name)
  const pods = data?.items ?? []
  const pages = usePodPages(pods)

  if (isLoading) return <LoadingSpinner />
  if (error) return <ErrorState message={error.message} />

  if (pods.length === 0) return <div className="text-sm text-kb-text-tertiary text-center py-12">No pods found</div>

  return (
    <Section title="Pods">
      <table className="w-full text-[11px]">
        <thead>
          <tr className="text-kb-text-tertiary text-left">
            <th className="pb-2 font-normal">Name</th>
            <th className="pb-2 font-normal">Ready</th>
            <th className="pb-2 font-normal">Status</th>
            <th className="pb-2 font-normal pr-6">CPU</th>
            <th className="pb-2 font-normal pl-2">Memory</th>
            <th className="pb-2 font-normal">Restarts</th>
            <th className="pb-2 font-normal">IP</th>
            <th className="pb-2 font-normal">Node</th>
            <th className="pb-2 font-normal">Age</th>
          </tr>
        </thead>
        <tbody className="text-kb-text-secondary">
          {pages.pageItems.map((pod, i) => (
            <tr key={String(pod.name ?? i)} className="border-t border-kb-border">
              <td className="py-2"><ResourceLink name={pod.name} namespace={pod.namespace} resourceType="pods" /></td>
              <td className="py-2">{(() => { const val = String(pod.ready ?? '0/0'); const [r, t] = val.split('/'); return <StatusBadge status={r === t && t !== '0' ? 'Running' : 'Warning'} label={val} /> })()}</td>
              <td className="py-2"><StatusBadge status={pod.status} /></td>
              <td className="py-2 w-36 pr-6">
                <ResourceUsageCell usage={Number(pod.cpuUsage ?? 0)} request={Number(pod.cpuRequest ?? 0)} limit={Number(pod.cpuLimit ?? 0)} percent={Number(pod.cpuPercent ?? 0)} type="cpu" hasMetrics={pod.cpuUsage !== undefined || pod.memoryUsage !== undefined} />
              </td>
              <td className="py-2 w-36 pl-2">
                <ResourceUsageCell usage={Number(pod.memoryUsage ?? 0)} request={Number(pod.memoryRequest ?? 0)} limit={Number(pod.memoryLimit ?? 0)} percent={Number(pod.memoryPercent ?? 0)} type="memory" hasMetrics={pod.cpuUsage !== undefined || pod.memoryUsage !== undefined} />
              </td>
              <td className="py-2">
                <RestartHistorySparkline
                  namespace={String(pod.namespace)}
                  pod={String(pod.name)}
                  variant="badge"
                  lifetimeCount={Number(pod.restarts ?? 0)}
                />
              </td>
              <td className="py-2 font-mono text-kb-text-secondary">{String(pod.ip ?? '—')}</td>
              <td className="py-2">{pod.nodeName ? <Link to={`/nodes/_/${pod.nodeName}`} className="text-[11px] font-mono text-status-info hover:underline">{String(pod.nodeName)}</Link> : <span className="text-kb-text-tertiary">—</span>}</td>
              <td className="py-2 font-mono text-kb-text-tertiary">{pod.createdAt ? formatAge(pod.createdAt) : '-'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <PodsPager {...pages} />
    </Section>
  )
}

function StatefulSetPodsTab({ namespace, name }: { namespace: string; name: string }) {
  const { data, isLoading, error } = useStatefulSetPods(namespace, name)
  const pods = data?.items ?? []
  const pages = usePodPages(pods)

  if (isLoading) return <LoadingSpinner />
  if (error) return <ErrorState message={error.message} />

  if (pods.length === 0) return <div className="text-sm text-kb-text-tertiary text-center py-12">No pods found</div>

  return (
    <Section title="Pods">
      <table className="w-full text-[11px]">
        <thead>
          <tr className="text-kb-text-tertiary text-left">
            <th className="pb-2 font-normal">Name</th>
            <th className="pb-2 font-normal">Ready</th>
            <th className="pb-2 font-normal">Status</th>
            <th className="pb-2 font-normal pr-6">CPU</th>
            <th className="pb-2 font-normal pl-2">Memory</th>
            <th className="pb-2 font-normal">Restarts</th>
            <th className="pb-2 font-normal">IP</th>
            <th className="pb-2 font-normal">Node</th>
            <th className="pb-2 font-normal">Age</th>
          </tr>
        </thead>
        <tbody className="text-kb-text-secondary">
          {pages.pageItems.map((pod, i) => (
            <tr key={String(pod.name ?? i)} className="border-t border-kb-border">
              <td className="py-2"><ResourceLink name={pod.name} namespace={pod.namespace} resourceType="pods" /></td>
              <td className="py-2">{(() => { const val = String(pod.ready ?? '0/0'); const [r, t] = val.split('/'); return <StatusBadge status={r === t && t !== '0' ? 'Running' : 'Warning'} label={val} /> })()}</td>
              <td className="py-2"><StatusBadge status={pod.status} /></td>
              <td className="py-2 w-36 pr-6">
                <ResourceUsageCell usage={Number(pod.cpuUsage ?? 0)} request={Number(pod.cpuRequest ?? 0)} limit={Number(pod.cpuLimit ?? 0)} percent={Number(pod.cpuPercent ?? 0)} type="cpu" hasMetrics={pod.cpuUsage !== undefined || pod.memoryUsage !== undefined} />
              </td>
              <td className="py-2 w-36 pl-2">
                <ResourceUsageCell usage={Number(pod.memoryUsage ?? 0)} request={Number(pod.memoryRequest ?? 0)} limit={Number(pod.memoryLimit ?? 0)} percent={Number(pod.memoryPercent ?? 0)} type="memory" hasMetrics={pod.cpuUsage !== undefined || pod.memoryUsage !== undefined} />
              </td>
              <td className="py-2">
                <RestartHistorySparkline
                  namespace={String(pod.namespace)}
                  pod={String(pod.name)}
                  variant="badge"
                  lifetimeCount={Number(pod.restarts ?? 0)}
                />
              </td>
              <td className="py-2 font-mono text-kb-text-secondary">{String(pod.ip ?? '—')}</td>
              <td className="py-2">{pod.nodeName ? <Link to={`/nodes/_/${pod.nodeName}`} className="text-[11px] font-mono text-status-info hover:underline">{String(pod.nodeName)}</Link> : <span className="text-kb-text-tertiary">—</span>}</td>
              <td className="py-2 font-mono text-kb-text-tertiary">{pod.createdAt ? formatAge(pod.createdAt) : '-'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <PodsPager {...pages} />
    </Section>
  )
}

function DaemonSetPodsTab({ namespace, name }: { namespace: string; name: string }) {
  const { data, isLoading, error } = useDaemonSetPods(namespace, name)
  const pods = data?.items ?? []
  const pages = usePodPages(pods)

  if (isLoading) return <LoadingSpinner />
  if (error) return <ErrorState message={error.message} />

  if (pods.length === 0) return <div className="text-sm text-kb-text-tertiary text-center py-12">No pods found</div>

  return (
    <Section title="Pods">
      <table className="w-full text-[11px]">
        <thead>
          <tr className="text-kb-text-tertiary text-left">
            <th className="pb-2 font-normal">Name</th>
            <th className="pb-2 font-normal">Ready</th>
            <th className="pb-2 font-normal">Status</th>
            <th className="pb-2 font-normal pr-6">CPU</th>
            <th className="pb-2 font-normal pl-2">Memory</th>
            <th className="pb-2 font-normal">Restarts</th>
            <th className="pb-2 font-normal">IP</th>
            <th className="pb-2 font-normal">Node</th>
            <th className="pb-2 font-normal">Age</th>
          </tr>
        </thead>
        <tbody className="text-kb-text-secondary">
          {pages.pageItems.map((pod, i) => (
            <tr key={String(pod.name ?? i)} className="border-t border-kb-border">
              <td className="py-2"><ResourceLink name={pod.name} namespace={pod.namespace} resourceType="pods" /></td>
              <td className="py-2">{(() => { const val = String(pod.ready ?? '0/0'); const [r, t] = val.split('/'); return <StatusBadge status={r === t && t !== '0' ? 'Running' : 'Warning'} label={val} /> })()}</td>
              <td className="py-2"><StatusBadge status={pod.status} /></td>
              <td className="py-2 w-36 pr-6">
                <ResourceUsageCell usage={Number(pod.cpuUsage ?? 0)} request={Number(pod.cpuRequest ?? 0)} limit={Number(pod.cpuLimit ?? 0)} percent={Number(pod.cpuPercent ?? 0)} type="cpu" hasMetrics={pod.cpuUsage !== undefined || pod.memoryUsage !== undefined} />
              </td>
              <td className="py-2 w-36 pl-2">
                <ResourceUsageCell usage={Number(pod.memoryUsage ?? 0)} request={Number(pod.memoryRequest ?? 0)} limit={Number(pod.memoryLimit ?? 0)} percent={Number(pod.memoryPercent ?? 0)} type="memory" hasMetrics={pod.cpuUsage !== undefined || pod.memoryUsage !== undefined} />
              </td>
              <td className="py-2">
                <RestartHistorySparkline
                  namespace={String(pod.namespace)}
                  pod={String(pod.name)}
                  variant="badge"
                  lifetimeCount={Number(pod.restarts ?? 0)}
                />
              </td>
              <td className="py-2 font-mono text-kb-text-secondary">{String(pod.ip ?? '—')}</td>
              <td className="py-2">{pod.nodeName ? <Link to={`/nodes/_/${pod.nodeName}`} className="text-[11px] font-mono text-status-info hover:underline">{String(pod.nodeName)}</Link> : <span className="text-kb-text-tertiary">—</span>}</td>
              <td className="py-2 font-mono text-kb-text-tertiary">{pod.createdAt ? formatAge(pod.createdAt) : '-'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <PodsPager {...pages} />
    </Section>
  )
}

function JobPodsTab({ namespace, name }: { namespace: string; name: string }) {
  const { data, isLoading, error } = useJobPods(namespace, name)
  const pods = data?.items ?? []
  const pages = usePodPages(pods)

  if (isLoading) return <LoadingSpinner />
  if (error) return <ErrorState message={error.message} />

  if (pods.length === 0) return <div className="text-sm text-kb-text-tertiary text-center py-12">No pods found</div>

  return (
    <Section title="Pods">
      <table className="w-full text-[11px]">
        <thead>
          <tr className="text-kb-text-tertiary text-left">
            <th className="pb-2 font-normal">Name</th>
            <th className="pb-2 font-normal">Node</th>
            <th className="pb-2 font-normal">Status</th>
            <th className="pb-2 font-normal pr-6">CPU</th>
            <th className="pb-2 font-normal pl-2">Memory</th>
            <th className="pb-2 font-normal">Restarts</th>
            <th className="pb-2 font-normal">Age</th>
          </tr>
        </thead>
        <tbody className="text-kb-text-secondary">
          {pages.pageItems.map((pod, i) => (
            <tr key={String(pod.name ?? i)} className="border-t border-kb-border">
              <td className="py-2"><ResourceLink name={pod.name} namespace={pod.namespace} resourceType="pods" /></td>
              <td className="py-2">
                {pod.nodeName ? <ResourceLink name={String(pod.nodeName)} resourceType="nodes" /> : '-'}
              </td>
              <td className="py-2"><StatusBadge status={pod.status} /></td>
              <td className="py-2 w-36 pr-6">
                <ResourceUsageCell usage={Number(pod.cpuUsage ?? 0)} request={Number(pod.cpuRequest ?? 0)} limit={Number(pod.cpuLimit ?? 0)} percent={Number(pod.cpuPercent ?? 0)} type="cpu" hasMetrics={pod.cpuUsage !== undefined || pod.memoryUsage !== undefined} />
              </td>
              <td className="py-2 w-36 pl-2">
                <ResourceUsageCell usage={Number(pod.memoryUsage ?? 0)} request={Number(pod.memoryRequest ?? 0)} limit={Number(pod.memoryLimit ?? 0)} percent={Number(pod.memoryPercent ?? 0)} type="memory" hasMetrics={pod.cpuUsage !== undefined || pod.memoryUsage !== undefined} />
              </td>
              <td className="py-2">
                <RestartHistorySparkline
                  namespace={String(pod.namespace)}
                  pod={String(pod.name)}
                  variant="badge"
                  lifetimeCount={Number(pod.restarts ?? 0)}
                />
              </td>
              <td className="py-2 font-mono text-kb-text-tertiary">{pod.createdAt ? formatAge(pod.createdAt) : '-'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <PodsPager {...pages} />
    </Section>
  )
}

// ─── Workload Logs Tabs ──────────────────────────────────────────

function WorkloadLogsTab({ pods, isLoading: podsLoading, error: podsError }: { pods: ResourceItem[]; isLoading: boolean; error: Error | null }) {
  const [selectedPod, setSelectedPod] = useState('')
  const [selectedContainer, setSelectedContainer] = useState('')
  const [tailLines, setTailLines] = useState(100)
  const [liveTail, setLiveTail] = useState(false) // auto-refresh opt-in (finding #13)
  const [filters, setFilters] = useState<LogFiltersState>(emptyLogFilters())

  // Set default pod when pods load
  useEffect(() => {
    if (pods.length > 0 && !selectedPod) {
      setSelectedPod(pods[0].name)
    }
  }, [pods, selectedPod])

  // Get containers for selected pod
  const currentPod = pods.find(p => p.name === selectedPod)
  const containerObjs = currentPod && Array.isArray(currentPod.containers)
    ? currentPod.containers as Array<Record<string, unknown>>
    : []
  const containers = containerObjs.map(c => String(c.name ?? ''))
  const hasRestarts = containerObjs.some(c => {
    const state = (c.state ?? {}) as Record<string, unknown>
    return Number(state.restartCount ?? 0) > 0
  })

  // Set default container when pod changes
  useEffect(() => {
    if (containers.length > 0 && !containers.includes(selectedContainer)) {
      setSelectedContainer(containers[0])
    }
  }, [selectedPod, containers, selectedContainer])

  const podNamespace = currentPod?.namespace ?? ''

  const sinceTimeRFC = localDateTimeToRFC3339(filters.sinceTime)
  const endTimeRFC = localDateTimeToRFC3339(filters.endTime)
  const rangeActive = !!(sinceTimeRFC || endTimeRFC)
  const historical = rangeActive || filters.previous
  const rangeOk = dateRangeValid(filters)
  // See LogsTab (Pod) for the rationale: with a window active, the
  // tail bound must be dropped or it'll silently truncate the result.
  const effectiveTailLines = rangeActive ? 0 : tailLines

  const { data: logs, isLoading: logsLoading, error: logsError, refetch } = usePodLogs(
    podNamespace,
    selectedPod,
    selectedContainer,
    effectiveTailLines,
    {
      sinceTime: sinceTimeRFC,
      endTime: endTimeRFC,
      previous: filters.previous || undefined,
      timestamps: rangeActive || undefined,
      enabled: rangeOk,
      live: liveTail,
    },
  )

  if (podsLoading) return <LoadingSpinner />
  if (podsError) return <ErrorState message={podsError.message} />
  if (pods.length === 0) return <div className="text-sm text-kb-text-tertiary text-center py-12">No pods found</div>

  const activeFilterCount =
    (sinceTimeRFC ? 1 : 0) +
    (endTimeRFC ? 1 : 0) +
    (filters.previous ? 1 : 0) +
    (filters.grep ? 1 : 0)

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3 flex-wrap">
        <select
          value={selectedPod}
          onChange={(e) => { setSelectedPod(e.target.value); setSelectedContainer('') }}
          className="px-2 py-1.5 text-xs bg-kb-card border border-kb-border rounded-lg text-kb-text-primary"
        >
          {pods.map(p => (
            <option key={p.name} value={p.name}>{p.name}</option>
          ))}
        </select>
        {containers.length > 1 && (
          <select
            value={selectedContainer}
            onChange={(e) => setSelectedContainer(e.target.value)}
            className="px-2 py-1.5 text-xs bg-kb-card border border-kb-border rounded-lg text-kb-text-primary"
          >
            {containers.map(cn => (
              <option key={cn} value={cn}>{cn}</option>
            ))}
          </select>
        )}
        {containers.length === 1 && (
          <span className="text-xs font-mono text-kb-text-secondary">{containers[0]}</span>
        )}
        <select
          value={tailLines}
          onChange={(e) => setTailLines(Number(e.target.value))}
          disabled={rangeActive}
          title={rangeActive ? 'The time window controls how many lines are shown.' : undefined}
          className="px-2 py-1.5 text-xs bg-kb-card border border-kb-border rounded-lg text-kb-text-primary disabled:opacity-50"
        >
          <option value={100}>Last 100 lines</option>
          <option value={500}>Last 500 lines</option>
          <option value={1000}>Last 1000 lines</option>
        </select>
        <button
          onClick={() => setFilters({ ...filters, open: !filters.open })}
          className={`px-3 py-1.5 text-xs border rounded-lg transition-colors flex items-center gap-1.5 ${
            filters.open || activeFilterCount > 0
              ? 'bg-kb-accent/10 border-kb-accent/40 text-kb-accent'
              : 'bg-kb-card border-kb-border text-kb-text-secondary hover:bg-kb-card-hover'
          }`}
        >
          Filters{activeFilterCount > 0 ? ` · ${activeFilterCount}` : ''}
        </button>
        {filters.open && (
          <>
            <TimeWindowChip filters={filters} setFilters={setFilters} />
            <PreviousToggle filters={filters} setFilters={setFilters} hasRestarts={hasRestarts} />
            <RegexFilterInput filters={filters} setFilters={setFilters} />
          </>
        )}
        {activeFilterCount > 0 && (
          <button
            onClick={() => setFilters({ ...emptyLogFilters(), open: filters.open })}
            title="Clear all filters"
            className="p-1.5 text-kb-text-tertiary hover:text-kb-text-primary transition-colors"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
        <button
          onClick={() => refetch()}
          className="px-3 py-1.5 text-xs bg-kb-card border border-kb-border rounded-lg hover:bg-kb-card-hover transition-colors text-kb-text-secondary"
        >
          Refresh
        </button>
        <div className="flex items-center gap-1.5 ml-auto">
          {historical ? (
            <span className="text-[10px] text-kb-text-tertiary">Static — historical window</span>
          ) : (
            <button
              type="button"
              onClick={() => setLiveTail((v) => !v)}
              title={
                liveTail
                  ? 'Live tail on — auto-refreshing every 10s. Click to pause.'
                  : 'Start a live tail (auto-refresh every 10s). Off by default so reading a log is not interrupted.'
              }
              className={`flex items-center gap-1.5 px-2 py-1 rounded-lg border text-[10px] transition-colors ${
                liveTail
                  ? 'border-status-ok/30 bg-status-ok-dim text-status-ok'
                  : 'border-kb-border text-kb-text-tertiary hover:text-kb-text-secondary hover:bg-kb-card-hover'
              }`}
            >
              {liveTail && (
                <span className="relative flex h-2 w-2">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-status-ok opacity-75" />
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-status-ok" />
                </span>
              )}
              {liveTail ? 'Live 10s' : 'Live'}
            </button>
          )}
        </div>
      </div>


      <div className="bg-[#0d1117] rounded-[10px] border border-kb-border overflow-hidden">
        {logsLoading && !logs && (
          <div className="p-8 text-center text-sm text-kb-text-tertiary">Loading logs...</div>
        )}
        {logsError && (
          <div className="p-8 text-center text-sm text-status-error">{(logsError as Error).message}</div>
        )}
        <LogOutput logs={logs} grep={filters.grep} />
      </div>
    </div>
  )
}

function DeploymentLogsTab({ namespace, name }: { namespace: string; name: string }) {
  const { data, isLoading, error } = useDeploymentPods(namespace, name, 'picker')
  return <WorkloadLogsTab pods={data?.items ?? []} isLoading={isLoading} error={error} />
}

function StatefulSetLogsTab({ namespace, name }: { namespace: string; name: string }) {
  const { data, isLoading, error } = useStatefulSetPods(namespace, name, 'picker')
  return <WorkloadLogsTab pods={data?.items ?? []} isLoading={isLoading} error={error} />
}

function DaemonSetLogsTab({ namespace, name }: { namespace: string; name: string }) {
  const { data, isLoading, error } = useDaemonSetPods(namespace, name, 'picker')
  return <WorkloadLogsTab pods={data?.items ?? []} isLoading={isLoading} error={error} />
}

function JobLogsTab({ namespace, name }: { namespace: string; name: string }) {
  const { data, isLoading, error } = useJobPods(namespace, name)
  return <WorkloadLogsTab pods={data?.items ?? []} isLoading={isLoading} error={error} />
}

// ─── Node Pods Tab ────────────────────────────────────────────────
// Lists every pod scheduled on this node. Reuses the generic
// /resources/pods endpoint with the new ?node= filter, so we don't need
// a dedicated handler. Limit bumped to 200 because nodes commonly carry
// 30–110 pods and we don't want pagination chrome on a tab.

// NetworkPolicyMatchedPodsTab renders the pods the policy's
// podSelector currently matches in its namespace — the truth-
// signal the operator needs to answer "is this policy doing
// anything?" without running kubectl over the cluster. Reads
// from the detail response's matchedPods field populated by the
// backend (Phase 2 of Item 1) so there's no second round-trip.
//
// Three states the empty case has to differentiate:
//
//   - matchedPods missing / null  → backend couldn't tell (RBAC
//     denial on pods, invalid selector). Render a "couldn't tell"
//     message rather than a misleading "0 matches" — operator
//     would diagnose the wrong problem.
//   - matchedPods present but empty + catch-all selector → off-spec
//     edge (the catch-all should match every pod; an empty
//     response means the namespace itself has no pods). Render
//     a soft note explaining.
//   - matchedPods present but empty + specific selector → the
//     policy_no_match insight scenario. Render the "selector
//     matches no pods" message with the diagnostic hint.
function NetworkPolicyMatchedPodsTab({ item }: { item: ResourceItem }) {
  const matched = Array.isArray(item.matchedPods) ? (item.matchedPods as Array<{ name: string; namespace: string }>) : null
  const selector = String(item.podSelector ?? '')
  const isCatchAll = selector.startsWith('all pods')

  if (matched === null) {
    return (
      <div className="text-sm text-kb-text-tertiary text-center py-12">
        Couldn't resolve matched pods — pod list lookup failed (RBAC restricted, or invalid selector).
      </div>
    )
  }

  if (matched.length === 0) {
    return (
      <div className="text-sm py-8 px-4 rounded-lg bg-status-warn-dim border border-status-warn/30 space-y-2">
        <div className="font-semibold text-status-warn">
          {isCatchAll
            ? 'Catch-all selector but the namespace has no pods'
            : 'Selector matches no pods in this namespace'}
        </div>
        <p className="text-[12px] text-kb-text-secondary">
          {isCatchAll ? (
            <>
              The policy's empty podSelector targets every pod in
              its namespace, but the namespace itself currently
              has no pods. The policy is inert until workloads are
              deployed.
            </>
          ) : (
            <>
              The policy declares a podSelector but no pod in its
              namespace matches it right now. Common causes: a
              typo in <code className="font-mono text-kb-text-primary">matchLabels</code>,
              or the target workload was renamed or deleted
              without cleaning up the matching policy. Verify with{' '}
              <code className="font-mono text-kb-text-primary">
                kubectl get pods -n {String(item.namespace ?? '')} --show-labels
              </code>
              .
            </>
          )}
        </p>
      </div>
    )
  }

  return (
    <Section title={`Pods matched (${matched.length})`}>
      <table className="w-full text-[11px]">
        <thead>
          <tr className="text-kb-text-tertiary text-left">
            <th className="pb-2 font-normal">Name</th>
            <th className="pb-2 font-normal">Namespace</th>
          </tr>
        </thead>
        <tbody>
          {matched.map((p) => (
            <tr key={`${p.namespace}/${p.name}`} className="border-t border-kb-border">
              <td className="py-1.5">
                <Link
                  to={`/pods/${p.namespace}/${p.name}`}
                  className="text-kb-accent hover:underline font-mono"
                >
                  {p.name}
                </Link>
              </td>
              <td className="py-1.5 text-kb-text-secondary font-mono">{p.namespace}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Section>
  )
}

function NodePodsTab({ nodeName }: { nodeName: string }) {
  const { data, isLoading, error } = useResources('pods', { node: nodeName, limit: 200 })

  if (isLoading) return <LoadingSpinner />
  if (error) return <ErrorState message={error.message} />

  const pods = data?.items ?? []
  if (pods.length === 0) {
    return <div className="text-sm text-kb-text-tertiary text-center py-12">No pods found on this node</div>
  }

  return (
    <Section title={`Pods on ${nodeName} (${pods.length})`}>
      <table className="w-full text-[11px]">
        <thead>
          <tr className="text-kb-text-tertiary text-left">
            <th className="pb-2 font-normal">Name</th>
            <th className="pb-2 font-normal">Namespace</th>
            <th className="pb-2 font-normal">Ready</th>
            <th className="pb-2 font-normal">Status</th>
            <th className="pb-2 font-normal pr-6">CPU</th>
            <th className="pb-2 font-normal pl-2">Memory</th>
            <th className="pb-2 font-normal">Restarts</th>
            <th className="pb-2 font-normal">IP</th>
            <th className="pb-2 font-normal">Age</th>
          </tr>
        </thead>
        <tbody className="text-kb-text-secondary">
          {pods.map((pod: ResourceItem, i: number) => (
            <tr key={i} className="border-t border-kb-border">
              <td className="py-2"><ResourceLink name={pod.name} namespace={pod.namespace} resourceType="pods" /></td>
              <td className="py-2 font-mono text-kb-text-tertiary">{String(pod.namespace ?? '—')}</td>
              <td className="py-2">{(() => { const val = String(pod.ready ?? '0/0'); const [r, t] = val.split('/'); return <StatusBadge status={r === t && t !== '0' ? 'Running' : 'Warning'} label={val} /> })()}</td>
              <td className="py-2"><StatusBadge status={pod.status} /></td>
              <td className="py-2 w-36 pr-6">
                <ResourceUsageCell usage={Number(pod.cpuUsage ?? 0)} request={Number(pod.cpuRequest ?? 0)} limit={Number(pod.cpuLimit ?? 0)} percent={Number(pod.cpuPercent ?? 0)} type="cpu" hasMetrics={pod.cpuUsage !== undefined || pod.memoryUsage !== undefined} />
              </td>
              <td className="py-2 w-36 pl-2">
                <ResourceUsageCell usage={Number(pod.memoryUsage ?? 0)} request={Number(pod.memoryRequest ?? 0)} limit={Number(pod.memoryLimit ?? 0)} percent={Number(pod.memoryPercent ?? 0)} type="memory" hasMetrics={pod.cpuUsage !== undefined || pod.memoryUsage !== undefined} />
              </td>
              <td className="py-2">
                <RestartHistorySparkline
                  namespace={String(pod.namespace)}
                  pod={String(pod.name)}
                  variant="badge"
                  lifetimeCount={Number(pod.restarts ?? 0)}
                />
              </td>
              <td className="py-2 font-mono text-kb-text-secondary">{String(pod.ip ?? '—')}</td>
              <td className="py-2 font-mono text-kb-text-tertiary">{pod.createdAt ? formatAge(pod.createdAt) : '-'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Section>
  )
}

// ─── History Tab (Deployments) ───────────────────────────────────

function CronJobJobsTab({ namespace, name }: { namespace: string; name: string }) {
  const { data, isLoading, error } = useCronJobJobs(namespace, name)

  if (isLoading) return <LoadingSpinner />
  if (error) return <ErrorState message={error.message} />

  const jobs = data?.items ?? []
  if (jobs.length === 0) return <div className="text-sm text-kb-text-tertiary text-center py-12">No jobs found</div>

  return (
    <Section title="Jobs">
      <table className="w-full text-[11px]">
        <thead>
          <tr className="text-kb-text-tertiary text-left">
            <th className="pb-2 font-normal">Name</th>
            <th className="pb-2 font-normal">Status</th>
            <th className="pb-2 font-normal">Completions</th>
            <th className="pb-2 font-normal">Duration</th>
            <th className="pb-2 font-normal">Age</th>
          </tr>
        </thead>
        <tbody className="text-kb-text-secondary">
          {jobs.map((job, i) => (
            <tr key={i} className="border-t border-kb-border">
              <td className="py-2"><ResourceLink name={job.name} namespace={job.namespace} resourceType="jobs" /></td>
              <td className="py-2"><StatusBadge status={job.status} /></td>
              <td className="py-2 font-mono">{String(job.completions ?? '—')}</td>
              <td className="py-2 font-mono">{String(job.duration ?? '—')}</td>
              <td className="py-2 font-mono text-kb-text-tertiary">{job.createdAt ? formatAge(job.createdAt) : '-'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Section>
  )
}

function HistoryTab({ namespace, name }: { namespace: string; name: string }) {
  const { data, isLoading, error } = useDeploymentHistory(namespace, name)

  if (isLoading) return <LoadingSpinner />
  if (error) return <ErrorState message={error.message} />

  const items = data?.items ?? []
  if (items.length === 0) return <div className="text-sm text-kb-text-tertiary text-center py-12">No revision history found</div>

  return (
    <Section title="Revision History">
      <table className="w-full text-[11px]">
        <thead>
          <tr className="text-kb-text-tertiary text-left">
            <th className="pb-2 font-normal">Revision</th>
            <th className="pb-2 font-normal">ReplicaSet</th>
            <th className="pb-2 font-normal">Image</th>
            <th className="pb-2 font-normal">Replicas</th>
            <th className="pb-2 font-normal">Status</th>
            <th className="pb-2 font-normal">Created</th>
          </tr>
        </thead>
        <tbody className="text-kb-text-secondary">
          {items.map((item, i) => {
            const replicas = Number(item.replicas ?? 0)
            const readyReplicas = Number(item.readyReplicas ?? 0)
            const isActive = replicas > 0
            return (
              <tr key={i} className={`border-t border-kb-border ${isActive ? 'bg-status-ok/5' : ''}`}>
                <td className="py-2">
                  <span className="font-mono">{String(item.revision ?? i + 1)}</span>
                  {isActive && (
                    <span className="ml-2 px-1.5 py-0.5 rounded text-[9px] font-medium bg-status-ok/20 text-status-ok">Active</span>
                  )}
                </td>
                <td className="py-2">
                  <ResourceLink name={item.name} namespace={item.namespace} resourceType="replicasets" />
                </td>
                <td className="py-2 font-mono text-kb-text-tertiary max-w-xs truncate">{String(item.image ?? '-')}</td>
                <td className="py-2 font-mono">{readyReplicas}/{replicas}</td>
                <td className="py-2"><StatusBadge status={isActive ? 'Running' : 'Terminated'} label={isActive ? 'Active' : 'Scaled down'} /></td>
                <td className="py-2 font-mono text-kb-text-tertiary">{item.createdAt ? formatAge(item.createdAt) : '-'}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </Section>
  )
}

function WorkloadHistoryTab({ type, namespace, name }: { type: string; namespace: string; name: string }) {
  const { data, isLoading, error } = useWorkloadHistory(type, namespace, name)

  if (isLoading) return <LoadingSpinner />
  if (error) return <ErrorState message={error.message} />

  const items = data?.items ?? []
  if (items.length === 0) return <div className="text-sm text-kb-text-tertiary text-center py-12">No revision history found</div>

  return (
    <Section title="Revision History (ControllerRevisions)">
      <table className="w-full text-[11px]">
        <thead>
          <tr className="text-kb-text-tertiary text-left">
            <th className="pb-2 font-normal">Revision</th>
            <th className="pb-2 font-normal">Name</th>
            <th className="pb-2 font-normal">Age</th>
          </tr>
        </thead>
        <tbody className="text-kb-text-secondary">
          {items.map((item, i) => {
            const isLatest = i === 0
            return (
              <tr key={i} className={`border-t border-kb-border ${isLatest ? 'bg-status-ok/5' : ''}`}>
                <td className="py-2">
                  <span className="font-mono">{String(item.revision ?? '')}</span>
                  {isLatest && (
                    <span className="ml-2 px-1.5 py-0.5 rounded text-[9px] font-medium bg-status-ok/20 text-status-ok">Current</span>
                  )}
                </td>
                <td className="py-2 font-mono">{String(item.name ?? '')}</td>
                <td className="py-2 font-mono text-kb-text-tertiary">{item.createdAt ? formatAge(String(item.createdAt)) : '-'}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </Section>
  )
}

// ─── Main Component ──────────────────────────────────────────────

export function ResourceDetailPage() {
  const { type = '', namespace = '', name = '' } = useParams<{ type: string; namespace: string; name: string }>()
  // A first segment that is no resource type is an address that does not
  // exist, not a resource: no request (an empty type disables the query) and
  // the 404 page below, after the hooks.
  const knownType = isResourceDetailType(type)
  const { data: item, isLoading, error, refetch, dataUpdatedAt, isFetching } = useResourceDetail(knownType ? type : '', namespace, name)
  // Tab is URL-driven (?tab=pods etc.) so deep links from the Copilot's
  // ActionProposalCard land directly on the right view. Default is "overview".
  const [searchParams, setSearchParams] = useSearchParams()
  const activeTab = searchParams.get('tab') ?? 'overview'
  const setActiveTab = (tab: string) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        if (tab === 'overview') next.delete('tab')
        else next.set('tab', tab)
        return next
      },
      { replace: true },
    )
  }
  const [showDescribe, setShowDescribe] = useState(false)
  const [showRestart, setShowRestart] = useState(false)
  // showScale opens the ScaleModal (post-refactor: was a popover, now
  // a modal so it can be triggered from the Actions menu without an
  // anchor mismatch). scaleValue is gone — the modal manages its own
  // input state, seeded from currentReplicas.
  const [showScale, setShowScale] = useState(false)
  const [actionLoading, setActionLoading] = useState<string | null>(null)
  const [showDelete, setShowDelete] = useState(false)
  const [showSetImage, setShowSetImage] = useState(false)
  const [showSetResources, setShowSetResources] = useState(false)
  const [showSetEnv, setShowSetEnv] = useState(false)
  const [showEditMetadata, setShowEditMetadata] = useState(false)
  const [showSecretReveal, setShowSecretReveal] = useState(false)
  // showRollback carries the target revision so the modal can render
  // before/after diffs without re-fetching. null = closed. Cut 4
  // implements the modal; this Cut 3 just plumbs the open trigger.
  const [showRollback, setShowRollback] = useState<{ revision: number } | null>(null)
  // CronJob actions: trigger opens a small modal; suspend/resume
  // are single-action mutations with their own loading state
  // tracked via actionLoading (so the existing Restart/Scale state
  // doesn't conflict).
  const [showTrigger, setShowTrigger] = useState(false)
  // Drain opens the existing DrainModal — same component the
  // Nodes list uses. State lives on the detail page so the modal
  // mounts at this level rather than per-button.
  const [showDrain, setShowDrain] = useState(false)
  // Evict opens EvictPodModal — pod-only graceful removal via the
  // policy/v1 Eviction API. Mounted at this level so the dialog
  // sits on top of the toolbar regardless of which tab is active.
  const [showEvict, setShowEvict] = useState(false)
  const [showDebug, setShowDebug] = useState(false)
  // Surfaced when a cluster-mutation action returns 4xx/5xx — replaces
  // the bare alert() that used to dump raw apiserver text. The toast
  // detects agentRbacForbidden and offers a 1-click jump to the
  // Integrations page so the operator can switch the agent's tier.
  const [mutationError, setMutationError] = useState<{ err: unknown; action: string } | null>(null)
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const { hasRole } = useAuth()
  const canEdit = hasRole('editor')
  const canDelete = hasRole('admin')

  // Tab state lives in the URL so changing resource (different path) starts
  // fresh without an explicit reset. If the previous URL had ?tab=, that's
  // dropped naturally on navigation.

  if (!knownType) return <NotFoundPage />
  if (isLoading) return <LoadingSpinner />
  // Only show full-screen error when we have NO data to render.
  // If we previously loaded `item` and a subsequent refetch failed
  // (transient backend hiccup, informer cache lost a watch event,
  // brief 404 between create-and-observe), keep showing the cached
  // data instead of yanking the operator out of their workflow.
  // The DataFreshnessIndicator already exposes refetch/error state
  // to the user; no need to bulldoze the page for a temporary blip.
  if (!item) return <ErrorState message={error?.message ?? 'Resource not found'} onRetry={() => refetch()} />

  const tabs = getTabsForResource(type, item)
  const parentLabel = resourceLabels[type] || type
  const parentPath = `/${type}`

  // Toolbar Actions ▾ menu items — built per-kind. Primary actions
  // (Restart, Set image for workloads; Trigger/Suspend for cronjobs;
  // Cordon/Drain for nodes; Reveal for secrets) stay inline in the
  // toolbar; the writes below are the second-tier actions that pile
  // up otherwise. Edit metadata is universal — when it's the ONLY
  // item, the toolbar promotes it inline instead of showing a sad
  // single-entry dropdown.
  const isWorkload = type === 'deployments' || type === 'statefulsets' || type === 'daemonsets'
  const isPaused = (item as unknown as { paused?: boolean })?.paused === true
  const menuItems: ActionItem[] = []
  if (type === 'deployments' || type === 'statefulsets') {
    menuItems.push({
      id: 'scale',
      label: 'Scale',
      icon: ArrowUpDown,
      disabled: !canEdit,
      hint: !canEdit ? 'Editor role required' : undefined,
      onClick: () => setShowScale(true),
    })
  }
  if (isWorkload) {
    menuItems.push({
      id: 'set-resources',
      label: 'Set resources',
      icon: Cpu,
      disabled: !canEdit,
      hint: !canEdit ? 'Editor role required' : undefined,
      onClick: () => setShowSetResources(true),
    })
    menuItems.push({
      id: 'set-env',
      label: 'Set env',
      icon: Variable,
      disabled: !canEdit,
      hint: !canEdit ? 'Editor role required' : undefined,
      onClick: () => setShowSetEnv(true),
    })
  }
  if (type === 'deployments') {
    menuItems.push(
      isPaused
        ? {
            id: 'rollout-resume',
            label: 'Resume rollout',
            icon: Play,
            variant: 'success',
            disabled: !canEdit || actionLoading === 'rollout-resume',
            hint: !canEdit ? 'Editor role required' : 'Resume rollout — kubectl rollout resume',
            onClick: async () => {
              setActionLoading('rollout-resume')
              try {
                const res = await api.resumeRollout(type, namespace, name, 'ui')
                if (res.deployment) {
                  queryClient.setQueryData(['resource-detail', type, namespace, name], res.deployment)
                }
                queryClient.setQueriesData<{ items: ResourceItem[] }>(
                  { queryKey: ['resources', 'deployments'] },
                  (old) => {
                    if (!old) return old
                    return {
                      ...old,
                      items: old.items.map((d) =>
                        d.name === name && d.namespace === namespace ? { ...d, paused: false } : d,
                      ),
                    }
                  },
                )
              } catch (err) {
                queryClient.refetchQueries({ queryKey: ['resources', 'deployments'], type: 'active' })
                setMutationError({ err, action: 'Resume rollout' })
              } finally {
                setActionLoading(null)
              }
            },
          }
        : {
            id: 'rollout-pause',
            label: 'Pause rollout',
            icon: Pause,
            disabled: !canEdit || actionLoading === 'rollout-pause',
            hint: !canEdit ? 'Editor role required' : 'Pause rollout — kubectl rollout pause',
            onClick: async () => {
              setActionLoading('rollout-pause')
              try {
                const res = await api.pauseRollout(type, namespace, name, 'ui')
                if (res.deployment) {
                  queryClient.setQueryData(['resource-detail', type, namespace, name], res.deployment)
                }
                queryClient.setQueriesData<{ items: ResourceItem[] }>(
                  { queryKey: ['resources', 'deployments'] },
                  (old) => {
                    if (!old) return old
                    return {
                      ...old,
                      items: old.items.map((d) =>
                        d.name === name && d.namespace === namespace ? { ...d, paused: true } : d,
                      ),
                    }
                  },
                )
              } catch (err) {
                queryClient.refetchQueries({ queryKey: ['resources', 'deployments'], type: 'active' })
                setMutationError({ err, action: 'Pause rollout' })
              } finally {
                setActionLoading(null)
              }
            },
          },
    )
  }
  // Evict pod — graceful removal that respects PodDisruptionBudgets.
  // Sits in the menu (not inline) because operators reach for it less
  // often than Restart, and pairing it with Edit metadata keeps the
  // toolbar uncluttered. Separator above visually groups it apart
  // from the universal "metadata" item below.
  if (type === 'pods') {
    menuItems.push({
      id: 'evict-pod',
      label: 'Evict pod',
      icon: LogOut,
      disabled: !canEdit,
      hint: !canEdit ? 'Editor role required' : 'Evict respects PodDisruptionBudgets (policy/v1 Eviction API)',
      onClick: () => setShowEvict(true),
    })
    // Debug — Item 4 / C1 from the pod-actions audit. Sits next to
    // Evict in the menu because both are "operate on the running pod
    // without restarting it"; Restart already lives inline in the
    // toolbar so the menu is reserved for the less-frequent verbs.
    menuItems.push({
      id: 'debug-pod',
      label: 'Debug',
      icon: Bug,
      disabled: !canEdit,
      hint: !canEdit
        ? 'Editor role required'
        : 'Spawn an ephemeral debug container. Useful for distroless / scratch images where exec has no shell.',
      onClick: () => setShowDebug(true),
    })
  }
  // Edit metadata — universal across all kinds, always last in the
  // menu. When this is the ONLY item, the toolbar promotes it inline
  // (see render branch below) so the operator doesn't pay a click
  // for a single-entry dropdown.
  menuItems.push({
    id: 'edit-metadata',
    label: 'Edit metadata',
    icon: Tag,
    disabled: !canEdit,
    hint: !canEdit ? 'Editor role required' : 'Edit labels and annotations (kubectl label / annotate)',
    onClick: () => setShowEditMetadata(true),
    separator: isWorkload || type === 'pods', // visually group "metadata" apart from kind-specific writes above
  })

  function renderTab() {
    const tab = tabs.find(t => t.id === activeTab)
    if (tab?.soon) {
      return <ComingSoon title={`${tab.label} — Coming Soon`} description="This feature will be available in a future update." />
    }
    switch (activeTab) {
      case 'overview': return <OverviewTab type={type} item={item!} />
      case 'containers': return <ContainersTab item={item!} />
      case 'yaml': return <YAMLTab type={type} namespace={namespace} name={name} canEdit={canEdit} />
      case 'logs': return <LogsTab namespace={namespace} name={name} item={item!} />
      case 'volumes': return <VolumesTab item={item!} />
      case 'related': return <RelatedTab type={type} item={item!} />
      case 'events': return <EventsTab type={type} namespace={namespace} name={name} />
      case 'monitor': return <MonitorTab type={type} item={item!} />
      case 'deploy-pods': return <DeploymentPodsTab key={`${namespace}/${name}`} namespace={namespace} name={name} />
      case 'deploy-logs': return <DeploymentLogsTab namespace={namespace} name={name} />
      case 'sts-pods': return <StatefulSetPodsTab key={`${namespace}/${name}`} namespace={namespace} name={name} />
      case 'sts-logs': return <StatefulSetLogsTab namespace={namespace} name={name} />
      case 'ds-pods': return <DaemonSetPodsTab key={`${namespace}/${name}`} namespace={namespace} name={name} />
      case 'ds-logs': return <DaemonSetLogsTab namespace={namespace} name={name} />
      case 'job-pods': return <JobPodsTab key={`${namespace}/${name}`} namespace={namespace} name={name} />
      case 'node-pods': return <NodePodsTab nodeName={name} />
      case 'np-matched-pods': return <NetworkPolicyMatchedPodsTab item={item!} />
      case 'job-logs': return <JobLogsTab namespace={namespace} name={name} />
      case 'history':
        if (type === 'deployments' || type === 'statefulsets' || type === 'daemonsets') {
          return (
            <RevisionTimeline
              type={type as 'deployments' | 'statefulsets' | 'daemonsets'}
              namespace={namespace}
              name={name}
              canEdit={canEdit}
              onRollback={(rev) => setShowRollback({ revision: rev })}
            />
          )
        }
        // Other workload kinds keep the legacy view (for now this
        // path is unused — only the three kinds above expose History).
        if (type === 'deployments') return <HistoryTab namespace={namespace} name={name} />
        return <WorkloadHistoryTab type={type} namespace={namespace} name={name} />
      case 'cronjob-jobs': return <CronJobJobsTab namespace={namespace} name={name} />
      case 'files': return <FilesTab namespace={namespace} name={name} item={item!} />
      case 'terminal':
        if (type === 'pods') return <TerminalTab namespace={namespace} name={name} item={item!} />
        if (type === 'deployments') return <DeploymentTerminalTab namespace={namespace} name={name} />
        if (type === 'statefulsets') return <StatefulSetTerminalTab namespace={namespace} name={name} />
        if (type === 'daemonsets') return <DaemonSetTerminalTab namespace={namespace} name={name} />
        return null
      default: return <ComingSoon title="Coming Soon" description="This feature will be available in a future update." />
    }
  }

  return (
    <div className="space-y-4">
      {/* Breadcrumb */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 text-[11px] font-mono text-kb-text-tertiary">
          <Link to={parentPath} className="hover:text-kb-text-primary transition-colors">{parentLabel}</Link>
          <ChevronRight size={12} />
          {item.namespace && (
            <>
              <span>{item.namespace}</span>
              <ChevronRight size={12} />
            </>
          )}
          <span className="text-kb-text-primary">{item.name}</span>
        </div>
        <DataFreshnessIndicator dataUpdatedAt={dataUpdatedAt} isFetching={isFetching} />
      </div>

      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-lg font-semibold text-kb-text-primary">{item.name}</h1>
            {/* SchedulingDisabled badge for cordoned nodes — surfaces
                state at the top of the detail page instead of buried
                in the allocation card. Mirrors the badge on the
                Nodes list cards so the visual language is consistent. */}
            {type === 'nodes' && (item as unknown as { unschedulable?: boolean }).unschedulable === true && (
              <span
                className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-status-warn-dim text-status-warn uppercase tracking-wide whitespace-nowrap"
                title="Node is cordoned — new pods will not be scheduled here"
              >
                SchedulingDisabled
              </span>
            )}
            {/* CronJob suspended badge — same visual language as
                SchedulingDisabled so the operator scans for "this
                resource is in a paused/restricted state" the same
                way across resource types. */}
            {type === 'cronjobs' && (item as unknown as { suspend?: boolean }).suspend === true && (
              <span
                className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-status-warn-dim text-status-warn uppercase tracking-wide whitespace-nowrap"
                title="CronJob is suspended — scheduled runs will not fire until you resume"
              >
                Suspended
              </span>
            )}
            {/* Deployment rollout-paused badge — same visual language
                as SchedulingDisabled / Suspended (Tier 2 #5). Surfaces
                the paused state at the top of the page so the operator
                doesn't have to dig into the YAML to know the
                Deployment controller is frozen. */}
            {type === 'deployments' && (item as unknown as { paused?: boolean }).paused === true && (
              <span
                className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-status-warn-dim text-status-warn uppercase tracking-wide whitespace-nowrap"
                title="Deployment rollout is paused — the deployment controller is not reconciling. Existing pods continue running. Resume to roll forward, or rollback to revert."
              >
                Rollout paused
              </span>
            )}
          </div>
          {item.namespace && <div className="text-xs text-kb-text-tertiary font-mono">Namespace: {item.namespace}</div>}
        </div>
        <div className="flex gap-2 items-center">
          {/* Persistent Ask Copilot — uses the resource_inquiry
              trigger which tailors the prompt to the active tab
              ("interpret these metrics" on Monitor, "summarize log
              errors" on Logs, etc.) without the user spelling it
              out. Always visible so the operator doesn't have to
              wonder whether this resource type is supported. */}
          <AskCopilotButton
            variant="text"
            label="Ask Kobi"
            payload={{
              type: 'resource_inquiry',
              resource: {
                kind: routeToKind[type] ?? type,
                namespace: item.namespace ?? '',
                name: item.name,
                activeTab,
                summary: {
                  ...(item.status ? { status: String(item.status) } : {}),
                  ...(item.ready ? { ready: String(item.ready) } : {}),
                  ...(item.replicas !== undefined ? { replicas: Number(item.replicas) } : {}),
                  ...(item.restarts !== undefined ? { restarts: Number(item.restarts) } : {}),
                  ...(item.age ? { age: String(item.age) } : {}),
                  ...(type === 'services' && item.type ? { serviceType: String(item.type) } : {}),
                  ...(type === 'services' && item.clusterIP ? { clusterIP: String(item.clusterIP) } : {}),
                  ...(type === 'nodes' && item.kubeletVersion ? { kubeletVersion: String(item.kubeletVersion) } : {}),
                  ...(type === 'nodes' && item.osImage ? { osImage: String(item.osImage) } : {}),
                },
              },
            }}
          />
          <button
            onClick={() => refetch()}
            title="Refetch this resource from the apiserver"
            className="px-3 py-1.5 text-xs bg-kb-card border border-kb-border rounded-lg hover:bg-kb-card-hover transition-colors text-kb-text-secondary flex items-center gap-1.5"
          >
            <RefreshCw className="w-3 h-3" />
            Refresh
          </button>
          <button
            onClick={() => setShowDescribe(!showDescribe)}
            title="Open kubectl describe output for this resource"
            className={`px-3 py-1.5 text-xs border rounded-lg transition-colors flex items-center gap-1.5 ${
              showDescribe
                ? 'bg-status-info-dim border-status-info/20 text-status-info'
                : 'bg-kb-card border-kb-border text-kb-text-secondary hover:bg-kb-card-hover'
            }`}
          >
            <FileText className="w-3 h-3" />
            Describe
          </button>
          {/* Workload write actions — Set image kept inline as the most-
              used "deploy a new version" verb. Restart stays inline below.
              Scale, Set resources, Set env, Pause/Resume rollout, Edit
              metadata all moved into the Actions ▾ menu (computed below). */}
          {['deployments', 'statefulsets', 'daemonsets'].includes(type) && (
            <button
              onClick={() => { setShowSetImage(true); setShowRestart(false); setShowScale(false) }}
              disabled={!canEdit}
              title={!canEdit ? 'Editor role required' : 'Set container image (kubectl set image)'}
              className="px-3 py-1.5 text-xs bg-kb-card border border-kb-border rounded-lg text-kb-text-secondary hover:bg-kb-card-hover transition-colors flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <ImageIcon className="w-3 h-3" />
              Set image
            </button>
          )}
          {/* Set resources / Set env / Pause-Resume rollout — moved
              into the Actions ▾ menu (rendered below, before Delete).
              See PRIMARY_ACTIONS_BY_TYPE design in the toolbar refactor. */}
          {['deployments', 'statefulsets', 'daemonsets'].includes(type) && (
            <div className="relative">
              <button
                onClick={() => { setShowRestart(!showRestart); setShowScale(false) }}
                disabled={actionLoading === 'restart' || !canEdit}
                title={!canEdit ? 'Editor role required' : undefined}
                className={`px-3 py-1.5 text-xs border rounded-lg transition-colors flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed ${
                  showRestart ? 'bg-status-warn-dim border-status-warn/20 text-status-warn' : 'bg-kb-card border-kb-border text-kb-text-secondary hover:bg-kb-card-hover'
                }`}
              >
                <RotateCw className={`w-3 h-3 ${actionLoading === 'restart' ? 'animate-spin' : ''}`} />
                Restart
              </button>
              {showRestart && (
                <div className="absolute top-full right-0 mt-1 bg-kb-card border border-kb-border rounded-xl shadow-xl z-50 p-4 w-72">
                  <h4 className="text-sm font-semibold text-kb-text-primary mb-1">
                    Restart {type === 'deployments' ? 'Deployment' : type === 'statefulsets' ? 'StatefulSet' : 'DaemonSet'}
                  </h4>
                  <p className="text-[11px] text-kb-text-tertiary mb-4">
                    This will restart all pods by updating the template with a new restart annotation. This action cannot be undone.
                  </p>
                  <div className="flex gap-2 justify-end">
                    <button
                      onClick={() => setShowRestart(false)}
                      className="px-3 py-1.5 text-xs bg-kb-card border border-kb-border rounded-lg text-kb-text-secondary hover:bg-kb-card-hover transition-colors"
                    >
                      Cancel
                    </button>
                    <button
                      onClick={async () => {
                        setActionLoading('restart')
                        setShowRestart(false)
                        try {
                          const res = await api.restartResource(type, namespace, name)
                          if (res.resource) {
                            queryClient.setQueryData(['resource-detail', type, namespace, name], res.resource)
                          }
                          queryClient.invalidateQueries({ queryKey: ['resources'] })
                        } catch (err) {
                          setMutationError({ err, action: 'Restart' })
                        } finally {
                          setActionLoading(null)
                        }
                      }}
                      className="px-3 py-1.5 text-xs font-medium bg-status-info text-white rounded-lg hover:bg-status-info/90 transition-colors flex items-center gap-1.5"
                    >
                      <RotateCw className="w-3 h-3" />
                      Restart
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
          {/* Pod-specific actions (Phase 3 of Item 4 — Pod actions
              audit). Restart synthesizes "kubectl delete pod"; the
              owning controller recreates it. Evict lives in the
              Actions ▾ menu (added above to menuItems) — graceful
              removal that respects PDBs. Navigation to the owning
              workload is intentionally NOT a toolbar button: the
              Overview tab already surfaces `Owner: Kind/name` as a
              clickable KindNameLink, so a toolbar duplicate would
              just add visual weight without new capability. */}
          {type === 'pods' && (
            <div className="relative">
              <button
                onClick={() => { setShowRestart(!showRestart); setShowScale(false) }}
                disabled={actionLoading === 'restart' || !canEdit}
                title={!canEdit ? 'Editor role required' : 'Restart pod (deletes; controller recreates)'}
                className={`px-3 py-1.5 text-xs border rounded-lg transition-colors flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed ${
                  showRestart ? 'bg-status-warn-dim border-status-warn/20 text-status-warn' : 'bg-kb-card border-kb-border text-kb-text-secondary hover:bg-kb-card-hover'
                }`}
              >
                <RotateCw className={`w-3 h-3 ${actionLoading === 'restart' ? 'animate-spin' : ''}`} />
                Restart
              </button>
              {showRestart && (
                <div className="absolute top-full right-0 mt-1 bg-kb-card border border-kb-border rounded-xl shadow-xl z-50 p-4 w-72">
                  <h4 className="text-sm font-semibold text-kb-text-primary mb-1">Restart pod</h4>
                  <p className="text-[11px] text-kb-text-tertiary mb-4">
                    This pod will be deleted. The owning controller (Deployment, StatefulSet, DaemonSet, Job, or ReplicaSet) recreates it on its next reconcile. Standalone pods without a controller stay deleted.
                  </p>
                  <div className="flex gap-2 justify-end">
                    <button
                      onClick={() => setShowRestart(false)}
                      className="px-3 py-1.5 text-xs bg-kb-card border border-kb-border rounded-lg text-kb-text-secondary hover:bg-kb-card-hover transition-colors"
                    >
                      Cancel
                    </button>
                    <button
                      onClick={async () => {
                        setActionLoading('restart')
                        setShowRestart(false)
                        try {
                          await api.restartResource('pods', namespace, name)
                          // The pod just got deleted, so the local
                          // detail cache is stale. Don't setQueryData
                          // (the response carries resource: null). Just
                          // invalidate the list cache; the WS event +
                          // refetch reconcile from there.
                          queryClient.invalidateQueries({ queryKey: ['resources'] })
                        } catch (err) {
                          setMutationError({ err, action: 'Restart' })
                        } finally {
                          setActionLoading(null)
                        }
                      }}
                      className="px-3 py-1.5 text-xs font-medium bg-status-info text-white rounded-lg hover:bg-status-info/90 transition-colors flex items-center gap-1.5"
                    >
                      <RotateCw className="w-3 h-3" />
                      Restart
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
          {/* Node maintenance — toolbar parity with the Nodes list
              cards. Cordon/Uncordon swaps based on spec.unschedulable;
              Drain opens the same modal the list page uses. */}
          {type === 'nodes' && item && (
            <NodeSchedulabilityToolbarButton node={item} canEdit={canEdit} />
          )}
          {type === 'nodes' && (
            <button
              onClick={() => setShowDrain(true)}
              disabled={!hasRole('admin')}
              title={hasRole('admin') ? 'Evict pods (kubectl drain)' : 'Admin role required'}
              className="px-3 py-1.5 text-xs bg-kb-card border border-kb-border rounded-lg text-kb-text-secondary hover:bg-kb-card-hover transition-colors flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <AlertCircle className="w-3 h-3" />
              Drain…
            </button>
          )}
          {/* CronJob: trigger now / suspend or resume. Trigger
              opens a small modal (jobName + concurrency warning).
              Suspend/Resume are direct mutations — single click.
              The button switches label/icon based on the current
              spec.suspend so the operator never sees both. */}
          {type === 'cronjobs' && (
            <button
              onClick={() => setShowTrigger(true)}
              disabled={!canEdit}
              title={!canEdit ? 'Editor role required' : 'Run a one-off Job from this CronJob (kubectl create job --from=cronjob/X)'}
              className="px-3 py-1.5 text-xs bg-kb-card border border-kb-border rounded-lg text-kb-text-secondary hover:bg-kb-card-hover transition-colors flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Play className="w-3 h-3" />
              Trigger now
            </button>
          )}
          {type === 'cronjobs' && (item as unknown as { suspend?: boolean }).suspend !== true && (
            <button
              onClick={async () => {
                setActionLoading('suspend')
                try {
                  const res = await api.suspendCronJob(namespace, name, 'ui')
                  if (res.cronJob) {
                    queryClient.setQueryData(['resource-detail', type, namespace, name], res.cronJob)
                  }
                  // Optimistic flip across every cronjobs-list cache
                  // entry. We deliberately do NOT call
                  // invalidateQueries afterward — the backend's GET
                  // path reads from the informer cache which can lag
                  // a Patch by a few hundred ms, returning the
                  // pre-patch suspend=false and overriding our
                  // correct optimistic update. The periodic
                  // refetchInterval reconciles drift later. Same
                  // bug + same fix as cordon/uncordon.
                  queryClient.setQueriesData<{ items: ResourceItem[] }>(
                    { queryKey: ['resources', 'cronjobs'] },
                    (old) => {
                      if (!old) return old
                      return {
                        ...old,
                        items: old.items.map((c) =>
                          c.name === name && c.namespace === namespace
                            ? { ...c, suspend: true }
                            : c,
                        ),
                      }
                    },
                  )
                } catch (err) {
                  // On error, refetch to roll back the optimistic
                  // flip — simpler than snapshotting every variant
                  // of the list cache.
                  queryClient.refetchQueries({ queryKey: ['resources', 'cronjobs'], type: 'active' })
                  setMutationError({ err, action: 'Suspend' })
                } finally {
                  setActionLoading(null)
                }
              }}
              disabled={!canEdit || actionLoading === 'suspend'}
              title={!canEdit ? 'Editor role required' : 'Pause the schedule — no new scheduled runs will fire until resumed'}
              className="px-3 py-1.5 text-xs bg-kb-card border border-kb-border rounded-lg text-kb-text-secondary hover:bg-kb-card-hover transition-colors flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Pause className={`w-3 h-3 ${actionLoading === 'suspend' ? 'animate-pulse' : ''}`} />
              Suspend
            </button>
          )}
          {type === 'cronjobs' && (item as unknown as { suspend?: boolean }).suspend === true && (
            <button
              onClick={async () => {
                setActionLoading('resume')
                try {
                  const res = await api.resumeCronJob(namespace, name, 'ui')
                  if (res.cronJob) {
                    queryClient.setQueryData(['resource-detail', type, namespace, name], res.cronJob)
                  }
                  // Same optimistic-flip-no-invalidate dance as
                  // suspend above — see comment there.
                  queryClient.setQueriesData<{ items: ResourceItem[] }>(
                    { queryKey: ['resources', 'cronjobs'] },
                    (old) => {
                      if (!old) return old
                      return {
                        ...old,
                        items: old.items.map((c) =>
                          c.name === name && c.namespace === namespace
                            ? { ...c, suspend: false }
                            : c,
                        ),
                      }
                    },
                  )
                } catch (err) {
                  queryClient.refetchQueries({ queryKey: ['resources', 'cronjobs'], type: 'active' })
                  setMutationError({ err, action: 'Resume' })
                } finally {
                  setActionLoading(null)
                }
              }}
              disabled={!canEdit || actionLoading === 'resume'}
              title={!canEdit ? 'Editor role required' : 'Resume the schedule — scheduled runs will fire again'}
              className="px-3 py-1.5 text-xs bg-status-ok-dim border border-status-ok/30 rounded-lg text-status-ok hover:bg-status-ok/20 transition-colors flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Play className={`w-3 h-3 ${actionLoading === 'resume' ? 'animate-pulse' : ''}`} />
              Resume
            </button>
          )}
          {/* Reveal — Tier 2 #9. Only for Secrets. Editor+ at the
              route level; the backend escalates to Admin for
              production-pattern namespaces. The yellow-warn styling
              telegraphs that this is a sensitive action distinct
              from the routine edit operations next to it. */}
          {type === 'secrets' && (
            <button
              onClick={() => { setShowSecretReveal(true); setShowRestart(false); setShowScale(false) }}
              disabled={!canEdit}
              title={!canEdit ? 'Editor role required' : 'Decode and reveal Secret values (audited; reason required)'}
              className="px-3 py-1.5 text-xs bg-status-warn-dim border border-status-warn/30 rounded-lg text-status-warn hover:bg-status-warn/20 transition-colors flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Eye className="w-3 h-3" />
              Reveal
            </button>
          )}
          {/* Actions ▾ menu — overflow dropdown for the less-frequent
              writes (Scale, Set resources, Set env, Pause/Resume
              rollout, Edit metadata). Computed via menuItems below
              based on kind. When the menu would only have one item
              (eg Pod / Service / ConfigMap with just Edit metadata),
              we render that item inline directly to avoid a sad
              "Actions ▾" dropdown that contains a single thing. */}
          {menuItems.length > 1 ? (
            <ResourceActionsMenu items={menuItems} />
          ) : menuItems.length === 1 ? (
            <button
              onClick={() => { menuItems[0].onClick(); setShowRestart(false); setShowScale(false) }}
              disabled={menuItems[0].disabled}
              title={menuItems[0].hint}
              className="px-3 py-1.5 text-xs bg-kb-card border border-kb-border rounded-lg text-kb-text-secondary hover:bg-kb-card-hover transition-colors flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {(() => {
                const Icon = menuItems[0].icon
                return <Icon className="w-3 h-3" />
              })()}
              {menuItems[0].label}
            </button>
          ) : null}
          <button
            onClick={() => { setShowDelete(true); setShowRestart(false); setShowScale(false) }}
            disabled={!canDelete}
            title={!canDelete ? 'Admin role required' : undefined}
            className="px-3 py-1.5 text-xs bg-status-error-dim border border-status-error/20 rounded-lg text-status-error hover:bg-status-error/20 transition-colors flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-status-error-dim"
          >
            <Trash2 className="w-3 h-3" />
            Delete
          </button>
        </div>
      </div>

      {/* Describe modal */}
      {showDescribe && (
        <DescribeModal type={type} namespace={namespace} name={name} onClose={() => setShowDescribe(false)} />
      )}

      {/* Set image modal */}
      {showSetImage && ['deployments', 'statefulsets', 'daemonsets'].includes(type) && (
        <SetImageModal
          type={type as 'deployments' | 'statefulsets' | 'daemonsets'}
          namespace={namespace}
          name={name}
          resource={item}
          onClose={() => setShowSetImage(false)}
        />
      )}

      {/* Set resources modal — Tier 2 #6 */}
      {showSetResources && ['deployments', 'statefulsets', 'daemonsets'].includes(type) && (
        <SetResourcesModal
          type={type as 'deployments' | 'statefulsets' | 'daemonsets'}
          namespace={namespace}
          name={name}
          resource={item}
          onClose={() => setShowSetResources(false)}
        />
      )}

      {/* Set env modal — Tier 2 #7 */}
      {showSetEnv && ['deployments', 'statefulsets', 'daemonsets'].includes(type) && (
        <SetEnvModal
          type={type as 'deployments' | 'statefulsets' | 'daemonsets'}
          namespace={namespace}
          name={name}
          resource={item}
          onClose={() => setShowSetEnv(false)}
        />
      )}

      {/* Edit metadata modal — Tier 2 #8. Universal across kinds. */}
      {showEditMetadata && (
        <EditMetadataModal
          type={type}
          namespace={namespace}
          name={name}
          resource={item}
          onClose={() => setShowEditMetadata(false)}
        />
      )}

      {/* Secret reveal modal — Tier 2 #9. Only mounts for Secrets. */}
      {showSecretReveal && type === 'secrets' && (
        <SecretRevealModal
          namespace={namespace}
          name={name}
          resource={item}
          onClose={() => setShowSecretReveal(false)}
        />
      )}

      {/* Scale modal — Tier 1 (refactored). Used to be an inline
          toolbar popover; moved into a modal so the Actions ▾ menu
          item has a clean trigger. */}
      {showScale && (type === 'deployments' || type === 'statefulsets') && (
        <ScaleModal
          type={type as 'deployments' | 'statefulsets'}
          namespace={namespace}
          name={name}
          currentReplicas={Number(item.replicas ?? 1)}
          onClose={() => setShowScale(false)}
        />
      )}

      {/* Rollback confirmation modal */}
      {showRollback && ['deployments', 'statefulsets', 'daemonsets'].includes(type) && (
        <RollbackModal
          type={type as 'deployments' | 'statefulsets' | 'daemonsets'}
          namespace={namespace}
          name={name}
          targetRevision={showRollback.revision}
          resource={item}
          onClose={() => setShowRollback(null)}
        />
      )}

      {/* CronJob trigger modal */}
      {showTrigger && type === 'cronjobs' && item && (
        <CronJobTriggerModal
          cronJob={item}
          onClose={() => setShowTrigger(false)}
        />
      )}

      {/* Node drain modal — same component the Nodes list page
          uses. Mounted here only for type=nodes so the show/hide
          state doesn't leak across resource types. */}
      {showDrain && type === 'nodes' && item && (
        <DrainModal node={item} onClose={() => setShowDrain(false)} />
      )}

      {/* Pod eviction modal — Phase 3 of Item 4. Mounted only when
          type=pods so the dialog state doesn't leak across resource
          types. */}
      {showEvict && type === 'pods' && (
        <EvictPodModal
          namespace={namespace}
          name={name}
          onClose={() => setShowEvict(false)}
          onEvicted={() => {
            setShowEvict(false)
            queryClient.invalidateQueries({ queryKey: ['resources'] })
            // After eviction the pod is gone — navigate to the pods
            // list rather than 404 on the now-deleted detail page.
            navigate('/pods')
          }}
        />
      )}

      {/* Pod debug modal — Item 4 / C1. Spawns an ephemeral container
          and routes to the Terminal tab with the new container
          pre-selected via URL param (`?tab=terminal&container=…`).
          The Terminal tab reads `container` from useSearchParams to
          override its default first-container selection on mount. */}
      {showDebug && type === 'pods' && item && (
        <DebugPodModal
          namespace={namespace}
          name={name}
          item={item}
          onClose={() => setShowDebug(false)}
          onSpawned={(ephemeralName) => {
            setShowDebug(false)
            // Invalidate the detail query so item.containers refetches
            // with the new ephemeral container appended (backend
            // surfaces it via containerSpecs() per spec #09 V2 / C1).
            queryClient.invalidateQueries({ queryKey: ['resource', type, namespace, name] })
            // Navigate to Terminal tab; the URL param tells the
            // Terminal tab which container to pre-select on mount.
            const next = new URLSearchParams(searchParams)
            next.set('tab', 'terminal')
            next.set('container', ephemeralName)
            setSearchParams(next, { replace: false })
          }}
        />
      )}

      {/* Delete modal */}
      {showDelete && (
        <DeleteModal
          type={type}
          namespace={namespace}
          name={item.name}
          onClose={() => setShowDelete(false)}
          onDeleted={() => {
            queryClient.invalidateQueries({ queryKey: ['resources'] })
            // Detail pages accept both the full kind and the alias as
            // their :type URL param, but list routes are alias-only —
            // navigate via canonicalListRoute so a PVC opened at
            // /persistentvolumeclaims/... still lands on /pvcs after
            // delete instead of a 404'd /persistentvolumeclaims.
            navigate(`/${canonicalListRoute(type)}`)
          }}
        />
      )}

      {/* Mutation error toast — fixed bottom-right; replaces the
          old alert() calls for restart/scale/etc. */}
      {mutationError && (
        <MutationErrorToast
          error={mutationError.err}
          action={mutationError.action}
          onDismiss={() => setMutationError(null)}
        />
      )}

      {/* Tabs */}
      <div className="flex gap-1 border-b border-kb-border">
        {tabs.map(tab => (
          <button
            key={tab.id}
            onClick={() => !tab.soon ? setActiveTab(tab.id) : setActiveTab(tab.id)}
            className={`px-3 py-2 text-xs font-semibold transition-colors relative ${
              activeTab === tab.id
                ? 'text-kb-accent border-b-2 border-kb-accent -mb-px'
                : 'text-kb-text-secondary hover:text-kb-text-primary'
            }`}
          >
            {tab.label}
            {tab.count != null && (
              <span className="ml-1.5 px-1.5 py-0.5 rounded-full text-[9px] bg-kb-elevated">{tab.count}</span>
            )}
            {tab.soon && (
              <span className="ml-1 text-[8px] opacity-50">SOON</span>
            )}
          </button>
        ))}
      </div>

      {/* Tab Content */}
      {renderTab()}
    </div>
  )
}
