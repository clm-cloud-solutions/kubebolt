import type { Notice, NoticeCategory, NoticeCounts, NoticeKind } from '@/services/api'

// The bell's pure rules, kept apart from the components so each one is tested
// on its own: the counter's three states, the panel's groups, the wording of
// times and of an approval's deadline.

/** What the bell's badge shows. */
export type BellBadge =
  | { kind: 'count'; label: string } // red: something unread needs you
  | { kind: 'dot' } //                   green: unread, all informative
  | { kind: 'none' }

/** Red with a number only when an unread notice asks for action (up to
 * «9+»); a green dot when everything unread is informative; nothing else. */
export function bellBadge(counts: NoticeCounts | undefined): BellBadge {
  if (!counts) return { kind: 'none' }
  if (counts.needsYou > 0) return { kind: 'count', label: counts.needsYou > 9 ? '9+' : String(counts.needsYou) }
  if (counts.info > 0) return { kind: 'dot' }
  return { kind: 'none' }
}

/** The bell button's accessible name: how many need you and how many are
 * unread. */
export function bellAriaLabel(counts: NoticeCounts | undefined): string {
  if (!counts) return 'Notifications'
  const unread = counts.needsYou + counts.info
  if (unread === 0) return 'Notifications, nothing unread'
  const parts: string[] = []
  if (counts.needsYou > 0) parts.push(`${counts.needsYou} ${counts.needsYou === 1 ? 'needs' : 'need'} you`)
  parts.push(`${unread} unread`)
  return `Notifications, ${parts.join(', ')}`
}

/** The panel's two groups, each newest first (the API already orders the
 * needs-action ones first). */
export function groupNotices(items: Notice[]): { needsYou: Notice[]; info: Notice[] } {
  const byNewest = (a: Notice, b: Notice) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
  return {
    needsYou: items.filter((n) => n.needsAction).sort(byNewest),
    info: items.filter((n) => !n.needsAction).sort(byNewest),
  }
}

/** «just now», «4 min ago», «2 h ago», «Yesterday», then the date. */
export function noticeTime(iso: string, now: Date = new Date()): string {
  const t = new Date(iso)
  const s = Math.max(0, Math.round((now.getTime() - t.getTime()) / 1000))
  if (s < 60) return 'just now'
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.floor(m / 60)
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  if (t.getTime() >= startOfToday) return `${h} h ago`
  if (t.getTime() >= startOfToday - 86_400_000) return 'Yesterday'
  return t.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
}

/** An approval's deadline in words, or null without one. */
export function approvalDeadline(expiresAt: string | undefined, now: Date = new Date()): { label: string; expired: boolean } | null {
  if (!expiresAt) return null
  const ms = Date.parse(expiresAt) - now.getTime()
  if (Number.isNaN(ms)) return null
  if (ms <= 0) return { label: 'Expired', expired: true }
  const min = Math.ceil(ms / 60_000)
  if (min < 60) return { label: `Expires in ${min} min`, expired: false }
  const h = Math.round(min / 60)
  return { label: `Expires in ${h} h`, expired: false }
}

/** Kinds only an org's admins receive: the item carries an «Admins» tag. */
export function isAdminKind(kind: NoticeKind): boolean {
  return kind === 'credits_80' || kind === 'credits_100' || kind === 'payment_failed' || kind === 'agent_outdated'
}

/** The words of each preferences row, in the order the API lists them. */
/** `label` is the short name of the settings form's label column; `title`
 * the full one. */
export const CATEGORY_COPY: Record<NoticeCategory, { label: string; title: string; description: string; adminOnly?: boolean }> = {
  approvals: {
    label: 'Approvals',
    title: 'Approvals waiting for you',
    description: 'Autopilot actions that need your OK before they run. They expire if nobody answers.',
  },
  plans: {
    label: 'Kobi Plans',
    title: 'Your Kobi Plans',
    description: 'A plan you exported was verified, or one of its checks failed.',
  },
  cluster_contact: {
    label: 'Cluster contact',
    title: 'Your clusters',
    description: 'A cluster lost contact or came back.',
  },
  insight_critical: {
    label: 'Critical insights',
    title: 'Critical insights in your clusters',
    description: 'Only new critical ones. The Insights page keeps everything else.',
  },
  billing: {
    label: 'Credits and billing',
    title: 'AI credits and billing',
    description: '80 % and 100 % of the monthly allowance, and a payment that failed.',
    adminOnly: true,
  },
  agent: {
    label: 'Agent updates',
    title: 'Agent updates',
    description: 'A newer KubeBolt agent is available for clusters in this organization.',
    adminOnly: true,
  },
}
