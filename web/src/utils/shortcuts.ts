import type { WorkbenchStore } from '../store/workbenchStore'
import type { ViewMode } from '../types/ui'

const readerFindClosers = new Set<() => void>()

export function registerReaderFind(close: () => void) {
  readerFindClosers.add(close)
  return () => { readerFindClosers.delete(close) }
}

const openDialog = '[aria-modal="true"]'
const views: Partial<Record<string, ViewMode>> = { '1': 'read', '2': 'edit', '3': 'split' }

export function installShortcuts(store: WorkbenchStore, target: Window = window) {
  const showShortcuts = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey ||
      (event.key !== '/' && event.code !== 'Slash')) return
    const state = store.getState()
    if (state.modal && state.modal.type !== 'shortcuts') return
    if (!state.modal && target.document.querySelector(openDialog)) return
    event.preventDefault()
    event.stopPropagation()
    state.setModal(state.modal ? null : { type: 'shortcuts' })
  }
  const handle = (event: KeyboardEvent) => {
    const state = store.getState()
    const key = event.key.toLowerCase()
    if (event.isComposing || event.defaultPrevented) return
    if (key === 'escape') {
      // Portaled dialogs handle their own Escape before the window listener.
      if (target.document.querySelector(openDialog)) return
      const closeFind = [...readerFindClosers].at(-1)
      if (state.modal) state.setModal(null)
      else if (closeFind) closeFind()
      else if (state.compactPanel && target.document.querySelector('.drawer-scrim')) state.closeCompactPanel()
      else if (state.zenMode) state.setZenMode(false)
      else return
      event.preventDefault()
      return
    }
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return
    if (event.shiftKey) {
      if ((key === 'f' || key === 'd') && !state.modal && !target.document.querySelector(openDialog)) {
        event.preventDefault()
        if (key === 'f') state.toggleZenMode()
        else if (!event.repeat) void state.openDailyNote()
      }
      return
    }
    if (key === 'k') {
      event.preventDefault()
      if (target.document.querySelector('[data-dismiss-disabled]')) return
      state.setModal(state.modal?.type === 'palette' ? null : { type: 'palette' })
      return
    }
    if (state.modal || target.document.querySelector(openDialog)) return
    const active = state.activeDocId
    const action = views[key]
    if (action) state.setView(action)
    else if (key === 's' && active) void state.save(active)
    else if (key === 'b') state.togglePanel('sidebar')
    else if (key === '\\') state.togglePanel('inspector')
    else if (key === '[') state.navigate(-1)
    else if (key === ']') state.navigate(1)
    else if (key === 'w' && active) state.requestCloseTab(active)
    else return
    event.preventDefault()
  }
  target.addEventListener('keydown', showShortcuts, true)
  target.addEventListener('keydown', handle)
  return () => {
    target.removeEventListener('keydown', showShortcuts, true)
    target.removeEventListener('keydown', handle)
  }
}
