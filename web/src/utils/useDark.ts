import { useSyncExternalStore } from 'react'
import { useWorkbench } from '../store/workbenchStore'

const scheme = globalThis.matchMedia?.('(prefers-color-scheme: dark)')
function subscribe(listener: () => void) {
  scheme?.addEventListener('change', listener)
  return () => scheme?.removeEventListener('change', listener)
}
export function useDark() {
  const theme = useWorkbench(state => state.prefs.theme)
  const dark = useSyncExternalStore(subscribe, () => scheme?.matches ?? false)
  return theme === 'auto' ? dark : theme === 'graphite'
}
