import type { StoreApi } from 'zustand/vanilla'
import type { Workbench } from './workbenchStore'
import type { Tab } from '../types/ui'

export const AUTO_SAVE_DELAY = 2000

export function installAutoSave(store: StoreApi<Workbench>) {
  const timers = new Map<string, { timer: ReturnType<typeof setTimeout>; text: string; version: string }>()
  const stopped = new Map<string, 'blocked' | 'empty'>()
  const saving = new Set<string>()
  let disposed = false

  function eligible(tab: Tab, state: Workbench) {
    return state.uiPrefs.autoSave && tab.localEdited && !tab.orphaned && !state.changingTree && !!tab.document && !tab.document.doc.readOnly &&
      !state.draftConflicts.includes(tab.id) && tab.dirty && !tab.saving && !tab.inline && !tab.externalChanged && !stopped.has(tab.id) && !saving.has(tab.id)
  }

  function sync() {
    if (disposed) return
    const state = store.getState()
    if (!state.uiPrefs.autoSave) {
      for (const { timer } of timers.values()) clearTimeout(timer)
      timers.clear()
      stopped.clear()
      return
    }
    const tabs = new Map(state.tabs.map(tab => [tab.id, tab]))
    for (const [id, pending] of timers) {
      const tab = tabs.get(id)
      if (tab && eligible(tab, state) && tab.text === pending.text && tab.baseVersion === pending.version) continue
      clearTimeout(pending.timer)
      timers.delete(id)
    }
    for (const [id, reason] of stopped) {
      const tab = tabs.get(id)
      if (!tab?.dirty || (reason === 'empty' && tab.text.trim())) stopped.delete(id)
    }
    for (const tab of state.tabs) {
      if (tab.localEdited && !tab.orphaned && tab.document && !tab.document.doc.readOnly && tab.dirty && tab.externalChanged && !stopped.has(tab.id) && !saving.has(tab.id)) {
        stopped.set(tab.id, 'blocked')
        state.notify('此文档的自动保存已暂停，请先处理磁盘冲突。')
        continue
      }
      if (!eligible(tab, state) || timers.has(tab.id)) continue
      const { id, text, baseVersion: version } = tab
      const timer = setTimeout(async () => {
        timers.delete(id)
        const current = store.getState()
        const live = current.tabs.find(item => item.id === id)
        if (!live || !eligible(live, current) || live.text !== text || live.baseVersion !== version) return
        if (!text.trim() && live.document?.doc.text.trim()) {
          stopped.set(id, 'empty')
          current.notify('自动保存已暂停。请手动确认是否清空正文。')
          return
        }
        saving.add(id)
        try {
          const ok = await current.save(id)
          if (!ok && store.getState().bootstrapEpoch === current.bootstrapEpoch && store.getState().uiPrefs.autoSave) stopped.set(id, 'blocked')
        } finally {
          if (store.getState().bootstrapEpoch === current.bootstrapEpoch) {
            saving.delete(id)
            sync()
          }
        }
      }, AUTO_SAVE_DELAY)
      timers.set(id, { timer, text, version })
    }
  }

  const unsubscribe = store.subscribe((state, previous) => {
    if (state.bootstrapEpoch !== previous.bootstrapEpoch) saving.clear()
    if (state.tabs !== previous.tabs || state.changingTree !== previous.changingTree ||
        state.uiPrefs.autoSave !== previous.uiPrefs.autoSave || state.draftConflicts !== previous.draftConflicts) sync()
  })
  return () => {
    disposed = true
    unsubscribe()
    for (const { timer } of timers.values()) clearTimeout(timer)
    timers.clear()
  }
}
