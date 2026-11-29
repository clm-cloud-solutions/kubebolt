import { useEffect, useRef } from 'react'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query'
import { api, ApiError, type Notice, type NoticeCounts, type NoticePage } from '@/services/api'
import { useAuth } from '@/contexts/AuthContext'

// The bell's data. Phase 1 polls: the counter every 30 s and when the tab
// gets focus again, never while the tab is hidden. Phase 2 swaps the counter's
// source for a stream and keeps this poll as the fallback; nothing else here
// changes.

export const NOTICE_POLL_MS = 30_000

export const noticeKeys = {
  all: ['notifications'] as const,
  counts: ['notifications', 'counts'] as const,
  list: (state: 'all' | 'unread') => ['notifications', 'list', state] as const,
}

/** 404: this install has no bell (no persistence). 403: the caller is not a
 * person (an API key). Either way the bell does not show, and stops asking. */
export function bellUnavailable(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 404 || err.status === 403)
}

/** The unread counts the bell shows, and whether this install has a bell. */
export function useNotificationCounts() {
  const { user, isAuthEnabled } = useAuth()
  const signedIn = isAuthEnabled && !!user
  const q = useQuery({
    queryKey: noticeKeys.counts,
    queryFn: api.getNotificationCounts,
    enabled: signedIn,
    refetchInterval: (query) => (bellUnavailable(query.state.error) ? false : NOTICE_POLL_MS),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    retry: false,
    staleTime: 5_000,
  })
  return {
    counts: q.data,
    // Shown once the first answer arrived, so a bell never flashes on an
    // install that has none.
    available: signedIn && q.isSuccess,
  }
}

const PAGE_SIZE = 30

/** The panel's list, fetched when the panel opens and again whenever the
 * counter says something changed. */
export function useNotificationList(state: 'all' | 'unread', open: boolean, latestAt: string | null | undefined) {
  const qc = useQueryClient()
  const q = useInfiniteQuery({
    queryKey: noticeKeys.list(state),
    queryFn: ({ pageParam }) => api.listNotifications({ state, limit: PAGE_SIZE, before: pageParam || undefined }),
    initialPageParam: '',
    getNextPageParam: (last: NoticePage) => last.nextCursor || undefined,
    enabled: open,
    staleTime: 0,
    retry: false,
  })
  // A new or updated notice moved latestAt: the open list refetches; a closed
  // one is marked stale and refetches when it opens.
  const seen = useRef(latestAt)
  useEffect(() => {
    if (seen.current !== latestAt) {
      seen.current = latestAt
      qc.invalidateQueries({ queryKey: ['notifications', 'list'] })
    }
  }, [latestAt, qc])
  const items = q.data?.pages.flatMap((p) => p.items) ?? []
  return {
    items,
    isLoading: q.isLoading,
    isError: q.isError,
    hasMore: !!q.hasNextPage,
    loadMore: () => q.fetchNextPage(),
    loadingMore: q.isFetchingNextPage,
  }
}

type ListData = InfiniteData<NoticePage, string>

/** Marks the caller's notices read at once in every cached list and in the
 * counter, then confirms with the server; a failure refetches the truth. */
export function useMarkNotices() {
  const qc = useQueryClient()

  const patchLists = (read: (n: Notice) => boolean) => {
    for (const state of ['all', 'unread'] as const) {
      qc.setQueryData<ListData>(noticeKeys.list(state), (old) =>
        old
          ? {
              ...old,
              pages: old.pages.map((p) => ({
                ...p,
                items: p.items.map((n) => (read(n) && !n.read ? { ...n, read: true, readAt: new Date().toISOString() } : n)),
              })),
            }
          : old,
      )
    }
  }
  const settle = () => {
    qc.invalidateQueries({ queryKey: noticeKeys.all })
  }

  const markRead = useMutation({
    mutationFn: (n: Notice) => api.markNotificationRead(n.id),
    onMutate: (n: Notice) => {
      if (n.read) return
      qc.setQueryData<NoticeCounts>(noticeKeys.counts, (c) =>
        c
          ? {
              ...c,
              needsYou: n.needsAction ? Math.max(0, c.needsYou - 1) : c.needsYou,
              info: n.needsAction ? c.info : Math.max(0, c.info - 1),
            }
          : c,
      )
      patchLists((x) => x.id === n.id)
    },
    onError: settle,
    onSettled: () => qc.invalidateQueries({ queryKey: noticeKeys.counts }),
  })

  const markAllRead = useMutation({
    mutationFn: () => api.markAllNotificationsRead(),
    onMutate: () => {
      qc.setQueryData<NoticeCounts>(noticeKeys.counts, (c) => (c ? { ...c, needsYou: 0, info: 0 } : c))
      patchLists(() => true)
    },
    onError: settle,
    onSettled: settle,
  })

  return { markRead: (n: Notice) => markRead.mutate(n), markAllRead: () => markAllRead.mutate(), markingAll: markAllRead.isPending }
}
