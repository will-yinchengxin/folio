import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export interface TabPopupAnchor {
  trigger: HTMLElement
  point?: { x: number; y: number }
  align?: 'left' | 'right'
  placement?: 'below' | 'right-end'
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
      const rightEnd = anchor.placement === 'right-end'
      const belowX = anchor.align === 'right' ? rect.right - element.offsetWidth : rect.left
      const x = anchor.point?.x ?? (rightEnd ? rect.right + 6 : belowX)
      const y = anchor.point?.y ?? (rightEnd ? rect.bottom - element.offsetHeight : rect.bottom + 4)
      element.style.left = `${Math.max(6, Math.min(x, window.innerWidth - element.offsetWidth - 6))}px`
      element.style.top = `${Math.max(6, Math.min(y, window.innerHeight - element.offsetHeight - 6))}px`
    }
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !element.contains(event.target) && !anchor.trigger.contains(event.target)) dismiss.current()
    }
    const blur = () => dismiss.current()
    position()
    const initial = element.querySelector<HTMLElement>('[aria-current="true"], [aria-checked="true"]') ??
      element.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? element
    initial.focus()
    document.addEventListener('pointerdown', outside, true)
    window.addEventListener('resize', position)
    window.addEventListener('blur', blur)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('resize', position)
      window.removeEventListener('blur', blur)
    }
  }, [anchor])

  return createPortal(<div ref={menu} tabIndex={-1} className={className} role="menu" aria-label={label}
    onBlur={event => {
      const target = event.relatedTarget
      if (!target) return
      if (target instanceof Node && (event.currentTarget.contains(target) || anchor.trigger.contains(target))) return
      close()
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
        if (!items.length) return
        const index = items.indexOf(document.activeElement as HTMLButtonElement)
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
          event.key === 'ArrowUp' ? (index <= 0 ? items.length - 1 : index - 1) : (index + 1) % items.length
        items[next]?.focus()
      }
    }}>{children}</div>, document.body)
}
