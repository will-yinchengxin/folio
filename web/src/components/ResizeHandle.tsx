import { useRef } from 'react'
import type { PointerEvent } from 'react'
import { fitPanelWidth, panelWidthBounds, useViewportWidth } from '../utils/panelLayout'

export function ResizeHandle({ panel, width, onCommit }: {
  panel: 'sidebar' | 'inspector'
  width: number
  onCommit: (width: number) => void
}) {
  const drag = useRef<{ x: number; start: number; width: number; pointer: number } | null>(null)
  const viewport = useViewportWidth()
  const renderedWidth = fitPanelWidth(panel, width, viewport)
  const { min, max } = panelWidthBounds(panel, viewport)
  const direction = panel === 'sidebar' ? 1 : -1
  function finish(event: PointerEvent<HTMLDivElement>, commit: boolean) {
    if (!drag.current || drag.current.pointer !== event.pointerId) return
    const layout = event.currentTarget.closest<HTMLElement>('.workbench')
    const next = drag.current.width
    drag.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
    layout?.classList.remove('resizing')
    layout?.style.removeProperty(`--${panel}-drag-width`)
    const final = commit ? fitPanelWidth(panel, next, viewport) : renderedWidth
    event.currentTarget.setAttribute('aria-valuenow', String(final))
    if (commit) onCommit(final)
  }
  return <div
    className="resize-handle"
    role="separator"
    aria-orientation="vertical"
    aria-label={panel === 'sidebar' ? '调整文件侧栏宽度' : '调整检查器宽度'}
    aria-valuenow={renderedWidth}
    aria-valuemin={min}
    aria-valuemax={max}
    tabIndex={0}
    onPointerDown={event => {
      if (event.button !== 0) return
      event.preventDefault()
      drag.current = { x: event.clientX, start: renderedWidth, width: renderedWidth, pointer: event.pointerId }
      event.currentTarget.setPointerCapture(event.pointerId)
      event.currentTarget.closest('.workbench')?.classList.add('resizing')
    }}
    onPointerMove={event => {
      if (!drag.current || drag.current.pointer !== event.pointerId) return
      const next = fitPanelWidth(panel, drag.current.start + direction * (event.clientX - drag.current.x), viewport)
      drag.current.width = next
      event.currentTarget.setAttribute('aria-valuenow', String(next))
      event.currentTarget.closest<HTMLElement>('.workbench')?.style.setProperty(`--${panel}-drag-width`, `${next}px`)
    }}
    onPointerUp={event => finish(event, true)}
    onPointerCancel={event => finish(event, false)}
    onLostPointerCapture={event => finish(event, false)}
    onKeyDown={event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      onCommit(fitPanelWidth(panel, renderedWidth + direction * (event.key === 'ArrowRight' ? 16 : -16), viewport))
    }}
  />
}
