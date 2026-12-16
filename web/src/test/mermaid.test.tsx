import { render, screen, waitFor } from '@testing-library/react'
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
  expect(document.querySelector('svg[aria-roledescription=error]')).toBeNull()
}, 12000)
