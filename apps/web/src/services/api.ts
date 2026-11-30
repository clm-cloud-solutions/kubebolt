import type {
  ClusterOverview,
  ClusterHealth,
  ClusterInfo,
  ClusterProgress,
  ResourceList,
  Topology,
  Insight,
  ResourceMetrics,
  ResourceParams,
  InsightParams,
  EventParams,
  ResourceItem,
  HelmRelease,
  HelmReleaseDetail,
} from '@/types/kubernetes'
import type { AuthConfig, AuthUser, LoginResponse, RefreshResponse, Team, TeamMember } from '@/types/auth'
import type { ConversationSummary, ConversationDetail, CopilotFeedback, CopilotFeedbackRating, CopilotFeedbackReason } from '@/services/copilot/types'
import type { KobiPlanSummary, KobiPlanView, PlanBillPath, PlanExportFormat, PlanExportResponse, PlanSetResources, PlanStatus } from '@/types/kobiPlans'

// API origin — empty string keeps every call same-origin (the nginx-proxied
// self-hosted / Docker deploy, unchanged). Set VITE_API_URL at build time to
// point the SPA at a remote API — e.g. a Vercel-hosted UI talking to
// https://api.kubebolt.io. Trailing slashes are trimmed so `${API_ORIGIN}/api/v1`
// is always well-formed.
export const API_ORIGIN = (import.meta.env.VITE_API_URL || '').replace(/\/+$/, '')
const API_BASE = `${API_ORIGIN}/api/v1`

// WebSocket origin (ws:// or wss://). Derived from API_ORIGIN when set (remote
// API), else the current page origin (same-origin proxy). https→wss, http→ws.
export function wsOrigin(): string {
  if (API_ORIGIN) return API_ORIGIN.replace(/^http/, 'ws')
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${window.location.host}`
}

export class ApiError extends Error {
  // Optional structured payload that callers parse out of 4xx
  // responses for tailored UX (typed-confirmation modals, conflict
  // hints, etc.). Backed by the JSON body — `payload?.someKey`
  // pattern keeps callers tolerant when the server omits fields.
  public payload?: Record<string, unknown>
  constructor(public status: number, message: string, payload?: Record<string, unknown>) {
    super(message)
    this.name = 'ApiError'
    this.payload = payload
  }
}

/**
 * isRequiresEE reports whether an error is the backend's "this needs SaaS/EE"
 * boundary — a 409 carrying `code: "requires_ee"` (e.g. creating a second org
 * or an additional team in OSS). The UI keys off this to render an upgrade CTA
 * instead of a raw error.
 */
export function isRequiresEE(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && err.payload?.code === 'requires_ee'
}

/**
 * isRequiresUpgrade reports whether an error is a plan gate: the org's plan
 * does not include what it tried to turn on — a 409 (or 402) with
 * `reason: "requires_upgrade"`. Only the multi-org edition sells plans, so
 * this edition never answers it; the connector screens both editions share
 * read it all the same.
 */
export function isRequiresUpgrade(err: unknown): boolean {
  return (
    err instanceof ApiError &&
    (err.status === 409 || err.status === 402) &&
    err.payload?.reason === 'requires_upgrade'
  )
}

/**
 * requiresUpgradePlan names the plan to move to for a plan-gate rejection —
 * `upgradeTo` when the backend knows one is buyable now, else `requiredPlan`.
 * Null when err is not a plan gate or names no plan.
 */
export function requiresUpgradePlan(err: unknown): string | null {
  if (!isRequiresUpgrade(err)) return null
  const p = (err as ApiError).payload as { upgradeTo?: unknown; requiredPlan?: unknown }
  if (typeof p.upgradeTo === 'string' && p.upgradeTo) return p.upgradeTo
  if (typeof p.requiredPlan === 'string' && p.requiredPlan) return p.requiredPlan
  return null
}

/** planLabel renders a plan id as it is written in the product ("free" → "Free"). */
export function planLabel(id: string): string {
  return id ? id.charAt(0).toUpperCase() + id.slice(1) : ''
}

// --- Token management (in-memory, not localStorage) ---

let accessToken: string | null = null
let refreshPromise: Promise<string | null> | null = null
// When the in-memory token is renewed before a request uses it: a minute before
// it expires. Measured on this clock from the token's own lifetime (exp − iat)
// and the moment it arrived, never from `exp` against Date.now() — a laptop
// clock ahead of the server would otherwise renew on every request, one behind
// it would keep sending expired tokens. Infinity = never renewed ahead (a token
// whose claims cannot be read); the 401 → refresh → retry path still covers it.
let renewAt = Infinity

const RENEW_AHEAD_MS = 60_000

function renewalDeadline(token: string): number {
  try {
    const payload = token.split('.')[1]
    if (!payload) return Infinity
    const b64 = payload.replace(/-/g, '+').replace(/_/g, '/')
    const claims = JSON.parse(atob(b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), '=')))
    const { iat, exp } = claims as { iat?: unknown; exp?: unknown }
    if (typeof iat !== 'number' || typeof exp !== 'number' || exp <= iat) return Infinity
    const lifetimeMs = (exp - iat) * 1000
    // A short-lived token (a lifetime of a minute or two) is renewed at half its
    // life instead, so it is not renewed on every request.
    return Date.now() + Math.max(lifetimeMs - RENEW_AHEAD_MS, lifetimeMs / 2)
  } catch {
    return Infinity
  }
}

export function setAccessToken(token: string | null) {
  accessToken = token
  renewAt = token ? renewalDeadline(token) : Infinity
}

export function getAccessToken(): string | null {
  return accessToken
}

export function clearAccessToken() {
  accessToken = null
  renewAt = Infinity
}

// --- Fetch helpers with auth ---

// extractErrorPayload returns both the human message + the parsed
// JSON body so callers can pull structured fields (selfTargetedProxy,
// notManaged, etc.) without re-fetching. The response body is
// consumed once — JSON failure falls back to plain text.
async function extractErrorPayload(res: Response): Promise<{ message: string; payload?: Record<string, unknown> }> {
  try {
    const json = await res.json()
    // `message` wins over `error` when both are present. Across this API `error`
    // is the CATEGORY and `message` is the reason: a rejected settings form
    // answers {error: "validation failed", field, message: "<what is actually
    // wrong>"}. Reading `error` first showed the operator a flat "validation
    // failed" and discarded the only part that said what to fix.
    const detail =
      typeof json === 'object' && json ? String(json.message ?? json.error ?? '') : ''
    return {
      message: detail || res.statusText,
      payload: typeof json === 'object' && json ? (json as Record<string, unknown>) : undefined,
    }
  } catch {
    return { message: await res.text().catch(() => res.statusText) }
  }
}

async function extractErrorMessage(res: Response): Promise<string> {
  try {
    const json = await res.json()
    // Same precedence as extractErrorPayload — see the note there.
    return json.message || json.error || res.statusText
  } catch {
    return res.text().catch(() => res.statusText)
  }
}

function authHeaders(): Record<string, string> {
  if (accessToken) {
    return { Authorization: `Bearer ${accessToken}` }
  }
  return {}
}

async function tryRefreshToken(): Promise<string | null> {
  // Deduplicate concurrent refresh calls
  if (refreshPromise) return refreshPromise
  refreshPromise = (async () => {
    try {
      const res = await fetch(`${API_BASE}/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: '{}',
      })
      if (!res.ok) return null
      const data: RefreshResponse = await res.json()
      setAccessToken(data.accessToken)
      return data.accessToken
    } catch {
      return null
    } finally {
      refreshPromise = null
    }
  })()
  return refreshPromise
}

// renewIfDue refreshes the access token BEFORE a request when the one in memory
// is within a minute of expiring. Without it every open tab hit a burst of
// 401 "invalid or expired token" every 15 minutes, each one retried after a
// refresh — and Kobi's chat, which builds its own request, showed the 401. The
// page load needs nothing here: RequireAuth renders no page until AuthContext's
// refresh has put a token in memory. Concurrent callers share one refresh.
// Resolves undefined when nothing was due, null when a refresh ran and found
// no session.
async function renewIfDue(): Promise<string | null | undefined> {
  return accessToken && Date.now() >= renewAt ? tryRefreshToken() : undefined
}

/** An access token good for the next request, renewed first when it is about
 *  to expire. For callers that build their own request instead of going
 *  through fetchWithAuth (Kobi's chat stream). */
export async function freshAccessToken(): Promise<string | null> {
  await renewIfDue()
  return accessToken
}

export async function fetchWithAuth(url: string, init?: RequestInit): Promise<Response> {
  const renewed = await renewIfDue()
  const headers = { ...authHeaders(), ...init?.headers }
  let res = await fetch(url, { ...init, headers, credentials: 'include' })

  // On 401, try one silent refresh then retry: what renewal cannot foresee (a
  // token the server stopped accepting early, a laptop that slept). When this
  // request already waited for a refresh that found no session
  // (renewed === null), a second would only 401 again.
  if (res.status === 401 && accessToken && renewed !== null) {
    const newToken = await tryRefreshToken()
    if (newToken) {
      const retryHeaders = { ...init?.headers, Authorization: `Bearer ${newToken}` }
      res = await fetch(url, { ...init, headers: retryHeaders, credentials: 'include' })
    }
  }

  return res
}

async function fetchJSON<T>(url: string): Promise<T> {
  const res = await fetchWithAuth(url)
  if (!res.ok) {
    throw new ApiError(res.status, await extractErrorMessage(res))
  }
  return res.json()
}

function buildQuery(params?: Record<string, string | number | boolean | undefined | null>): string {
  if (!params) return ''
  const query = new URLSearchParams()
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') {
      query.set(k, String(v))
    }
  })
  const str = query.toString()
  return str ? `?${str}` : ''
}

async function deleteRequest<T>(url: string, headers?: Record<string, string>): Promise<T> {
  const res = await fetchWithAuth(url, { method: 'DELETE', headers })
  if (!res.ok) {
    const { message, payload } = await extractErrorPayload(res)
    throw new ApiError(res.status, message, payload)
  }
  return res.json()
}

// parseJSONOrEmpty safely handles the "200/204 with no body" case that
// trips res.json() with SyntaxError. Endpoints like /admin/setup/
// complete return 204 No Content; their callers type the return as
// `void`, so we just resolve to undefined instead of throwing.
async function parseJSONOrEmpty<T>(res: Response): Promise<T> {
  if (res.status === 204 || res.headers.get('content-length') === '0') {
    return undefined as T
  }
  const text = await res.text()
  if (!text) return undefined as T
  return JSON.parse(text) as T
}

async function postJSON<T>(url: string, body: unknown, headers?: Record<string, string>): Promise<T> {
  const res = await fetchWithAuth(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const { message, payload } = await extractErrorPayload(res)
    throw new ApiError(res.status, message, payload)
  }
  return parseJSONOrEmpty<T>(res)
}

async function putJSON<T>(url: string, body: unknown, headers?: Record<string, string>): Promise<T> {
  const res = await fetchWithAuth(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  if (!res.ok) {
    const { message, payload } = await extractErrorPayload(res)
    throw new ApiError(res.status, message, payload)
  }
  return parseJSONOrEmpty<T>(res)
}

async function patchJSON<T>(url: string, body: unknown, headers?: Record<string, string>): Promise<T> {
  const res = await fetchWithAuth(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const { message, payload } = await extractErrorPayload(res)
    throw new ApiError(res.status, message, payload)
  }
  return parseJSONOrEmpty<T>(res)
}

// putJSONWithWarnings is the variant for endpoints that surface soft
// validation warnings via the X-KubeBolt-Validation-Warnings response
// header (currently: /admin/tenants/:id/limits). Body still parses as
// JSON; warnings are split on "; " to match the server's joiner.
async function putJSONWithWarnings<T>(url: string, body: unknown): Promise<{ data: T; warnings: string[] }> {
  const res = await fetchWithAuth(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    throw new ApiError(res.status, await extractErrorMessage(res))
  }
  const data = (await res.json()) as T
  const raw = res.headers.get('X-KubeBolt-Validation-Warnings') ?? ''
  const warnings = raw ? raw.split('; ').filter(Boolean) : []
  return { data, warnings }
}

// ActionAudit tags a mutation for the durable audit trail. Backward-compatible
// with the legacy `source?: string` arg: a plain string is treated as
// `{ source }`. Copilot proposal cards pass the conversationId so the audit
// record cross-references the chat that produced the action.
export type ActionAudit = { source?: string; conversationId?: string; originInsight?: string }

function actionHeaders(a?: string | ActionAudit): Record<string, string> | undefined {
  if (!a) return undefined
  const ctx = typeof a === 'string' ? { source: a } : a
  const h: Record<string, string> = {}
  if (ctx.source) h['X-KubeBolt-Action-Source'] = ctx.source
  if (ctx.conversationId) h['X-KubeBolt-Conversation-Id'] = ctx.conversationId
  if (ctx.originInsight) h['X-KubeBolt-Origin-Insight'] = ctx.originInsight
  return Object.keys(h).length ? h : undefined
}

// binaryValuesOf names the Secret keys an edit or a create was refused for
// only because their value decodes to binary data: plain text such as "hola"
// is valid base64. The editor offers to send them again as binary.
export function binaryValuesOf(e: unknown): string[] | null {
  if (!(e instanceof ApiError)) return null
  const keys = e.payload?.binaryValues
  return Array.isArray(keys) && keys.length > 0 ? keys.map(String) : null
}

// DryRunResult is the uniform envelope from a ?dryRun=true action call. ok=true
// → the apiserver would accept the mutation (message = "Would …"); ok=false →
// it would reject (message = human reason, + quota breakdown when a
// ResourceQuota is the blocker). unsupported=true marks a verb with no server
// dry-run (rollback) so the card renders no preview block.
export interface DryRunResult {
  ok: boolean
  message: string
  quota?: { name: string; requested: string; used: string; limited: string }
  unsupported?: boolean
}

// Account plan/limits — mirrors apps/api/internal/api/account.go's
// accountPlanResponse + auth.TenantLimits. Every limits field is optional
// ("inherit system default" when absent).
export interface AccountPlanLimits {
  writeSamplesPerSec?: number
  writeBurstSamples?: number
  maxActiveSeries?: number
}

export interface AccountPlan {
  id: string
  name: string
  plan: string
  limits?: AccountPlanLimits
}

// Account usage — accountUsageResponse. One row per metered metric.
export interface AccountUsagePoint {
  metric: string
  total: number
}

// AccountSoftLimit is the org's position against a soft cap (E.7 nodes/pods):
// over-limit is signalled, never blocked. `over` drives a gentle UI notice.
export interface AccountSoftLimit {
  dimension: 'nodes' | 'pods' | 'clusters'
  current: number
  cap: number
  over: boolean
}

export interface InsightEpisode {
  id: string
  clusterId: string
  clusterName?: string
  fingerprint: string
  ruleId: string
  resource: string
  namespace?: string
  title?: string
  status: 'firing' | 'resolved' | 'expired' | 'superseded'
  severity: string
  maxSeverity: string
  firstSeen: string
  lastSeen: string
  resolvedAt?: string
  resolutionKind?: string
  flapCount: number
  prevEpisodeId?: string
  // The list marks what the mute overlay hides: a mute covers it and it never
  // reached critical (finding #80). Never stored; absent on the detail.
  muted?: boolean
  // What the rule SAW when this episode opened. Only the detail endpoint
  // carries it — the list would pay for it on every row and already returns
  // hundreds unpaginated.
  evidence?: Evidence[]
}

// One typed fact a rule recorded. `at` is present only when the fact has a
// moment: a config value does not, an event does. Absent is meaningful — it
// says "this is state", not "unknown".
export interface Evidence {
  kind: 'config' | 'event' | 'metric' | 'log'
  label: string
  detail: string
  source?: string
  at?: string
}

export interface EpisodeTransition {
  episodeId: string
  from: string
  to: string
  at: string
  actor: string
  reason?: string
}

export interface EpisodeDetail {
  episode: InsightEpisode
  transitions: EpisodeTransition[]
  recurrence: InsightEpisode[] | null
  capabilityChanges?: { capability: string; from: string; to: string; reason: string; at: string }[]
}

export interface CapabilityState {
  id: string
  status: 'ok' | 'near' | 'degraded' | 'off' | 'unclassified'
  reason: string
  detail?: Record<string, unknown>
  since: string
  audience: 'customer' | 'operator'
}

export interface AccountCapabilities {
  capabilities: CapabilityState[]
}

// Fase 4 (#44): one rule of the policy matrix — catalog defaults + the org's
// sparse overrides per layer.
export interface InsightPolicyOverride {
  threshold?: number
  severity?: string
  updatedBy?: string
}
export interface InsightPolicyRule {
  id: string
  class: 'malfunction' | 'expectation'
  name?: string
  description?: string
  defaultSeverity: string
  hasThreshold: boolean
  defaultThreshold?: number
  thresholdLabel?: string
  // Global layer override, when set.
  threshold?: number
  severity?: string
  updatedBy?: string
  // Env-category layers (production/staging/testing/development).
  categories?: Record<string, InsightPolicyOverride>
  // Closed in the last 30d without ack, action or mute (#44's honesty column).
  ignored30d?: { ignored: number; total: number }
}

// Fase 3 (#54): one per-resource silence. A display overlay — the engine
// keeps evaluating; only the default view is spared.
export interface InsightMute {
  id: string
  clusterId: string
  // Display name resolved by the API (dead clusters included) — the UI
  // shows names, not UUIDs.
  clusterName?: string
  ruleId: string
  resource: string
  reason?: string
  createdBy?: string
  createdAt: string
  expiresAt?: string
  untilResolved: boolean
}

// Fase 3: one classified burst from the deterministic clusterer (§3.3).
export interface OperationalBurst {
  id: string
  kind: 'node_rotation' | 'mass_rollout' | 'node_pressure' | 'unknown_burst'
  clusters: string[]
  // windowFrom..onsetTo is when the burst HAPPENED — usually minutes. windowTo
  // is the last time any member was seen, which a chronic member stretches to
  // weeks; the two are different questions and the UI must not collapse them.
  windowFrom: string
  onsetTo: string
  windowTo: string
  seedIds: string[]
  memberIds: string[]
  blast: {
    affected: number
    autoRecovered: number
    remediated: number
    stillFiring: number
    expired: number
    worstSeconds: number
    worstResource: string
  }
}

// Fase 3: «while you were away», hung from the user's presence anchor.
export interface ShiftReport {
  windowFrom: string
  windowTo: string
  firstShift: boolean
  truncated: boolean
  bursts: OperationalBurst[]
  // EVENTS inside the window (opened/resolved/expired while away) — standing
  // conditions that merely overlap belong to the Active list, not here.
  episodes: {
    opened: number
    autoRecovered: number
    remediated: number
    expired: number
    stillFiring: number
    criticals: number
  }
  worst?: { id: string; resource: string; ruleId: string; title?: string; status: string; seconds: number } | null
  mutes: { createdInWindow: number; activeNow: number }
  rulesOff: number
  capabilities: CapabilityState[]
  capabilityChanges: number
  // Burst cluster UIDs → display names, for the narrative («gke-orquestador»,
  // not a UUID). Survives dead clusters.
  clusterNames?: Record<string, string>
}

export interface AccountUsage {
  usage: AccountUsagePoint[]
  // AI credits are reported by the multi-org edition only; absent here. A
  // plan-locked connector card reads its contact address from it.
  credits?: { upgradeUrl?: string }
}

// The blocked operations (debt-09): per connector, the entries (AWS
// `service.operation`, an Azure command, a GCP tool; `x.*` a prefix, `*` the
// whole connector), and the connectors this install has.
export interface BlockedOperationsView {
  connectors: Record<string, string[]>
  available: { id: string; name: string }[]
}

// The personal notifications bell (/notifications/*): the caller's own
// notices. Lives only inside the app.
export type NoticeKind =
  | 'approval_waiting'
  | 'approval_resolved'
  | 'plan_check_failed'
  | 'plan_verified'
  | 'cluster_lost'
  | 'cluster_back'
  | 'insight_critical'
  | 'credits_80'
  | 'credits_100'
  | 'payment_failed'
  | 'agent_outdated'

/** GET /notifications/unread — what the bell polls every 30 s. */
export interface NoticeCounts {
  needsYou: number
  info: number
  latestAt: string | null
}

export interface Notice {
  id: string
  kind: NoticeKind
  needsAction: boolean
  title: string
  body?: string
  link?: string
  cluster?: { id: string; name: string }
  data?: { expiresAt?: string; outcome?: 'approved' | 'rejected' | 'expired'; resolved?: boolean; [key: string]: unknown }
  createdAt: string
  updatedAt: string
  read: boolean
  readAt?: string
}

export interface NoticePage {
  items: Notice[]
  nextCursor?: string
}

/** One row of the bell's preferences; `kind` is a category. */
export interface NoticePreference {
  kind: NoticeCategory
  inApp: boolean
  locked: boolean
}

export type NoticeCategory = 'approvals' | 'plans' | 'cluster_contact' | 'insight_critical' | 'billing' | 'agent'

export const api = {
  // --- Auth ---
  getAuthConfig: () =>
    fetchJSON<AuthConfig>(`${API_BASE}/auth/config`),

  login: (username: string, password: string) =>
    postJSON<LoginResponse>(`${API_BASE}/auth/login`, { username, password }),

  // Self-service org signup (EE / multi-org edition). Provisions a brand-new
  // org + default team + admin user and logs them in — same response shape as
  // login (accessToken + user, refresh cookie set). 409 requires_ee in OSS.
  signup: (data: { orgName: string; name: string; email: string; password: string }) =>
    postJSON<LoginResponse>(`${API_BASE}/auth/signup`, data),

  refresh: () => tryRefreshToken(),

  logout: () => postJSON<{ status: string }>(`${API_BASE}/auth/logout`, {}),

  getMe: () => fetchJSON<AuthUser>(`${API_BASE}/auth/me`),

  changePassword: (currentPassword: string, newPassword: string) =>
    putJSON<{ status: string }>(`${API_BASE}/auth/me/password`, { currentPassword, newPassword }),

  // --- Account (org plan + metered usage) ---
  //
  // The requesting org is resolved server-side from the JWT — no id needed.
  // /account/plan returns the org's tenant view (id, name, plan, optional
  // limits). /account/usage returns per-metric totals (empty list on OSS,
  // Postgres-backed on EE).
  getAccountPlan: () => fetchJSON<AccountPlan>(`${API_BASE}/account/plan`),

  getAccountUsage: () => fetchJSON<AccountUsage>(`${API_BASE}/account/usage`),

  // --- Notifications bell (the caller's own notices) ---
  // 404 means this install has no bell (no persistence): the web hides it.
  getNotificationCounts: () => fetchJSON<NoticeCounts>(`${API_BASE}/notifications/unread`),
  listNotifications: (params: { state?: 'all' | 'unread'; limit?: number; before?: string } = {}) =>
    fetchJSON<NoticePage>(`${API_BASE}/notifications${buildQuery(params)}`),
  markNotificationRead: (id: string) =>
    postJSON<void>(`${API_BASE}/notifications/${encodeURIComponent(id)}/read`, {}),
  markAllNotificationsRead: () => postJSON<void>(`${API_BASE}/notifications/read-all`, {}),
  getNotificationPreferences: () =>
    fetchJSON<{ kinds: NoticePreference[] }>(`${API_BASE}/notifications/preferences`),
  setNotificationPreferences: (kinds: { kind: NoticeCategory; inApp: boolean }[]) =>
    putJSON<{ kinds: NoticePreference[] }>(`${API_BASE}/notifications/preferences`, { kinds }),

  // Capability registry (#50): what this org is NOT getting right now, and
  // why. 503 on installs without the registry (OSS / no DB) — callers hide.
  // Fase 2: episode history (window-overlap semantics). 503 without the
  // episode store (OSS) — the Historial tab hides.
  getInsightEpisodes: (params: { since?: string; until?: string; status?: string; severity?: string; cluster?: string; limit?: number; page?: number }) => {
    const q = new URLSearchParams()
    if (params.since) q.set('since', params.since)
    if (params.until) q.set('until', params.until)
    if (params.status) q.set('status', params.status)
    if (params.severity) q.set('severity', params.severity)
    if (params.cluster) q.set('cluster', params.cluster)
    if (params.limit) q.set('limit', String(params.limit))
    if (params.page && params.page > 1) q.set('page', String(params.page))
    return fetchJSON<{ episodes: InsightEpisode[]; window: { since: string; until: string } }>(
      `${API_BASE}/insights/episodes?${q.toString()}`,
    )
  },

  // A burst's EXACT member episodes, by burst id — not a time window, so "See
  // the N episodes" lands on the same N (finding #75). The id is deterministic;
  // the backend recomputes the same window the Bursts tab used and returns the
  // members, so the URL carries one id regardless of how many episodes a burst has.
  getBurstEpisodes: (burstId: string, since?: string, until?: string) => {
    const q = new URLSearchParams()
    if (since) q.set('since', since)
    if (until) q.set('until', until)
    // missing: members the history no longer holds (pruned after the retention
    // horizon). A burst that no longer forms in the window answers 404.
    return fetchJSON<{ episodes: InsightEpisode[]; missing?: number; window: { since: string; until: string } }>(
      `${API_BASE}/insights/operational-episodes/${encodeURIComponent(burstId)}/episodes?${q.toString()}`,
    )
  },
  // Bursts over an explicit window. Both bounds are RFC3339 so a link can
  // address a MOMENT ("what happened on the 16th at 03:00"), which is the one
  // question the shift report cannot answer — it is anchored to the reader's
  // own last visit, not to a date.
  getOperationalBursts: (params: { since: string; until: string; cluster?: string }) => {
    const q = new URLSearchParams({ since: params.since, until: params.until })
    if (params.cluster) q.set('cluster', params.cluster)
    return fetchJSON<{
      episodes: OperationalBurst[] | null
      clusterNames?: Record<string, string>
      windowFrom: string
      windowTo: string
    }>(`${API_BASE}/insights/operational-episodes?${q.toString()}`)
  },

  getInsightEpisode: (id: string) => fetchJSON<EpisodeDetail>(`${API_BASE}/insights/episodes/${id}`),

  // Fase 3 presence beacon: Home rendered for this user — the anchor the
  // shift report's "while you were away" window hangs from. Fire-and-forget;
  // the backend 204-noops on installs without the store.
  markDashboardSeen: () => postJSON<void>(`${API_BASE}/account/dashboard-seen`, {}),

  // Fase 3: the shift report. Read it BEFORE the beacon fires — the window
  // hangs from the stored anchor, and marking first would collapse it.
  getShiftReport: () => fetchJSON<ShiftReport>(`${API_BASE}/insights/shift-report`),

  // Fase 4 (#44): the rule-policy matrix. GET returns the full catalog with
  // global + per-category overrides and «Ignored 30d»; PUT writes one layer
  // (category defaults to global); DELETE removes one layer (falls back to
  // the layer below).
  getInsightPolicies: () =>
    fetchJSON<{ rules: InsightPolicyRule[] }>(`${API_BASE}/admin/insight-policies`),
  putInsightPolicy: (
    rule: string,
    body: { threshold?: number; severity?: string; category?: string },
  ) => putJSON<unknown>(`${API_BASE}/admin/insight-policies/${encodeURIComponent(rule)}`, body),
  deleteInsightPolicy: (rule: string, category?: string) =>
    deleteRequest<unknown>(
      `${API_BASE}/admin/insight-policies/${encodeURIComponent(rule)}${
        category ? `?category=${encodeURIComponent(category)}` : ''
      }`,
    ),

  // Fase 3 (#54): the per-resource silence overlay. List scopes to the
  // request's cluster by default (pass 'all' for the org). 503 on installs
  // without the store — callers treat that as "no mutes".
  getInsightMutes: (cluster?: string) =>
    fetchJSON<{ mutes: InsightMute[] }>(
      `${API_BASE}/insights/mutes${cluster ? `?cluster=${encodeURIComponent(cluster)}` : ''}`,
    ),
  createInsightMute: (body: {
    ruleId: string
    resource: string
    reason?: string
    expiresAt?: string
    untilResolved?: boolean
  }) => postJSON<InsightMute>(`${API_BASE}/insights/mutes`, body),
  deleteInsightMute: (id: string) =>
    deleteRequest<void>(`${API_BASE}/insights/mutes/${encodeURIComponent(id)}`),

  getAccountCapabilities: () => fetchJSON<AccountCapabilities>(`${API_BASE}/account/capabilities`),

  // --- User management (admin) ---
  listUsers: () => fetchJSON<AuthUser[]>(`${API_BASE}/users`),

  createUser: (data: { username: string; email: string; name: string; password: string; role: string }) =>
    postJSON<AuthUser>(`${API_BASE}/users`, data),

  updateUser: (id: string, data: { username?: string; email?: string; name?: string; role?: string }) =>
    putJSON<AuthUser>(`${API_BASE}/users/${id}`, data),

  resetUserPassword: (id: string, password: string) =>
    putJSON<{ status: string }>(`${API_BASE}/users/${id}/password`, { password }),

  deleteUser: (id: string) =>
    deleteRequest<{ status: string }>(`${API_BASE}/users/${id}`),

  // --- Teams (org → team → user hierarchy) ---
  //
  // OSS is single-org + single-team: these read the auto-seeded "default"
  // team and its members. Creating additional teams is gated server-side —
  // createTeam returns 409 with payload.code === "requires_ee" so the UI can
  // render an upgrade CTA. The member list requires admin.
  listTeams: () => fetchJSON<Team[]>(`${API_BASE}/teams`),

  getTeam: (id: string) => fetchJSON<Team>(`${API_BASE}/teams/${id}`),

  listTeamMembers: (id: string) =>
    fetchJSON<TeamMember[]>(`${API_BASE}/teams/${id}/members`),

  createTeam: (data: { name: string }) =>
    postJSON<Team>(`${API_BASE}/teams`, data),

  // --- Agent ingest tokens (admin) ---
  //
  // The OSS UI operates on the auto-seeded "default" tenant only.
  // Multi-tenant management UI is ENTERPRISE-CANDIDATE — the backend
  // exposes everything (see auth/tenant_handlers.go) but the OSS
  // frontend deliberately surfaces only the default tenant.
  listTenants: () => fetchJSON<Tenant[]>(`${API_BASE}/admin/tenants`),

  getTenant: (id: string) =>
    fetchJSON<TenantWithTokens>(`${API_BASE}/admin/tenants/${id}`),

  listAgentTokens: (tenantID: string) =>
    fetchJSON<IngestToken[]>(`${API_BASE}/admin/tenants/${tenantID}/tokens`),

  issueAgentToken: (tenantID: string, label: string, ttlSeconds?: number, clusterId?: string) =>
    postJSON<IssuedToken>(`${API_BASE}/admin/tenants/${tenantID}/tokens`, {
      label,
      ttlSeconds: ttlSeconds ?? 0,
      // Pass through when set so the backend can scope the token
      // to a specific cluster. Omitting (or empty) preserves the
      // legacy "any cluster" semantic.
      ...(clusterId ? { clusterId } : {}),
    }),

  rotateAgentToken: (tenantID: string, tokenID: string) =>
    postJSON<IssuedToken>(
      `${API_BASE}/admin/tenants/${tenantID}/tokens/${tokenID}/rotate`,
      {},
    ),

  revokeAgentToken: (tenantID: string, tokenID: string) =>
    deleteRequest<{ status: string }>(
      `${API_BASE}/admin/tenants/${tenantID}/tokens/${tokenID}`,
    ),

  // --- REST API tokens (global, not tenant-scoped in OSS) ---
  listAPITokens: () => fetchJSON<APIToken[]>(`${API_BASE}/admin/api-tokens`),

  createAPIToken: (body: CreateAPITokenRequest) =>
    postJSON<IssuedAPIToken>(`${API_BASE}/admin/api-tokens`, body),

  revokeAPIToken: (id: string) =>
    deleteRequest<{ status: string }>(`${API_BASE}/admin/api-tokens/${id}`),

  // The clusters an API key may read ([] = every cluster of the org).
  updateAPITokenClusters: (id: string, clusters: string[]) =>
    patchJSON<APIToken>(`${API_BASE}/admin/api-tokens/${id}/clusters`, { clusters }),

  // --- Per-tenant Prom remote_write limits (Phase 3) ---
  //
  // GET returns the three-view DTO: effective (what enforcement uses),
  // custom (the overrides the tenant has applied), defaults (the system
  // fallback so the UI can render Reset). PUT accepts a partial patch —
  // omit a field to leave its current override in place. DELETE clears
  // every override at once.
  getTenantLimits: (tenantID: string) =>
    fetchJSON<LimitsResponse>(`${API_BASE}/admin/tenants/${tenantID}/limits`),

  setTenantLimits: (tenantID: string, patch: TenantLimits) =>
    putJSONWithWarnings<LimitsResponse>(
      `${API_BASE}/admin/tenants/${tenantID}/limits`,
      patch,
    ),

  resetTenantLimits: (tenantID: string) =>
    deleteRequest<LimitsResponse>(`${API_BASE}/admin/tenants/${tenantID}/limits`),

  // --- Cluster management ---
  // An API older than the fix answered `null` for an empty list (a Go nil
  // slice); every caller reads `.length`, so the shape is settled here.
  listClusters: () => fetchJSON<ClusterInfo[] | null>(`${API_BASE}/clusters`).then((c) => c ?? []),

  // Nombres legibles de TODOS los clusters de la org, incluidos los dados de
  // baja. No es la lista de /clusters: aquella es la de los vivos y alimenta el
  // selector, donde ofrecer uno retirado sería ofrecer entrar en algo que no
  // está. Éste sólo rotula historial. Viene indexado por las dos identidades
  // (contexto y UID).
  getClusterNames: () => fetchJSON<Record<string, string>>(`${API_BASE}/clusters/names`),
  // How far the selected cluster's connect has gone; never starts or waits for one.
  getClusterProgress: () => fetchJSON<ClusterProgress>(`${API_BASE}/clusters/progress`),

  switchCluster: (context: string) =>
    postJSON<{ status: string; context: string }>(`${API_BASE}/clusters/switch`, { context }),

  addCluster: (kubeconfig: string) =>
    postJSON<{ added: string[] }>(`${API_BASE}/clusters`, { kubeconfig }),

  renameCluster: (context: string, displayName: string) =>
    putJSON<{ status: string }>(`${API_BASE}/clusters/${encodeURIComponent(context)}/rename`, { displayName }),

  deleteCluster: (context: string) =>
    deleteRequest<{ status: string }>(`${API_BASE}/clusters/${encodeURIComponent(context)}`),

  // Delete an agent-proxy cluster by cluster_id (durable clusters need an
  // explicit delete). Distinct from deleteCluster, which is keyed by context
  // name (uploaded kubeconfigs).
  deleteAgentProxyCluster: (clusterId: string) =>
    deleteRequest<{ status: string }>(`${API_BASE}/clusters/by-id/${encodeURIComponent(clusterId)}`),

  // --- Notifications (admin) ---
  getNotificationsConfig: () =>
    fetchJSON<import('@/types/auth').NotificationsConfig>(`${API_BASE}/notifications/config`),

  testNotification: (channel: 'slack' | 'discord' | 'email') =>
    postJSON<{ status: string }>(`${API_BASE}/notifications/test/${channel}`, {}),

  // --- Copilot usage analytics (admin) ---
  getCopilotUsageSummary: (range: string) =>
    fetchJSON<import('@/types/copilotUsage').CopilotUsageSummary>(
      `${API_BASE}/admin/copilot/usage/summary?range=${range}`,
    ),

  getCopilotUsageBreakdown: (
    range: string,
    groupBy: import('@/types/copilotUsage').BreakdownDimension,
  ) =>
    fetchJSON<import('@/types/copilotUsage').CopilotUsageBreakdown>(
      `${API_BASE}/admin/copilot/usage/summary?range=${range}&groupBy=${groupBy}`,
    ),

  getCopilotUsageTimeseries: (range: string) =>
    fetchJSON<import('@/types/copilotUsage').CopilotUsageBucket[]>(
      `${API_BASE}/admin/copilot/usage/timeseries?range=${range}`,
    ),

  getCopilotUsageSessions: (range: string, limit = 100) =>
    fetchJSON<import('@/types/copilotUsage').CopilotSessionEnriched[]>(
      `${API_BASE}/admin/copilot/usage/sessions?range=${range}&limit=${limit}`,
    ),

  getOverview: () => fetchJSON<ClusterOverview>(`${API_BASE}/cluster/overview`),

  getHealth: () => fetchJSON<ClusterHealth>(`${API_BASE}/cluster/health`),

  getResources: (type: string, params?: ResourceParams) =>
    fetchJSON<ResourceList>(`${API_BASE}/resources/${type}${buildQuery(params as Record<string, string | number | undefined>)}`),

  getResourceDetail: (type: string, namespace: string, name: string) =>
    fetchJSON<ResourceItem>(`${API_BASE}/resources/${type}/${namespace}/${name}`),

  getTopology: () => fetchJSON<Topology>(`${API_BASE}/topology`),

  // Helm releases — read-only (Sprint 4).
  listHelmReleases: () =>
    fetchJSON<{ items: HelmRelease[]; total: number }>(`${API_BASE}/helm/releases`),
  getHelmRelease: (namespace: string, name: string) =>
    fetchJSON<HelmReleaseDetail>(
      `${API_BASE}/helm/releases/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`,
    ),

  getInsights: (params?: InsightParams) =>
    fetchJSON<{
      items: Insight[]
      total: number
      // Pantalla 4 (#44): rule → findings the profile layer is hiding on
      // this cluster, plus the profile's name ("" = unclassified).
      hiddenByProfile?: Record<string, number>
      profile?: string
    }>(`${API_BASE}/insights${buildQuery(params as Record<string, string | undefined>)}`),

  getEvents: (params?: EventParams) =>
    fetchJSON<ResourceList>(`${API_BASE}/events${buildQuery(params as Record<string, string | number | undefined>)}`),

  getMetrics: (type: string, namespace: string, name: string) =>
    fetchJSON<ResourceMetrics>(`${API_BASE}/metrics/${type}/${namespace}/${name}`),

  getResourceDescribe: async (type: string, namespace: string, name: string): Promise<string> => {
    const res = await fetchWithAuth(`${API_BASE}/resources/${type}/${namespace}/${name}/describe`)
    if (!res.ok) throw new ApiError(res.status, await extractErrorMessage(res))
    return res.text()
  },

  // keepBinary sends Secret values that decode to binary as they are, once
  // the person confirmed the keys a first attempt named (binaryValuesOf).
  applyResourceYAML: async (
    type: string,
    namespace: string,
    name: string,
    yaml: string,
    opts?: { keepBinary?: boolean },
  ): Promise<{ status: string }> => {
    const query = opts?.keepBinary ? '?keepBinary=true' : ''
    const res = await fetchWithAuth(`${API_BASE}/resources/${type}/${namespace}/${name}/yaml${query}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/yaml' },
      body: yaml,
    })
    if (!res.ok) {
      const { message, payload } = await extractErrorPayload(res)
      throw new ApiError(res.status, message, payload)
    }
    return res.json()
  },

  getResourceYAML: async (type: string, namespace: string, name: string): Promise<string> => {
    const res = await fetchWithAuth(`${API_BASE}/resources/${type}/${namespace}/${name}/yaml`)
    if (!res.ok) throw new ApiError(res.status, await extractErrorMessage(res))
    return res.text()
  },

  getDeploymentPods: (namespace: string, name: string) =>
    fetchJSON<ResourceList>(`${API_BASE}/resources/deployments/${namespace}/${name}/pods`),

  getDeploymentHistory: (namespace: string, name: string) =>
    fetchJSON<{ items: ResourceItem[]; total: number }>(`${API_BASE}/resources/deployments/${namespace}/${name}/history`),

  getStatefulSetPods: (namespace: string, name: string) =>
    fetchJSON<ResourceList>(`${API_BASE}/resources/statefulsets/${namespace}/${name}/pods`),

  getDaemonSetPods: (namespace: string, name: string) =>
    fetchJSON<ResourceList>(`${API_BASE}/resources/daemonsets/${namespace}/${name}/pods`),

  getWorkloadHistory: (type: string, namespace: string, name: string) =>
    fetchJSON<{ items: ResourceItem[]; total: number }>(`${API_BASE}/resources/${type}/${namespace}/${name}/history`),

  // Detailed history: rich per-revision metadata used by the rollout-
  // history UI (multi-container images, change-cause annotation,
  // current-revision marker). Works for deployments, statefulsets,
  // and daemonsets — the backend dispatches based on resource type.
  getRolloutHistory: (type: string, namespace: string, name: string) => {
    const url =
      type === 'deployments'
        ? `${API_BASE}/resources/deployments/${namespace}/${name}/history?detailed=true`
        : `${API_BASE}/resources/${type}/${namespace}/${name}/history?detailed=true`
    return fetchJSON<RolloutHistory>(url)
  },

  getCronJobJobs: (namespace: string, name: string) =>
    fetchJSON<ResourceList>(`${API_BASE}/resources/cronjobs/${namespace}/${name}/jobs`),

  getJobPods: (namespace: string, name: string) =>
    fetchJSON<ResourceList>(`${API_BASE}/resources/jobs/${namespace}/${name}/pods`),

  getPodLogs: async (
    namespace: string,
    name: string,
    container?: string,
    tailLines?: number,
    opts?: {
      since?: string        // relative duration, e.g. '15m', '1h'
      sinceTime?: string    // RFC3339 absolute lower bound
      endTime?: string      // RFC3339 absolute upper bound
      previous?: boolean    // logs from prior container instance
      timestamps?: boolean  // kubelet-prefixed timestamps on each line
    },
  ): Promise<string> => {
    const params = new URLSearchParams()
    if (container) params.set('container', container)
    if (tailLines) params.set('tailLines', String(tailLines))
    if (opts?.since) params.set('since', opts.since)
    if (opts?.sinceTime) params.set('sinceTime', opts.sinceTime)
    if (opts?.endTime) params.set('endTime', opts.endTime)
    if (opts?.previous) params.set('previous', 'true')
    if (opts?.timestamps) params.set('timestamps', 'true')
    const query = params.toString()
    const res = await fetchWithAuth(`${API_BASE}/resources/pods/${namespace}/${name}/logs${query ? `?${query}` : ''}`)
    if (!res.ok) throw new ApiError(res.status, await extractErrorMessage(res))
    return res.text()
  },

  // Pod files
  listFiles: (namespace: string, name: string, container: string, path: string) =>
    fetchJSON<{ path: string; items: Array<{ name: string; type: string; size: string; modified: string; permissions: string }> }>(
      `${API_BASE}/resources/pods/${namespace}/${name}/files?container=${encodeURIComponent(container)}&path=${encodeURIComponent(path)}`
    ),

  getFileContent: async (namespace: string, name: string, container: string, path: string): Promise<string> => {
    const res = await fetchWithAuth(`${API_BASE}/resources/pods/${namespace}/${name}/files/content?container=${encodeURIComponent(container)}&path=${encodeURIComponent(path)}`)
    if (!res.ok) throw new ApiError(res.status, await extractErrorMessage(res))
    return res.text()
  },

  getFileDownloadUrl: (namespace: string, name: string, container: string, path: string) =>
    `${API_BASE}/resources/pods/${namespace}/${name}/files/download?container=${encodeURIComponent(container)}&path=${encodeURIComponent(path)}`,

  // Search
  search: (query: string) =>
    fetchJSON<Array<{ name: string; namespace: string; kind: string; resourceType: string; status: string }>>(
      `${API_BASE}/search?q=${encodeURIComponent(query)}`
    ),

  // Security findings (E2 SEC-C): org-scoped, actives by default.
  //
  // `source` / `severity` / `kind` are FACETS — they narrow the returned rows
  // but NOT the summary, which is always computed over the whole scope. That is
  // what keeps the filter chips from erasing themselves and the KPIs from
  // silently re-scoping as you click. `cluster` / `status` are scope: they
  // narrow both.
  /**
   * Estado REAL de cada cluster: insights ACTIVOS por severidad, para toda la
   * flota. Sale del store persistido, así que no necesita cluster conectado —
   * y es el MISMO dato con el que el Overview calcula su salud, de modo que las
   * dos vistas no pueden discrepar.
   */
  getInsightsSummary: () =>
    fetchJSON<{
      /** cluster_id → severidad → nº de insights activos. */
      bySeverityCluster: Record<string, Record<string, number>>
      /** Totales en el alcance del llamante, ya sumados por el backend. */
      bySeverity: Record<string, number>
    }>(`${API_BASE}/insights/summary`),

  listFindings: (opts?: {
    source?: string
    severity?: string
    kind?: string
    cluster?: string
    status?: string
    // group is the Security sub-tab's SCOPE, not a chip: it selects which
    // question is being answered, and the summary is computed within it. A CVE
    // and a CIS control are not comparable, so they are never counted together.
    group?: 'vulnerability' | 'configuration' | 'rbac' | 'compliance'
    page?: number
    pageSize?: number
    resourceName?: string
    resourceNamespace?: string
  }) => {
    const p = new URLSearchParams()
    if (opts?.group) p.set('group', opts.group)
    if (opts?.page && opts.page > 1) p.set('page', String(opts.page))
    if (opts?.pageSize) p.set('pageSize', String(opts.pageSize))
    if (opts?.resourceName) p.set('resourceName', opts.resourceName)
    if (opts?.resourceNamespace) p.set('resourceNamespace', opts.resourceNamespace)
    if (opts?.pageSize) p.set('pageSize', String(opts.pageSize))
    if (opts?.resourceName) p.set('resourceName', opts.resourceName)
    if (opts?.resourceNamespace) p.set('resourceNamespace', opts.resourceNamespace)
    if (opts?.source) p.set('source', opts.source)
    if (opts?.severity) p.set('severity', opts.severity)
    if (opts?.kind) p.set('kind', opts.kind)
    if (opts?.cluster) p.set('cluster', opts.cluster)
    if (opts?.status) p.set('status', opts.status)
    const qs = p.toString()
    return fetchJSON<{
      findings: Array<{
        fingerprint: string; tenantId: string; clusterId: string
        kind: string; source: string; severity: string; title: string
        resourceKind?: string; resourceNamespace?: string; resourceName?: string
        cisControl?: string
        remediation?: string; detectedAt: string; status: string
        rollup?: boolean
        firstSeen: string; lastSeen: string
      }>
      /** Facet-filtered count, before the 200-row table cap. */
      total: number
      /** Scope-wide denominator — >= total whenever a facet is active. */
      scopeTotal: number
      // Per-cluster tally so a page focused on a team can FOLD instead of
      // trusting the org-wide sum. The team lens never travels to the server, so
      // the narrowing has to happen here — and a summary cannot be recomputed
      // from one page of rows.
      bySeverityCluster?: Record<string, Record<string, number>>
      bySeverity: Record<string, number>
      bySource: Record<string, number>
      byKind: Record<string, number>
      activeWithRemediation: number
      newLast24h: number
      rollups: number
      affectedResources: number
      topResource?: string
      topResourceCount?: number
      page: number
      pageSize: number
    }>(`${API_BASE}/findings${qs ? `?${qs}` : ''}`)
  },

  // Workload-first view. The unit of work is the WORKLOAD: 47 CVEs on one image
  // are fixed by rebuilding it once, so a CVE-ranked list makes the operator
  // visit the same workload 47 times for a single change.
  listFindingWorkloads: (opts?: {
    group?: 'vulnerability' | 'configuration' | 'rbac' | 'compliance'
    severity?: string
    // The kind facet must reach THIS endpoint too, not only the finding list —
    // otherwise a chip narrows the summary and leaves the table showing
    // everything, which reads as a filter that does nothing.
    kind?: string
    cluster?: string
    page?: number
  }) => {
    const p = new URLSearchParams()
    if (opts?.group) p.set('group', opts.group)
    if (opts?.severity) p.set('severity', opts.severity)
    if (opts?.kind) p.set('kind', opts.kind)
    if (opts?.cluster) p.set('cluster', opts.cluster)
    if (opts?.page && opts.page > 1) p.set('page', String(opts.page))
    const qs = p.toString()
    return fetchJSON<{
      workloads: Array<{
        clusterId?: string
        kind?: string; namespace?: string; name: string
        critical: number; high: number; medium: number; low: number
        // kinds replaced a `sources` field that named the SCANNER — useless here,
        // since CVE, misconfiguration, RBAC and secrets all report "trivy". The
        // kind is the discriminator. Open-ended on purpose: a kind we have not
        // shipped yet renders without touching this type.
        total: number; fixable: number; kinds?: Record<string, number>; secrets?: number
        image?: string; images?: number; oldestSeen?: string
      }>
      total: number
      page: number
      pageSize: number
      findings: number
      unassigned: number
      topImages?: Array<{
        image: string; workloads: number; findings: number; critical: number; high: number
        workloadNames?: string[]; clusters?: string[]
      }>
      benchmarks?: Array<{
        name: string; failing: number; critical: number; high: number
        medium: number; rollups: number
      }>
      topChecks?: Array<{
        title: string; workloads: number; findings: number
        critical: number; high: number; medium: number
        workloadNames?: string[]; clusters?: string[]
      }>
    }>(`${API_BASE}/findings/workloads${qs ? `?${qs}` : ''}`)
  },

  // Per-finding drill-down. The stored finding is deliberately lossy — its
  // identity excludes the package name, so one CVE across several packages of a
  // workload is ONE row. This re-reads Trivy in the cluster to recover them,
  // which is why `live` can be false: the row survives a disconnected cluster,
  // the package list cannot.
  getFindingDetail: (fingerprint: string, cluster?: string) => {
    const qs = cluster ? `?cluster=${encodeURIComponent(cluster)}` : ''
    return fetchJSON<{
      fingerprint: string; clusterId: string; kind: string; source: string
      severity: string; title: string; status: string
      resourceKind?: string; resourceNamespace?: string; resourceName?: string
      cisControl?: string; remediation?: string
      firstSeen: string; lastSeen: string
      live: boolean
      liveError?: string
      images?: Array<{
        containers: string[]; pods: number
        image?: string; digest?: string; os?: string
        packages: Array<{
          name: string; installedVersion?: string; fixedVersion?: string
          severity?: string; score?: number; link?: string
        }>
      }>
      compliance?: {
        benchmark?: string; control?: string; description?: string; severity?: string
        failingTotal: number
        failingResources?: Array<{
          kind?: string; namespace?: string; name?: string; message?: string
        }>
      }
    }>(`${API_BASE}/findings/${encodeURIComponent(fingerprint)}${qs}`)
  },

  // Kobi Plans (plans-04): one plan, as the chat's card and /plans/:id read
  // it. A plan of a cluster the caller may not read is a 404.
  getPlan: (id: string) => fetchJSON<KobiPlanView>(`${API_BASE}/plans/${encodeURIComponent(id)}`),
  // The export's text, for the screen: changes nothing.
  previewPlanExport: (id: string, format: PlanExportFormat) =>
    fetchJSON<PlanExportResponse>(`${API_BASE}/plans/${encodeURIComponent(id)}/export?format=${format}`),
  // Someone took the text (Copy or Download): recorded, the plan becomes
  // exported and, the first time, its baseline is measured. Editor+.
  exportPlan: (id: string, format: PlanExportFormat) =>
    postJSON<PlanExportResponse>(`${API_BASE}/plans/${encodeURIComponent(id)}/export`, { format }),
  // A person's values for a pending step (plans-06): a new version, or a
  // 422 that says why the value was refused. Editor+.
  reviseStep: (id: string, stepId: string, body: PlanSetResources) =>
    putJSON<KobiPlanView>(`${API_BASE}/plans/${encodeURIComponent(id)}/steps/${encodeURIComponent(stepId)}`, body),
  // Verify now (plans-07): the hourly sweep's checks, for one plan; 503 when
  // its cluster is not connected. Editor+.
  verifyPlan: (id: string) => postJSON<KobiPlanView>(`${API_BASE}/plans/${encodeURIComponent(id)}/verify`, {}),
  // Ends a live plan (plans-06): nothing changes in the cluster. Editor+.
  discardPlan: (id: string) => postJSON<KobiPlanView>(`${API_BASE}/plans/${encodeURIComponent(id)}/discard`, {}),

  // The bill's path (plans-16): one cluster's bill and what its live plans
  // do to it; without a cluster, the fleet's.
  getPlanBillPath: (clusterId?: string) =>
    fetchJSON<PlanBillPath>(`${API_BASE}/plans/bill-path${clusterId ? `?cluster=${encodeURIComponent(clusterId)}` : ''}`),

  listPlans: (opts?: { cluster?: string; status?: PlanStatus[]; limit?: number }) => {
    const qs = new URLSearchParams()
    if (opts?.cluster) qs.set('cluster', opts.cluster)
    if (opts?.status?.length) qs.set('status', opts.status.join(','))
    if (opts?.limit) qs.set('limit', String(opts.limit))
    const q = qs.toString()
    return fetchJSON<{ plans: KobiPlanSummary[] }>(`${API_BASE}/plans${q ? `?${q}` : ''}`)
  },

  // Runtime security events (E2 SEC-E, Falco): org-scoped, newest first.
  // `since` takes a Go duration ("24h") or RFC3339; `limit` is capped at 500
  // server-side — Falco can emit thousands of hits a day per cluster.
  listRuntimeEvents: (opts?: {
    priority?: string
    cluster?: string
    since?: string
    limit?: number
  }) => {
    const p = new URLSearchParams()
    if (opts?.priority) p.set('priority', opts.priority)
    if (opts?.cluster) p.set('cluster', opts.cluster)
    if (opts?.since) p.set('since', opts.since)
    if (opts?.limit) p.set('limit', String(opts.limit))
    const qs = p.toString()
    return fetchJSON<{
      events: Array<{
        id: string; clusterId: string; at: string; priority: string
        ruleName: string; namespace?: string; podName?: string
        detectedBehavior: string; source: string; fields?: Record<string, string>
      }>
      total: number
    }>(`${API_BASE}/runtime-events${qs ? `?${qs}` : ''}`).then((r) => ({
      ...r,
      // Events stored before the ingest dropped Falco's nulls carry "<nil>"
      // (and Falco writes "<NA>") where there is no pod: read them as absent.
      events: (r.events ?? []).map((e) => ({
        ...e,
        namespace: falcoValue(e.namespace),
        podName: falcoValue(e.podName),
        fields: e.fields
          ? Object.fromEntries(Object.entries(e.fields).filter(([, v]) => falcoValue(v) !== undefined))
          : e.fields,
      })),
    }))
  },

  // Fleet-scoped search (E2 Fleet C1): fans out across every searchable
  // cluster in the caller's org; hits carry the cluster they live in.
  searchFleet: (query: string) =>
    fetchJSON<{
      results: Array<{ name: string; namespace: string; kind: string; resourceType: string; status: string; cluster?: string }>
      clustersSearched: number
    }>(`${API_BASE}/search?scope=fleet&q=${encodeURIComponent(query)}`),


  // Resource actions. The optional `source` tags the audit log entry —
  // UI buttons leave it default ("ui"); Copilot proposal cards pass
  // "copilot_proposal" via the X-KubeBolt-Action-Source header so the
  // audit trail distinguishes execution paths.
  deleteResource: (
    type: string,
    namespace: string,
    name: string,
    options?: { orphan?: boolean; force?: boolean; source?: string | ActionAudit },
  ) => {
    const params = new URLSearchParams()
    if (options?.orphan) params.set('orphan', 'true')
    if (options?.force) params.set('force', 'true')
    const query = params.toString()
    return deleteRequest<{ status: string }>(
      `${API_BASE}/resources/${type}/${namespace}/${name}${query ? '?' + query : ''}`,
      actionHeaders(options?.source),
    )
  },

  // The optional `source` argument tags the audit log entry. UI buttons
  // leave it default ("ui"); Copilot proposal cards pass "copilot_proposal"
  // so the audit trail distinguishes the two execution paths.
  // The `resource` field carries the post-mutation object in the same
  // shape as `useResourceDetail`, so callers can call `setQueryData`
  // and reflect the change without waiting for a WS event or poll.
  restartResource: (type: string, namespace: string, name: string, source?: string | ActionAudit) =>
    postJSON<{ status: string; resource: ResourceItem | null }>(
      `${API_BASE}/resources/${type}/${namespace}/${name}/restart`,
      {},
      actionHeaders(source),
    ),

  // Evict a Pod via the policy/v1 Eviction API — distinct from
  // `deleteResource('pods', ...)`. Eviction respects PodDisruptionBudgets;
  // when blocked by a PDB the apiserver returns 429 and the backend
  // surfaces a structured payload (`pdbBlocked: true`) the caller can
  // use to render an explicit "blocked by PDB" message instead of a
  // generic 429. Pod-only — the backend rejects other types.
  evictPod: (namespace: string, name: string, source?: string | ActionAudit) =>
    postJSON<{ status: string }>(
      `${API_BASE}/resources/pods/${namespace}/${name}/evict`,
      {},
      actionHeaders(source),
    ),

  // Spawn an ephemeral debug container inside a running pod. Returns
  // the auto-generated container name so the caller can navigate to
  // the Terminal tab pre-selected on it. Pod-only — backend rejects
  // other types. See spec #09 V2 Item 4 / C1 audit decision.
  debugPod: (
    namespace: string,
    name: string,
    body: { image: string; targetContainer?: string; command?: string[]; shareProcessNamespace?: boolean },
    source?: string | ActionAudit,
  ) =>
    postJSON<{ status: string; ephemeralContainerName: string }>(
      `${API_BASE}/resources/pods/${namespace}/${name}/debug`,
      body,
      actionHeaders(source),
    ),

  scaleResource: (type: string, namespace: string, name: string, replicas: number, source?: string | ActionAudit) =>
    postJSON<{ status: string; fromReplicas: number; toReplicas: number; resource: ResourceItem | null }>(
      `${API_BASE}/resources/${type}/${namespace}/${name}/scale`,
      { replicas },
      actionHeaders(source),
    ),

  // Rollback a Deployment to a previous revision (kubectl rollout undo).
  // toRevision = 0 (or omitted) means "previous revision".
  rollbackResource: (type: string, namespace: string, name: string, toRevision?: number, source?: string | ActionAudit) =>
    postJSON<{ status: string; fromRevision: number; toRevision: number; resource: ResourceItem | null }>(
      `${API_BASE}/resources/${type}/${namespace}/${name}/rollback`,
      { toRevision: toRevision ?? 0 },
      actionHeaders(source),
    ),

  // Set image — strategic merge patch on container images, equivalent
  // to `kubectl set image deploy/X c=img:tag`. The backend captures
  // the from-image state and returns it so the UI can show a
  // before/after diff. `status` is "patched" on a real change or
  // "unchanged" if every requested image already matches the current
  // one (we short-circuit those to avoid spurious "rollout in progress"
  // states).
  setImageResource: (
    type: string,
    namespace: string,
    name: string,
    images: { container: string; image: string }[],
    source?: string | ActionAudit,
  ) =>
    postJSON<{
      status: 'patched' | 'unchanged'
      fromImages: { container: string; image: string }[]
      toImages: { container: string; image: string }[]
      resource: ResourceItem | null
    }>(
      `${API_BASE}/resources/${type}/${namespace}/${name}/set-image`,
      { images },
      actionHeaders(source),
    ),

  // Set resources — kubectl set resources. Strategic merge patch on
  // each container's resources sub-object. Only the dimensions the
  // operator explicitly sets are touched; absent or empty-string
  // dimensions are skipped server-side. Tier 2 #6 — see
  // internal/k8s-operations/tier2-set-resources.md.
  setResourcesResource: (
    type: string,
    namespace: string,
    name: string,
    containers: ContainerResourcesPatch[],
    source?: string | ActionAudit,
  ) =>
    postJSON<{
      status: 'patched'
      fromResources: ContainerResourcePair[]
      toResources: ContainerResourcePair[]
      resource: ResourceItem | null
      // Plan steps this change applied (plans-15).
      planSteps?: { plan: string; step: number; asProposed: boolean }[]
    }>(
      `${API_BASE}/resources/${type}/${namespace}/${name}/set-resources`,
      { containers },
      actionHeaders(source),
    ),

  // Set env — kubectl set env. Strategic merge patch on each
  // container's env array. Per-row action discriminates set vs
  // remove; the backend uses the strategic-merge `$patch: delete`
  // directive to drop targeted entries. Tier 2 #7 — see
  // internal/k8s-operations/tier2-set-env.md.
  setEnvResource: (
    type: string,
    namespace: string,
    name: string,
    body: SetEnvBody,
    source?: string | ActionAudit,
  ) =>
    postJSON<{
      status: 'patched'
      fromEnv: ContainerEnvSnapshot[]
      toEnv: ContainerEnvSnapshot[]
      triggerRollout: boolean
      resource: ResourceItem | null
    }>(
      `${API_BASE}/resources/${type}/${namespace}/${name}/set-env`,
      body,
      actionHeaders(source),
    ),

  // Patch HPA bounds — strategic merge on spec.minReplicas /
  // spec.maxReplicas. Companion to the set_* family but scoped to
  // autoscaling/v1 HPAs. Backend enforces a maxReplicas <= 1000
  // safety cap. See
  // internal/copilot-execution-capacity/06-insight-rule-coverage.md.
  patchHpaBounds: (
    namespace: string,
    name: string,
    body: { minReplicas?: number; maxReplicas?: number },
    source?: string | ActionAudit,
  ) =>
    postJSON<{
      status: 'patched' | 'unchanged'
      fromBounds: { minReplicas: number; maxReplicas: number }
      toBounds: { minReplicas: number; maxReplicas: number }
      resource: ResourceItem | null
    }>(
      `${API_BASE}/resources/hpas/${namespace}/${name}/set-bounds`,
      body,
      actionHeaders(source),
    ),

  // Dry-run preview for a Kobi action proposal: re-issues the SAME mutation
  // endpoint with ?dryRun=true so the apiserver runs full admission (quota,
  // LimitRange, webhooks, validation) WITHOUT persisting, and the card can show
  // "would apply" / "would be rejected: <reason>" before Execute. Mirrors
  // runProposal()'s verb→endpoint+body dispatch — keep the two in sync. Verbs
  // without a server dry-run (rollback) return {unsupported:true} so the card
  // skips the preview block.
  getDryRunPreview: (p: {
    action: string
    target: { type: string; namespace: string; name: string }
    params: Record<string, unknown>
  }): Promise<DryRunResult> => {
    const t = p.target.type
    const ns = p.target.namespace
    const name = p.target.name
    const src: ActionAudit = { source: 'copilot_proposal' }
    const withDry = (path: string) => `${path}${path.includes('?') ? '&' : '?'}dryRun=true`
    const post = (path: string, body: unknown) =>
      postJSON<DryRunResult>(withDry(`${API_BASE}${path}`), body, actionHeaders(src))
    switch (p.action) {
      case 'restart_workload':
        return post(`/resources/${t}/${ns}/${name}/restart`, {})
      case 'scale_workload':
        return post(`/resources/${t}/${ns}/${name}/scale`, { replicas: Number(p.params.replicas) })
      case 'set_image':
        return post(`/resources/${t}/${ns}/${name}/set-image`, { images: p.params.images ?? [] })
      case 'set_resources':
        return post(`/resources/${t}/${ns}/${name}/set-resources`, { containers: p.params.containers ?? [] })
      case 'set_env':
        return post(`/resources/${t}/${ns}/${name}/set-env`, {
          containers: p.params.containers ?? [],
          triggerRollout: p.params.triggerRollout !== false,
        })
      case 'patch_hpa':
        return post(`/resources/hpas/${ns}/${name}/set-bounds`, {
          minReplicas: typeof p.params.minReplicas === 'number' ? p.params.minReplicas : undefined,
          maxReplicas: typeof p.params.maxReplicas === 'number' ? p.params.maxReplicas : undefined,
        })
      case 'debug_pod':
        return post(`/resources/pods/${ns}/${name}/debug`, {
          image: typeof p.params.image === 'string' && p.params.image ? p.params.image : 'busybox',
          targetContainer:
            typeof p.params.targetContainer === 'string' ? p.params.targetContainer : undefined,
        })
      case 'rollback_deployment': {
        const toRevision = Number(p.params.toRevision)
        return post(`/resources/${t}/${ns}/${name}/rollback`, {
          toRevision: Number.isFinite(toRevision) && toRevision > 0 ? toRevision : 0,
        })
      }
      case 'delete_resource': {
        const q = new URLSearchParams()
        if (p.params.orphan) q.set('orphan', 'true')
        if (p.params.force) q.set('force', 'true')
        q.set('dryRun', 'true')
        return deleteRequest<DryRunResult>(
          `${API_BASE}/resources/${t}/${ns}/${name}?${q.toString()}`,
          actionHeaders(src),
        )
      }
      default:
        // Unknown verb — no dry-run; the card skips the preview block.
        return Promise.resolve({ ok: true, message: '', unsupported: true })
    }
  },

  // Edit metadata — kubectl label / kubectl annotate equivalents.
  // JSON merge patch on metadata.labels + metadata.annotations via
  // the dynamic client; works on any kind. Tier 2 #8 — see
  // internal/k8s-operations/tier2-edit-labels-annotations.md.
  editResourceMetadata: (
    type: string,
    namespace: string,
    name: string,
    body: EditMetadataBody,
    source?: string | ActionAudit,
  ) =>
    postJSON<{
      status: 'patched'
      labels: MetadataDiff
      annotations: MetadataDiff
    }>(
      `${API_BASE}/resources/${type}/${namespace}/${name}/edit-metadata`,
      body,
      actionHeaders(source),
    ),

  // Reveal a Secret's values. POST (not GET) so the request body —
  // including the operator's reason — never lands in HTTP access
  // logs or browser history; also so caches between client and server
  // can't snapshot the response payload. Tier 2 #9 — see
  // internal/k8s-operations/tier2-secret-reveal.md.
  revealSecret: (
    namespace: string,
    name: string,
    body: { keys?: string[]; reason: string },
    source?: string | ActionAudit,
  ) =>
    postJSON<SecretRevealResponse>(
      `${API_BASE}/resources/secrets/${namespace}/${name}/reveal`,
      body,
      actionHeaders(source),
    ),

  // Create a new resource from a YAML or JSON manifest. Tier 2 #10
  // — kubectl create -f equivalent. URL is /resources/:type/:ns; the
  // resource NAME comes from metadata.name in the manifest body.
  // For cluster-scoped kinds, namespace is `_`.
  createResource: (
    type: string,
    namespace: string,
    manifest: string,
    source?: string | ActionAudit,
    opts?: { keepBinary?: boolean },
  ) => {
    // Send the raw manifest bytes — the backend's sigs.k8s.io/yaml
    // decoder accepts both YAML and JSON, so a single content-type
    // (application/yaml) covers both. We don't go through postJSON
    // because the body isn't JSON-serialized; it's the raw text.
    const headers: Record<string, string> = { 'Content-Type': 'application/yaml', ...actionHeaders(source) }
    const query = opts?.keepBinary ? '?keepBinary=true' : ''
    return fetchWithAuth(`${API_BASE}/resources/${type}/${namespace}${query}`, {
      method: 'POST',
      headers,
      body: manifest,
    }).then(async (res) => {
      if (!res.ok) {
        const { message, payload } = await extractErrorPayload(res)
        throw new ApiError(res.status, message, payload)
      }
      return (await res.json()) as CreateResourceResponse
    })
  },

  // Node maintenance — cordon / uncordon. Drain lives separately
  // because it streams SSE rather than returning a single JSON
  // response. Both use the same `_` placeholder for the namespace
  // segment of cluster-scoped resources.
  cordonNode: (name: string, source?: string | ActionAudit) =>
    postJSON<{ status: 'cordoned'; alreadyCordoned: boolean; node: ResourceItem | null }>(
      `${API_BASE}/resources/nodes/_/${name}/cordon`,
      {},
      actionHeaders(source),
    ),

  uncordonNode: (name: string, source?: string | ActionAudit) =>
    postJSON<{ status: 'uncordoned'; alreadyUncordoned: boolean; node: ResourceItem | null }>(
      `${API_BASE}/resources/nodes/_/${name}/uncordon`,
      {},
      actionHeaders(source),
    ),

  // Rollout pause / resume — kubectl rollout pause / resume.
  // Deployment-only (the backend rejects other types with 400).
  // The path uses `rollout-pause` / `rollout-resume` because the
  // shorter `/resume` slug is already taken by the CronJob handler;
  // the `rollout-` prefix calques `kubectl rollout pause` directly.
  // Response carries the post-patch deployment so the panel can
  // re-render without an extra refetch round-trip, plus the
  // `alreadyPaused` / `alreadyActive` flag for no-op detection.
  pauseRollout: (type: string, namespace: string, name: string, source?: string | ActionAudit) =>
    postJSON<{
      status: 'paused'
      alreadyPaused: boolean
      deployment: ResourceItem | null
    }>(
      `${API_BASE}/resources/${type}/${namespace}/${name}/rollout-pause`,
      {},
      actionHeaders(source),
    ),

  resumeRollout: (type: string, namespace: string, name: string, source?: string | ActionAudit) =>
    postJSON<{
      status: 'resumed'
      alreadyActive: boolean
      deployment: ResourceItem | null
    }>(
      `${API_BASE}/resources/${type}/${namespace}/${name}/rollout-resume`,
      {},
      actionHeaders(source),
    ),

  // Drain — long-running streaming operation. The POST body
  // configures the drain; the response IS the SSE stream of pod-
  // evicted events terminating in drain-complete. We return the
  // raw Response so the caller can use `response.body.getReader()`
  // to parse events as they arrive — JSON parsing wouldn't fit
  // since the body never closes until the drain finishes.
  drainNode: (
    name: string,
    body: {
      gracePeriodSeconds: number
      timeoutSeconds: number
      deleteEmptyDirData: boolean
      ignoreDaemonsets: boolean
      force: boolean
      disableEviction: boolean
    },
    source?: string | ActionAudit,
    signal?: AbortSignal,
  ) =>
    fetchWithAuth(`${API_BASE}/resources/nodes/_/${name}/drain`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...actionHeaders(source),
      },
      body: JSON.stringify(body),
      signal,
    }),

  // Re-attach to an in-flight drain. Returns 404 if no session is
  // active for this node, otherwise the same SSE stream the POST
  // would have produced (with replay of past events first). Used
  // when the operator closes the modal mid-drain and reopens it.
  attachDrainSession: (name: string, signal?: AbortSignal) =>
    fetchWithAuth(`${API_BASE}/resources/nodes/_/${name}/drain`, {
      method: 'GET',
      signal,
    }),

  // Cancel an in-flight drain. Pods already submitted for eviction
  // continue terminating per their grace period; new evictions
  // stop. The backend's session emits drain-complete with
  // status=cancelled.
  cancelDrain: (name: string) =>
    deleteRequest<{ status: string; node: string }>(
      `${API_BASE}/resources/nodes/_/${name}/drain`,
    ),

  // CronJob ergonomics — suspend / resume / trigger.
  // Suspend & resume mirror cordon/uncordon: the response includes
  // an `alreadySuspended`/`alreadyActive` flag so the UI can render
  // "no change" rather than a fake success toast on a no-op.
  suspendCronJob: (namespace: string, name: string, source?: string | ActionAudit) =>
    postJSON<{ status: 'suspended'; alreadySuspended: boolean; cronJob: ResourceItem | null }>(
      `${API_BASE}/resources/cronjobs/${namespace}/${name}/suspend`,
      {},
      actionHeaders(source),
    ),

  resumeCronJob: (namespace: string, name: string, source?: string | ActionAudit) =>
    postJSON<{ status: 'resumed'; alreadyActive: boolean; cronJob: ResourceItem | null }>(
      `${API_BASE}/resources/cronjobs/${namespace}/${name}/resume`,
      {},
      actionHeaders(source),
    ),

  // Trigger creates a one-off Job from the CronJob's jobTemplate.
  // Body fields are all optional — without them the backend
  // auto-generates a Job name and won't auto-suspend.
  triggerCronJob: (
    namespace: string,
    name: string,
    body?: { jobName?: string; suspendAfterTrigger?: boolean },
    source?: string | ActionAudit,
  ) =>
    postJSON<{
      status: 'triggered'
      // Full Job map (same shape as GET /resources/jobs/<ns>/<name>),
      // built directly from the freshly-created object on the
      // backend rather than via the informer cache. Lets the modal
      // pre-populate the destination page's detail-cache so
      // "Open job" doesn't 404 while the informer catches up.
      job: ResourceItem
      fromCronJob: string
      suspended?: boolean
      suspendError?: string
    }>(
      `${API_BASE}/resources/cronjobs/${namespace}/${name}/trigger`,
      body ?? {},
      actionHeaders(source),
    ),

  // Port forwarding
  createPortForward: (body: { namespace: string; pod: string; container?: string; remotePort: number }) =>
    postJSON<{ id: string; url: string; namespace: string; pod: string; remotePort: number; localPort: number; status: string; createdAt: string }>(
      `${API_BASE}/portforward`, body
    ),

  listPortForwards: () =>
    fetchJSON<Array<{ id: string; namespace: string; pod: string; remotePort: number; localPort: number; url: string; status: string; error?: string; createdAt: string }>>(
      `${API_BASE}/portforward`
    ),

  deletePortForward: (id: string) =>
    deleteRequest<{ status: string }>(`${API_BASE}/portforward/${id}`),

  // Copilot
  getCopilotConfig: () =>
    fetchJSON<{
      enabled: boolean
      provider: string
      model: string
      proxyMode: boolean
      fallback?: { provider: string; model: string }
      actionProgressTimeoutMs?: number
      // credits | usd — see useAiSpendUnit.
      spendUnit?: 'credits' | 'usd'
    }>(`${API_BASE}/copilot/config`),

  // Kobi conversation history (per-user persist + resume).
  listConversations: (params?: { cluster?: string; q?: string; archived?: boolean; limit?: number }) =>
    fetchJSON<{ conversations: ConversationSummary[] }>(
      `${API_BASE}/copilot/conversations${buildQuery({
        cluster: params?.cluster,
        q: params?.q,
        archived: params?.archived ? 'true' : undefined,
        limit: params?.limit,
      })}`,
    ).then((r) => r.conversations ?? []),
  getConversation: (id: string) =>
    fetchJSON<ConversationDetail>(`${API_BASE}/copilot/conversations/${encodeURIComponent(id)}`),
  patchConversation: (
    id: string,
    body: { title?: string; archived?: boolean; messages?: unknown[] },
  ) => patchJSON<ConversationSummary>(`${API_BASE}/copilot/conversations/${encodeURIComponent(id)}`, body),
  deleteConversation: (id: string) =>
    deleteRequest<{ ok: boolean }>(`${API_BASE}/copilot/conversations/${encodeURIComponent(id)}`),

  // 👍/👎 on Kobi's answers: the caller's ratings in one conversation, and
  // setting (or, with rating '', withdrawing) the rating of one answer.
  listConversationFeedback: (conversationId: string) =>
    fetchJSON<{ feedback: CopilotFeedback[] }>(
      `${API_BASE}/copilot/conversations/${encodeURIComponent(conversationId)}/feedback`,
    ).then((r) => r.feedback ?? []),
  rateCopilotAnswer: (body: {
    conversationId: string
    turnId: string
    rating: CopilotFeedbackRating | ''
    reason?: CopilotFeedbackReason
    comment?: string
  }) => postJSON<{ feedback: CopilotFeedback | null }>(`${API_BASE}/copilot/feedback`, body),

  // Historical metrics (VictoriaMetrics PromQL pass-through, Phase 2)
  //
  // `scope: 'fleet'` widens the read from the active cluster to every cluster
  // in the org — the backend then skips cluster_id injection but STILL pins
  // tenant_id (see scopeQueryForRequest). Only the Fleet roll-up uses it; every
  // per-cluster dashboard omits it and keeps the default scoping.
  queryMetricsRange: (params: {
    query: string
    start: number
    end: number
    step: string
    scope?: 'fleet'
  }) =>
    fetchJSON<PromRangeResponse>(
      `${API_BASE}/metrics/query_range${buildQuery({
        query: params.query,
        start: params.start,
        end: params.end,
        step: params.step,
        scope: params.scope,
      })}`
    ),

  // Instant PromQL query — single-point lookup. Used by panels that need
  // "current value" or topN snapshots, where running a range query and
  // picking the last point would be wasteful.
  queryMetrics: (params: { query: string; time?: number; scope?: 'fleet' }) =>
    fetchJSON<PromVectorResponse>(
      `${API_BASE}/metrics/query${buildQuery({
        query: params.query,
        time: params.time,
        scope: params.scope,
      })}`
    ),

  // Admin PromQL pass-through — BYPASSES cluster scoping. Used by the
  // /admin/ingest-activity page for tenant-scoped backend observability
  // metrics (kubebolt_agent_grpc_*, kubebolt_prom_write_*) which don't
  // carry a cluster_id label — applying cluster scoping returns 0 series.
  // Spec #09 V2 Item 5b. Other dashboards keep using queryMetrics{,Range}
  // above; those metrics ARE per-cluster and benefit from auto-scoping.
  adminQueryMetrics: (params: { query: string; time?: number }) =>
    fetchJSON<PromVectorResponse>(
      `${API_BASE}/admin/metrics/query${buildQuery({
        query: params.query,
        time: params.time,
      })}`
    ),

  adminQueryMetricsRange: (params: { query: string; start: number; end: number; step: string }) =>
    fetchJSON<PromRangeResponse>(
      `${API_BASE}/admin/metrics/query_range${buildQuery({
        query: params.query,
        start: params.start,
        end: params.end,
        step: params.step,
      })}`
    ),

  // Cluster-wide rollout events. The Capacity dashboard uses this
  // to overlay deploy markers on the trends charts so metric shifts
  // can be correlated with "what changed". Window matches the chart
  // range — fetching 15m of deploys for a 15m chart, 7d for a 7d
  // chart — so the response stays small.
  getDeploys: (params: { windowMinutes: number }) =>
    fetchJSON<DeployEvent[]>(
      `${API_BASE}/deploys${buildQuery({ windowMinutes: params.windowMinutes })}`,
    ),

  // Right-sizing recommendations for the active cluster — the backend engine
  // (internal/rightsizing) the Capacity / Cost screens and Kobi's
  // get_right_sizing share. Types live with the hook that consumes them.
  getRightSizing: <T>() => fetchJSON<T>(`${API_BASE}/right-sizing`),

  // Flow edges (Phase 2.1, from pod_flow_events_total)
  getFlowEdges: (params?: { namespace?: string; windowMinutes?: number }) =>
    fetchJSON<FlowEdgesResponse>(
      `${API_BASE}/flows/edges${buildQuery({
        namespace: params?.namespace,
        window: params?.windowMinutes,
      })}`
    ),

  // Scrape coverage (Phase 2 Day 5) — which observability sources
  // are actively shipping samples to VM for the active cluster.
  getCoverage: () => fetchJSON<CoverageResponse>(`${API_BASE}/coverage`),

  // --- Integrations ---
  listIntegrations: () => fetchJSON<Integration[]>(`${API_BASE}/integrations`),

  getIntegration: (id: string) =>
    fetchJSON<Integration>(`${API_BASE}/integrations/${encodeURIComponent(id)}`),

  installIntegration: <T = unknown>(id: string, config: T) =>
    postJSON<Integration>(`${API_BASE}/integrations/${encodeURIComponent(id)}/install`, config),

  uninstallIntegration: (id: string, opts?: { force?: boolean }) =>
    deleteRequest<Integration>(
      `${API_BASE}/integrations/${encodeURIComponent(id)}${opts?.force ? '?force=true' : ''}`
    ),

  // Live config read of a managed integration. UI calls this to
  // pre-populate the configure form with what's actually running
  // — not what the user typed at install time.
  getIntegrationConfig: <T = unknown>(id: string) =>
    fetchJSON<T>(`${API_BASE}/integrations/${encodeURIComponent(id)}/config`),

  // Same as getIntegrationConfig but returns the response headers
  // alongside the body — needed to surface the
  // `X-Self-Targeted-Proxy` warning that the configure dialog uses
  // to render its banner. Separate function so the common path
  // stays narrow.
  getIntegrationConfigWithHeaders: async <T = unknown>(id: string): Promise<{ config: T; selfTargetedProxyClusterId?: string }> => {
    const res = await fetchWithAuth(`${API_BASE}/integrations/${encodeURIComponent(id)}/config`)
    if (!res.ok) {
      const { message, payload } = await extractErrorPayload(res)
      throw new ApiError(res.status, message, payload)
    }
    const config = (await res.json()) as T
    return {
      config,
      selfTargetedProxyClusterId: res.headers.get('X-Self-Targeted-Proxy') || undefined,
    }
  },

  configureIntegration: <T = unknown>(id: string, config: T) =>
    putJSON<Integration>(`${API_BASE}/integrations/${encodeURIComponent(id)}/config`, config),

  // --- MCP connectors (admin, org-scoped) ---
  // Mounted under /admin, never /mcp: that prefix belongs to KubeBolt's own
  // MCP server and is granted to Autopilot service tokens by prefix match.
  // The whole surface 404s when an operator turned the feature off.
  listMcpConnectors: () =>
    fetchJSON<{ connectors: McpConnector[] | null; comingSoon?: McpComingSoonConnector[] | null }>(
      `${API_BASE}/admin/mcp-connectors`,
    ),

  getMcpConnector: (id: string) =>
    fetchJSON<McpConnector>(`${API_BASE}/admin/mcp-connectors/${encodeURIComponent(id)}`),
  // Blocked operations (debt-09): the emergency list of cloud connector
  // operations no call may run. Admin only; applies on the next call.
  getBlockedOperations: () => fetchJSON<BlockedOperationsView>(`${API_BASE}/admin/settings/blocked-operations`),
  putBlockedOperations: (body: { connectors: Record<string, string[]> }) =>
    putJSON<BlockedOperationsView>(`${API_BASE}/admin/settings/blocked-operations`, body),

  // Secrets: absent or null = keep the stored value, "" = clear it, a value =
  // replace it. The form never sends "" for a blank field — blank means keep.
  putMcpConnector: (id: string, body: McpConnectorPut) =>
    putJSON<McpConnector>(`${API_BASE}/admin/mcp-connectors/${encodeURIComponent(id)}`, body),

  // Without a draft the STORED config is tested, and a pass refreshes the
  // connector's verifiedAt / verifiedTools. With a draft (unsaved form
  // values merged over the stored config) nothing is persisted. 429 carries
  // retryAfterSeconds — the backend allows one test every few seconds.
  testMcpConnector: (id: string, draft?: McpConnectorDraft) =>
    postJSON<McpConnectorTestResult>(
      `${API_BASE}/admin/mcp-connectors/${encodeURIComponent(id)}/test`,
      draft,
    ),

  deleteMcpConnector: (id: string) =>
    deleteRequest<void>(`${API_BASE}/admin/mcp-connectors/${encodeURIComponent(id)}`),

  // Agent-specific helpers. The dialog calls these to (1) gate Save
  // when proxy is enabled but auth would mismatch the backend's
  // enforced mode, and (2) generate an ingest token + materialize a
  // K8s Secret in one click — eliminating the manual `kubectl create
  // secret` step that was the dominant install friction point.
  getAgentAuthInfo: () =>
    fetchJSON<AgentAuthInfo>(`${API_BASE}/integrations/agent/auth-info`),

  // Topology-aware defaults for the agent install / add-cluster wizards.
  // When KubeBolt is running in-cluster, surfaces the internal Service
  // DNS for same-cluster installs and the externally-reachable endpoint
  // (LoadBalancer IP / NodePort) for remote-cluster registration. Empty
  // externalEndpoint signals the caller must expose agent-ingest first.
  getAgentInstallDefaults: () =>
    fetchJSON<AgentInstallDefaults>(`${API_BASE}/integrations/agent/install-defaults`),

  // Issues a token AND materializes a K8s Secret in one round-trip.
  // Distinct from the existing `issueAgentToken` (which only issues
  // and returns plaintext for the operator to copy/paste) — this
  // wires the result straight into the cluster, leaving nothing
  // for the operator to manage manually.
  issueAgentTokenAndMaterializeSecret: (body: AgentIssueTokenRequest) =>
    postJSON<AgentIssueTokenResponse>(`${API_BASE}/integrations/agent/issue-token`, body),

  // Live agent registry — currently-connected gRPC streams. Spec #09 V2
  // Item 5b — drives the heartbeat list in /admin/ingest-activity.
  // Admin-only. Returns an empty array when the backend has no registry
  // wired (auth-disabled / test fixtures).
  adminListAgents: () =>
    fetchJSON<AdminAgentEntry[]>(`${API_BASE}/admin/agents`),

  // ─── Admin → Settings (spec #09) ──────────────────────────────────
  //
  // Runtime configuration of things that used to be env-only. Every
  // domain has GET (masked view + env baseline for "what would I get if
  // I cleared this"), PUT (partial patch with secret encryption
  // happening server-side), and a reset endpoint that drops the
  // BoltDB row entirely.

  // Copilot config. GET returns the masked Copilot settings shape; PUT
  // accepts a partial patch with secrets in dedicated top-level fields
  // (kept out of the patch struct so payload logs never accidentally
  // capture a real key). Reset clears the override and falls back to
  // env-driven defaults.
  getSettingsCopilot: () =>
    fetchJSON<CopilotSettingsResponse>(`${API_BASE}/admin/settings/copilot`),

  putSettingsCopilot: (body: CopilotSettingsPutRequest) =>
    putJSON<CopilotSettingsResponse>(`${API_BASE}/admin/settings/copilot`, body),

  resetSettingsCopilot: () =>
    postJSON<{ status: string }>(`${API_BASE}/admin/settings/copilot/reset`, {}),

  // --- Settings → Notifications (spec #09) ---
  //
  // Mirrors the Copilot pattern: GET returns masked effective + stored
  // view, PUT accepts a partial patch with secrets in top-level fields,
  // RESET wipes the BoltDB override entirely. PUT hot-reloads the
  // live notifications manager — channel additions/removals take
  // effect on the next insight without a process restart.
  getSettingsNotifications: () =>
    fetchJSON<NotificationsSettingsResponse>(`${API_BASE}/admin/settings/notifications`),

  putSettingsNotifications: (body: NotificationsSettingsPutRequest) =>
    putJSON<NotificationsSettingsResponse>(`${API_BASE}/admin/settings/notifications`, body),

  resetSettingsNotifications: () =>
    postJSON<{ status: string }>(`${API_BASE}/admin/settings/notifications/reset`, {}),

  // --- Settings → Auth (spec #09) ---
  //
  // Special domain: no hot-reload. PUT persists; pendingRestart in the
  // response tells the UI to show a "Restart now" banner.
  getSettingsAuth: () =>
    fetchJSON<AuthSettingsResponse>(`${API_BASE}/admin/settings/auth`),

  putSettingsAuth: (body: AuthSettingsPutRequest) =>
    putJSON<AuthSettingsResponse>(`${API_BASE}/admin/settings/auth`, body),

  resetSettingsAuth: () =>
    postJSON<{ status: string }>(`${API_BASE}/admin/settings/auth/reset`, {}),

  // --- Settings → Ingest channel (spec #09 V2) ---
  getSettingsIngestChannel: () =>
    fetchJSON<IngestChannelSettingsResponse>(`${API_BASE}/admin/settings/ingest-channel`),

  putSettingsIngestChannel: (body: IngestChannelSettingsPutRequest) =>
    putJSON<IngestChannelSettingsResponse>(`${API_BASE}/admin/settings/ingest-channel`, body),

  resetSettingsIngestChannel: () =>
    postJSON<{ status: string }>(`${API_BASE}/admin/settings/ingest-channel/reset`, {}),

  // System actions. Restart triggers os.Exit(0) on the backend after a
  // ~1s grace period so Kubernetes (restartPolicy:Always) brings up a
  // fresh container with the persisted Auth values applied.
  systemRestart: () =>
    postJSON<{ status: string; message: string }>(`${API_BASE}/admin/system/restart`, {}),

  // --- Settings → General (spec #09) ---
  getSettingsGeneral: () =>
    fetchJSON<GeneralSettingsResponse>(`${API_BASE}/admin/settings/general`),

  putSettingsGeneral: (body: GeneralSettingsPutRequest) =>
    putJSON<GeneralSettingsResponse>(`${API_BASE}/admin/settings/general`, body),

  resetSettingsGeneral: () =>
    postJSON<{ status: string }>(`${API_BASE}/admin/settings/general/reset`, {}),

  // Public UI config — fetched once at app boot so the topbar shows the
  // operator-set display name and RefreshContext picks the right default
  // before any authenticated query fires.
  getUIConfig: () =>
    fetchJSON<UIConfigResponse>(`${API_BASE}/config/ui`),

  // Update-check — backend reports the latest stable KubeBolt release
  // on GitHub. Returns `{enabled: false}` when admin/env disabled the
  // poller (air-gapped, etc.).
  getUpdateCheck: () =>
    fetchJSON<import('@/hooks/useUpdateCheck').UpdateCheckResponse>(`${API_BASE}/update-check`),

  // /admin/settings/booted-with — read-only snapshot of KUBEBOLT_* env
  // vars at process start. Operators use it to debug "is my Helm value
  // making it into the container?" without kubectl-exec.
  getBootedWith: () =>
    fetchJSON<BootedWithResponse>(`${API_BASE}/admin/settings/booted-with`),

  // First-login wizard status. The whole wizard is just a guided pass
  // over existing per-domain PUT endpoints (auth/me/password,
  // settings/copilot, settings/notifications) plus this completion
  // flag the UI reads to decide whether to show the welcome overlay.
  getSetupStatus: () =>
    fetchJSON<{ complete: boolean }>(`${API_BASE}/admin/setup/status`),
  completeSetup: () =>
    postJSON<void>(`${API_BASE}/admin/setup/complete`, {}),
  resetSetup: () =>
    postJSON<void>(`${API_BASE}/admin/setup/complete?reset=true`, {}),
}

// ─── Admin → Settings types ──────────────────────────────────────────
//
// Mirror the Go shapes in apps/api/internal/settings/copilot.go. The
// frontend reads `effective` for "what's in effect right now" and
// `stored` for per-field "configured here vs inherits from env" badges.
// Secrets never round-trip — the API returns only masked previews.

export interface CopilotSettingsResponse {
  effective: {
    enabled: boolean
    provider: string
    model: string
    apiKeyMasked: string
    baseURL?: string
    hasFallback: boolean
    fallbackProvider?: string
    fallbackModel?: string
    fallbackApiKeyMasked?: string
    fallbackBaseURL?: string
    maxTokens: number
    autoCompact: boolean
    showToolCalls: boolean
    actionsEnabled: boolean
    destructiveActionsEnabled: boolean
    // Auto-compact tunables surfaced by the backend so the UI shows
    // "what's in effect right now" without a second round-trip. The
    // server emits these with `omitempty` semantics, so they may be
    // absent on a fresh install with no overrides and a model whose
    // defaults haven't materialised yet.
    sessionBudgetTokens?: number
    autoCompactThreshold?: number
    compactModel?: string
    compactPreserveTurns?: number
    // Action-progress timeout in effect, milliseconds (UI shows seconds).
    actionProgressTimeoutMs?: number
    // Max tool-call rounds in effect.
    maxRounds?: number
    // Model a conversation moves to once it leaves the cluster; absent = off.
    escalationModel?: string
  }
  stored: {
    hasPrimaryOverride: boolean
    hasFallbackOverride: boolean
    // The fallback was turned off here, env included. While off, effective's
    // fallback fields describe the env fallback that turning it on restores.
    fallbackOff?: boolean
    primary?: {
      provider?: string
      apiKeyMasked?: string
      apiKeyConfigured: boolean
      model?: string
      baseURL?: string
    }
    fallback?: {
      provider?: string
      apiKeyMasked?: string
      apiKeyConfigured: boolean
      model?: string
      baseURL?: string
    }
    otherFields?: {
      maxTokens?: number
      autoCompact?: boolean
      sessionBudgetTokens?: number
      autoCompactThreshold?: number
      compactModel?: string
      compactPreserveTurns?: number
      showToolCalls?: boolean
      actionsEnabled?: boolean
      destructiveActionsEnabled?: boolean
      actionProgressTimeoutMs?: number
      maxRounds?: number
      escalationModel?: string
    }
  }
  secretsReadable: boolean
}

// CopilotSettingsPutRequest mirrors the backend putCopilotRequest. All
// fields are optional. `patch.*` carries non-secret config; the
// `plaintextAPIKey` fields sit at the top level so the on-wire shape
// keeps secrets out of the nested patch object that error responses
// and logs may echo.
export interface CopilotSettingsPutRequest {
  patch?: {
    primary?: {
      provider?: string
      model?: string
      baseURL?: string
    }
    fallback?: {
      provider?: string
      model?: string
      baseURL?: string
    }
    maxTokens?: number
    autoCompact?: boolean
    sessionBudgetTokens?: number
    autoCompactThreshold?: number
    compactModel?: string
    compactPreserveTurns?: number
    showToolCalls?: boolean
    actionsEnabled?: boolean
    destructiveActionsEnabled?: boolean
    // Milliseconds on the wire; the form converts the seconds the admin types.
    actionProgressTimeoutMs?: number
    // Max tool-call rounds per Kobi turn. Clamped to [2, 40] server-side.
    maxRounds?: number
    // Escalation model, on the primary's provider and key. "" turns it off.
    escalationModel?: string
  }
  plaintextAPIKey?: string
  plaintextFallbackAPIKey?: string
}

// ─── Admin → Settings → Notifications types ───────────────────────────
//
// Mirror the Go shapes in apps/api/internal/settings/notifications.go.
// Same layering convention as Copilot: `effective` = what's live now,
// `stored` = per-field "which fields are coming from BoltDB" markers
// for the source badge. Webhook URLs and SMTP password never round-
// trip plaintext; only masked previews on the way out, plaintext on
// the way in via dedicated top-level fields.

export interface BurstLimits {
  thresholdMin: number
  thresholdMax: number
  windowMinSeconds: number
  windowMaxSeconds: number
  quietMinSeconds: number
  quietMaxSeconds: number
  maxWaitMinSeconds: number
  maxWaitMaxSeconds: number
  listLimitMin: number
  listLimitMax: number
}

export interface NotificationsSettingsResponse {
  effective: {
    masterEnabled: boolean
    minSeverity: string // 'critical' | 'warning' | 'info'
    cooldownSeconds: number
    baseURL?: string
    includeResolved: boolean
    // Burst summaries: a cluster that opens burstThreshold insights within
    // burstWindowSeconds gets one summary instead. A digest with more than
    // digestListLimit insights is summarised too. Always on; burstLimits
    // bounds every value.
    burstThreshold: number
    burstWindowSeconds: number
    burstQuietSeconds: number
    burstMaxWaitSeconds: number
    digestListLimit: number

    // Tri-state per channel:
    //   configured = required fields are filled
    //   enabled    = operator's toggle is on
    //   active     = configured && enabled (= what BuildNotifiers gates on)
    slackConfigured: boolean
    slackEnabled: boolean
    slackActive: boolean
    slackWebhookMasked?: string

    discordConfigured: boolean
    discordEnabled: boolean
    discordActive: boolean
    discordWebhookMasked?: string

    emailConfigured: boolean
    emailEnabled: boolean
    emailActive: boolean
    emailHost?: string
    emailPort?: number
    emailUsername?: string
    emailPasswordMasked?: string
    emailFrom?: string
    emailTo?: string[]
    emailDigestMode?: string
  }
  stored: {
    hasGlobalOverride: boolean
    hasSlackOverride: boolean
    hasDiscordOverride: boolean
    hasEmailOverride: boolean
    global?: {
      masterEnabled?: boolean
      minSeverity?: string
      cooldownSeconds?: number
      baseURL?: string
      includeResolved?: boolean
      burstThreshold?: number
      burstWindowSeconds?: number
      burstQuietSeconds?: number
      burstMaxWaitSeconds?: number
      digestListLimit?: number
    }
    slack?: {
      webhookConfigured: boolean
      webhookMasked?: string
    }
    discord?: {
      webhookConfigured: boolean
      webhookMasked?: string
    }
    email?: {
      host?: string
      port?: number
      username?: string
      passwordConfigured: boolean
      passwordMasked?: string
      from?: string
      to?: string[]
      digestMode?: string
    }
  }
  secretsReadable: boolean
  /** The bounds the burst settings must stay within. Absent from an older
   *  backend. */
  burstLimits?: BurstLimits
}

export interface NotificationsSettingsPutRequest {
  patch?: {
    global?: {
      masterEnabled?: boolean
      minSeverity?: string
      cooldownSeconds?: number
      baseURL?: string
      includeResolved?: boolean
      burstThreshold?: number
      burstWindowSeconds?: number
      burstQuietSeconds?: number
      burstMaxWaitSeconds?: number
      digestListLimit?: number
    }
    slack?: {
      enabled?: boolean
    }
    discord?: {
      enabled?: boolean
    }
    email?: {
      enabled?: boolean
      host?: string
      port?: number
      username?: string
      from?: string
      to?: string[]
      digestMode?: string
    }
  }
  plaintextSlackWebhookURL?: string
  plaintextDiscordWebhookURL?: string
  plaintextSMTPPassword?: string
}

// ─── Admin → Settings → Auth types ────────────────────────────────────
//
// Mirrors apps/api/internal/settings/auth.go. UI exposes only the
// safe-to-change subset (TTLs + read-only enabled state); JWT secret /
// data dir / admin password stay out of UI editing because they're
// either security-critical (key rotation blows up every encrypted blob)
// or filesystem-bound (data dir).

export interface AuthSettingsEffective {
  enabled: boolean
  accessTokenExpirySeconds: number
  refreshTokenExpirySeconds: number
}

export interface AuthSettingsResponse {
  effective: AuthSettingsEffective
  bootSnapshot: AuthSettingsEffective
  stored: {
    hasOverride: boolean
    enabled?: boolean
    accessTokenExpirySeconds?: number
    refreshTokenExpirySeconds?: number
  }
  pendingRestart: boolean
  jwtSecretFromEnv: boolean
  jwtSecretMasked?: string
}

export interface AuthSettingsPutRequest {
  patch?: {
    enabled?: boolean
    accessTokenExpirySeconds?: number
    refreshTokenExpirySeconds?: number
  }
}

// ─── Admin → Settings → General types ─────────────────────────────────

export interface GeneralSettingsResponse {
  effective: {
    displayName: string
    defaultRefreshIntervalSeconds: number
    prodNamespacePattern: string
    updateCheckEnabled: boolean
    cacheSyncTimeoutSeconds: number
    rightSizingMinHistoryHours?: number
  }
  stored: {
    hasOverride: boolean
    displayName?: string
    defaultRefreshIntervalSeconds?: number
    prodNamespacePattern?: string
    updateCheckEnabled?: boolean
    cacheSyncTimeoutSeconds?: number
    rightSizingMinHistoryHours?: number
  }
}

export interface GeneralSettingsPutRequest {
  patch?: {
    displayName?: string
    defaultRefreshIntervalSeconds?: number
    prodNamespacePattern?: string
    updateCheckEnabled?: boolean
    cacheSyncTimeoutSeconds?: number
    rightSizingMinHistoryHours?: number
  }
}

// ─── Admin → Settings → Ingest channel types (spec #09 V2) ────────────
//
// Mirrors apps/api/internal/settings/ingest_channel.go. Three of the
// fifteen fields require a restart to apply (auth mode + audience +
// mTLS); the rest hot-reload. pendingRestart only flips on the
// restart-required subset diffing against bootSnapshot.

export interface IngestChannelEffective {
  // Channel security (restart-required).
  agentAuthMode: string
  agentTokenAudience: string
  agentRequireMTLS: boolean
  // Rate limiting.
  agentRateLimitEnabled: boolean
  agentRateLimitRPS: number
  agentRateLimitBurst: number
  // Cluster auto-registration.
  agentAutoRegisterClusters: boolean
  agentRegistryPruneHorizonSecs: number
  // Prom remote_write.
  remoteWriteEnabled: boolean
  remoteWriteAuthMode: string
  promWriteDefaultSamplesPerSec: number
  promWriteDefaultBurstSamples: number
  promWriteDefaultMaxActiveSeries: number
  promWriteDefaultMaxActiveSeriesGlobal: number
  // Tunnels.
  agentTunnelIdleTimeoutSecs: number
  // Agent-proxy resilience (live-tunable).
  connectTimeoutSeconds: number
  stuckTimeoutSeconds: number
  requestTimeoutSeconds: number
}

export interface IngestChannelStored {
  hasOverride: boolean
  agentAuthMode?: string
  agentTokenAudience?: string
  agentRequireMTLS?: boolean
  agentRateLimitEnabled?: boolean
  agentRateLimitRPS?: number
  agentRateLimitBurst?: number
  agentAutoRegisterClusters?: boolean
  agentRegistryPruneHorizonSecs?: number
  remoteWriteEnabled?: boolean
  remoteWriteAuthMode?: string
  promWriteDefaultSamplesPerSec?: number
  promWriteDefaultBurstSamples?: number
  promWriteDefaultMaxActiveSeries?: number
  promWriteDefaultMaxActiveSeriesGlobal?: number
  agentTunnelIdleTimeoutSecs?: number
  connectTimeoutSeconds?: number
  stuckTimeoutSeconds?: number
  requestTimeoutSeconds?: number
}

export interface IngestChannelSettingsResponse {
  effective: IngestChannelEffective
  bootSnapshot: IngestChannelEffective
  stored: IngestChannelStored
  pendingRestart: boolean
}

export interface IngestChannelSettingsPutRequest {
  patch?: Partial<Omit<IngestChannelStored, 'hasOverride'>>
}

// Public UI config — readable by every authenticated user (and by
// unauthenticated requests when auth is disabled). Frontend boots up
// with this before issuing any other query.
export interface UIConfigResponse {
  displayName: string
  defaultRefreshIntervalSeconds: number
}

// /admin/settings/booted-with shape — env var snapshot from process
// start. `sensitive=true` means the value is the placeholder string
// "(set)" rather than the cleartext; the UI renders it differently
// to make it obvious which entries are redacted.
export interface BootedWithEntry {
  name: string
  value: string
  sensitive: boolean
}

export interface BootedWithResponse {
  env: BootedWithEntry[]
  count: number
}

// Backend agent auth posture. The UI uses `enforcement` to decide
// whether the dialog can save with authMode="" — when enforced, the
// Save button is disabled with a tooltip until the operator picks
// ingest-token (or tokenreview, if the backend is in-cluster).
// `tenants` populates the dropdown for the Generate Token flow.
// Rollout-history payload returned by ?detailed=true. Same shape
// across Deployment / StatefulSet / DaemonSet so the timeline UI
// is one component.
export interface RevisionImage {
  container: string
  image: string
}

export interface DetailedRevision {
  revision: number
  name: string
  createdAt: string
  age: string
  images: RevisionImage[]
  changeCause: string
  replicaCount: number
  active: boolean
  // Full workload manifest AS OF this revision (live object with this
  // revision's pod template swapped in), sanitized to clean YAML — for the
  // History-tab revision diff. Per-revision metadata churn + pod-template-hash
  // stripped server-side; empty if it couldn't be rendered.
  manifestYaml?: string
}

export interface RolloutHistory {
  currentRevision: number
  revisions: DetailedRevision[]
}

// Set resources types — Tier 2 #6. The patch shape mirrors the API
// design in internal/k8s-operations/tier2-set-resources.md: every
// dimension is independently optional, so the operator can bump
// only memory limit without touching cpu request, etc.
//
// Empty strings are treated as "leave alone" in v1 (same as field
// absent). Removing a dimension is deferred to v2 — operators have
// the YAML editor for that path.
export interface ResourceQuantityInput {
  cpu?: string
  memory?: string
}

export interface ContainerResourcesPatch {
  container: string
  initContainer?: boolean
  requests?: ResourceQuantityInput
  limits?: ResourceQuantityInput
}

// ContainerResourcePair is the response-side from/to envelope. Both
// requests and limits arrive as a flat map[string]string — the
// backend pre-flattens them so the UI doesn't need to handle
// nullable nested shapes.
export interface ContainerResourcePair {
  container: string
  initContainer?: boolean
  requests?: Record<string, string>
  limits?: Record<string, string>
}

// Set env types — Tier 2 #7. Mirrors k8s.io/api/core/v1.EnvVarSource
// for the valueFrom variants (configMap / secret / field /
// resourceField); for v1 the UI primarily exercises configMap and
// secret refs.
export interface ConfigMapKeyRef {
  name: string
  key: string
  optional?: boolean
}

export interface SecretKeyRef {
  name: string
  key: string
  optional?: boolean
}

export interface ObjectFieldRef {
  fieldPath: string
}

export interface EnvVarSourcePatch {
  configMapKeyRef?: ConfigMapKeyRef
  secretKeyRef?: SecretKeyRef
  fieldRef?: ObjectFieldRef
}

export interface EnvVarPatch {
  name: string
  action: 'set' | 'remove'
  value?: string
  valueFrom?: EnvVarSourcePatch
}

export interface ContainerEnvPatch {
  container: string
  initContainer?: boolean
  env: EnvVarPatch[]
}

export interface SetEnvBody {
  containers: ContainerEnvPatch[]
  triggerRollout?: boolean
}

// Response-side: each entry's resolved kind + value or valueFrom so
// the UI can render the from/to diff without inspecting nested
// variants.
export type EnvEntryKind = 'literal' | 'configMap' | 'secret' | 'field' | 'resourceField' | 'removed'

export interface EnvEntryPair {
  name: string
  kind: EnvEntryKind
  value?: string
  valueFrom?: EnvVarSourcePatch
}

export interface ContainerEnvSnapshot {
  container: string
  initContainer?: boolean
  env: EnvEntryPair[]
}

// Edit metadata types — Tier 2 #8. Both labels and annotations use
// the same Add/Remove envelope; the backend issues a JSON merge
// patch where Remove keys appear as null values (RFC 7396 = delete).
export interface MetadataMapEdit {
  add?: Record<string, string>
  remove?: string[]
}

export interface EditMetadataBody {
  labels?: MetadataMapEdit
  annotations?: MetadataMapEdit
}

// Response-side per-map diff — the operator sees added (highlight),
// updated (from→to), and removed (strike) keys without having to
// recompute against the live state.
export interface MetadataDiff {
  from: Record<string, string>
  to: Record<string, string>
  added?: string[]
  updated?: string[]
  removed?: string[]
}

// Secret reveal types — Tier 2 #9. The backend classifies each
// revealed value as either text (UTF-8 printable) or binary (anything
// else). Binary entries deliberately omit the value field — the UI
// renders a sha256 + length descriptor with a download affordance
// instead of trying to print bytes that would crash the renderer or
// produce unhelpful gibberish.
export type SecretRevealedValueKind = 'text' | 'binary'

export interface SecretRevealedValue {
  key: string
  kind: SecretRevealedValueKind
  value?: string
  sha256?: string
  bytes?: number
}

export interface SecretRevealResponse {
  name: string
  namespace: string
  type: string
  revealedAt: string
  values: SecretRevealedValue[]
  missing: string[]
}

// Apply new manifest types — Tier 2 #10. Response is the bare
// identifying fields the UI uses to navigate to the new resource
// (kind, name, namespace, uid). The backend strips status and
// managedFields before responding so the payload stays minimal.
export interface CreateResourceResponse {
  status: 'created'
  name: string
  namespace: string
  kind: string
  apiVersion: string
  uid: string
  // Post-create detail snapshot the backend produces by polling the
  // informer cache for up to ~500ms after the apiserver Create()
  // returns. Used by NewResourceModal to seed the detail query cache
  // before navigating, eliminating the "Resource not found" flash
  // that used to appear while the cache caught up. May be null when
  // the cache never observed the create inside the retry budget; the
  // caller falls back to the regular detail fetch with retry.
  resource: ResourceItem | null
}

export type AgentAuthEnforcement = 'enforced' | 'permissive' | 'disabled'

export interface AgentAuthInfo {
  enforcement: AgentAuthEnforcement
  tenants: AgentTenantBrief[]
}

export interface AgentTenantBrief {
  id: string
  name: string
  disabled: boolean
}

export interface AgentIssueTokenRequest {
  // tenantId is accepted for wire-compat but IGNORED — the token is always
  // scoped to the caller's session org.
  tenantId?: string
  // Team that will own the cluster (multi-tenant only; unused in OSS).
  teamId?: string
  label?: string
  // materialize=true creates the Secret in the CONNECTED cluster in one click
  // (backend-reachable flows). Omit for issue-only: the plaintext token is
  // returned so the operator creates the Secret in a REMOTE cluster via kubectl.
  materialize?: boolean
  namespace?: string
  secretName?: string
  ttlSeconds?: number
}

// The response carries EITHER the plaintext `token` (issue-only — the operator
// secures a REMOTE cluster with the kubectl the wizard emits) OR the
// materialized Secret's name+namespace (backend-reachable flows).
export interface AgentIssueTokenResponse {
  token?: string
  secretName?: string
  namespace?: string
  tokenPrefix: string
  tokenLabel: string
  tenantId: string
  // When the token stops working if no agent uses it (copy path only).
  unusedExpiresAt?: string
}

// Live agent registry entry — one per currently-connected gRPC stream.
// Spec #09 V2 Item 5b. Mirrors the backend's AdminAgentEntry verbatim.
export interface AdminAgentEntry {
  clusterId: string
  agentId: string
  nodeName: string
  tenantId?: string
  authMode?: string
  // Unix seconds when the stream first opened.
  connectedAt: number
}

// Backend topology hints for the agent install / add-cluster wizards.
// `deploymentMode` is "in-cluster" when KubeBolt is running with a SA
// token (Helm install) and "external" when it's the desktop binary or
// docker-compose. The two backendUrl variants distinguish "install
// agent in this same cluster" (internal DNS) from "register a remote
// cluster" (must use externalEndpoint, empty when agent-ingest is only
// ClusterIP-reachable).
export interface AgentInstallDefaults {
  deploymentMode: 'in-cluster' | 'external'
  selfNamespace?: string
  internalBackendUrl?: string
  externalEndpoint?: string
  // Operator-configured external ingest endpoint (KUBEBOLT_AGENT_INGEST_URL /
  // platform override). Non-empty ⇒ HOSTED / SaaS: the add-cluster wizard uses
  // it as the sole backendUrl default and switches to SaaS-mode.
  agentIngestUrl?: string
  agentNamespace: string
  agentIngestService?: AgentIngestServiceInfo
}

export interface AgentIngestServiceInfo {
  namespace: string
  name: string
  type: string // ClusterIP | LoadBalancer | NodePort
  port: number
  nodePort?: number
  externalIp?: string
  hostname?: string
}

// ─── Integration types ───
// Kept in sync with the Go types in apps/api/internal/integrations.

export type IntegrationStatus =
  | 'not_installed'
  | 'installed'
  | 'degraded'
  | 'unknown'

export interface IntegrationHealth {
  podsReady: number
  podsDesired: number
  message?: string
}

export interface IntegrationFeatureFlag {
  key: string
  label: string
  description?: string
  enabled: boolean
  // Optional non-boolean state (e.g. the agent's "Permission tier"
  // surfaces "Cluster-wide read" / "Operator" / "Metrics only"
  // here). When present, the panel renders it instead of the
  // on/off pill.
  value?: string
  requires?: string[]
}

export interface Integration {
  id: string
  name: string
  description: string
  docsUrl?: string
  capabilities?: string[]
  status: IntegrationStatus
  version?: string
  namespace?: string
  features?: IntegrationFeatureFlag[]
  health?: IntegrationHealth
  // True when the installed workload carries the
  // managed-by=kubebolt label — i.e. KubeBolt installed it.
  // False for workloads installed via Helm, kubectl apply, or any
  // other external path. Meaningful only when status is
  // 'installed' or 'degraded'.
  managed: boolean
  // True when the underlying provider implements Install/Uninstall
  // through the backend. False for ingest-based integrations
  // (e.g. Prometheus remote_write) that have no in-cluster
  // workload KubeBolt could create or destroy. Drives whether the
  // Manage panel renders the Danger zone + uninstall affordance.
  installable: boolean
}

// --- MCP connectors ---
// A curated connector lets Kobi (and Autopilot) read the cloud resources a
// workload depends on through the provider's MCP server, with the org's own
// read-only credentials. The catalog is fixed in the binary; an org only
// chooses whether to turn one on and with which credentials.

export type McpConnectorStatus = 'available' | 'enabled' | 'paused' | 'plan' | 'error'

// One configuration field. The drawer renders its form from these and the
// backend validates against the same definition.
export interface McpFieldSchema {
  name: string
  label: string
  help?: string
  placeholder?: string
  secret: boolean
  required: boolean
  // Rarely changed; rendered behind an "Advanced" disclosure.
  advanced?: boolean
  // The value spans lines (a pasted credential JSON): rendered as a textarea.
  // Only these fields may hold a line break; the backend rejects one anywhere
  // else.
  multiline?: boolean
  options?: { value: string; label: string }[]
  default?: string
  // KubeBolt creates the value once per organization and the admin only
  // copies it (the AWS external ID). Shown read-only, never sent back: the
  // API refuses a save or a test that carries it.
  generated?: boolean
}

// One way of giving KubeBolt access. Modes this install does not allow (the
// ones that borrow the server's own cloud identity, in multi-tenant installs)
// are omitted by the backend, so every mode listed here can be chosen.
export interface McpAuthMode {
  id: string
  label: string
  description: string
  // Uses the identity of the machine KubeBolt runs on.
  selfHostedOnly: boolean
  fields: McpFieldSchema[]
}

// A plain-language line of what the connector reads, and for whom.
export interface McpConnectorFamily {
  label: string
  detail: string
  kobi: boolean
  autopilot: boolean
}

// A connector that is built but not offered yet (Google Cloud). Listed so it
// reads as next, not as never; nothing about it can be set up or opened.
export interface McpComingSoonConnector {
  id: string
  name: string
  category: 'cloud' | 'observability' | string
  description: string
  // Labels of what it will read.
  families: string[] | null
}

export interface McpSetupStep {
  title: string
  // May carry `inline code` spans in backticks.
  body: string
  code?: string
  language?: 'json' | 'shell' | 'text'
  // Replaces the steps before it instead of following them ("Or use this
  // machine's credentials"): rendered unnumbered.
  alternative?: boolean
}

// The lowest role that may use a connector in Kobi. Autopilot is not bound by
// it. The backend always reports the effective value ('editor' by default).
export type McpKobiMinRole = 'viewer' | 'editor' | 'admin'

export interface McpConnector {
  id: string
  name: string
  category: 'cloud' | 'observability' | string
  description: string
  tags: string[] | null
  docsURL: string
  minPlan: string
  // False when the org's plan does not include the connector; upgradeTo then
  // names the plan that does (when one is buyable now).
  entitled: boolean
  upgradeTo?: string
  status: McpConnectorStatus
  // The stored switches behind status. A paused connector that still carries
  // a lastError reports 'paused', but Pause/Resume read these, not status.
  enabled: boolean
  paused: boolean
  // Active auth mode id; '' when the connector was never configured.
  mode: string
  authModes: McpAuthMode[] | null
  families: McpConnectorFamily[] | null
  // How much of the provider each consumer reads, in the provider's own
  // unit: AWS services, Azure commands, Google Cloud tools. Absent when the
  // backend cannot say.
  reach?: { unit: string; kobi: number; autopilot: number } | null
  // What it never does, in plain language.
  never: string[] | null
  // Local tool names per consumer — the raw list behind "Technical details".
  tools: { kobi: string[] | null; autopilot: string[] | null }
  config: {
    // Stored non-secret values. Secrets are never returned — only whether
    // one is set, and which stored ones can no longer be decrypted (the
    // encryption key rotated since they were saved).
    fields: Record<string, string> | null
    secretsConfigured: Record<string, boolean> | null
    secretsUnreadable: string[] | null
  }
  verifiedAt?: string
  verifiedTools?: number
  // From the last passing test of the stored config: who the provider said
  // KubeBolt was, and what about that setup still needs attention (the AWS
  // account's root user). Cleared by a config change or a clean pass.
  verifiedIdentity?: string
  verifiedWarning?: string
  // A sentence an admin can act on, set when status is 'error'.
  lastError?: string
  kobiMinRole: McpKobiMinRole
  // safety: a few lines on what protects the customer's side, shown above
  // the steps. May carry `inline code` spans in backticks.
  setupGuide: { safety?: string[] | null; steps: McpSetupStep[] | null }
}

export interface McpConnectorPut {
  enabled?: boolean
  paused?: boolean
  // Not configuration: changing it alone keeps the verification.
  kobiMinRole?: McpKobiMinRole
  mode?: string
  fields?: Record<string, string>
  // null or absent = keep, "" = clear, value = set.
  secrets?: Record<string, string | null>
}

// Unsaved form values to test, merged over the stored config server-side.
export interface McpConnectorDraft {
  mode?: string
  fields?: Record<string, string>
  secrets?: Record<string, string | null>
}

export interface McpConnectorTestResult {
  ok: boolean
  tools: number
  latencyMs: number
  // Who the provider says KubeBolt is (e.g. the assumed-role ARN).
  identity?: string
  // One harmless read proving the credentials reach the control plane, not
  // only the MCP endpoint.
  canary?: { tool: string; ok: boolean }
  // A sentence an admin can act on, and what to check.
  error?: string
  hint?: string
  // A passing test whose setup still needs attention (root credentials).
  warning?: string
}

// Per-integration install configs. Each one matches the provider's
// own decoding shape on the backend. For the agent, keeping this
// here means the install wizard gets type-checked end to end.
export interface AgentInstallConfig {
  namespace?: string
  backendUrl: string
  clusterName?: string
  hubbleEnabled?: boolean

  // RBACMode picks the agent SA's permission tier. Maps 1:1 to
  // helm chart values.rbac.mode and to the OSS manifests
  // deploy/agent/kubebolt-agent-{metrics,reader,operator}.yaml.
  //
  //   metrics  — narrow (kubelet stats + pods + namespaces). Proxy
  //              stays OFF; only metrics + Hubble flows ship.
  //   reader   — cluster-wide get/list/watch on `*/*`. Proxy ON
  //              (mandatory). Mutations come back 403.
  //   operator — wildcard read+write on `*/*`. Proxy ON (mandatory).
  //              Auth REQUIRED (cluster-admin scoped to SA token).
  //
  // Default in the wizard is "reader" — the typical install for the
  // SaaS-style topology where the backend reaches the cluster via
  // the agent's outbound channel.
  rbacMode?: 'metrics' | 'reader' | 'operator'

  // K8s API proxy explicit override. The backend auto-derives this
  // from rbacMode (off for metrics, on for reader/operator), so
  // most callers leave it unset. Setting it to false while
  // rbacMode is reader/operator is rejected — those modes only make
  // sense with the proxy on.
  proxyEnabled?: boolean

  // Deprecated: superseded by rbacMode. Kept for wire-compat with
  // older clients; backend folds it into rbacMode=operator when
  // rbacMode is empty.
  proxyOperatorRbac?: boolean

  // Auth wiring against the backend's gRPC channel. Empty → no
  // auth headers (only valid when backend runs auth-disabled).
  // "ingest-token" → backend admin issues a long-lived token from
  // the Agent Tokens page; user creates a Secret in the agent's
  // namespace; this field names that Secret. "tokenreview" not
  // wizard-supported yet (in-cluster scenarios use Helm directly).
  authMode?: '' | 'ingest-token' | 'tokenreview'
  authTokenSecret?: string

  // Transport TLS to the backend's gRPC channel. Maps to the helm chart's
  // tls.enabled. Only consumed by the copy-paste helm flow (AddClusterWizard);
  // the backend-applied install (installIntegration) decides transport itself.
  // Default OFF — a dev/plaintext backend is the common first install; the
  // operator flips it on when the backend terminates TLS.
  tlsEnabled?: boolean

  imageRepo?: string
  imageTag?: string
  imagePullPolicy?: 'Always' | 'IfNotPresent' | 'Never'

  // Override the default Hubble relay target.
  hubbleRelayAddress?: string
  // TLS / mTLS material. The Secret must already exist in the
  // target namespace with keys ca.crt (+ optional tls.crt/tls.key
  // for mTLS). Install fails fast when the Secret is missing.
  hubbleRelayTls?: {
    existingSecret: string
    serverName?: string
  }

  // Scheduling. Keys must be strings; empty keys are skipped by
  // the wizard before submit.
  nodeSelector?: Record<string, string>
  priorityClassName?: string

  // K8s quantity strings (e.g. "100m", "128Mi").
  resources?: {
    cpuRequest?: string
    cpuLimit?: string
    memoryRequest?: string
    memoryLimit?: string
  }

  logLevel?: string

  // ─── Full-capability surface (AddClusterWizard helm-command flow) ───
  // Metrics source beyond the always-on kubelet stats. scrape and promread
  // are mutually exclusive (the chart double-emits otherwise) — the wizard
  // models them as one radio.
  //   kubelet  — kubelet/cAdvisor only (default)
  //   scrape   — add the vmagent sidecar (scrapes prometheus.io/scrape pods)
  //   promread — Mode C: read from an existing Prometheus (AMP/GMP/Azure/...)
  metricsSource?: 'kubelet' | 'scrape' | 'promread'
  promRead?: {
    url?: string
    authMode?: 'none' | 'basicAuth' | 'bearer' | 'awsSigV4' | 'gcpIam' | 'azureWorkloadIdentity'
    basicAuthUsername?: string
    bearerToken?: string
    awsRegion?: string
  }
  // Prometheus the BUNDLED OpenCost queries for allocation math — only for
  // opencostMode='bundled' AND only when metricsSource is not 'promread'.
  // A different consumer from promRead.url: the agent scrapes OpenCost's
  // /metrics directly, while OpenCost itself needs a Prometheus to attribute
  // cost to workloads, and without a reachable one it exits fatally on boot.
  //
  // When metricsSource IS 'promread' this field is neither shown nor read —
  // that URL is the single source. See opencostPromUrlFor.
  opencostPrometheusUrl?: string
  // mTLS material (only meaningful when tlsEnabled). Secrets must pre-exist in
  // the target namespace.
  tlsCaSecret?: string
  tlsClientCertSecret?: string
  // ServiceAccount annotations — IRSA (EKS) / Workload Identity (GKE/AKS),
  // required when promRead auth uses the cloud's ambient credentials.
  serviceAccountAnnotations?: Array<{ k: string; v: string }>
  // Tolerate every taint so the DaemonSet lands on all nodes (control-plane etc).
  tolerateAll?: boolean
  // Override the chart's derived GOMEMLIMIT (empty = derive 90% of the limit).
  gomemlimit?: string
  // Free-form extra env vars — escape hatch for knobs without a first-class field.
  extraEnv?: Array<{ name: string; value: string }>
  // ─── OpenCost cost integration (populates the Cost dashboards) ───
  // Three ways to source OpenCost's cost/allocation metrics:
  //   bundled  — install the official OpenCost sub-chart (opencost.enabled=true);
  //   scrape   — scrape an OpenCost you already run
  //              (collectors.exporters.opencost=<opencostScrapeUrl>);
  //   promread — read the cost families from your existing Prometheus (Mode C).
  opencostMode?: 'off' | 'bundled' | 'scrape' | 'promread'
  // OpenCost /metrics URL — only for opencostMode='scrape'.
  opencostScrapeUrl?: string
}

export interface FlowEdge {
  srcNamespace: string
  srcPod: string
  dstNamespace: string
  dstPod: string
  // For pod-to-external flows, dstIp carries the peer address and
  // dstFqdn (when DNS visibility is enabled) carries the observed
  // hostname. dstPod / dstNamespace are empty in that case.
  dstIp?: string
  dstFqdn?: string
  verdict: string
  ratePerSec: number
  l7?: L7Summary
}

// Present on forwarded edges when Cilium's proxy emitted HTTP L7 events
// for the destination pod. Absent on drops and on pairs without L7
// visibility enabled.
export interface L7Summary {
  requestsPerSec: number
  statusClass: Partial<Record<'info' | 'ok' | 'redir' | 'client_err' | 'server_err' | 'unknown', number>>
  avgLatencyMs?: number
}

export interface FlowEdgesResponse {
  edges: FlowEdge[]
  windowMinutes: number
  source: string
  // True when flow series exist for this cluster within a 15m lookback, even
  // if none fell inside the rate window. Lets the map tell "ingest quiet /
  // catching up" apart from "no Hubble source". Optional for backward-compat
  // with older backends (treated as false when absent).
  sourcePresent?: boolean
}

// --- Scrape coverage (Phase 2 Day 5) ---
// Which observability sources are actively shipping samples to VM
// for the active cluster. Drives the dashboard banner that tells
// the operator "you have agent + hubble; node-exporter is missing".
export interface CoverageSource {
  name: string         // "kubebolt-agent" | "node-exporter" | "kube-state-metrics" | "hubble"
  probe: string        // PromQL the backend ran for this source
  status: 'active' | 'inactive'
}

export interface CoverageResponse {
  sources: CoverageSource[]
  lookbackMinutes: number
}

// --- Agent ingest tokens ---
//
// The backend redacts plaintext + hashes from list/get responses.
// Plaintext appears ONLY in IssuedToken.token, returned by issue and
// rotate. The UI must surface it once and never persist it client-side.
export interface Tenant {
  id: string
  name: string
  plan: string
  disabled: boolean
  createdAt: string
  updatedAt: string
  tokenCount: number
  activeTokenCount: number
}

export interface IngestToken {
  id: string
  prefix: string // first 8 chars after "kb_" — safe to display
  label: string
  createdAt: string
  createdBy: string
  lastUsedAt?: string
  expiresAt?: string
  revokedAt?: string
  active: boolean
  // Present only while the token has never been used: when it stops working
  // unless an agent uses it first (the wizards' tokens).
  unusedExpiresAt?: string
}

export interface TenantWithTokens extends Tenant {
  ingestTokens: IngestToken[]
}

export interface IssuedToken {
  token: string // plaintext — shown once
  info: IngestToken
}

// --- REST API tokens (kbs_ service / kbk_ customer key) ---
//
// Distinct from the ingest tokens above: these authenticate non-interactive
// callers against the REST API (/api/v1/*). Service tokens (kbs_) are for
// internal machine callers (Autopilot, EE) and are rejected over the public
// edge; API tokens (kbk_) are for customer integrations / CI-CD and work
// from anywhere. Mirrors apps/api/internal/auth/api_tokens_store.go.
export type APITokenType = 'service' | 'apikey'

export interface APIToken {
  id: string
  prefix: string // e.g. "kbs_7ixpmg36" — safe to display
  label: string
  type: APITokenType
  role: string // admin | editor | viewer
  scopes?: string[]
  tenantId?: string
  clusterId?: string
  // Read allow-list for an API key: cluster ids it may see. Absent/empty =
  // every cluster of the org. Service tokens never carry one.
  clusters?: string[]
  createdAt: string
  createdBy: string
  lastUsedAt?: string
  expiresAt?: string
  revokedAt?: string
}

export interface IssuedAPIToken {
  token: string // plaintext — shown once
  apiToken: APIToken
}

export interface CreateAPITokenRequest {
  label: string
  type?: APITokenType
  role?: string
  scopes?: string[]
  ttlHours?: number
  clusters?: string[]
}

// --- Per-tenant Prom remote_write limits ---
//
// Mirrors apps/api/internal/auth/tenant_limits.go. Each TenantLimits
// field is optional — a missing value means "inherit the system
// default". The Effective view collapses overrides + defaults so the
// enforcement layers (rate limiter, cardinality tracker) consume
// concrete numbers; the UI compares Custom against Effective to
// decide which fields render the "Default" vs "Custom" badge.
export interface TenantLimits {
  writeSamplesPerSec?: number
  writeBurstSamples?: number
  maxActiveSeries?: number
}

export interface EffectiveLimits {
  writeSamplesPerSec: number
  writeBurstSamples: number
  maxActiveSeries: number
}

export interface LimitsResponse {
  effective: EffectiveLimits
  custom?: TenantLimits
  defaults: EffectiveLimits
}

// Prometheus-compatible range query response (from VictoriaMetrics).
export interface PromRangeResponse {
  status: 'success' | 'error'
  data?: {
    resultType: 'matrix' | 'vector' | 'scalar' | 'string'
    result: Array<{
      metric: Record<string, string>
      values: Array<[number, string]> // [unix_seconds, value_as_string]
    }>
  }
  error?: string
  errorType?: string
}

// Cluster-wide rollout event. Mirrors apps/api/internal/models/types.go
// DeployEvent. `deployedAt` is RFC3339 (Go's default time.Time JSON
// encoding); the client converts to unix ms / s as needed at the
// chart layer.
// falcoValue — a Falco field, or undefined for its placeholders of "unknown".
function falcoValue(v?: string): string | undefined {
  return v && v !== '<nil>' && v !== '<NA>' ? v : undefined
}

export interface DeployEvent {
  namespace: string
  kind: string // "Deployment" today; "StatefulSet" / "DaemonSet" once
  // a ControllerRevision lister lands on the connector
  name: string
  deployedAt: string
  image?: string
}

// Instant query response — `value` is singular for vector results.
export interface PromVectorResponse {
  status: 'success' | 'error'
  data?: {
    resultType: 'matrix' | 'vector' | 'scalar' | 'string'
    result: Array<{
      metric: Record<string, string>
      value: [number, string] // [unix_seconds, value_as_string]
    }>
  }
  error?: string
  errorType?: string
}
