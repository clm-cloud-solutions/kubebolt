import { describe, it, expect } from 'vitest'
import type { Notice } from '@/services/api'
import { approvalDeadline, bellAriaLabel, bellBadge, groupNotices, noticeTime } from './notifications'

const counts = (needsYou: number, info: number) => ({ needsYou, info, latestAt: null })

describe('bellBadge', () => {
  it('is red with the number when something unread needs you', () => {
    expect(bellBadge(counts(2, 5))).toEqual({ kind: 'count', label: '2' })
    expect(bellBadge(counts(9, 0))).toEqual({ kind: 'count', label: '9' })
  })
  it('caps at 9+', () => {
    expect(bellBadge(counts(10, 0))).toEqual({ kind: 'count', label: '9+' })
  })
  it('is a green dot when everything unread is informative', () => {
    expect(bellBadge(counts(0, 3))).toEqual({ kind: 'dot' })
  })
  it('shows nothing when nothing is unread or the counts are not loaded', () => {
    expect(bellBadge(counts(0, 0))).toEqual({ kind: 'none' })
    expect(bellBadge(undefined)).toEqual({ kind: 'none' })
  })
})

describe('bellAriaLabel', () => {
  it('says how many need you and how many are unread', () => {
    expect(bellAriaLabel(counts(2, 1))).toBe('Notifications, 2 need you, 3 unread')
    expect(bellAriaLabel(counts(1, 0))).toBe('Notifications, 1 needs you, 1 unread')
    expect(bellAriaLabel(counts(0, 4))).toBe('Notifications, 4 unread')
    expect(bellAriaLabel(counts(0, 0))).toBe('Notifications, nothing unread')
  })
})

describe('groupNotices', () => {
  const n = (id: string, needsAction: boolean, updatedAt: string): Notice => ({
    id, kind: 'plan_verified', needsAction, title: id, createdAt: updatedAt, updatedAt, read: false,
  })
  it('splits needs-you from information, each newest first', () => {
    const g = groupNotices([
      n('old-info', false, '2026-12-01T09:00:00Z'),
      n('new-action', true, '2026-12-01T11:00:00Z'),
      n('new-info', false, '2026-12-01T10:00:00Z'),
      n('old-action', true, '2026-12-01T08:00:00Z'),
    ])
    expect(g.needsYou.map((x) => x.id)).toEqual(['new-action', 'old-action'])
    expect(g.info.map((x) => x.id)).toEqual(['new-info', 'old-info'])
  })
})

describe('noticeTime', () => {
  const now = new Date(2026, 11, 2, 15, 0, 0) // local time, 2 Dec 15:00
  it('reads like the mockups', () => {
    expect(noticeTime(new Date(2026, 11, 2, 14, 59, 30).toISOString(), now)).toBe('just now')
    expect(noticeTime(new Date(2026, 11, 2, 14, 58, 0).toISOString(), now)).toBe('2 min ago')
    expect(noticeTime(new Date(2026, 11, 2, 13, 50, 0).toISOString(), now)).toBe('1 h ago')
    expect(noticeTime(new Date(2026, 11, 1, 23, 0, 0).toISOString(), now)).toBe('Yesterday')
    expect(noticeTime(new Date(2026, 10, 20, 10, 0, 0).toISOString(), now)).not.toMatch(/ago|Yesterday/)
  })
})

describe('approvalDeadline', () => {
  const now = new Date('2026-12-02T15:00:00Z')
  it('counts the minutes left, then hours, and says when it expired', () => {
    expect(approvalDeadline('2026-12-02T15:03:00Z', now)).toEqual({ label: 'Expires in 3 min', expired: false })
    expect(approvalDeadline('2026-12-02T15:00:20Z', now)).toEqual({ label: 'Expires in 1 min', expired: false })
    expect(approvalDeadline('2026-12-02T17:00:00Z', now)).toEqual({ label: 'Expires in 2 h', expired: false })
    expect(approvalDeadline('2026-12-02T14:59:00Z', now)).toEqual({ label: 'Expired', expired: true })
  })
  it('is null without a deadline', () => {
    expect(approvalDeadline(undefined, now)).toBeNull()
    expect(approvalDeadline('not a date', now)).toBeNull()
  })
})
