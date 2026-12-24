import { useSyncExternalStore } from 'react'
import { clampWidth } from '../store/workbenchStore'

type Panel = 'sidebar' | 'inspector'

function subscribe(listener: () => void) {
  window.addEventListener('resize', listener)
  return () => window.removeEventListener('resize', listener)
}

export function useViewportWidth() {
  return useSyncExternalStore(subscribe, () => document.documentElement.clientWidth || window.innerWidth)
}

export function panelWidthBounds(panel: Panel, viewport: number) {
  const min = clampWidth(panel, 0)
  const fraction = viewport <= 1000 ? (panel === 'sidebar' ? .26 : .25) : .32
  const max = Math.max(min, clampWidth(panel, Math.floor(viewport * fraction)))
  return { min, max }
}

export function fitPanelWidth(panel: Panel, width: number, viewport: number) {
  return Math.min(panelWidthBounds(panel, viewport).max, clampWidth(panel, width))
}
