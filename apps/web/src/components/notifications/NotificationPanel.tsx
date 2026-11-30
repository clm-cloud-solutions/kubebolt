import { useState } from 'react'
import { BellRing, CheckCheck, SlidersHorizontal } from 'lucide-react'
import type { Notice, NoticeCounts } from '@/services/api'
import { useMarkNotices, useNotificationList } from '@/hooks/useNotifications'
import { groupNotices } from '@/utils/notifications'
import { NotificationItem } from './NotificationItem'

// The panel under the bell: «Needs you» first, then «For your information»,
// each newest first, the last 30 days. Tabs All / Unread, «Mark all as read»,
// and the way to the preferences.

function GroupLabel({ children, divided }: { children: string; divided?: boolean }) {
  return (
    <p
      className={`px-4 pt-3 pb-1.5 font-mono text-[10px] font-medium uppercase tracking-[0.08em] text-kb-text-tertiary ${
        divided ? 'border-t border-kb-border' : ''
      }`}
    >
      {children}
    </p>
  )
}

export function NotificationPanel({
  counts,
  onOpenNotice,
  onOpenSettings,
}: {
  counts: NoticeCounts | undefined
  onOpenNotice: (n: Notice) => void
  onOpenSettings: () => void
}) {
  const [tab, setTab] = useState<'all' | 'unread'>('all')
  const list = useNotificationList(tab, true, counts?.latestAt)
  const { markRead, markAllRead, markingAll } = useMarkNotices()
  const unread = (counts?.needsYou ?? 0) + (counts?.info ?? 0)
  const groups = groupNotices(list.items)
  const now = new Date()

  const open = (n: Notice) => {
    if (!n.read) markRead(n)
    onOpenNotice(n)
  }

  const tabClass = (active: boolean) =>
    `flex items-center gap-1.5 py-2 text-xs border-b-2 transition-colors ${
      active ? 'border-kb-accent font-semibold text-kb-text-primary' : 'border-transparent text-kb-text-tertiary hover:text-kb-text-secondary'
    }`

  return (
    <section
      role="dialog"
      aria-label="Notifications"
      className="w-[440px] max-w-[calc(100vw-24px)] flex flex-col bg-kb-card border border-kb-border rounded-xl shadow-xl overflow-hidden"
    >
      <div className="flex items-center justify-between px-4 pt-3.5 pb-2.5">
        <h2 className="text-[15px] font-semibold text-kb-text-primary">Notifications</h2>
        <button
          type="button"
          onClick={markAllRead}
          disabled={unread === 0 || markingAll}
          className="flex items-center gap-1.5 px-1.5 py-1 rounded-md text-xs text-kb-accent hover:bg-kb-card-hover disabled:text-kb-text-tertiary disabled:cursor-not-allowed disabled:hover:bg-transparent"
        >
          <CheckCheck className="w-3.5 h-3.5" aria-hidden />
          Mark all as read
        </button>
      </div>

      <div role="tablist" aria-label="Which notifications" className="flex gap-4 px-4 border-b border-kb-border">
        <button type="button" role="tab" aria-selected={tab === 'all'} onClick={() => setTab('all')} className={tabClass(tab === 'all')}>
          All
        </button>
        <button type="button" role="tab" aria-selected={tab === 'unread'} onClick={() => setTab('unread')} className={tabClass(tab === 'unread')}>
          Unread
          {unread > 0 && (
            <span className="px-1.5 rounded-lg bg-kb-elevated font-mono text-[10px] text-kb-text-primary">{unread > 99 ? '99+' : unread}</span>
          )}
        </button>
      </div>

      <div className="max-h-[min(560px,calc(100vh-180px))] overflow-y-auto">
        {list.isLoading ? (
          <p className="px-4 py-10 text-center text-xs text-kb-text-tertiary">Loading…</p>
        ) : list.isError ? (
          <p className="px-4 py-10 text-center text-xs text-kb-text-tertiary">Notifications could not be loaded. They will try again in a moment.</p>
        ) : list.items.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2.5 px-10 py-10 text-center">
            <div className="w-11 h-11 flex items-center justify-center rounded-full bg-status-ok-dim text-status-ok">
              <BellRing className="w-5 h-5" aria-hidden />
            </div>
            <h3 className="text-[15px] font-semibold text-kb-text-primary">
              {tab === 'unread' ? 'Nothing unread' : "You're all caught up"}
            </h3>
            <p className="max-w-[320px] text-xs leading-relaxed text-kb-text-tertiary">
              News on your Kobi Plans, your clusters&apos; contact and their critical insights show up here.
            </p>
            <button type="button" onClick={onOpenSettings} className="mt-1 text-xs font-medium text-kb-accent hover:underline">
              Notification settings
            </button>
          </div>
        ) : (
          <>
            {groups.needsYou.length > 0 && (
              <>
                <GroupLabel>Needs you</GroupLabel>
                <ul className="divide-y divide-kb-border/60">
                  {groups.needsYou.map((n) => (
                    <NotificationItem key={n.id} notice={n} now={now} onOpen={open} />
                  ))}
                </ul>
              </>
            )}
            {groups.info.length > 0 && (
              <>
                <GroupLabel divided={groups.needsYou.length > 0}>For your information</GroupLabel>
                <ul className="divide-y divide-kb-border/60">
                  {groups.info.map((n) => (
                    <NotificationItem key={n.id} notice={n} now={now} onOpen={open} />
                  ))}
                </ul>
              </>
            )}
            {list.hasMore && (
              <div className="px-4 py-2 border-t border-kb-border text-center">
                <button
                  type="button"
                  onClick={list.loadMore}
                  disabled={list.loadingMore}
                  className="text-xs font-medium text-kb-accent hover:underline disabled:text-kb-text-tertiary"
                >
                  {list.loadingMore ? 'Loading…' : 'Show older'}
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {/* The empty state carries its own link to the settings. */}
      {list.items.length > 0 && (
        <div className="flex items-center justify-between px-4 py-2.5 border-t border-kb-border bg-kb-surface">
          <button type="button" onClick={onOpenSettings} className="flex items-center gap-1.5 text-xs font-medium text-kb-accent hover:underline">
            <SlidersHorizontal className="w-3.5 h-3.5" aria-hidden />
            Notification settings
          </button>
          <span className="font-mono text-[10px] text-kb-text-tertiary">Last 30 days</span>
        </div>
      )}
    </section>
  )
}
