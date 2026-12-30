import { X } from 'lucide-react'
import { useId, useRef } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useModalFocus } from '../utils/useModalFocus'

export function Dialog({ title, close, children, palette = false, wide = false, dismissDisabled = false, className = '' }: {
  title: string
  close: () => void
  children: ReactNode
  palette?: boolean
  wide?: boolean
  dismissDisabled?: boolean
  className?: string
}) {
  const heading = useId()
  const panel = useRef<HTMLDivElement>(null)
  const dismiss = () => { if (!dismissDisabled) close() }
  useModalFocus(panel, dismiss)
  return createPortal(
    <div className={`dialog-backdrop ${palette ? 'palette-backdrop' : ''}`} onMouseDown={event => { if (event.target === event.currentTarget) dismiss() }}>
      <div className={`dialog ${palette ? 'command-palette' : wide ? 'dialog-wide' : ''} ${className}`.trim()} role="dialog" aria-modal="true" data-dismiss-disabled={dismissDisabled || undefined} aria-labelledby={heading} tabIndex={-1} ref={panel}>
        {palette ? <h2 id={heading} className="sr-only">{title}</h2> : <header className="dialog-heading">
          <h2 id={heading}>{title}</h2>
          <button className="icon-button" type="button" data-tooltip="关闭" data-tooltip-shortcut="Esc" aria-label="关闭" disabled={dismissDisabled} onClick={dismiss}><X /></button>
        </header>}
        {children}
      </div>
    </div>, document.body,
  )
}
