import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export interface TabPopupAnchor {
  trigger: HTMLElement
  point?: { x: number; y: number }
}

export function TabPopup({ anchor, label, close, children, className = 'tab-popup more-popup' }: {
  anchor: TabPopupAnchor; label: string; className?: string; close(restoreFocus?: boolean): void; children: ReactNode
}) {
  const menu = useRef<HTMLDivElement>(null)
  const dismiss = useRef(close)
  dismiss.current = close

  useLayoutEffect(() => {
    const element = menu.current!
    const position = () => {
      const rect = anchor.trigger.getBoundingClientRect()
      const x = anchor.point?.x ?? rect.left
      const y = anchor.point?.y ?? rect.bottom + 4
      element.style.left = `${Math.max(6, Math.min(x, window.innerWidth - element.offsetWidth - 6))}px`
      element.style.top = `${Math.max(6, Math.min(y, window.innerHeight - element.offsetHeight - 6))}px`
    }
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !element.contains(event.target) && !anchor.trigger.contains(event.target)) dismiss.current()
    }
    position()
    const initial = element.querySelector<HTMLButtonElement>('[aria-current="true"]') ?? element.querySelector<HTMLButtonElement>('button') ?? element
    initial.focus()
    document.addEventListener('pointerdown', outside)
    window.addEventListener('resize', position)
    return () => {
      document.removeEventListener('pointerdown', outside)
      window.removeEventListener('resize', position)
    }
  }, [anchor])

  return createPortal(<div ref={menu} tabIndex={-1} className={className} role="menu" aria-label={label}
    onBlur={event => {
      if (event.relatedTarget && event.relatedTarget !== anchor.trigger && !event.currentTarget.contains(event.relatedTarget)) close()
    }}
    onKeyDown={event => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close(true)
      } else if (event.key === 'Tab') {
        event.preventDefault()
        close(true)
      } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
        event.preventDefault()
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
        const index = items.indexOf(document.activeElement as HTMLButtonElement)
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
          (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
        items[next]?.focus()
      }
    }}>{children}</div>, document.body)
}
