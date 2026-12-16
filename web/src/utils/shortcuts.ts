import type { WorkbenchStore } from '../store/workbenchStore'
import type { ViewMode } from '../types/ui'

const views: Partial<Record<string, ViewMode>> = { '1': 'read', '2': 'edit', '3': 'split' }

export function installShortcuts(store: WorkbenchStore, target: Window = window) {
  const handle = (event: KeyboardEvent) => {
    const state = store.getState()
    const key = event.key.toLowerCase()
    if (event.isComposing || event.defaultPrevented) return
    if (key === 'escape' && state.modal) {
      event.preventDefault()
      state.setModal(null)
      return
    }
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
    if (key === 'k') {
      event.preventDefault()
      state.setModal(state.modal?.type === 'palette' ? null : { type: 'palette' })
      return
    }
    if (state.modal) return
    const active = state.activeDocId
    const action = views[key]
    if (action) state.setView(action)
    else if (key === 's' && active) void state.save(active)
    else if (key === 'b') state.togglePanel('sidebar')
    else if (key === '\\') state.togglePanel('inspector')
    else if (key === '[') state.navigate(-1)
    else if (key === ']') state.navigate(1)
    else if (key === 'w' && active) state.closeTab(active)
    else return
    event.preventDefault()
  }
  target.addEventListener('keydown', handle)
  return () => target.removeEventListener('keydown', handle)
}
