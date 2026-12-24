import { X } from 'lucide-react'
import { useId, useRef } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useModalFocus } from '../utils/useModalFocus'

export function Dialog({ title, close, children, palette = false, wide = false }: {
  title: string
  close: () => void
  children: ReactNode
  palette?: boolean
  wide?: boolean
}) {
  const heading = useId()
  const panel = useRef<HTMLDivElement>(null)
  useModalFocus(panel, close)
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
