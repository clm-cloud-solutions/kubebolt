import { useQuery } from '@tanstack/react-query'
import { api } from '@/services/api'
import type { ClusterOverview } from '@/types/kubernetes'

// useRightSizing reads the right-sizing recommendations from the backend
// (GET /right-sizing, engine in apps/api/internal/rightsizing).
//
// The rules used to be computed here, in the browser. Kobi's get_right_sizing
// needs the same answer, and two copies in two languages drift — so the
// engine moved to the backend once and every surface reads it: the Capacity
// strip and panel, the Overview efficiency band, and the Cost page. They all
// share this queryKey, so they dedupe into one request.
//
// Each container is measured on the busiest pod of its workload over 7 days:
// the CPU P95 and the memory peak (finding #115). Every value is per pod; a
// total is the value × pods. Rules (per container, CPU and memory
// independently) — documented in full in the Go package:
//   1. NEAR-LIMIT  usage ≥ 0.8 × limit                           → critical
//   2. UNDER       usage above the request                       → warning
//   3. OVER-PROV   usage < 0.5 × request (cut by half at most)   → warning
//   4. NO-SPECS    no request, no limit, usage above the floor   → info
// A change smaller than 50m / 100Mi per pod is not suggested.
//
// NOTE on money: the totals are reclaimable cores/bytes, not $/mo. Currency
// needs per-node pricing (OpenCost; useClusterCost converts).

export type Severity = 'critical' | 'warning' | 'info'
export type ResourceState = 'near-limit' | 'under' | 'over' | 'no-specs' | 'ok'

// One resource of one container in one pod, or of the whole pod (the
// containers added up). CPU in millicores, memory in bytes.
export interface ResourceFinding {
  request: number
  limit: number
  p95: number
  // The most the busiest pod used in the window; memory only.
  peak?: number
  // The most urgent state when more than one applies (near-limit and under).
  state: ResourceState
  // The new request (under, over, no-specs) and the new limit (near-limit);
  // absent when that value stays.
  suggestRequest?: number
  suggestLimit?: number
  // The usage would allow less, and the cut was held to half the request:
  // a later plan can go further.
  capped?: boolean
}

export interface ContainerRecommendation {
  name: string
  cpu: ResourceFinding
  mem: ResourceFinding
}

export interface Recommendation {
  namespace: string
  kind: string
  name: string
  severity: Severity
  reason: string
  // How many pods the workload runs: every value is per pod.
  pods: number
  // One pod's containers added up.
  cpu: ResourceFinding
  mem: ResourceFinding
  containers: ContainerRecommendation[]
  // The cloud provider that reconciles the workload (aks, eks, gke,
  // addon-manager): nobody else can resize it, so its change is not in the
  // totals (P17, plans-12).
  managedBy?: string
}

export interface RightSizingTotals {
  count: number
  // What lowering the over-provisioned requests hands back, over every pod.
  // The provider's workloads are left out (providerManaged counts them).
  reclaimCpuMilli: number
  reclaimMemBytes: number
  // What raising the requests under their usage reserves, apart (P33).
  addCpuMilli?: number
  addMemBytes?: number
  providerManaged?: number
}

// requestChange is what one finding's new request hands back (over) or adds
// (under), per pod — the Go engine's RequestChange.
export function requestChange(f: ResourceFinding): { freed: number; added: number } {
  const sug = f.suggestRequest ?? 0
  if (f.state === 'over') return { freed: f.request - sug, added: 0 }
  if (f.state === 'under' || (f.state === 'near-limit' && f.request > 0 && sug > f.request)) {
    return { freed: 0, added: sug - f.request }
  }
  return { freed: 0, added: 0 }
}

// recChange is what a recommendation frees and adds over every pod and
// container: CPU in millicores, memory in bytes.
export function recChange(rec: Recommendation): {
  freedCpu: number; freedMem: number; addedCpu: number; addedMem: number
} {
  const out = { freedCpu: 0, freedMem: 0, addedCpu: 0, addedMem: 0 }
  const pods = rec.pods || 1
  for (const c of rec.containers ?? []) {
    const cpu = requestChange(c.cpu)
    const mem = requestChange(c.mem)
    out.freedCpu += cpu.freed * pods
    out.freedMem += mem.freed * pods
    out.addedCpu += cpu.added * pods
    out.addedMem += mem.added * pods
  }
  return out
}

// One value a recommendation changes in one pod: a request or a limit of one
// container. The panel's row shows these for a single pod, the values a
// manifest takes; its tooltip says why and what they add up to.
export interface ValueChange {
  // The container's name when the pod has several; absent with one.
  container?: string
  resource: 'cpu' | 'memory'
  field: 'request' | 'limit'
  // 0 when nothing is set yet.
  from: number
  to: number
}

export function valueChanges(rec: Recommendation): ValueChange[] {
  const containers = rec.containers?.length ? rec.containers : [{ name: '', cpu: rec.cpu, mem: rec.mem }]
  const many = containers.length > 1
  const out: ValueChange[] = []
  for (const c of containers) {
    const container = many ? c.name : undefined
    for (const [resource, f] of [['cpu', c.cpu], ['memory', c.mem]] as const) {
      if (f.suggestRequest && f.suggestRequest !== f.request) {
        out.push({ container, resource, field: 'request', from: f.request, to: f.suggestRequest })
      }
      if (f.suggestLimit && f.suggestLimit !== f.limit) {
        out.push({ container, resource, field: 'limit', from: f.limit, to: f.suggestLimit })
      }
    }
  }
  return out
}

const MI = 1024 * 1024

function trimmed(v: number, digits: number): string {
  return String(Number(v.toFixed(digits)))
}

// formatQuantity writes a request or a limit under a Gi exactly, as a manifest
// holds it (80m, 64 Mi), and a measured usage to one decimal (210.9 Mi). From a
// Gi up memory reads in Gi to two decimals (1090 Mi → 1.06 Gi), and CPU from a
// core up in cores (1.25 cores): a four-digit Mi is hard to read at a glance.
export function formatQuantity(resource: 'cpu' | 'memory', v: number): string {
  if (resource === 'cpu') {
    if (v >= 1000) return `${trimmed(v / 1000, 2)} cores`
    return `${trimmed(v, v < 10 ? 1 : 0)}m`
  }
  const mi = v / MI
  if (mi >= 1024) return `${trimmed(mi / 1024, 2)} Gi`
  if (Number.isInteger(mi)) return `${mi} Mi`
  if (mi >= 1) return `${trimmed(mi, 1)} Mi`
  return `${trimmed(v / 1024, 0)} Ki`
}

// transitionWords: «64 → 250 Mi», «10 → 80m», «512 Mi → 2 Gi», «none → 80m».
// The unit is written once when both sides share it.
export function transitionWords(resource: 'cpu' | 'memory', from: number, to: number): string {
  const after = formatQuantity(resource, to)
  if (!from) return `none → ${after}`
  const before = formatQuantity(resource, from)
  const num = (s: string) => s.match(/^[\d.]+/)?.[0] ?? s
  const unit = (s: string) => s.slice(num(s).length).trim()
  return unit(before) === unit(after) ? `${num(before)} → ${after}` : `${before} → ${after}`
}

// changeLabel: «CPU request», «Memory limit».
export function changeLabel(c: Pick<ValueChange, 'resource' | 'field'>): string {
  return `${c.resource === 'cpu' ? 'CPU' : 'Memory'} ${c.field}`
}

const PROVIDER_NAME: Record<string, string> = { aks: 'AKS', eks: 'EKS', gke: 'GKE', 'addon-manager': 'the addon manager' }

// managedByWords: «managed by AKS».
export function managedByWords(ref: string): string {
  return `managed by ${PROVIDER_NAME[ref] ?? ref}`
}

export interface RightSizingResult {
  recs: Recommendation[]
  totals: RightSizingTotals
  isLoading: boolean
  error: Error | null
  // Days of usage history the P95 window actually spans. The P95 is computed
  // over [7d], but a freshly-connected cluster only has a few hours — so this
  // is what the recommendation is REALLY based on. undefined while loading.
  windowDays?: number
  // True when the cluster has under minHistoryHours of usage history (or none):
  // right-sizing is still collecting and returns NO recommendations, rather than
  // ones built on a quiet snapshot of a barely-run cluster. Consumers show a
  // "collecting samples" state instead of an empty or falsely-confident list.
  insufficientHistory: boolean
  // The history the backend required — the setting in Settings › General,
  // 48 unless lowered. Every "needs …" text reads it.
  minHistoryHours: number
  // Recommendations from under 48h of history (an admin lowered the
  // minimum): the P95 has not seen two daily peaks yet.
  lowConfidence: boolean
}

interface RightSizingResponse {
  recs: Recommendation[]
  totals: RightSizingTotals
  windowDays?: number
  insufficientHistory: boolean
  minHistoryHours?: number
  lowConfidence?: boolean
}

export const DEFAULT_MIN_HISTORY_HOURS = 48

const EMPTY_TOTALS: RightSizingTotals = { count: 0, reclaimCpuMilli: 0, reclaimMemBytes: 0 }

// The states every right-sizing surface must tell apart. Only `clean` may say
// "well sized": a failed read and a cluster still collecting have evaluated
// nothing, and both used to fall through to that claim. Recommendations already
// on screen win over a later failed refresh — they are still the last true answer.
export type RightSizingState = 'loading' | 'recs' | 'error' | 'collecting' | 'clean'

export function rightSizingState(
  r: Pick<RightSizingResult, 'isLoading' | 'error' | 'insufficientHistory'>,
  count: number,
): RightSizingState {
  if (r.isLoading) return 'loading'
  if (count > 0) return 'recs'
  if (r.error) return 'error'
  if (r.insufficientHistory) return 'collecting'
  return 'clean'
}

// An amount of history as a person says it: hours under a day ("12h"), days
// when it is whole days ("2 days"), both otherwise ("1 day 12h"). Never below 1h.
export function formatHistoryHours(hours: number): string {
  const h = Math.max(1, Math.round(hours))
  if (h < 24) return `${h}h`
  const d = Math.floor(h / 24)
  const r = h % 24
  const days = `${d} ${d === 1 ? 'day' : 'days'}`
  return r ? `${days} ${r}h` : days
}

// How much history right-sizing needs — the platform's minimum, 2 days unless
// lowered — as the "collecting samples" texts say it.
export function historyNeededLabel(minHistoryHours: number = DEFAULT_MIN_HISTORY_HOURS): string {
  return formatHistoryHours(minHistoryHours)
}

// How far a collecting cluster is towards the history the rules need.
export function collectedLabel(windowDays?: number | null, minHistoryHours: number = DEFAULT_MIN_HISTORY_HOURS): string {
  if (windowDays == null || windowDays <= 0) return 'no usage history yet'
  return `${formatHistoryHours(windowDays * 24)} of ${formatHistoryHours(minHistoryHours)} collected`
}

// The span a P95 rests on: as a person says it under two days, where the exact
// amount matters ("1 day 20h"), whole days above ("3d").
export function historySpanLabel(windowDays?: number | null): string {
  if (windowDays == null) return '7d'
  return windowDays < 2 ? formatHistoryHours(windowDays * 24) : `${Math.max(1, Math.round(windowDays))}d`
}

export const RIGHT_SIZING_ERROR_COPY = 'couldn’t read usage history — tries again in 5 min'

// `overview` is no longer read — the backend has the workloads' specs — and
// stays in the signature so the eight consumers do not change.
export function useRightSizing(installed: boolean, _overview?: ClusterOverview): RightSizingResult {
  // The backend caches the P95 computation for 5 minutes per cluster; polling
  // faster would only re-read that cache.
  const q = useQuery({
    queryKey: ['rightsizing'],
    queryFn: () => api.getRightSizing<RightSizingResponse>(),
    staleTime: 5 * 60_000,
    refetchInterval: 5 * 60_000,
    enabled: installed,
    retry: false,
  })
  return {
    recs: q.data?.recs ?? [],
    totals: q.data?.totals ?? EMPTY_TOTALS,
    isLoading: q.isLoading,
    error: (q.error as Error | null) ?? null,
    windowDays: q.data?.windowDays,
    insufficientHistory: q.data?.insufficientHistory ?? false,
    minHistoryHours: q.data?.minHistoryHours || DEFAULT_MIN_HISTORY_HOURS,
    lowConfidence: q.data?.lowConfidence ?? false,
  }
}
