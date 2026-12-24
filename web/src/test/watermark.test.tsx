import { readFileSync } from 'node:fs'
import { act, render } from '@testing-library/react'
import { expect, it } from 'vitest'
import { App } from '../App'
import { createWorkbenchStore, WorkbenchContext } from '../store/workbenchStore'
import { fakeBackend } from './fixtures'

it('renders an inaccessible vector signature in the workbench through zen mode', () => {
  const store = createWorkbenchStore(fakeBackend().client)
  const { container } = render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
  const workbench = container.querySelector('.workbench')!
  const signature = workbench.querySelector('svg.signature-watermark')!

  expect(signature).toHaveAttribute('aria-hidden', 'true')
  expect(signature).toHaveAttribute('focusable', 'false')
  expect(signature.querySelectorAll('path').length).toBeGreaterThan(1)
  expect(signature.querySelectorAll('circle')).toHaveLength(2)
  expect(signature.querySelector('text')).toBeNull()
  expect(workbench).not.toHaveAttribute('data-zen')

  act(() => store.getState().setZenMode(true))
  expect(workbench).toHaveAttribute('data-zen', 'true')
  expect(workbench.querySelector('.signature-watermark')).toBe(signature)
  act(() => store.getState().setZenMode(false))
  expect(workbench).not.toHaveAttribute('data-zen')
})

it('keeps the decoration non-interactive and excludes it from print', () => {
  const css = readFileSync('src/styles/components.css', 'utf8')
  expect(css).toMatch(/\.signature-watermark\s*\{[^}]*pointer-events:\s*none;[^}]*user-select:\s*none;/s)
  expect(css).toMatch(/\.workbench\[data-zen="true"\] \.signature-watermark\s*\{\s*bottom:\s*16px;/)
  expect(css).toMatch(/@media print\s*\{\s*\.signature-watermark\s*\{\s*display:\s*none\s*!important;/)
})
