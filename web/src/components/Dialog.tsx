import { X } from 'lucide-react'
import { useEffect, useId, useRef } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'

export function Dialog({ title, close, children, palette = false, wide = false }: {
  title: string
  close: () => void
  children: ReactNode
  palette?: boolean
  wide?: boolean
}) {
  const heading = useId()
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const element = panel.current
    const focusable = () => Array.from(element?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),a[href]') ?? [])
      .filter(item => item.tabIndex >= 0)
    ;(element?.querySelector<HTMLElement>('[data-initial-focus]') ?? focusable()[0] ?? element)?.focus()
    function trap(event: KeyboardEvent) {
      if (event.key !== 'Tab') return
      const items = focusable()
      const first = items[0]
      const last = items.at(-1)
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
    }
    element?.addEventListener('keydown', trap)
    return () => {
      element?.removeEventListener('keydown', trap)
      if (trigger?.isConnected) trigger.focus()
    }
  }, [])
  return createPortal(
    <div className={`dialog-backdrop ${palette ? 'palette-backdrop' : ''}`} onMouseDown={event => { if (event.target === event.currentTarget) close() }}>
      <div className={`dialog ${palette ? 'command-palette' : wide ? 'dialog-wide' : ''}`} role="dialog" aria-modal="true" aria-labelledby={heading} tabIndex={-1} ref={panel}>
        {palette ? <h2 id={heading} className="sr-only">{title}</h2> : <header className="dialog-heading">
          <h2 id={heading}>{title}</h2>
          <button className="icon-button" type="button" title="关闭" aria-label="关闭" onClick={close}><X /></button>
        </header>}
        {children}
      </div>
    </div>, document.body,
  )
}
