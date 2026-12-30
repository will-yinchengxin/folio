import { redo, undo, undoDepth } from '@codemirror/commands'
import { EditorSelection } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { editorVisibleLine, readerLine } from '../features/reader/scrollSync'
import { installShortcuts } from '../utils/shortcuts'
import { alpha, beta, docResponse, fakeBackend } from './fixtures'

const layout = vi.hoisted(() => ({ readerRow: 20, viewport: 200, lines: 1000 }))
let splitRow = layout.readerRow
let editorRow = 14
let headingHeight = 0
let toolbarHeight = 0
const rowHeight = (reader: Element) => reader.closest('.view-split') ? splitRow : layout.readerRow
let scrollerStyle: HTMLStyleElement

vi.mock('codemirror', async importOriginal => {
  const actual = await importOriginal<typeof import('codemirror')>()
  const { EditorView } = await import('@codemirror/view')
  return {
    ...actual,
    // JSDOM supplies no cursor rectangles. Use CodeMirror's scroll handler to
    // apply its real scroll requests against its line blocks and a fixed viewport.
    basicSetup: [actual.basicSetup, EditorView.scrollHandler.of((view, range, options) => {
      const block = view.lineBlockAt(range.head)
      const scroller = view.scrollDOM
      const top = block.top + view.documentPadding.top
      if (options.y === 'start' || top < scroller.scrollTop) scroller.scrollTop = top
      else if (top + block.height > scroller.scrollTop + layout.viewport) {
        scroller.scrollTop = top + block.height - layout.viewport
      }
      return true
    })],
  }
})

beforeEach(() => {
  vi.spyOn(window, 'scrollBy').mockImplementation(() => {})
  scrollerStyle = document.head.appendChild(document.createElement('style'))
  scrollerStyle.textContent = '.cm-scroller { overflow-y: auto }'
  const height = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight')!.get!
  const scrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight')!.get!
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    if (this.matches('.cm-scroller') && this.closest('.canvas-editor')?.querySelector('.editor-bar')) {
      return layout.viewport - toolbarHeight
    }
    return this.matches('.cm-scroller, .canvas-reader') ? layout.viewport : height.call(this)
  })
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    if (this.matches('.canvas-reader')) return layout.lines * rowHeight(this)
    if (this.matches('.cm-scroller')) return EditorView.findFromDOM(this)?.contentHeight ?? 0
    return scrollHeight.call(this)
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const line = Number(this.dataset.sourceLine)
    const reader = this.closest<HTMLElement>('.canvas-reader')
    if (line && reader) return new DOMRect(0, (line - 1) * rowHeight(reader) - reader.scrollTop, 400, layout.readerRow)
    if (this.matches('.cm-line')) {
      const heading = headingHeight && this.textContent?.startsWith('# Heading')
      return new DOMRect(0, 0, 400, heading ? headingHeight : editorRow)
    }
    if (this.matches('.cm-gap')) return new DOMRect(0, 0, 400, parseFloat(this.style.height) || 0)
    if (this.matches('.cm-content')) {
      const scroller = this.closest<HTMLElement>('.cm-scroller')!
      return new DOMRect(0, -scroller.scrollTop, 400, scroller.scrollHeight)
    }
    if (this.matches('.cm-editor')) return new DOMRect(0, 0, 400, layout.viewport)
    return new DOMRect(0, 0, 400, this.clientHeight)
  })
})
afterEach(() => {
  splitRow = layout.readerRow
  editorRow = 14
  headingHeight = 0
  toolbarHeight = 0
  scrollerStyle.remove()
  vi.restoreAllMocks()
})

async function start(singleBlock = false) {
  const { createWorkbenchStore, WorkbenchContext } = await import('../store/workbenchStore')
  const { DocumentPreview } = await import('../components/DocumentPreview')
  const { StageCanvas } = await import('../components/StageCanvas')
  const backend = fakeBackend()
  const headings = new Set([1, 401, 801, 811, 821, 851, 870, 875, 885, 914, layout.lines])
  const text = Array.from({ length: layout.lines }, (_, index) =>
    headings.has(index + 1) ? '# Heading ' + (index + 1) : '').join('\n')
  backend.docs.set(alpha, docResponse(alpha, singleBlock ? 'body\n'.repeat(999) + 'end' : text))
  const store = createWorkbenchStore(backend.client)
  await store.getState().bootstrap()
  const rendered = render(<WorkbenchContext.Provider value={store}>
    <DocumentPreview outlineVisible={false}><StageCanvas newTarget={null} /></DocumentPreview>
  </WorkbenchContext.Provider>)
  return {
    store,
    reader: () => rendered.container.querySelector<HTMLElement>('.canvas-reader')!,
    finish() { rendered.unmount(); store.dispose() },
  }
}

const mountedEditor = async () => EditorView.findFromDOM(await screen.findByLabelText('文档编辑器'))!
const cursorLine = (view: EditorView) => view.state.doc.lineAt(view.state.selection.main.head).number
const readerTop = (line: number) => (line - 1) * layout.readerRow
const editorTop = (view: EditorView, line: number) => view.lineBlockAt(view.state.doc.line(line).from).top + view.documentPadding.top
function scrollReader(reader: HTMLElement, line: number) {
  reader.scrollTop = readerTop(line)
  fireEvent.scroll(reader)
}
function enter(view: EditorView) {
  fireEvent.keyDown(view.contentDOM, { key: 'Enter', code: 'Enter', keyCode: 13 })
}

it('hands a deep reader viewport to the lazy editor, handles its first Enter and hands the editor viewport back', async () => {
  const { store, reader, finish } = await start()
  try {
    scrollReader(reader(), 875)
    act(() => store.getState().setView('edit'))
    expect(screen.getByRole('status')).toHaveTextContent('正在打开编辑器')
    const editor = await mountedEditor()
    expect(cursorLine(editor)).toBe(875)
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(875))
    await waitFor(() => expect(store.getState().visibleLine).toBe(875))

    enter(editor)
    expect(editor.state.doc.line(875).text).toBe('')
    expect(editor.state.doc.line(876).text).toBe('# Heading 875')
    expect(cursorLine(editor)).toBe(876)
    expect(editorVisibleLine(editor)).toBe(875)

    editor.scrollDOM.scrollTop = editorTop(editor, 821)
    act(() => store.getState().setView('read'))
    expect(readerLine(reader())).toBe(821)
    await waitFor(() => expect(store.getState().visibleLine).toBe(821))
  } finally {
    finish()
  }
})

it('hands off read to split and keeps the first Enter aligned across the debounced HTML refresh', async () => {
  const { store, reader, finish } = await start()
  try {
    scrollReader(reader(), 875)
    act(() => store.getState().setView('split'))
    const editor = await mountedEditor()
    const preview = reader()
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(875))
    expect(cursorLine(editor)).toBe(875)
    expect(readerLine(preview)).toBe(875)

    const add = vi.spyOn(preview, 'addEventListener')
    const remove = vi.spyOn(preview, 'removeEventListener')
    const clamp = vi.fn(() => scrollReader(preview, 1))
    const changes = new MutationObserver(records => {
      if (records.some(record => record.target === preview.firstElementChild)) clamp()
    })
    changes.observe(preview, { childList: true, subtree: true })
    try {
      enter(editor)
      expect(editor.state.doc.line(875).text).toBe('')
      expect(cursorLine(editor)).toBe(876)
      expect(preview.querySelector('[data-source-line="875"]')).toHaveTextContent('Heading 875')
      await waitFor(() => expect(preview.querySelector('[data-source-line="876"]')).toHaveTextContent('Heading 875'))
      await waitFor(() => expect(readerLine(preview)).toBe(875))
      expect(clamp).toHaveBeenCalled()
      expect(editorVisibleLine(editor)).toBe(875)
      expect(add).not.toHaveBeenCalled()
      expect(remove).not.toHaveBeenCalled()
    } finally {
      changes.disconnect()
    }
  } finally {
    finish()
  }
})

it('initializes edit to split from the existing editor and restores its exact pixel on returning to the tab', async () => {
  const { store, reader, finish } = await start()
  try {
    act(() => store.getState().setView('edit'))
    const editor = await mountedEditor()
    const anchor = editor.state.doc.line(851).from
    act(() => editor.dispatch({ effects: EditorView.scrollIntoView(anchor, { y: 'start', yMargin: 0 }) }))
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(851))
    const savedTop = editorTop(editor, 851) + 5
    editor.scrollDOM.scrollTop = savedTop
    fireEvent.scroll(editor.scrollDOM)
    expect(editorVisibleLine(editor)).toBe(851)
    act(() => store.getState().setView('split'))
    expect(editorVisibleLine(editor)).toBe(851)
    await waitFor(() => expect(readerLine(reader())).toBe(851))
    await waitFor(() => expect(store.getState().visibleLine).toBe(851))
    expect(cursorLine(editor)).toBe(1)
    expect(editor.scrollDOM.scrollTop).toBe(savedTop)

    await act(() => store.getState().openDoc(beta))
    expect(store.documentMemory.reading.get(alpha)?.line).toBe(851)
    await act(() => store.getState().openDoc(alpha))
    const restored = await mountedEditor()
    expect(restored.scrollDOM.scrollTop).toBe(savedTop)
    expect(cursorLine(restored)).toBe(1)
    await waitFor(() => expect(readerLine(reader())).toBe(851))

    fireEvent.wheel(reader())
    scrollReader(reader(), 821)
    await waitFor(() => expect(editorVisibleLine(restored)).toBe(821))
    expect(cursorLine(restored)).toBe(1)

    act(() => store.getState().closeTab(alpha))
    expect(store.documentMemory.reading.has(alpha)).toBe(false)
    expect(store.documentMemory.takeEditor(alpha)).toBeUndefined()
  } finally {
    finish()
  }
})

it('realigns after editor presentation changes without requiring a scroll event', async () => {
  const { store, reader, finish } = await start()
  try {
    scrollReader(reader(), 875)
    act(() => store.getState().setView('split'))
    const editor = await mountedEditor()
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(875))

    reader().scrollTop = 0
    fireEvent.click(screen.getByRole('button', { name: '源码' }))
    expect(screen.getByRole('button', { name: '源码' })).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(readerLine(reader())).toBe(875))

    reader().scrollTop = 0
    const wrap = screen.getByRole('button', { name: '自动换行' })
    fireEvent.click(wrap)
    expect(wrap).toHaveAttribute('aria-pressed', 'false')
    await waitFor(() => expect(readerLine(reader())).toBe(875))
    expect(cursorLine(editor)).toBe(875)
  } finally {
    finish()
  }
})

it('reuses editor history when moving its cursor to the reader and preserves a nearby cursor column', async () => {
  const { store, reader, finish } = await start()
  try {
    act(() => store.getState().setView('edit'))
    let editor = await mountedEditor()
    act(() => editor.dispatch({ changes: { from: 2, insert: 'Edited ' } }))
    const edited = editor.state.doc.toString()
    expect(undoDepth(editor.state)).toBe(1)
    act(() => store.getState().setView('read'))
    scrollReader(reader(), 875)
    act(() => store.getState().setView('edit'))
    editor = await mountedEditor()
    expect(cursorLine(editor)).toBe(875)
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(875))
    expect(undoDepth(editor.state)).toBe(1)

    const anchor = editor.state.doc.line(875).from + 5
    act(() => editor.dispatch({ selection: { anchor } }))
    act(() => store.getState().setView('read'))
    scrollReader(reader(), 870)
    act(() => store.getState().setView('edit'))
    editor = await mountedEditor()
    expect(editor.state.selection.main.head).toBe(anchor)
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(870))
    act(() => { expect(undo(editor)).toBe(true) })
    expect(editor.state.doc.line(1).text).toBe('# Heading 1')
    act(() => { expect(redo(editor)).toBe(true) })
    expect(editor.state.doc.toString()).toBe(edited)
  } finally {
    finish()
  }
})

it('gives a new jump priority over the mode handoff and cached viewport without replaying an old jump', async () => {
  const { store, reader, finish } = await start()
  try {
    act(() => store.getState().jumpTo(alpha, 811))
    expect(readerLine(reader())).toBe(811)
    scrollReader(reader(), 875)
    act(() => store.getState().setView('edit'))
    let editor = await mountedEditor()
    expect(cursorLine(editor)).toBe(875)
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(875))

    act(() => store.getState().setView('read'))
    scrollReader(reader(), 820)
    act(() => {
      store.getState().setView('split')
      store.getState().jumpTo(alpha, 914)
    })
    editor = await mountedEditor()
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(914))
    expect(cursorLine(editor)).toBe(914)
    expect(readerLine(reader())).toBe(914)
    expect(store.getState().visibleLine).toBe(914)
  } finally {
    finish()
  }
})

it.each([false, true])('samples the split viewport before full-width reflow, pending editor scroll = %s', async pending => {
  splitRow = 30
  const { store, reader, finish } = await start()
  try {
    scrollReader(reader(), 875)
    act(() => store.getState().setView('split'))
    const editor = await mountedEditor()
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(875))
    expect(reader().scrollTop).toBe(874 * 30)
    if (pending) {
      fireEvent.wheel(editor.scrollDOM)
      editor.scrollDOM.scrollTop = editorTop(editor, 821)
      fireEvent.scroll(editor.scrollDOM)
    }
    act(() => store.getState().setView('read'))
    const line = pending ? 821 : 875
    expect(reader().scrollTop).toBe(readerTop(line))
    expect(readerLine(reader())).toBe(line)
    await waitFor(() => expect(store.getState().visibleLine).toBe(line))
  } finally {
    finish()
  }
})

it('keeps undo history but moves an offscreen cached cursor from 875 to 885 before the first Enter', async () => {
  const { store, reader, finish } = await start()
  try {
    scrollReader(reader(), 875)
    act(() => store.getState().setView('edit'))
    let editor = await mountedEditor()
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(875))
    act(() => editor.dispatch({ changes: { from: editor.state.doc.line(875).to, insert: '!' } }))
    expect(cursorLine(editor)).toBe(875)
    act(() => store.getState().setView('read'))
    scrollReader(reader(), 885)
    act(() => store.getState().setView('split'))
    editor = await mountedEditor()
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(885))
    expect(undoDepth(editor.state)).toBe(1)
    expect(cursorLine(editor)).toBe(885)
    enter(editor)
    expect(cursorLine(editor)).toBe(886)
    expect(editor.state.doc.line(886).text).toBe('# Heading 885')
    expect(editor.state.doc.line(875).text).toBe('# Heading 875!')
    expect(editorVisibleLine(editor)).toBe(885)
  } finally {
    finish()
  }
})

it('hands off deep scroll progress within one long paragraph', async () => {
  const { store, reader, finish } = await start(true)
  try {
    expect(reader().querySelectorAll('[data-source-line]')).toHaveLength(1)
    reader().scrollTop = (reader().scrollHeight - reader().clientHeight) * 0.75
    fireEvent.scroll(reader())
    act(() => store.getState().setView('split'))
    const editor = await mountedEditor()
    expect(cursorLine(editor)).toBe(750)
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(750))
  } finally {
    finish()
  }
})

it.each(['scroll', 'jump'])('cancels late tab pixel restoration after a new %s during measurement', async action => {
  const { store, finish } = await start()
  try {
    act(() => store.getState().setView('edit'))
    const editor = await mountedEditor()
    editor.scrollDOM.scrollTop = 5003
    await act(() => store.getState().openDoc(beta))
    const measure = EditorView.prototype.requestMeasure
    let resume: (() => void) | undefined
    vi.spyOn(EditorView.prototype, 'requestMeasure').mockImplementation(function (this: EditorView, request) {
      if (!request?.write) return measure.call(this, request)
      measure.call(this, {
        ...request,
        write(value, view) {
          if (value === 5003) resume = () => request.write!(value, view)
          else request.write!(value, view)
        },
      })
    })
    await act(() => store.getState().openDoc(alpha))
    const restored = await mountedEditor()
    await waitFor(() => expect(resume).toBeDefined())
    if (action === 'scroll') {
      fireEvent.wheel(restored.scrollDOM)
      restored.scrollDOM.scrollTop = 7100
      fireEvent.scroll(restored.scrollDOM)
    } else {
      act(() => store.getState().jumpTo(alpha, 401))
      await waitFor(() => expect(editorVisibleLine(restored)).toBe(401))
    }
    resume!()
    await Promise.resolve()
    if (action === 'scroll') expect(restored.scrollDOM.scrollTop).toBe(7100)
    else expect(editorVisibleLine(restored)).toBe(401)
  } finally {
    finish()
  }
})

it.each(['below', 'multiple'])('collapses an offscreen selection on handoff (%s)', async kind => {
  const { store, reader, finish } = await start()
  try {
    scrollReader(reader(), 875)
    act(() => store.getState().setView('edit'))
    let editor = await mountedEditor()
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(875))
    const lines = kind === 'below' ? [890] : [870, 880]
    const ranges = lines.map(n => EditorSelection.cursor(editor.state.doc.line(n).from))
    act(() => editor.dispatch({ selection: EditorSelection.create(ranges, ranges.length - 1) }))
    expect(editor.state.selection.ranges).toHaveLength(lines.length)
    act(() => store.getState().setView('read'))
    scrollReader(reader(), 875)
    act(() => store.getState().setView('edit'))
    editor = await mountedEditor()
    expect(editor.state.selection.ranges).toHaveLength(1)
    expect(cursorLine(editor)).toBe(875)
  } finally {
    finish()
  }
})

it('keeps jump 401 pending across edit to split while the first lazy editor is suspended', async () => {
  // Give this test its own React.lazy module cache, independent of test order.
  vi.resetModules()
  const { store, reader, finish } = await start()
  try {
    scrollReader(reader(), 875)
    act(() => {
      store.getState().setView('edit')
      store.getState().jumpTo(alpha, 401)
    })
    expect(screen.getByRole('status')).toHaveTextContent('正在打开编辑器')
    act(() => store.getState().setView('split'))
    expect(screen.getByRole('status')).toHaveTextContent('正在打开编辑器')
    const editor = await mountedEditor()
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(401))
    expect(cursorLine(editor)).toBe(401)
    expect(readerLine(reader())).toBe(401)
    expect(store.getState().visibleLine).toBe(401)
  } finally {
    finish()
  }
})

it.each(['immediate', 'measured'])('checks cached line 885 against 28px rows before Enter (%s)', async timing => {
  editorRow = 28
  const { store, reader, finish } = await start()
  try {
    scrollReader(reader(), 885)
    act(() => store.getState().setView('edit'))
    let editor = await mountedEditor()
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(885))
    act(() => editor.dispatch({ changes: { from: editor.state.doc.line(885).to, insert: '!' } }))
    expect(cursorLine(editor)).toBe(885)
    act(() => store.getState().setView('read'))
    scrollReader(reader(), 875)
    act(() => store.getState().setView('split'))
    editor = EditorView.findFromDOM(screen.getByLabelText('文档编辑器'))!
    if (timing === 'measured') await waitFor(() => expect(editorVisibleLine(editor)).toBe(875))
    expect(editor.scrollDOM.clientHeight).toBe(200)
    expect(cursorLine(editor)).toBe(875)
    expect(undoDepth(editor.state)).toBe(1)
    enter(editor)
    expect(cursorLine(editor)).toBe(876)
    expect(editor.state.doc.line(876).text).toBe('# Heading 875')
    expect(editor.state.doc.line(886).text).toBe('# Heading 885!')
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(875))
    act(() => { expect(undo(editor)).toBe(true) })
    expect(editor.state.doc.line(885).text).toBe('# Heading 885!')
    act(() => { expect(undo(editor)).toBe(true) })
    expect(editor.state.doc.line(885).text).toBe('# Heading 885')
  } finally {
    finish()
  }
})

it.each(['unchanged', 'user selection'])('rechecks the viewport after toolbar layout and respects a new selection (%s)', async action => {
  const { store, reader, finish } = await start()
  try {
    scrollReader(reader(), 885)
    act(() => store.getState().setView('edit'))
    let editor = await mountedEditor()
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(885))
    act(() => store.getState().setView('read'))
    scrollReader(reader(), 875)
    toolbarHeight = 64
    act(() => store.getState().setView('edit'))
    editor = EditorView.findFromDOM(screen.getByLabelText('文档编辑器'))!
    expect(editor.scrollDOM.clientHeight).toBe(136)
    if (action === 'user selection') {
      act(() => editor.dispatch({ selection: { anchor: editor.state.doc.line(878).from } }))
    }
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(875))
    await waitFor(() => expect(cursorLine(editor)).toBe(action === 'unchanged' ? 875 : 878))
  } finally {
    finish()
  }
})

it.each(['edit', 'split'] as const)('keeps jump 401 when switching %s to read before CodeMirror measures', async mode => {
  const { store, reader, finish } = await start()
  try {
    scrollReader(reader(), 875)
    act(() => store.getState().setView(mode))
    const editor = await mountedEditor()
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(875))
    fireEvent.wheel(editor.scrollDOM)
    editor.scrollDOM.scrollTop = editorTop(editor, 821)
    fireEvent.scroll(editor.scrollDOM)
    const previousTop = editor.scrollDOM.scrollTop
    act(() => store.getState().jumpTo(alpha, 401))
    expect(cursorLine(editor)).toBe(401)
    expect(editor.scrollDOM.scrollTop).toBe(previousTop)
    act(() => store.getState().setView('read'))
    expect(readerLine(reader())).toBe(401)
    await act(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
    expect(store.getState().visibleLine).toBe(401)
    expect(readerLine(reader())).toBe(401)
  } finally {
    finish()
  }
})

it('uses editor wheel displacement before scroll delivery when switching a reader-driven split to read', async () => {
  const { store, reader, finish } = await start()
  try {
    scrollReader(reader(), 851)
    act(() => store.getState().setView('split'))
    const editor = await mountedEditor()
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(851))
    fireEvent.wheel(reader())
    scrollReader(reader(), 875)
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(875))
    fireEvent.wheel(editor.scrollDOM)
    editor.scrollDOM.scrollTop = editorTop(editor, 821)
    act(() => store.getState().setView('read'))
    expect(readerLine(reader())).toBe(821)
    await waitFor(() => expect(store.getState().visibleLine).toBe(821))
  } finally {
    finish()
  }
})

it('stops preferring a jump once both split panes have measured it', async () => {
  const { store, reader, finish } = await start()
  try {
    act(() => store.getState().setView('split'))
    const editor = await mountedEditor()
    act(() => store.getState().jumpTo(alpha, 401))
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(401))
    expect(readerLine(reader())).toBe(401)
    await act(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
    fireEvent.wheel(editor.scrollDOM)
    editor.scrollDOM.scrollTop = editorTop(editor, 821)
    act(() => store.getState().setView('read'))
    expect(readerLine(reader())).toBe(821)
    await waitFor(() => expect(store.getState().visibleLine).toBe(821))
  } finally {
    finish()
  }
})

it.each([
  { cursors: [881], heading: 0 },
  { cursors: [877, 881], heading: 0 },
  { cursors: [876, 878], heading: 56 },
])('checks cached cursors $cursors before a direct paste with heading height $heading', async ({ cursors, heading }) => {
  editorRow = 28
  headingHeight = heading
  const { store, reader, finish } = await start()
  try {
    scrollReader(reader(), 875)
    act(() => store.getState().setView('edit'))
    let editor = await mountedEditor()
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(875))
    act(() => editor.dispatch({ changes: { from: editor.state.doc.length, insert: '!' } }))
    const ranges = cursors.map(n => EditorSelection.cursor(editor.state.doc.line(n).from))
    act(() => editor.dispatch({ selection: EditorSelection.create(ranges) }))
    expect(editor.scrollDOM.clientHeight).toBe(200)
    act(() => store.getState().setView('read'))
    scrollReader(reader(), 875)
    toolbarHeight = 36
    act(() => store.getState().setView('split'))
    editor = EditorView.findFromDOM(screen.getByLabelText('文档编辑器'))!
    expect(editor.scrollDOM.clientHeight).toBe(164)
    expect(editor.state.selection.ranges.map(r => r.head)).toEqual(ranges.map(r => r.head))
    if (heading) {
      await waitFor(() => expect(editorVisibleLine(editor)).toBe(875))
      await act(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
      const last = editor.lineBlockAt(ranges[1].head)
      expect(last.top + last.height - editorTop(editor, 875) + editor.documentPadding.top).toBe(140)
      expect(editor.state.selection.ranges.map(r => r.head)).toEqual(ranges.map(r => r.head))
    }
    fireEvent.paste(editor.contentDOM, { clipboardData: { getData: () => 'PASTED' } })
    expect(editor.state.doc.line(875).text).toBe(heading ? '# Heading 875' : 'PASTED# Heading 875')
    for (const n of cursors) expect(editor.state.doc.line(n).text).toBe(heading ? 'PASTED' : '')
    expect(undoDepth(editor.state)).toBe(2)
  } finally {
    finish()
  }
})

it.each(['input', 'change'] as const)('keeps ReaderFind %s started 60ms into a 120ms preview debounce', async event => {
  const { store, reader, finish } = await start()
  const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
  try {
    scrollReader(reader(), 875)
    act(() => store.getState().setView('split'))
    const editor = await mountedEditor()
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(875))
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true, value(this: HTMLElement) {
        if (this.tagName === 'MARK') scrollReader(reader(), Number(this.closest<HTMLElement>('[data-source-line]')?.dataset.sourceLine))
      },
    })
    vi.useFakeTimers()
    const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    enter(editor)
    await tick(60)
    fireEvent.keyDown(window, { key: 'f', metaKey: true })
    fireEvent[event](screen.getByLabelText('文内查找'), { target: { value: 'Heading 401' } })
    expect(reader().querySelector('[data-source-line="875"]')).toHaveTextContent('Heading 875')
    await tick(60)
    expect(reader().querySelector('[data-source-line="876"]')).toHaveTextContent('Heading 875')
    expect(reader().querySelector('mark')).toBeNull()
    await tick(40)
    expect(reader().querySelector('mark.current-hit')).toHaveTextContent('Heading 401')
    await tick(300)
    expect(readerLine(reader())).toBe(401)
    expect(editorVisibleLine(editor)).toBe(401)
    expect(store.getState().visibleLine).toBe(401)
    expect(cursorLine(editor)).toBe(876)
  } finally {
    vi.useRealTimers()
    if (descriptor) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', descriptor)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    finish()
  }
})

it.each(['metaKey', 'ctrlKey', 'wheel'])('keeps unreported wheel motion across a second %s event', async event => {
  const { store, reader, finish } = await start()
  const uninstall = installShortcuts(store)
  try {
    scrollReader(reader(), 875)
    act(() => store.getState().setView('split'))
    const editor = await mountedEditor()
    await waitFor(() => expect(editorVisibleLine(editor)).toBe(875))
    fireEvent.wheel(editor.scrollDOM)
    editor.scrollDOM.scrollTop = editorTop(editor, 821)
    if (event === 'wheel') {
      fireEvent.wheel(editor.scrollDOM)
      act(() => store.getState().setView('read'))
    } else fireEvent.keyDown(editor.contentDOM, { key: '1', code: 'Digit1', [event]: true })
    expect(store.getState().view).toBe('read')
    expect(readerLine(reader())).toBe(821)
    await waitFor(() => expect(store.getState().visibleLine).toBe(821))
  } finally {
    uninstall()
    finish()
  }
})

it('reports line 1000 to the outline with a 60px editor viewport and 80px bottom padding', async () => {
  editorRow = 20
  toolbarHeight = 140
  scrollerStyle.textContent += '.cm-content { padding: 40px 0 80px !important }'
  const { store, reader, finish } = await start()
  try {
    act(() => store.getState().setView('split'))
    const editor = await mountedEditor()
    await waitFor(() => expect(editor.documentPadding).toMatchObject({ top: 40, bottom: 80 }))
    expect(editor.scrollDOM.clientHeight).toBe(60)
    expect(editor.state.doc.lines).toBe(1000)
    fireEvent.wheel(reader())
    reader().scrollTop = reader().scrollHeight - reader().clientHeight
    fireEvent.scroll(reader())
    await waitFor(() => expect(editor.scrollDOM.scrollTop).toBe(editor.scrollDOM.scrollHeight - 60))
    expect(editorVisibleLine(editor)).toBe(1000)
    expect(store.getState().visibleLine).toBe(1000)
  } finally {
    finish()
  }
})
