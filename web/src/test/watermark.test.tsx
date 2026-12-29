import { readFileSync } from 'node:fs'
import { act, render } from '@testing-library/react'
import { expect, it } from 'vitest'
import { App } from '../App'
import { createWorkbenchStore, WorkbenchContext } from '../store/workbenchStore'
import { fakeBackend } from './fixtures'

it('renders both decorative signature images in the status bar for screen and print', () => {
  const store = createWorkbenchStore(fakeBackend().client)
  const { container } = render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
  const workbench = container.querySelector('.workbench')!
  const signature = workbench.querySelector('div.signature-watermark')!

  expect(signature.parentElement).toHaveClass('status-bar')
  expect(signature).toHaveAttribute('aria-hidden', 'true')
  expect(signature.querySelectorAll('img')).toHaveLength(2)
  const light = signature.querySelector('img.signature-watermark__img.signature-watermark-light')
  const dark = signature.querySelector('img.signature-watermark__img.signature-watermark-dark')
  expect(light).toHaveAttribute('src', '/signature-will-yin.png')
  expect(dark).toHaveAttribute('src', '/signature-will-yin-dark.png')
  for (const image of [light, dark]) {
    expect(image).toHaveAttribute('alt', '')
    expect(image).toHaveAttribute('draggable', 'false')
    expect(image).toHaveAttribute('width', '924')
    expect(image).toHaveAttribute('height', '288')
    expect(image).toHaveAttribute('decoding', 'async')
    expect(image).toHaveAttribute('loading', 'eager')
  }
  expect(workbench).not.toHaveAttribute('data-zen')

  act(() => store.getState().setZenMode(true))
  expect(workbench).toHaveAttribute('data-zen', 'true')
  expect(workbench.querySelector('.signature-watermark')).toBe(signature)
  act(() => store.getState().setZenMode(false))
  expect(workbench).not.toHaveAttribute('data-zen')
})

it('switches to the dark signature in graphite and in auto with a dark system preference', () => {
  const css = readFileSync('src/styles/components.css', 'utf8')
  expect(css).toMatch(/\.signature-watermark__img\s*\{\s*display:\s*block;/)
  expect(css).toMatch(/^\.signature-watermark-dark\s*\{\s*display:\s*none;/m)
  expect(css).toMatch(/:root\[data-theme="graphite"\] \.signature-watermark\s*\{\s*opacity:\s*0\.56;/)
  expect(css).toMatch(/:root\[data-theme="graphite"\] \.signature-watermark-light\s*\{\s*display:\s*none;/)
  expect(css).toMatch(/:root\[data-theme="graphite"\] \.signature-watermark-dark\s*\{\s*display:\s*block;/)

  const darkMedia = css.match(/@media \(prefers-color-scheme: dark\)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/)?.[1]
  expect(darkMedia).toMatch(/:root\[data-theme="auto"\] \.signature-watermark\s*\{\s*opacity:\s*0\.56;/)
  expect(darkMedia).toMatch(/:root\[data-theme="auto"\] \.signature-watermark-light\s*\{\s*display:\s*none;/)
  expect(darkMedia).toMatch(/:root\[data-theme="auto"\] \.signature-watermark-dark\s*\{\s*display:\s*block;/)
})

it('keeps the decoration non-interactive and prints the light signature in the bottom right', () => {
  const css = readFileSync('src/styles/components.css', 'utf8')
  expect(css).toMatch(/\.signature-watermark\s*\{[^}]*pointer-events:\s*none;[^}]*user-select:\s*none;/s)
  expect(css).toMatch(/\.workbench\[data-zen="true"\] \.signature-watermark\s*\{\s*display:\s*none;/)
  expect(css.match(/\.signature-watermark\s*\{([^}]*)/)?.[1]).not.toMatch(/position:\s*(fixed|absolute)/)
  const print = css.match(/@media print\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/)?.[1]
  expect(print).toMatch(/\.signature-watermark\s*\{[^}]*display:\s*block\s*!important;[^}]*position:\s*fixed\s*!important;/)
  expect(print).toMatch(/\.signature-watermark\s*\{[^}]*right:\s*8mm\s*!important;[^}]*bottom:\s*6mm\s*!important;/)
  expect(print).toMatch(/\.signature-watermark-light\s*\{\s*display:\s*block\s*!important;/)
  expect(print).toMatch(/\.signature-watermark-dark\s*\{\s*display:\s*none\s*!important;/)
})
