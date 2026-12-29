import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../App'
import { createWorkbenchStore, WorkbenchContext } from '../store/workbenchStore'
import { printTab } from '../utils/exportActions'
import { alpha, beta, docResponse, fakeBackend } from './fixtures'

vi.mock('mermaid', () => ({ default: {
  initialize() {}, parse() {}, async render() { return { svg: '<svg><text>Chart ready</text></svg>' } },
} }))

it.each(['read', 'split'] as const)('prints the %s trigger snapshot with all enhancements, independent of the live preview', async view => {
  const backend = fakeBackend()
  const source = ['# Alpha latest', '', '$a+b$', '', '```js', 'const xyz = 123', '```', '', '```mermaid', 'graph LR; A-->B', '```'].join('\n')
  backend.docs.set(alpha, docResponse(alpha, view === 'read' ? source : '# Old preview'))
  const store = createWorkbenchStore(backend.client)
  await store.getState().bootstrap()
  await store.getState().openDoc(beta)
  await store.getState().openDoc(alpha)
  store.getState().setView(view)
  const { container } = render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
  const printed = document.createElement('div')
  const print = vi.spyOn(window, 'print').mockImplementation(() => {
    window.dispatchEvent(new Event('beforeprint'))
    printed.innerHTML = container.querySelector('.print-only')?.innerHTML ?? ''
    window.dispatchEvent(new Event('afterprint'))
  })
  try {
    if (view === 'read') {
      fireEvent.click(screen.getByRole('button', { name: '更多' }))
      fireEvent.click(screen.getByRole('menuitem', { name: '打印或保存 PDF' }))
      expect(print).not.toHaveBeenCalled()
      await act(() => store.getState().openDoc(beta))
      expect(store.getState().activeDocId).toBe(beta)
    } else {
      act(() => store.getState().setModal({ type: 'palette' }))
      const input = screen.getByRole('combobox', { name: '搜索文档或命令' })
      fireEvent.change(input, { target: { value: '> print' } })
      act(() => store.getState().edit(alpha, source))
      expect(container.querySelector('.canvas-reader h1')).toHaveTextContent('Old preview')
      fireEvent.keyDown(input, { key: 'Enter' })
      act(() => store.getState().edit(alpha, '# Later edit'))
    }
    await waitFor(() => expect(print).toHaveBeenCalledOnce())
    expect(printed.querySelector('h1')).toHaveTextContent('Alpha latest')
    expect(printed).not.toHaveTextContent(/Beta|Old preview|Later edit/)
    expect(printed.querySelector('.katex')).toBeTruthy()
    expect(printed.querySelector('.hljs-keyword')).toHaveTextContent('const')
    expect(printed.querySelector('figure svg')).toHaveTextContent('Chart ready')
    expect(container.querySelector('.print-only')).toBeNull()
  } finally {
    print.mockRestore()
    store.dispose()
  }
})

it('keeps the print snapshot until a nonblocking native dialog signals afterprint', async () => {
  const store = createWorkbenchStore(fakeBackend().client)
  await store.getState().bootstrap()
  const { container } = render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
  const print = vi.spyOn(window, 'print').mockImplementation(() => {
    window.dispatchEvent(new Event('beforeprint'))
  })
  try {
    fireEvent.click(screen.getByRole('button', { name: '更多' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '打印或保存 PDF' }))
    await waitFor(() => expect(print).toHaveBeenCalledOnce())
    await act(() => store.getState().openDoc(beta))
    expect(container.querySelector('.print-only h1')).toHaveTextContent('Alpha')
    expect(document.title).toBe('Alpha.md')
    window.dispatchEvent(new Event('afterprint'))
    expect(container.querySelector('.print-only')).toBeNull()
    expect(document.title).toBe('Beta.md · Folio')
  } finally {
    window.dispatchEvent(new Event('afterprint'))
    print.mockRestore()
    store.dispose()
  }
})

describe('printing without afterprint', () => {
  let store: ReturnType<typeof createWorkbenchStore>
  const matchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia')

  async function start() {
    store = createWorkbenchStore(fakeBackend().client)
    await store.getState().bootstrap()
    const { container } = render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
    const print = vi.spyOn(window, 'print').mockImplementation(() => {})
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    return { print, snapshots: () => container.querySelectorAll('.workbench > .print-only') }
  }

  afterEach(() => {
    window.dispatchEvent(new Event('afterprint'))
    store.dispose()
    vi.useRealTimers()
    vi.restoreAllMocks()
    if (matchMedia) Object.defineProperty(window, 'matchMedia', matchMedia)
    else Reflect.deleteProperty(window, 'matchMedia')
  })

  it.each([false, true])('releases a print with no completion signal (beforeprint %s)', async started => {
    const { print, snapshots } = await start()
    if (started) print.mockImplementation(() => { window.dispatchEvent(new Event('beforeprint')) })
    await printTab(alpha, store.getState)
    expect(print).toHaveBeenCalledOnce()
    expect(snapshots()[0]).toHaveTextContent('Alpha')
    expect(document.title).toBe('Alpha.md')
    await act(() => store.getState().openDoc(beta))
    await act(() => vi.advanceTimersByTimeAsync(5000))
    if (started) {
      expect(snapshots()[0]).toHaveTextContent('Alpha')
      await act(() => vi.advanceTimersByTimeAsync(60000))
    }
    expect(snapshots()).toHaveLength(0)
    expect(document.title).toBe('Beta.md · Folio')
    await act(() => store.getState().openDoc(alpha))
    window.dispatchEvent(new Event('afterprint'))
    expect(document.title).toBe('Alpha.md · Folio')
  })

  it('replaces an unfinished print immediately and clears only the new print on focus return', async () => {
    const { print, snapshots } = await start()
    const pages: string[] = []
    print.mockImplementation(() => {
      pages.push(Array.from(snapshots(), node => node.querySelector('h1')?.textContent).join(','))
    })
    await printTab(alpha, store.getState)
    const first = snapshots()[0]
    await act(() => store.getState().openDoc(beta))
    await act(() => vi.advanceTimersByTimeAsync(1000))
    await printTab(beta, store.getState)
    expect(pages).toEqual(['Alpha', 'Beta'])
    expect(first).not.toBeInTheDocument()
    await act(() => vi.advanceTimersByTimeAsync(4000))
    expect(snapshots()).toHaveLength(1)
    expect(snapshots()[0]).toHaveTextContent('Beta')
    expect(document.title).toBe('Beta.md')
    window.dispatchEvent(new Event('focus'))
    expect(snapshots()).toHaveLength(0)
    expect(document.title).toBe('Beta.md · Folio')
  })

  it('keeps active print media through focus and timeout until the media query exits', async () => {
    const { print, snapshots } = await start()
    const media = Object.assign(new EventTarget(), { matches: false })
    Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => media })
    print.mockImplementation(() => {
      window.dispatchEvent(new Event('beforeprint'))
      media.matches = true
      media.dispatchEvent(new Event('change'))
    })
    await printTab(alpha, store.getState)
    window.dispatchEvent(new Event('focus'))
    await act(() => vi.advanceTimersByTimeAsync(90000))
    expect(snapshots()[0]).toHaveTextContent('Alpha')
    media.matches = false
    media.dispatchEvent(new Event('change'))
    expect(snapshots()).toHaveLength(0)
    expect(document.title).toBe('Alpha.md · Folio')
  })
})
