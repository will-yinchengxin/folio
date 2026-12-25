import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Compartment, StateEffect } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { applyFormat, inlineFormats } from './markdownFormatting'

const listener = new Compartment()

export function SelectionToolbar({ view }: { view: EditorView }) {
  const [point, setPoint] = useState<{ x: number; y: number; below: boolean } | null>(null)
  const toolbar = useRef<HTMLDivElement>(null)
  const recalculate = useRef(() => {})

  useLayoutEffect(() => {
    let active = true
    function position() {
      if (!active) return
      view.requestMeasure({
        key: listener,
        read() {
          if (!active || view.state.readOnly || (!view.hasFocus && !toolbar.current?.contains(document.activeElement))) return null
          const selection = view.state.selection.main
          const range = selection.empty ? view.state.selection.ranges.find(item => !item.empty) : selection
          if (!range) return null
          const rect = view.scrollDOM.getBoundingClientRect()
          const start = view.coordsAtPos(range.from, 1)
          const end = view.coordsAtPos(range.to, -1)
          const top = Math.max(0, rect.top), bottom = Math.min(window.innerHeight, rect.bottom)
          const visible = [start, end].find(edge => edge && edge.bottom >= top && edge.top <= bottom)
          if (!visible) return null
          const halfWidth = Math.min(104, (window.innerWidth - 12) / 2)
          const midpoint = start && end && start.top === end.top ? (start.left + end.right) / 2 : visible.left
          const x = Math.min(window.innerWidth - 6 - halfWidth, Math.max(6 + halfWidth, midpoint))
          const below = visible.top < 44 && visible.bottom + 44 <= window.innerHeight
          const y = below ? visible.bottom + 6 : Math.max(42, visible.top - 6)
          return { x, y, below }
        },
        write(next) { if (active) setPoint(next) },
      })
    }
    recalculate.current = position
    view.dispatch({ effects: selectionListener(view, position) })
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    position()
    return () => {
      active = false
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
    }
  }, [view])

  return point && createPortal(<div ref={toolbar} className="selection-toolbar toolbar" role="toolbar"
    aria-label="选区格式工具栏" data-below={point.below} style={{ left: point.x, top: point.y }}
    onBlur={() => recalculate.current()}>
    {inlineFormats.map(format => <button type="button" className="icon-button" key={format.label}
      aria-label={'选区' + format.label} data-tooltip={format.label} data-tooltip-pos="top" onMouseDown={event => event.preventDefault()}
      onClick={() => applyFormat(view, format)}><format.icon /></button>)}
  </div>, document.body)
}

function selectionListener(view: EditorView, position: () => void) {
  const extension = EditorView.updateListener.of(update => {
    if (update.selectionSet || update.docChanged || update.focusChanged || update.geometryChanged || update.viewportChanged) position()
  })
  return listener.get(view.state) ? listener.reconfigure(extension) : StateEffect.appendConfig.of(listener.of(extension))
}
