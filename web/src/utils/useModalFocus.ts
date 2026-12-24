import { useLayoutEffect, useRef, type RefObject } from 'react'

const modals: HTMLElement[] = []
const background = new Map<HTMLElement, boolean>()

function isolateBackground() {
  const top = modals.at(-1)
  for (const element of document.body.children) {
    if (!(element instanceof HTMLElement)) continue
    if (top && element !== top) {
      if (!background.has(element)) background.set(element, element.hasAttribute('inert'))
      element.setAttribute('inert', '')
    } else if (background.has(element)) {
      element.toggleAttribute('inert', background.get(element))
      background.delete(element)
    }
  }
  for (const element of background.keys()) {
    if (!element.isConnected) background.delete(element)
  }
}

export function useModalFocus(panel: RefObject<HTMLElement | null>, close: () => void) {
  const closeRef = useRef(close)
  useLayoutEffect(() => { closeRef.current = close }, [close])
  useLayoutEffect(() => {
    const element = panel.current!
    const layer = element.parentElement!
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null
    modals.push(layer)
    isolateBackground()

    const focusable = () => [...element.querySelectorAll<HTMLElement>(
      'button, input, select, textarea, a[href], summary, [tabindex], [contenteditable="true"]',
    )].filter(item => item.tabIndex >= 0 && !item.matches(':disabled') &&
      !item.closest('[hidden], [inert]') && (item.checkVisibility?.({ visibilityProperty: true }) ?? true))
    const focusInside = () => (element.querySelector<HTMLElement>('[data-initial-focus]') ?? focusable()[0] ?? element).focus()
    focusInside()

    function contain(event: FocusEvent) {
      if (modals.at(-1) === layer && event.target instanceof Node && !element.contains(event.target)) focusInside()
    }
    function handleKey(event: KeyboardEvent) {
      if (modals.at(-1) !== layer || event.defaultPrevented || event.isComposing) return
      if (event.key === 'Escape') {
        event.preventDefault()
        closeRef.current()
      } else if (event.key === 'Tab') {
        const items = focusable()
        const first = items[0]
        const last = items.at(-1)
        if (!first || !items.includes(document.activeElement as HTMLElement) ||
          document.activeElement === (event.shiftKey ? first : last)) {
          event.preventDefault()
          ;(event.shiftKey ? last ?? element : first ?? element).focus()
        }
      }
    }
    const windowKey = (event: KeyboardEvent) => { if (event.eventPhase === Event.AT_TARGET) handleKey(event) }
    document.addEventListener('focusin', contain)
    document.addEventListener('keydown', handleKey)
    window.addEventListener('keydown', windowKey, true)
    return () => {
      document.removeEventListener('focusin', contain)
      document.removeEventListener('keydown', handleKey)
      window.removeEventListener('keydown', windowKey, true)
      const wasTop = modals.at(-1) === layer
      modals.splice(modals.indexOf(layer), 1)
      isolateBackground()
      if (wasTop && trigger?.isConnected && !trigger.closest('[inert], [hidden]')) trigger.focus()
    }
  }, [panel])
}
