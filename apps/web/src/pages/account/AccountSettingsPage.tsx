import { Bell, KeyRound, UserRound } from 'lucide-react'
import { AdminHub } from '@/pages/admin/AdminHub'
import { NotificationsTab } from './NotificationsTab'
import { ProfileTab } from './ProfileTab'
import { SecurityTab } from './SecurityTab'

// /settings — the person's own settings: profile, password, notifications.
// The same shell as Administration's hubs (tab bar, then the tab's title and
// subtitle, `?tab=` in the URL) so it reads like every other settings screen.
// Every tab is for everyone, since each one only touches the caller's account;
// organization-wide settings stay in Administration.
export function AccountSettingsPage() {
  return (
    <AdminHub
      tabs={[
        {
          key: 'profile',
          label: 'Profile',
          Icon: UserRound,
          title: 'Profile',
          subtitle: "Who you are in KubeBolt. Your organization's admins change roles and teams.",
          render: () => <ProfileTab />,
        },
        {
          key: 'security',
          label: 'Security',
          Icon: KeyRound,
          title: 'Security',
          subtitle: 'Your password. Changing it signs out every other device.',
          render: () => <SecurityTab />,
        },
        {
          key: 'notifications',
          label: 'Notifications',
          Icon: Bell,
          title: 'Notifications',
          subtitle: 'What reaches your bell.',
          render: () => <NotificationsTab />,
        },
      ]}
    />
  )
}
