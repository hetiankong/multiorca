import { useEffect } from 'react'
import { useAuthStore } from '@multica/core/auth'
import { useTabStore } from '@/stores/tab-store'
import { useWindowOverlayStore } from '@/stores/window-overlay-store'
import { handOffToWorkspaceWindow } from './workspace-windows'

type Workspace = { id: string; name: string; slug: string }
type Snapshot =
  | { status: 'signedOut' | 'loading' | 'unavailable' }
  | { status: 'ready'; accountId: string; activeId: string | null; items: Workspace[] }

declare global {
  interface Window {
    multiOrcaWorkspaces?: {
      report(snapshot: Snapshot): void
      onSelect(fn: (target: { accountId: string; id: string }) => void): () => void
    }
  }
}

// Subscribe beside Multica's own WorkspaceWindowBridge. This reuses its list,
// session and navigation state, including changes made through the sidebar.
export function useMultiOrcaWorkspaces(
  workspaces: readonly Workspace[],
  ready: boolean,
  unavailable: boolean,
  activeSlug: string | null
) {
  const accountId = useAuthStore((s) => s.user?.id)
  const status = useAuthStore((s) => s.status)
  useEffect(() => {
    const bridge = window.multiOrcaWorkspaces
    if (!bridge) return
    if (!ready || !accountId || status !== 'authenticated') {
      bridge.report({
        status:
          status === 'unauthenticated'
            ? 'signedOut'
            : unavailable || status === 'recovering'
              ? 'unavailable'
              : 'loading'
      })
      return
    }

    const items = workspaces.map(({ id, name, slug }) => ({ id, name, slug }))
    const unsubscribe = bridge.onSelect((target) => {
      const auth = useAuthStore.getState()
      if (
        auth.status !== 'authenticated' ||
        auth.user?.id !== accountId ||
        target.accountId !== accountId
      )
        return
      const workspace = items.find((item) => item.id === target.id)
      if (!workspace) return
      const tabs = useTabStore.getState()
      if (tabs.activeWorkspaceSlug === workspace.slug) return
      // Match the native switcher's window hand-off and resume the last
      // active tab. Passing an explicit issue path would reset that tab.
      if (handOffToWorkspaceWindow(workspace.slug)) return
      const overlay = useWindowOverlayStore.getState()
      if (overlay.overlay) overlay.close()
      tabs.switchWorkspace(workspace.slug)
    })
    bridge.report({
      status: 'ready',
      accountId,
      activeId: items.find((item) => item.slug === activeSlug)?.id ?? null,
      items
    })
    return unsubscribe
  }, [workspaces, ready, unavailable, activeSlug, accountId, status])
}
