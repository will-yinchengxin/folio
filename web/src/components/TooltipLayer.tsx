import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

const selector = '[data-tooltip]'
const hoverDelay = 120
const switchWindow = 250
const viewportMargin = 8
const gap = 8
const opposite = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' } as const
type Side = keyof typeof opposite

function triggerFor(target: EventTarget | null) {
  return target instanceof Element ? target.closest<HTMLElement>(selector) : null
}

function isAvailable(trigger: HTMLElement) {
  return trigger.isConnected && !trigger.closest('[hidden], [inert], [aria-hidden="true"]')
}

export function TooltipLayer() {
  const [active, setActive] = useState<{ trigger: HTMLElement; animate: boolean } | null>(null)
  const layer = useRef<HTMLDivElement>(null)
  const id = useId()

  useEffect(() => {
    let trigger: HTMLElement | null = null
    let timer: number | undefined
    let shown = false
    let warmUntil = 0
    let keyboardFocus = true
    const observer = new MutationObserver(() => {
      if (trigger && !isAvailable(trigger)) dismiss()
    })

    function dismiss(keepWarm = false) {
      window.clearTimeout(timer)
      observer.disconnect()
      if (!keepWarm) warmUntil = 0
      else if (shown) warmUntil = performance.now() + switchWindow
      shown = false
      trigger = null
      setActive(null)
    }

    function enter(next: HTMLElement, focus = false) {
      if (trigger === next && (!focus || shown)) return
      dismiss(true)
      if (!isAvailable(next) || !next.dataset.tooltip) return
      trigger = next
      observer.observe(document.body, { childList: true, subtree: true, attributes: true,
        attributeFilter: ['hidden', 'inert', 'aria-hidden'] })
      const warm = performance.now() < warmUntil
      function show() {
        if (!isAvailable(next)) { dismiss(); return }
        shown = true
        setActive({ trigger: next, animate: !warm })
      }
      if (focus || warm) show()
      else timer = window.setTimeout(show, hoverDelay)
    }

    function pointerOver(event: PointerEvent) {
      if (event.pointerType === 'touch' || event.buttons) return
      const next = triggerFor(event.target)
      if (next && next !== triggerFor(event.relatedTarget)) enter(next)
    }

    function pointerOut(event: PointerEvent) {
      if (trigger && trigger === triggerFor(event.target) && trigger !== triggerFor(event.relatedTarget)) dismiss(true)
    }

    function activate() {
      keyboardFocus = false
      dismiss()
    }

    function focusIn(event: FocusEvent) {
      const next = triggerFor(event.target)
      if (next && keyboardFocus) enter(next, true)
    }

    function focusOut(event: FocusEvent) {
      if (trigger && trigger === triggerFor(event.target) && trigger !== triggerFor(event.relatedTarget)) dismiss(true)
    }

    function keyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') activate()
      else keyboardFocus = true
    }

    const close = () => dismiss()
    const listeners = [
      ['pointerover', pointerOver], ['pointerout', pointerOut], ['pointerdown', activate],
      ['click', activate], ['focusin', focusIn], ['focusout', focusOut], ['keydown', keyDown],
      ['scroll', close], ['dragstart', close], ['pointercancel', close],
    ] as const
    for (const [event, listener] of listeners) document.addEventListener(event, listener as EventListener, true)
    const windowEvents = ['blur', 'resize', 'scroll', 'beforeprint'] as const
    for (const event of windowEvents) window.addEventListener(event, close)
    return () => {
      for (const [event, listener] of listeners) document.removeEventListener(event, listener as EventListener, true)
      for (const event of windowEvents) window.removeEventListener(event, close)
      observer.disconnect()
      window.clearTimeout(timer)
    }
  }, [])

  useLayoutEffect(() => {
    const tooltip = layer.current
    if (!tooltip || !active) return
    const { trigger } = active
    const anchor = trigger.getBoundingClientRect()
    const { width, height } = tooltip.getBoundingClientRect()
    const viewportWidth = document.documentElement.clientWidth || window.innerWidth
    const viewportHeight = document.documentElement.clientHeight || window.innerHeight
    const space = { top: anchor.top, bottom: viewportHeight - anchor.bottom,
      left: anchor.left, right: viewportWidth - anchor.right }
    const preferred = trigger.dataset.tooltipPos
    let side: Side = preferred === 'top' || preferred === 'left' || preferred === 'right' ? preferred : 'bottom'
    const size = side === 'top' || side === 'bottom' ? height : width
    if (space[side] < size + gap + viewportMargin && space[opposite[side]] > space[side]) side = opposite[side]

    const left = side === 'left' ? anchor.left - width - gap : side === 'right' ? anchor.right + gap :
      (anchor.left + anchor.right - width) / 2
    const top = side === 'top' ? anchor.top - height - gap : side === 'bottom' ? anchor.bottom + gap :
      (anchor.top + anchor.bottom - height) / 2
    tooltip.style.left = `${Math.max(viewportMargin, Math.min(left, viewportWidth - width - viewportMargin))}px`
    tooltip.style.top = `${Math.max(viewportMargin, Math.min(top, viewportHeight - height - viewportMargin))}px`

    const descriptions = () => (trigger.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(value => value && value !== id)
    trigger.setAttribute('aria-describedby', [...descriptions(), id].join(' '))
    return () => {
      const remaining = descriptions()
      if (remaining.length) trigger.setAttribute('aria-describedby', remaining.join(' '))
      else trigger.removeAttribute('aria-describedby')
    }
  }, [active, id])

  return active && createPortal(
    <div ref={layer} id={id} className="app-tooltip" role="tooltip" data-animate={active.animate || undefined}>
      <span>{active.trigger.dataset.tooltip}</span>
      {active.trigger.dataset.tooltipShortcut && <kbd>{active.trigger.dataset.tooltipShortcut}</kbd>}
    </div>,
    document.body,
  )
}
