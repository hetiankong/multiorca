import { useLayoutEffect } from 'react'
import { useAppStore } from '../../store/index'

// Collapse only on entry into a narrower band. A user can reopen either pane while split.
export function useMultiOrcaSplitLayout() {
  useLayoutEffect(() => {
    if (!document.documentElement.classList.contains('native-shell')) return
    let saved: { sidebarOpen: boolean; rightSidebarOpen: boolean } | undefined
    let band = 0
    const update = () => {
      const width = document.body.clientWidth
      const split = width > 0 && width < window.innerWidth - 60
      const next = !split || width >= 1050 ? 0 : width >= 840 ? 1 : 2
      if (next === band) return
      if (!saved) {
        const { sidebarOpen, rightSidebarOpen } = useAppStore.getState()
        saved = { sidebarOpen, rightSidebarOpen }
      }
      band = next
      useAppStore.setState({
        sidebarOpen: next < 2 && saved.sidebarOpen,
        rightSidebarOpen: next === 0 && saved.rightSidebarOpen
      })
      if (!split) saved = undefined
    }
    const observer = new ResizeObserver(update)
    observer.observe(document.body)
    window.addEventListener('resize', update)
    update()
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', update)
      if (saved) useAppStore.setState(saved)
    }
  }, [])
}
