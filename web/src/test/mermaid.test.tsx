import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it } from 'vitest'
import { createWorkbenchStore, WorkbenchContext } from '../store/workbenchStore'
import { MermaidBlock } from '../features/reader/MermaidBlock'
import { fakeBackend } from './fixtures'

it('renders real Mermaid flow and sequence SVGs and keeps invalid diagrams readable', async () => {
  // Only supply the SVG geometry missing in JSDOM. Use the production parser, renderer and sanitizer.
  Object.defineProperties(SVGElement.prototype, {
    getBBox: { configurable: true, value: () => new DOMRect(0, 0, 80, 20) },
    getComputedTextLength: { configurable: true, value: () => 80 },
  })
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
