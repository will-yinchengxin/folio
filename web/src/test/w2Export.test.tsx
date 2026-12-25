import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../App'
import { createWorkbenchStore, WorkbenchContext } from '../store/workbenchStore'
import { readFileSync } from 'node:fs'
import { buildExportHtml, downloadHtml } from '../utils/export'
import { alpha, docResponse, fakeBackend } from './fixtures'

const diagram = vi.hoisted(() => ({
  initialize: vi.fn(), parse: vi.fn(async (source: string) => {
    if (source.includes('invalid')) throw Error('syntax')
  }),
  render: vi.fn(async () => ({
    svg: '<svg xmlns="http://www.w3.org/2000/svg" onload="bad()"><text>From Mermaid</text>' +
      '<defs><marker id="arrow"><path d="M 0 0 L 5 2 L 0 4 Z"/></marker></defs>' +
      '<path marker-end="url(#arrow)" style="fill:url(https://bad.example/image)" />' +
      '<style>@import "https://bad.example/style";</style><script>bad()</script>' +
      '<foreignObject><iframe src="https://bad.example/frame"/></foreignObject>' +
      '<image href="https://bad.example/image"/><use href="https://bad.example/diagram#shape" /></svg>',
  })),
}))
vi.mock('mermaid', () => ({ default: diagram }))

const themes = readFileSync('src/styles/themes.css', 'utf8')

const sample = [
  '# 导出校对',
  '',
  '$$',
  '\\frac{x^2}{2}',
  '$$',
  '',
  '```mermaid',
  'flowchart LR',
  'A --> B',
  '```',
  '',
  '```mermaid',
  'invalid',
  '```',
  '',
  '<img src="https://bad.example/html" onerror="bad()"><script>bad()</script>',
  '',
  '[Bad](javascript:bad%28%29)',
].join('\n')

function luminance(hex: string) {
  const rgb = hex.match(/\w{2}/g)!.map(channel => {
    const srgb = parseInt(channel, 16) / 255
    return srgb <= .04045 ? srgb / 12.92 : ((srgb + .055) / 1.055) ** 2.4
  })
  return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722
}

function contrast(first: string, second: string) {
  const a = luminance(first)
  const b = luminance(second)
  return (Math.max(a, b) + .05) / (Math.min(a, b) + .05)
}

describe('W2 Swiss Ink themes', () => {
  it.each(['native', 'paper', 'pro', 'graphite'])('%s muted and warning text meet 4.5:1', theme => {
    const body = themes.match(new RegExp(`data-theme="${theme}"\\]\\s*\\{([^}]+)`))?.[1] ?? ''
    const tokens = new Map(Array.from(body.matchAll(/--([a-z-]+):\s*(#[0-9A-F]{6});/gi), match => [match[1], match[2]]))
    const value = (name: string) => tokens.get(name)!
    for (const background of ['bg-app', 'bg-sidebar', 'bg-rail', 'bg-selected', 'bg-hover']) {
      expect(contrast(value('text-muted'), value(background)), background).toBeGreaterThanOrEqual(4.5)
    }
    expect(contrast(value('warning'), value('warning-bg'))).toBeGreaterThanOrEqual(4.5)
  })
})

describe('W2 export and print', () => {
  it('downloads KaTeX CSS and cleaned SVG without changing the CSP or embedding external resources', async () => {
    const originalCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
    const originalRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
    const blobs: Blob[] = []
    Object.defineProperties(URL, {
      createObjectURL: { configurable: true, value: (blob: Blob) => { blobs.push(blob); return 'blob:folio' } },
      revokeObjectURL: { configurable: true, value: vi.fn() },
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    try {
      await downloadHtml('公式和图表.md', sample, 'markdown')
      expect(blobs).toHaveLength(1)
      expect(click).toHaveBeenCalledOnce()
      const html = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(reader.error)
        reader.readAsText(blobs[0])
      })
      const doc = new DOMParser().parseFromString(html, 'text/html')
      expect(doc.querySelector('.katex-mathml math mfrac')).not.toBeNull()
      const style = doc.querySelector('head style')?.textContent ?? ''
      expect(style).toContain('.katex .katex-mathml')
      expect(style).toContain('@supports (math-style: normal)')
      expect(style).not.toContain('@font-face')
      expect(doc.querySelector('figure.mermaid-diagram svg')?.textContent).toContain('From Mermaid')
      expect(doc.querySelector('svg path[marker-end="url(#arrow)"]')).not.toBeNull()
      expect(doc.querySelector('.mermaid-block')?.textContent).toContain('invalid')
      expect(doc.querySelector('script, image, iframe, foreignObject, [onload], [onerror], use[href], a[href^="javascript:"]')).toBeNull()
      expect(html).not.toContain('https://bad.example')
      expect(doc.querySelector('meta[http-equiv]')?.getAttribute('content')).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'")
    } finally {
      vi.advanceTimersByTime(1000)
      vi.useRealTimers()
      click.mockRestore()
      if (originalCreate) Object.defineProperty(URL, 'createObjectURL', originalCreate)
      else Reflect.deleteProperty(URL, 'createObjectURL')
      if (originalRevoke) Object.defineProperty(URL, 'revokeObjectURL', originalRevoke)
      else Reflect.deleteProperty(URL, 'revokeObjectURL')
    }
  })

  it('includes no math stylesheet for plain text and gives printed edits formulas and rendered Mermaid', async () => {
    expect(buildExportHtml('Plain', '# Hello', 'markdown')).not.toContain('.katex')
    const backend = fakeBackend()
    backend.docs.set(alpha, docResponse(alpha, '# 初始内容'))
    const store = createWorkbenchStore(backend.client)
    const { container } = render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
    await act(() => store.getState().bootstrap())
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    await screen.findByLabelText('文档编辑器')
    const print = vi.spyOn(window, 'print').mockImplementation(() => {
      const article = container.querySelector('.print-only')!
      expect(article.querySelector('.katex-mathml math mfrac')).not.toBeNull()
      expect(article.querySelector('figure.mermaid-diagram svg')).toHaveTextContent('From Mermaid')
      expect(article.querySelector('.mermaid-block')).toHaveTextContent('invalid')
    })
    try {
      act(() => store.getState().edit(alpha, sample))
      fireEvent.click(screen.getByRole('button', { name: '更多' }))
      fireEvent.click(screen.getByRole('menuitem', { name: '打印或保存 PDF' }))
      expect(screen.queryByRole('menu', { name: '更多操作' })).not.toBeInTheDocument()
      await waitFor(() => expect(print).toHaveBeenCalledOnce())
      expect(print.mock.results[0].type).toBe('return')
    } finally {
      print.mockRestore()
    }
  })
})
