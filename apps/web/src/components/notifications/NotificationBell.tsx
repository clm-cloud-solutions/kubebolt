import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Bell } from 'lucide-react'
import type { Notice } from '@/services/api'
import { useNotificationCounts } from '@/hooks/useNotifications'
import { useOpenInCluster } from '@/hooks/useOpenInCluster'
import { bellAriaLabel, bellBadge } from '@/utils/notifications'
import { NotificationPanel } from './NotificationPanel'
import { NOTIFICATION_SETTINGS_PATH } from '@/pages/account/paths'

// The bell in the topbar, in both scopes: inside a cluster and on Home, Fleet
// and Administration. Red with a number when something unread needs you, a
// green dot when everything unread is informative, nothing otherwise. It does
// not render at all on an install without a bell (the API answers 404).


export function NotificationBell() {
  const { counts, available } = useNotificationCounts()
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const navigate = useNavigate()
  const { open: openInCluster } = useOpenInCluster()

  const close = useCallback((refocus: boolean) => {
    setOpen(false)
    if (refocus) buttonRef.current?.focus()
  }, [])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        close(true)
      }
    }
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) close(false)
    }
    window.addEventListener('keydown', onKey)
    document.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onDown)
    }
  }, [open, close])

  if (!available) return null

  const badge = bellBadge(counts)
  const label = bellAriaLabel(counts)

  const openNotice = (n: Notice) => {
    close(false)
    if (!n.link) return
    // A notice of another cluster switches to it first, then opens the page,
    // as Home's links do.
    if (n.cluster?.id) void openInCluster(n.cluster.id, n.link)
    else navigate(n.link)
  }

  return (
    <div className="relative" ref={boxRef}>
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={label}
        className={`relative p-1.5 rounded-md border transition-colors hover:text-kb-text-primary hover:bg-kb-card ${
          open || badge.kind === 'count'
            ? 'border-kb-border-active text-kb-text-primary'
            : 'border-kb-border text-kb-text-tertiary'
        }`}
      >
        <Bell className="w-3.5 h-3.5" aria-hidden />
        {badge.kind === 'count' && (
          <span
            aria-hidden
            className="absolute -top-1.5 -right-2 min-w-[16px] h-4 px-1 box-border rounded-full border-2 border-kb-surface bg-status-error text-white font-mono text-[9px] font-bold leading-3 text-center"
          >
            {badge.label}
          </span>
        )}
        {badge.kind === 'dot' && (
          <span aria-hidden className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full border border-kb-surface bg-kb-accent" />
        )}
      </button>
      {open && (
        <div className="absolute top-full right-0 mt-2 z-50">
          <NotificationPanel
            counts={counts}
            onOpenNotice={openNotice}
            onOpenSettings={() => {
              close(false)
              navigate(NOTIFICATION_SETTINGS_PATH)
            }}
          />
        </div>
      )}
    </div>
  )
}
