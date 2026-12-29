import { redo, undo, undoDepth } from '@codemirror/commands'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Profiler } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from '../App'
import { TabBar } from '../components/TabBar'
import { createDocumentMemory, editorCacheLimit } from '../store/documentMemory'
import { createWorkbenchStore, WorkbenchContext, type WorkbenchStore } from '../store/workbenchStore'
import { alpha, beta, docResponse, fakeBackend } from './fixtures'

const stores: WorkbenchStore[] = []
afterEach(() => {
  stores.splice(0).forEach(store => store.dispose())
  vi.restoreAllMocks()
})

async function start(text = '# First\nBody', tabBarOnly = false) {
  const backend = fakeBackend()
  backend.docs.set(alpha, docResponse(alpha, text))
  const store = createWorkbenchStore(backend.client)
  stores.push(store)
  await store.getState().bootstrap()
  const commits = vi.fn()
  const result = render(<WorkbenchContext.Provider value={store}>
    {tabBarOnly ? <Profiler id="TabBar" onRender={commits}><TabBar /></Profiler> : <App />}
  </WorkbenchContext.Provider>)
  return { backend, store, commits, ...result }
}

const editor = async () => EditorView.findFromDOM(await screen.findByLabelText('文档编辑器'))!

it('commits the dirty indicator once and keeps TabBar commits independent of subsequent keystrokes', async () => {
  const { store, commits } = await start('body', true)
  await act(() => store.getState().openDoc(beta))
  await act(() => store.getState().openDoc(alpha))
  commits.mockClear()
  act(() => store.getState().edit(alpha, 'body!'))
  expect(commits).toHaveBeenCalledOnce()
  expect(screen.getByRole('button', { name: '关闭 Alpha.md' })).toHaveClass('dirty')
  for (let i = 2; i <= 20; i++) act(() => store.getState().edit(alpha, 'body' + '!'.repeat(i)))
  expect(store.getState().tabs.find(tab => tab.id === alpha)?.text).toBe('body' + '!'.repeat(20))
  expect(commits).toHaveBeenCalledOnce()
})

it('retains editor redo and selection by tab, and invalidates cached history on reload and close', async () => {
  const { store, backend } = await start('first\r\nsecond')
  act(() => store.getState().setView('edit'))
  let view = await editor()
  const edit = () => act(() => view.dispatch({ changes: { from: 6, insert: 'new ' }, selection: { anchor: 10 } }))
  act(() => view.dispatch({ selection: { anchor: 2, head: 4 } }))
  edit()
  expect(store.getState().tabs[0].text).toBe('first\r\nnew second')
  act(() => { expect(undo(view)).toBe(true) })
  await act(() => store.getState().openDoc(beta))
  await act(() => store.getState().openDoc(alpha))
  view = await editor()
  expect(view.state.selection.main).toMatchObject({ anchor: 2, head: 4 })
  act(() => { expect(redo(view)).toBe(true) })
  expect(view.state.doc.toString()).toBe('first\nnew second')

  await act(() => store.getState().openDoc(beta))
  backend.docs.set(alpha, docResponse(alpha, 'external replacement', 'v2'))
  await act(() => store.getState().reload(alpha, false))
  await act(() => store.getState().openDoc(alpha))
  view = await editor()
  expect(view.state.doc.toString()).toBe('external replacement')
  expect(undoDepth(view.state)).toBe(0)

  edit()
  expect(undoDepth(view.state)).toBe(1)
  const draft = store.getState().tabs.find(tab => tab.id === alpha)!.text
  await act(() => store.getState().openDoc(beta))
  act(() => store.getState().closeTab(alpha))
  await act(() => store.getState().openDoc(alpha))
  act(() => store.getState().setView('edit'))
  view = await editor()
  expect(view.state.doc.toString()).toBe(draft)
  expect(undoDepth(view.state)).toBe(0)
})

it('evicts the least recently used detached editor above the cache limit', () => {
  const memory = createDocumentMemory()
  const cached = { state: EditorState.create({ doc: 'body' }), value: 'body', kind: 'markdown', path: 'test.md', wrap: true, mode: 'writing' as const }
  for (let id = 0; id < editorCacheLimit; id++) memory.saveEditor(String(id), cached)
  memory.saveEditor('0', memory.takeEditor('0')!)
  memory.saveEditor('new', cached)
  expect(memory.takeEditor('1')).toBeUndefined()
  expect(memory.takeEditor('0')).toBe(cached)
  expect(memory.takeEditor('new')).toBe(cached)
})

it('restores independent reader positions and applies a new explicit jump before the saved position', async () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const line = Number(this.dataset.sourceLine)
    const scroller = this.closest<HTMLElement>('.canvas-reader')
    return new DOMRect(0, line ? (line - 1) * 50 - (scroller?.scrollTop ?? 0) : 0, 100, 10)
  })
  const { store, container } = await start('# First\n\n## Jump here\n\nend')
  const reader = () => container.querySelector<HTMLElement>('.canvas-reader')!
  reader().scrollTop = 49
  await act(() => store.getState().openDoc(beta))
  expect(reader().scrollTop).toBe(0)
  reader().scrollTop = 23
  await act(() => store.getState().openDoc(alpha))
  expect(reader().scrollTop).toBe(49)
  act(() => store.getState().setView('edit'))
  await editor()
  act(() => store.getState().setView('read'))
  expect(reader().scrollTop).toBe(49)
  await act(() => store.getState().openDoc(beta))
  expect(reader().scrollTop).toBe(23)
  await act(() => store.getState().openDoc(alpha, 3))
  expect(reader().scrollTop).toBe(100)
  reader().scrollTop = 145
  act(() => store.getState().setView('edit'))
  await editor()
  act(() => store.getState().setView('read'))
  expect(reader().scrollTop).toBe(145)
  act(() => store.getState().closeTab(alpha))
  await act(() => store.getState().openDoc(alpha))
  expect(reader().scrollTop).toBe(0)
})

it('debounces reader matches, preserves the active match during split refresh and scrolls on navigation', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
  const scrollHit = vi.fn()
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true, value(this: HTMLElement) { if (this.tagName === 'MARK') scrollHit(this.textContent) },
  })
  try {
    const { store, container } = await start('# First\n\nneedle and NEEDLE')
    act(() => store.getState().setView('split'))
    await editor()
    fireEvent.keyDown(window, { key: 'f', metaKey: true })
    fireEvent.change(screen.getByLabelText('文内查找'), { target: { value: 'needle' } })
    expect(container.querySelector('mark')).toBeNull()
    await waitFor(() => expect(scrollHit).toHaveBeenCalledExactlyOnceWith('needle'))
    fireEvent.click(screen.getByRole('button', { name: '下一处' }))
    expect(scrollHit.mock.calls).toEqual([['needle'], ['NEEDLE']])
    act(() => store.getState().edit(alpha, '# Updated\n\nneedle and NEEDLE'))
    await screen.findByRole('heading', { name: 'Updated' })
    expect(container.querySelector('.current-hit')).toHaveTextContent('NEEDLE')
    expect(scrollHit).toHaveBeenCalledTimes(2)
  } finally {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', descriptor)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  }
})
