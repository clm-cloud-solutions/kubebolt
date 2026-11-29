import { UserRound, Users } from 'lucide-react'
import { useAuth } from '@/contexts/AuthContext'
import type { UserRole } from '@/types/auth'
import { dayAndClock, formatDay, formatLocalDateTime, timeAgo } from '@/utils/localTime'
import { SectionCard } from './SectionCard'
import { Field } from '@/pages/admin/settings/SettingsField'

// Account settings › Profile: who you are in KubeBolt. Read-only — an admin
// changes roles in Administration › Access.

const ROLE_PILL: Record<UserRole, string> = {
  admin: 'bg-status-error-dim text-status-error',
  editor: 'bg-status-info-dim text-status-info',
  viewer: 'bg-status-ok-dim text-status-ok',
}

function RolePill({ role }: { role: UserRole }) {
  return <span className={`px-1.5 py-0.5 rounded-full font-mono text-[9px] font-medium uppercase ${ROLE_PILL[role]}`}>{role}</span>
}

const value = 'md:pt-1.5 text-xs text-kb-text-primary break-words'

export function ProfileTab() {
  const { user } = useAuth()
  if (!user) return null
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
      <SectionCard
        icon={<UserRound className="w-4 h-4 text-kb-accent" />}
        title="Your account"
        subtitle="How you sign in and what you can do in this organization."
      >
        <Field label="Name">
          <div className={value}>{user.name || '—'}</div>
        </Field>
        <Field label="Username">
          <div className={value}>{user.username}</div>
        </Field>
        {user.email && (
          <Field label="Email">
            <div className={value}>{user.email}</div>
          </Field>
        )}
        <Field label="Role" helper="What you can do in every cluster.">
          <div className="md:pt-1.5">
            <RolePill role={user.role} />
          </div>
        </Field>
        {/* Short on the page, exact in the tooltip: seconds and the zone
            (which changes with daylight saving) only got in the way. */}
        <Field label="Member since">
          <div className={value} title={formatLocalDateTime(user.createdAt)}>
            {formatDay(user.createdAt)}
            <span className="text-kb-text-tertiary"> · {timeAgo(user.createdAt)}</span>
          </div>
        </Field>
        {user.lastLoginAt && (
          <Field label="Last sign-in">
            <div className={value} title={formatLocalDateTime(user.lastLoginAt)}>
              {dayAndClock(user.lastLoginAt)}
            </div>
          </Field>
        )}
      </SectionCard>

      <SectionCard
        icon={<Users className="w-4 h-4 text-kb-accent" />}
        title="Organization and team"
        subtitle="Where you belong."
      >
        <Field label="Organization">
          <div className={value}>{user.org?.name || '—'}</div>
        </Field>
        <Field label="Team">
          <div className={value}>{user.team?.name || '—'}</div>
        </Field>
      </SectionCard>
    </div>
  )
}
