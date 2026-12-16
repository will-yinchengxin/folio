import { useRef } from 'react'
import type { PointerEvent } from 'react'
import { clampWidth } from '../store/workbenchStore'

export function ResizeHandle({ panel, width, onCommit }: {
  panel: 'sidebar' | 'inspector'
  width: number
  onCommit: (width: number) => void
}) {
  const drag = useRef<{ x: number; width: number; pointer: number } | null>(null)
  const direction = panel === 'sidebar' ? 1 : -1
  function finish(event: PointerEvent<HTMLDivElement>, commit: boolean) {
    if (!drag.current || drag.current.pointer !== event.pointerId) return
    const layout = event.currentTarget.closest<HTMLElement>('.workbench')
    const next = drag.current.width
    drag.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
    layout?.classList.remove('resizing')
    layout?.style.removeProperty(`--${panel}-drag-width`)
    if (commit) onCommit(next)
  }
  return <div
    className="resize-handle"
    role="separator"
    aria-orientation="vertical"
    aria-label={panel === 'sidebar' ? '调整文件侧栏宽度' : '调整检查器宽度'}
    aria-valuenow={width}
    aria-valuemin={clampWidth(panel, 0)}
    aria-valuemax={clampWidth(panel, 1000)}
    tabIndex={0}
    onPointerDown={event => {
      if (event.button !== 0) return
      event.preventDefault()
      drag.current = { x: event.clientX, width, pointer: event.pointerId }
      event.currentTarget.setPointerCapture(event.pointerId)
      event.currentTarget.closest('.workbench')?.classList.add('resizing')
    }}
    onPointerMove={event => {
      if (!drag.current || drag.current.pointer !== event.pointerId) return
      const next = clampWidth(panel, width + direction * (event.clientX - drag.current.x))
      drag.current.width = next
      event.currentTarget.closest<HTMLElement>('.workbench')?.style.setProperty(`--${panel}-drag-width`, `${next}px`)
    }}
    onPointerUp={event => finish(event, true)}
    onPointerCancel={event => finish(event, false)}
    onLostPointerCapture={event => finish(event, false)}
    onKeyDown={event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      onCommit(clampWidth(panel, width + direction * (event.key === 'ArrowRight' ? 16 : -16)))
    }}
  />
}
