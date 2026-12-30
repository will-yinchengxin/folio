import { useSyncExternalStore } from 'react'
import { useWorkbench } from '../store/workbenchStore'
import { isDarkTheme, normalizeTheme } from '../theme/catalog'

const listeners = new Set<() => void>()
let observer: MutationObserver | undefined

function subscribe(listener: () => void) {
  listeners.add(listener)
  if (!observer) {
    observer = new MutationObserver(() => listeners.forEach(notify => notify()))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  }
  return () => {
    listeners.delete(listener)
    if (!listeners.size) {
      observer?.disconnect()
      observer = undefined
    }
  }
}

function resolvedTheme() {
  const theme = normalizeTheme(document.documentElement.dataset.theme)
  return theme === 'auto' ? 'native' : theme
}

export function useResolvedTheme() {
  return useSyncExternalStore(subscribe, resolvedTheme)
}

export function useDark() {
  const preference = useWorkbench(state => state.prefs.theme)
  const resolved = useResolvedTheme()
  return isDarkTheme(preference === 'auto' ? resolved : preference)
}
