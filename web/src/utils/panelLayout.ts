import { useSyncExternalStore } from 'react'

type Panel = 'sidebar' | 'inspector'

function subscribe(listener: () => void) {
  window.addEventListener('resize', listener)
  return () => window.removeEventListener('resize', listener)
}

export function useViewportWidth() {
  return useSyncExternalStore(subscribe, () => document.documentElement.clientWidth || window.innerWidth)
}

export function isCompactWorkspace(width = document.documentElement.clientWidth || window.innerWidth) {
  return width <= 760
}

export const clampWidth = (panel: Panel, width: number) =>
  Math.round(Math.min(Math.max(width, panel === 'sidebar' ? 188 : 214), panel === 'sidebar' ? 480 : 520))

export function panelWidthBounds(panel: Panel, viewport: number) {
  const min = clampWidth(panel, 0)
  const fraction = viewport <= 1000 ? (panel === 'sidebar' ? .26 : .25) : .32
  const max = Math.max(min, clampWidth(panel, Math.floor(viewport * fraction)))
  return { min, max }
}

export function fitPanelWidth(panel: Panel, width: number, viewport: number) {
  return Math.min(panelWidthBounds(panel, viewport).max, clampWidth(panel, width))
}
