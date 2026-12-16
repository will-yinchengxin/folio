import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach, vi } from 'vitest'

// Modern Node exposes its own Web Storage global ahead of JSDOM.
const host = globalThis as typeof globalThis & { jsdom?: { window: { localStorage: Storage } } }
if (host.jsdom) vi.stubGlobal('localStorage', host.jsdom.window.localStorage)

afterEach(() => {
  cleanup()
  localStorage.clear()
  document.querySelector('meta[name="workspace-token"]')?.remove()
})

// JSDOM has no layout engine. CodeMirror queries both Range methods in its measure pass.
if (!Range.prototype.getClientRects) Object.defineProperty(Range.prototype, 'getClientRects', { value: () => [] })
if (!Range.prototype.getBoundingClientRect) Object.defineProperty(Range.prototype, 'getBoundingClientRect', { value: () => new DOMRect() })
