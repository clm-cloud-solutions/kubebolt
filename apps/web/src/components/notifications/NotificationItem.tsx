import type { ReactNode } from 'react'
import { AlertTriangle, CircleCheck, Clock, CreditCard, Gauge, Wifi, WifiOff, ArrowUpCircle } from 'lucide-react'
import { KobiAutopilotIcon, KobiIcon } from '@/components/kobi'
import type { Notice } from '@/services/api'
import { approvalDeadline, isAdminKind, noticeTime } from '@/utils/notifications'

// One notice in the panel: icon, title, a line of detail, where and when.
// An unread notice carries the green dot and a faint accent background; read,
// it quiets down. Autopilot and Kobi Plans speak with Kobi's face, never a «K».

function NoticeIcon({ notice }: { notice: Notice }) {
  const box = 'w-8 h-8 shrink-0 flex items-center justify-center rounded-lg'
  switch (notice.kind) {
    case 'approval_waiting':
    case 'approval_resolved':
      return (
        <div className={`${box} bg-kb-card border border-kb-border`}>
          <KobiAutopilotIcon className="w-[18px] h-[18px]" />
        </div>
      )
    case 'plan_check_failed':
    case 'plan_verified':
      if (notice.kind === 'plan_verified') {
        return (
          <div className={`${box} bg-status-ok-dim text-status-ok`}>
            <CircleCheck className="w-4 h-4" />
          </div>
        )
      }
      return (
        <div className={`${box} bg-kb-card border border-kb-border`}>
          <KobiIcon className="w-6 h-6" />
        </div>
      )
    case 'cluster_lost':
      return (
        <div className={`${box} bg-kb-elevated text-kb-text-secondary`}>
          <WifiOff className="w-4 h-4" />
        </div>
      )
    case 'cluster_back':
      return (
        <div className={`${box} bg-status-ok-dim text-status-ok`}>
          <Wifi className="w-4 h-4" />
        </div>
      )
    case 'insight_critical':
      if (notice.data?.resolved) {
        return (
          <div className={`${box} bg-status-ok-dim text-status-ok`}>
            <CircleCheck className="w-4 h-4" />
          </div>
        )
      }
      return (
        <div className={`${box} bg-status-error-dim text-status-error`}>
          <AlertTriangle className="w-4 h-4" />
        </div>
      )
    case 'credits_80':
    case 'credits_100':
      return (
        <div className={`${box} bg-status-warn-dim text-status-warn`}>
          <Gauge className="w-4 h-4" />
        </div>
      )
    case 'payment_failed':
      return (
        <div className={`${box} bg-status-error-dim text-status-error`}>
          <CreditCard className="w-4 h-4" />
        </div>
      )
    case 'agent_outdated':
      return (
        <div className={`${box} bg-kb-elevated text-kb-text-secondary`}>
          <ArrowUpCircle className="w-4 h-4" />
        </div>
      )
  }
  return <div className={`${box} bg-kb-elevated`} />
}

/** The action a notice offers besides opening it. */
function actionLabel(notice: Notice): string | null {
  if (!notice.needsAction || !notice.link) return null
  switch (notice.kind) {
    case 'approval_waiting':
      return 'Review'
    case 'plan_check_failed':
      return 'Open plan'
    case 'payment_failed':
      return 'Update payment'
  }
  return 'Open'
}

export function NotificationItem({ notice, now, onOpen }: { notice: Notice; now: Date; onOpen: (n: Notice) => void }) {
  const unread = !notice.read
  const where = notice.cluster?.name ?? (isAdminKind(notice.kind) ? 'Organization' : null)
  const deadline = notice.kind === 'approval_waiting' && notice.needsAction ? approvalDeadline(notice.data?.expiresAt, now) : null
  const action = actionLabel(notice)

  let footer: ReactNode = null
  if (deadline || action) {
    footer = (
      <div className="flex items-center gap-2 mt-1.5">
        {deadline && (
          <span
            className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium ${
              deadline.expired ? 'bg-kb-elevated text-kb-text-tertiary' : 'bg-status-warn-dim text-status-warn'
            }`}
          >
            <Clock className="w-3 h-3" aria-hidden />
            {deadline.label}
          </span>
        )}
        <span className="flex-1" />
        {action && (
          <span
            className={
              notice.kind === 'approval_waiting'
                ? 'px-3 py-1 rounded-md bg-kb-accent text-white text-xs font-semibold'
                : 'text-xs font-medium text-kb-accent'
            }
          >
            {action}
          </span>
        )}
      </div>
    )
  }

  return (
    <li>
      <button
        type="button"
        onClick={() => onOpen(notice)}
        className={`w-full text-left flex gap-3 px-4 py-2.5 transition-colors hover:bg-kb-card-hover focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-kb-accent ${
          unread ? 'bg-kb-accent/5' : ''
        }`}
      >
        <NoticeIcon notice={notice} />
        <div className="flex-1 min-w-0 flex flex-col gap-0.5">
          <div className="flex items-center gap-2">
            <span
              className={`flex-1 min-w-0 text-[13px] leading-snug ${
                unread ? 'font-semibold text-kb-text-primary' : 'font-medium text-kb-text-secondary'
              }`}
            >
              {notice.title}
            </span>
            {isAdminKind(notice.kind) && (
              <span className="px-1.5 py-px rounded bg-kb-elevated font-mono text-[9px] uppercase tracking-[0.06em] text-kb-text-secondary">
                Admins
              </span>
            )}
            {unread && <span aria-label="Unread" className="w-2 h-2 rounded-full bg-kb-accent shrink-0" />}
          </div>
          {/* A resolved approval says its outcome in the title ("Expired: …"). */}
          {notice.body && (
            <span className={`text-xs leading-snug ${unread ? 'text-kb-text-secondary' : 'text-kb-text-tertiary'}`}>{notice.body}</span>
          )}
          <span className="font-mono text-[10px] text-kb-text-tertiary">
            {where ? `${where} · ` : ''}
            {noticeTime(notice.updatedAt, now)}
          </span>
          {footer}
        </div>
      </button>
    </li>
  )
}
