import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createWorkbenchStore, WorkbenchContext } from '../store/workbenchStore'
import { MermaidBlock } from '../features/reader/MermaidBlock'
import { readMermaidTheme } from '../features/reader/mermaid'
import { themeVariables } from './themeStyles'
import { THEME_CATALOG } from '../theme/catalog'
import { fakeBackend } from './fixtures'

const geometry = ['getBBox', 'getComputedTextLength'] as const
const originals = new Map<string, PropertyDescriptor | undefined>()

beforeEach(() => {
  for (const name of geometry) originals.set(name, Object.getOwnPropertyDescriptor(SVGElement.prototype, name))
  // Only supply the SVG geometry missing in JSDOM. Use the production parser, renderer and sanitizer.
  Object.defineProperties(SVGElement.prototype, {
    getBBox: { configurable: true, value: () => new DOMRect(0, 0, 80, 20) },
    getComputedTextLength: { configurable: true, value: () => 80 },
  })
})

afterEach(() => {
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(SVGElement.prototype, name, descriptor)
    else Reflect.deleteProperty(SVGElement.prototype, name)
  }
  originals.clear()
})

it('renders real Mermaid flow and sequence SVGs and keeps invalid diagrams readable', async () => {
  const store = createWorkbenchStore(fakeBackend().client)
  const { container } = render(<WorkbenchContext.Provider value={store}>
    <MermaidBlock code={'flowchart LR\nA[Start] --> B[Finish]'} />
    <MermaidBlock code={'sequenceDiagram\nA->>B: Hello'} />
    <MermaidBlock code={'graph TD; A --> ['} />
  </WorkbenchContext.Provider>)
  await waitFor(() => expect(screen.getByText(/图表无法渲染/)).toBeVisible(), { timeout: 8000 })
  const diagrams = container.querySelectorAll('svg')
  expect(diagrams).toHaveLength(2)
  expect(diagrams[0]).toHaveTextContent('Start')
  expect(diagrams[1]).toHaveTextContent('Hello')
  expect(screen.getByText('graph TD; A --> [')).toBeVisible()
  const trigger = screen.getAllByRole('button', { name: '原尺寸查看' })[0]
  trigger.focus()
  fireEvent.click(trigger)
  const preview = within(screen.getByRole('dialog', { name: 'Mermaid 图表 · 原尺寸' }))
  const viewport = preview.getByRole('region', { name: '图表，可横向和纵向滚动' })
  expect(viewport).toHaveFocus()
  const zoomed = viewport.querySelector('svg')!
  expect(zoomed).toHaveTextContent('Start')
  expect(zoomed.getAttribute('viewBox')).toBe(diagrams[0].getAttribute('viewBox'))
  expect(zoomed.id).not.toBe(diagrams[0].id)
  fireEvent.keyDown(viewport, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(trigger).toHaveFocus()
  expect(document.querySelector('svg[aria-roledescription=error]')).toBeNull()
}, 12000)

it('namespaces SVG references and scoped styles without replacing diagram text', async () => {
  const { mermaidInstance } = await import('../features/reader/mermaid')
  const container = document.createElement('div')
  container.innerHTML = mermaidInstance(`<svg id="folioDiagram42" aria-labelledby="title1 extra" aria-describedby="desc">
    <title id="title1">folioDiagram42</title><desc id="desc">diagram</desc>
    <style>#folioDiagram42 .node{fill:url(#paint)}</style>
    <defs><marker id="paint"/></defs><text id="extra">folioDiagram42 is literal</text>
    <use href="#extra" xlink:href="#extra" marker-end="url(#paint)"/></svg>`)
  const svg = container.querySelector('svg')!
  const text = svg.querySelector('text')!
  const paint = svg.querySelector('marker')!.id
  expect(svg.id).not.toBe('folioDiagram42')
  expect(svg).toHaveAttribute('aria-labelledby', svg.querySelector('title')!.id + ' ' + text.id)
  expect(svg).toHaveAttribute('aria-describedby', svg.querySelector('desc')!.id)
  expect(svg.querySelector('title')).toHaveTextContent(/^folioDiagram42$/)
  expect(text).toHaveTextContent(/^folioDiagram42 is literal$/)
  for (const name of ['href', 'xlink:href']) expect(svg.querySelector('use')).toHaveAttribute(name, '#' + text.id)
  expect(svg.querySelector('use')).toHaveAttribute('marker-end', 'url(#' + paint + ')')
  expect(svg.querySelector('style')).toHaveTextContent('#' + svg.id + ' .node{fill:url(#' + paint + ')}')
})

it('renders the live diagram with each resolved palette and user-selected font', async () => {
  const root = document.documentElement
  const originalTheme = root.getAttribute('data-theme')
  const originalStyle = root.getAttribute('style')
  const store = createWorkbenchStore(fakeBackend().client)
  const code = 'flowchart LR\nA[Palette] --> B[Typeface]'

  const fontSheet = document.createElement('style')
  fontSheet.textContent = readFileSync('src/styles/tokens.css', 'utf8')
  document.head.append(fontSheet)
  const palette = (index: number) => {
    const { id } = THEME_CATALOG[index]
    const tokens = themeVariables(id)
    root.dataset.theme = id
    // Resolve the semantic aliases JSDOM leaves as literal var(...) strings.
    const read = (token: string): string => {
      const value = tokens[token] ?? getComputedStyle(root).getPropertyValue(token).trim()
      const alias = /^var\((--[\w-]+)\)$/.exec(value)
      return alias ? read(alias[1]) : value
    }
    for (const key of ['--canvas', '--panel', '--accent', '--selected', '--secondary', '--ink', '--border', '--font-reading-default']) {
      root.style.setProperty(key, read(key))
    }
    return tokens
  }
  const restore = (name: string, value: string | null) =>
    value === null ? root.removeAttribute(name) : root.setAttribute(name, value)

  palette(0)
  const { container, unmount } = render(<WorkbenchContext.Provider value={store}>
    <MermaidBlock code={code} />
  </WorkbenchContext.Provider>)
  try {
    const rendered = new Set<string>()
    for (const [index, theme] of THEME_CATALOG.entries()) {
      const tokens = await act(async () => palette(index))
      const config = readMermaidTheme(theme.id)
      expect(config).toMatchObject({
        darkMode: theme.isDark, background: tokens['--bg-app'], secondaryColor: tokens['--bg-sidebar'],
        primaryColor: tokens['--bg-selected'], primaryBorderColor: tokens['--accent'],
        primaryTextColor: tokens['--text-primary'], clusterBorder: tokens['--border-subtle'],
        lineColor: tokens['--text-secondary'],
        fontFamily: getComputedStyle(root).getPropertyValue(theme.id === 'paper' ? '--font-serif' : '--font-' + theme.id).trim(),
      })
      await waitFor(() => {
        const svg = container.querySelector('svg')
        expect(svg).toHaveTextContent('Palette')
        expect(svg?.querySelector('style')?.textContent?.toUpperCase()).toContain(tokens['--accent'])
      })
      const svg = container.querySelector('svg')!
      expect(rendered.has(svg.id)).toBe(false)
      rendered.add(svg.id)
    }
    act(() => store.getState().setUiPrefs({ font: 'mono' }))
    const mono = getComputedStyle(root).getPropertyValue('--font-code').replace(/\s/g, '')
    expect(mono).toContain('Menlo,monospace')
    await waitFor(() => expect(container.querySelector('svg style')?.textContent?.replace(/\s/g, '')).toContain(mono))
  } finally {
    unmount()
    fontSheet.remove()
    restore('data-theme', originalTheme)
    restore('style', originalStyle)
    store.dispose()
  }
}, 12000)
