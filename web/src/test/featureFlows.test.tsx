import { currentCompletions } from '@codemirror/autocomplete'
import { EditorSelection } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { undo, undoDepth } from '@codemirror/commands'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { App } from '../App'
import { WorkbenchContext, createWorkbenchStore } from '../store/workbenchStore'
import { alpha, beta, docResponse, fakeBackend } from './fixtures'
import { themeVariables } from './themeStyles'
import type { Diff } from '../types/api'

const diff: Diff = { raw: '', hasChanges: true, added: 1, removed: 1, hunks: [
  { header: '@@ -1 +1 @@', lines: [
    { type: 'del', text: 'old line', oldLine: 1, newLine: null },
    { type: 'add', text: 'new line', oldLine: null, newLine: 1 },
  ] },
] }
const diagram = vi.hoisted(() => ({
  initialize: vi.fn(), parse: vi.fn(async (text: string) => { if (text.includes('invalid')) throw Error('syntax') }),
  render: vi.fn(async () => ({ svg: '<svg><text>Flowchart</text><script>bad()</script></svg>' })),
}))
vi.mock('mermaid', () => ({ default: diagram }))

async function start(text: string, readOnly = false) {
  const backend = fakeBackend({ outlineOpen: true })
  const result = docResponse(alpha, text)
  result.doc.readOnly = readOnly
  backend.docs.set(alpha, result)
  backend.on('doc/save', body => docResponse(body.docId, body.text, 'saved'))
  const store = createWorkbenchStore(backend.client)
  render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
  await act(() => store.getState().bootstrap())
  return { backend, store }
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const editor = () => EditorView.findFromDOM(screen.getByLabelText('文档编辑器'))!
const change = () => ({ type: 'doc_changed' as const, rootId: 'default', docId: alpha, version: 'v2', mtimeMs: 12 })

describe('editor and interactive reader', () => {
  it('updates cursor, keeps each document’s undo across theme changes and tab switches', async () => {
    const { store } = await start('# First\nBody')
    click('编辑')
    await screen.findByLabelText('文档编辑器')
    const first = editor()
    act(() => first.dispatch({ changes: { from: 8, insert: '新' }, selection: { anchor: 9 } }))
    expect(store.getState().tabs.find(tab => tab.id === alpha)?.cursor).toEqual({ line: 2, column: 2 })
    expect(undoDepth(first.state)).toBe(1)
    act(() => store.getState().setPrefs({ theme: 'graphite' }))
    expect(first.state.facet(EditorView.darkTheme)).toBe(true)
    expect(first).toBe(editor())
    expect(undoDepth(first.state)).toBe(1)
    await act(() => store.getState().openDoc(beta))
    click('编辑')
    await screen.findByLabelText('文档编辑器')
    expect(editor()).not.toBe(first)
    expect(undo(editor())).toBe(false)
    expect(editor().state.doc.toString()).toBe('# Beta\n\nSee [[Alpha]]')
    await act(() => store.getState().openDoc(alpha))
    expect(editor().state.doc.toString()).toBe('# First\n新Body')
    expect(undoDepth(editor().state)).toBe(1)
    expect(editor().state.selection.main.anchor).toBe(9)
    act(() => { expect(undo(editor())).toBe(true) })
    expect(editor().state.doc.toString()).toBe('# First\nBody')
  })
  it('keeps text ranges and multiple cursors while the workbench records the main cursor', async () => {
    const { store } = await start('First line\nSecond line')
    click('编辑')
    await screen.findByLabelText('文档编辑器')
    const cm = editor()

    const range = EditorSelection.single(2, 14)
    act(() => cm.dispatch({ selection: range }))
    expect(cm.state.selection.eq(range)).toBe(true)
    expect(store.getState().tabs[0].cursor).toEqual({ line: 2, column: 4 })

    const multiple = EditorSelection.create([
      EditorSelection.cursor(0), EditorSelection.range(7, 4), EditorSelection.cursor(17),
    ], 2)
    act(() => cm.dispatch({ selection: multiple }))
    expect(cm.state.selection.eq(multiple)).toBe(true)
    expect(store.getState().tabs[0].cursor).toEqual({ line: 2, column: 7 })

    act(() => store.getState().setCursor(alpha, { line: 1, column: 3 }))
    for (const theme of ['native', 'paper', 'pro', 'graphite'] as const) {
      act(() => store.getState().setPrefs({ theme }))
      expect(editor()).toBe(cm)
      expect(cm.state.selection.eq(multiple)).toBe(true)
    }
  })
  it.each(['native', 'graphite'] as const)('keeps the active line translucent in the %s theme', async theme => {
    const { store } = await start('Text on the active line')
    act(() => store.getState().setPrefs({ theme }))
    click('编辑')
    await screen.findByLabelText('文档编辑器')
    const cm = editor()
    act(() => cm.dispatch({ selection: { anchor: 1, head: 5 } }))
    const line = cm.contentDOM.querySelector('.cm-activeLine')!
    expect(line).toBeInTheDocument()
    const background = getComputedStyle(line).backgroundColor
    expect(background).toBe('var(--editor-line)')
    expect(themeVariables(theme)['--editor-line']).toBe('color-mix(in srgb, var(--accent) 7%, transparent)')
  })
  it('continues checked tasks unchecked, formats text and opens replace controls', async () => {
    await start('- [x] Start')
    click('编辑')
    await screen.findByLabelText('文档编辑器')
    const cm = editor()
    act(() => cm.dispatch({ selection: { anchor: cm.state.doc.length } }))
    fireEvent.keyDown(cm.contentDOM, { key: 'Enter', keyCode: 13 })
    expect(cm.state.doc.toString()).toBe('- [x] Start\n- [ ] ')
    act(() => cm.dispatch({ selection: { anchor: 6, head: 11 } }))
    click('加粗')
    expect(cm.state.doc.toString()).toContain('**Start**')
    click('查找替换')
    expect(cm.dom.querySelector('.cm-search input[name=replace]')).toBeInTheDocument()
  })
  it.each(['paste', 'drop'])('uploads on %s, inserts the returned path and marks dirty', async action => {
    const { backend, store } = await start('')
    backend.on('assets/upload', () => ({ relPath: 'assets/test.png', markdownPath: 'assets/test.png' }))
    click('分栏')
    await screen.findByLabelText('文档编辑器')
    const data = { files: [new File(['abc'], 'one.png', { type: 'image/png' })] }
    if (action === 'paste') fireEvent.paste(editor().contentDOM, { clipboardData: data })
    else fireEvent.drop(editor().contentDOM, { dataTransfer: data })
    await waitFor(() => expect(store.getState().tabs[0]).toMatchObject({ dirty: true, text: '![one.png](<assets/test.png>)' }))
    expect(backend.requests('assets/upload')).toEqual([{ docId: alpha, filename: 'one.png', contentBase64: 'YWJj' }])
    expect(await screen.findByAltText('one.png')).toHaveAttribute('src', backend.client.assetUrl(alpha, 'assets/test.png'))
  })
  it('writes only the clicked nested task marker and saves it through split mode', async () => {
    const original = '# X\r\n- [x] foo\r\n  * [ ] bar [ ]\r\n\r\n1. [ ] another'
    const { backend, store } = await start(original)
    click('分栏')
    await screen.findByLabelText('文档编辑器')
    fireEvent.click(screen.getByLabelText('第 3 行任务'))
    const expected = original.replace('* [ ]', '* [x]')
    await waitFor(() => expect(store.getState().tabs[0].dirty).toBe(false))
    expect(backend.requests('doc/save')).toEqual([{ docId: alpha, version: 'v1', text: expected }])
    expect(editor().state.doc.toString()).toBe(expected.replaceAll('\r', ''))
    expect(screen.getByLabelText('第 3 行任务')).toBeChecked()
  })
  it('protects read-only documents across reader, editor, upload, reorder and restore', async () => {
    const { backend, store } = await start('# One\n- [ ] todo\n# Two', true)
    const task = screen.getByLabelText('第 2 行任务')
    expect(task).toBeDisabled()
    fireEvent.click(task)
    expect(document.querySelector('.drag-handle')).toBeNull()
    click('编辑')
    await screen.findByLabelText('文档编辑器')
    expect(editor().contentDOM).toHaveAttribute('contenteditable', 'false')
    expect(screen.queryByRole('toolbar', { name: '格式工具栏' })).toBeNull()
    fireEvent.paste(editor().contentDOM, { clipboardData: { files: [new File([''], 'a.png', { type: 'image/png' })] } })
    expect(screen.getByText('当前挂载为只读，无法上传图片')).toBeVisible()
    await expect(store.getState().restoreSnapshot(alpha, 's', 'v1', false)).rejects.toThrow()
    for (const route of ['assets/upload', 'doc/save', 'doc/restore']) expect(backend.requests(route)).toEqual([])
  })
  it('finds literal matches, navigates and clears highlights without touching the source', async () => {
    const { store } = await start('# Heading\na+b and A+B')
    fireEvent.keyDown(window, { key: 'f', metaKey: true })
    const input = screen.getByLabelText('文内查找')
    fireEvent.change(input, { target: { value: 'a+b' } })
    await waitFor(() => expect(document.querySelectorAll('mark')).toHaveLength(2))
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(document.querySelector('.current-hit')).toHaveTextContent('A+B')
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(document.querySelector('mark')).toBeNull()
    expect(store.getState().tabs[0].dirty).toBe(false)
  })
  it('follows resolved aliases and prompts before creating an unresolved document', async () => {
    const { backend, store } = await start('[[Beta|Go]] [[Missing]]')
    backend.on('doc/resolve-link', ({ target }) => ({ resolvedDocId: target === 'Beta' ? beta : null, candidates: [] }))
    click('Missing')
    expect(await screen.findByLabelText('名称')).toHaveValue('Missing')
    expect(backend.requests('doc/create')).toEqual([])
    click('取消')
    click('Go')
    await waitFor(() => expect(store.getState().activeDocId).toBe(beta))
  })
  it('sanitizes Mermaid output, recolors on theme change and keeps bad syntax local', async () => {
    const { store } = await start('```mermaid\ngraph TD; A-->B\n```\n\n```mermaid\ninvalid\n```')
    expect(await screen.findByText('Flowchart')).toBeInTheDocument()
    expect(document.querySelector('.mermaid-block script')).toBeNull()
    expect(await screen.findByText(/图表无法渲染/)).toBeVisible()
    expect(screen.getByText('invalid')).toBeVisible()
    act(() => store.getState().setPrefs({ theme: 'graphite' }))
    await waitFor(() => expect(diagram.initialize).toHaveBeenCalledWith(expect.objectContaining({
      securityLevel: 'strict', themeVariables: expect.objectContaining({ darkMode: true }),
    })))
    expect(diagram.render).toHaveBeenCalledTimes(2)
  })
  it('persists filtered stars, keyboard reordering, jump and restore in the inspector', async () => {
    const text = '# One\n## Sub\nBody\n# Two'
    const { backend, store } = await start(text)
    click('收藏章节 One')
    click('仅收藏 · 1')
    expect(screen.queryByRole('button', { name: 'Two' })).toBeNull()
    click('仅收藏 · 1')
    click('Sub')
    expect(store.getState().jump?.line).toBe(2)
    fireEvent.keyDown(screen.getByRole('button', { name: 'One' }), { key: 'ArrowDown', altKey: true })
    await waitFor(() => expect(store.getState().tabs[0].document?.doc.text).toBe('# Two\n# One\n## Sub\nBody'))
    click('恢复原序')
    await waitFor(() => expect(store.getState().tabs[0].document?.doc.text).toBe(text))
    expect(backend.requests('doc/save')).toHaveLength(2)
    expect(backend.requests('prefs/update')).toContainEqual({ docId: alpha, docPrefs: { stars: ['One|1'] } })
  })
})

describe('version dialogs', () => {
  async function history(text: string) {
    const ctx = await start('disk')
    ctx.backend.on('doc/history', () => ({ docId: alpha, snapshots: [
      { name: 'v', snapshotId: 'snap', original: true, size: 10, mtimeMs: 1 },
    ] }))
    ctx.backend.on('doc/check', () => ({ docId: alpha, version: 'v1', exists: true, mtimeMs: 1 }))
    ctx.backend.on('doc/preview', () => ({ snapshotId: 'snap', text, version: 'snapshot-hash', currentVersion: 'v1', readonly: false, diff }))
    ctx.backend.on('doc/restore', () => docResponse(alpha, text, 'v3'))
    click('更多')
    fireEvent.click(screen.getByRole('menuitem', { name: '历史快照' }))
    expect(screen.queryByRole('menu', { name: '更多操作' })).not.toBeInTheDocument()
    const dialog = screen.getByRole('dialog', { name: '历史快照' })
    expect(dialog).toContainElement(document.activeElement as HTMLElement)
    await screen.findByText(text || '空文档')
    return ctx
  }
  it('previews a snapshot, compares with paired line numbers and restores against the disk hash', async () => {
    const { store, backend } = await history('snapshot body')
    expect(backend.requests('doc/preview')).toEqual([{ docId: alpha, snapshotId: 'snap', includeUnified: false }])
    expect(backend.requests('doc/check')).toEqual([])
    expect(backend.requests('doc/read')).toEqual([{ docId: alpha }])
    click('磁盘 → 快照 Diff')
    expect(screen.getByText('old line')).toBeVisible()
    click('双栏')
    expect(document.querySelectorAll('.diff-pair i')).toHaveLength(2)
    click('恢复快照')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(backend.requests('doc/restore')).toEqual([{ docId: alpha, snapshotId: 'snap', version: 'v1', confirmEmpty: false }])
    expect(store.getState().tabs[0]).toMatchObject({ text: 'snapshot body', baseVersion: 'v3', dirty: false })
  })
  it('requires a separate confirmation for an empty snapshot', async () => {
    const { backend } = await history('')
    click('恢复快照')
    expect(backend.requests('doc/restore')).toEqual([])
    click('确认恢复')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(backend.requests('doc/restore')[0]).toMatchObject({ confirmEmpty: true })
  })
  async function conflict() {
    const ctx = await start('base')
    ctx.backend.docs.set(alpha, docResponse(alpha, 'disk', 'v2'))
    ctx.backend.on('doc/diff', () => ({ docId: alpha, version: 'v2', diff }))
    await act(async () => {
      ctx.store.getState().edit(alpha, 'draft')
      await ctx.store.getState().onEvent(change())
    })
    click('对比差异')
    await screen.findByText('new line')
    return ctx
  }
  it('uses the exact compared version for overwrite, with a full text view', async () => {
    const { backend, store } = await conflict()
    expect(backend.requests('doc/diff')).toEqual([{ docId: alpha, draftText: 'draft' }])
    click('全文对照')
    expect(screen.getByLabelText('磁盘版本')).toHaveValue('disk')
    click('以比较版本覆盖')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(backend.requests('doc/save')).toEqual([{ docId: alpha, text: 'draft', version: 'v2', confirmEmpty: false }])
    expect(store.getState().tabs[0]).toMatchObject({ text: 'draft', dirty: false, externalChanged: false })
  })
  it('reloads the latest file and clears the draft without saving', async () => {
    const { backend, store } = await conflict()
    const modal = within(screen.getByRole('dialog'))
    const discard = modal.getByText('放弃修改并重载')
    fireEvent.click(discard)
    const confirmation = () => within(screen.getByRole('dialog', { name: '放弃草稿' }))
    expect(confirmation().getByRole('button', { name: '取消' })).toHaveFocus()
    fireEvent.click(confirmation().getByRole('button', { name: '取消' }))
    expect(discard).toHaveFocus()
    expect(store.getState().tabs[0]).toMatchObject({ text: 'draft', dirty: true })
    fireEvent.click(discard)
    fireEvent.click(confirmation().getByRole('button', { name: '放弃草稿' }))
    await waitFor(() => expect(store.getState().tabs[0]).toMatchObject({ text: 'disk', dirty: false, externalChanged: false }))
    expect(backend.requests('doc/save')).toEqual([])
  })
  it('requires a fresh confirmation if the conflict draft changes while the confirmation is open', async () => {
    const { backend, store } = await conflict()
    click('放弃修改并重载')
    const reads = backend.requests('doc/read').length
    act(() => store.getState().edit(alpha, 'newer draft'))
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog', { name: '放弃草稿' })).getByRole('button', { name: '放弃草稿' }))
    })
    expect(screen.getByRole('alert')).toHaveTextContent('草稿已变化，请重新确认。')
    expect(store.getState().tabs[0]).toMatchObject({ text: 'newer draft', dirty: true })
    expect(backend.requests('doc/read').length).toBe(reads + 1)
    expect(backend.requests('doc/save')).toEqual([])
  })

})

describe('concurrent changes and drag targets', () => {
  function rejectFirst(backend: ReturnType<typeof fakeBackend>, route: string) {
    const original = backend.fetcher.getMockImplementation()!
    let first = true
    backend.fetcher.mockImplementation(async (url, init) => {
      if (first && String(url).endsWith('/' + route)) {
        first = false
        backend.docs.set(alpha, docResponse(alpha, 'other edit', 'v4'))
        return Response.json({ error: '文件版本冲突', code: 'CONFLICT', details: {} }, { status: 409 })
      }
      return original(url, init)
    })
  }
  it('keeps an unsaved draft after a 409 and overwrites only the new comparison', async () => {
    const { backend, store } = await start('v1 data')
    rejectFirst(backend, 'doc/save')
    backend.on('doc/diff', () => ({ docId: alpha, version: 'v4', diff }))
    await act(async () => {
      store.getState().edit(alpha, 'mine')
      await store.getState().save(alpha)
    })
    expect(store.getState().tabs[0]).toMatchObject({ text: 'mine', baseVersion: 'v1', dirty: true, externalChanged: true })
    click('对比差异')
    await screen.findByText('new line')
    click('以比较版本覆盖')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(backend.requests('doc/save').at(-1)).toMatchObject({ version: 'v4', text: 'mine' })
  })
  it('refreshes stale snapshot comparison after 409 and waits for an explicit second restore', async () => {
    const { backend, store } = await start('v1 data')
    rejectFirst(backend, 'doc/restore')
    backend.on('doc/history', () => ({ docId: alpha, snapshots: [
      { name: 'v', snapshotId: 'snap', original: true, size: 10, mtimeMs: 1 },
    ] }))
    backend.on('doc/check', () => ({ docId: alpha, version: backend.docs.get(alpha)!.doc.version, exists: true, mtimeMs: 1 }))
    backend.on('doc/preview', () => ({ snapshotId: 'snap', text: 'snapshot', version: 'snapshot-hash', currentVersion: backend.docs.get(alpha)!.doc.version, readonly: false, diff }))
    backend.on('doc/restore', () => docResponse(alpha, 'snapshot', 'v5'))
    click('更多')
    fireEvent.click(screen.getByRole('menuitem', { name: '历史快照' }))
    await screen.findByText('snapshot')
    click('恢复快照')
    await screen.findByText('new line')
    expect(backend.requests('doc/preview')).toHaveLength(2)
    expect(backend.requests('doc/restore')).toHaveLength(1)
    expect(store.getState().tabs[0].text).toBe('v1 data')
    click('恢复快照')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(backend.requests('doc/restore').at(-1)).toMatchObject({ version: 'v4' })
  })
  it('moves a subtree by dragging its handle onto a sibling', async () => {
    const { store, backend } = await start('# A\n## Detail\nbody\n# B')
    const handle = document.querySelector('.drag-handle')!
    const target = screen.getByRole('button', { name: 'B' })
    const capture = vi.fn(), release = vi.fn()
    Object.assign(handle, { setPointerCapture: capture, hasPointerCapture: () => true, releasePointerCapture: release })
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => target })
    try {
      fireEvent.pointerDown(handle, { button: 0, pointerId: 3, clientY: 1 })
      expect(capture).toHaveBeenCalledWith(3)
      fireEvent.pointerMove(handle, { pointerId: 3, clientY: 5 })
      expect(document.querySelector('.drag-source')).toBeNull()
      fireEvent.pointerMove(handle, { pointerId: 3, clientY: 80 })
      expect(target.closest('li')).toHaveClass('insert-below')
      fireEvent.pointerUp(handle, { pointerId: 3, clientY: 80 })
      expect(release).toHaveBeenCalledWith(3)
    } finally { Reflect.deleteProperty(document, 'elementFromPoint') }
    await waitFor(() => expect(store.getState().tabs[0].document?.doc.text).toBe('# B\n# A\n## Detail\nbody'))
    expect(backend.requests('doc/save')).toHaveLength(1)
    expect(store.getState().tabs[0].document?.docPrefs.originalOrder).toEqual(['A|1', 'Detail|1', 'B|1'])
  })
})

it('triggers live wiki completion and debounces the split preview', async () => {
  await start('# Before')
  click('分栏')
  await screen.findByLabelText('文档编辑器')
  const cm = editor()
  act(() => cm.dispatch({ changes: { from: 0, to: 8, insert: '# After\n\n[[Be' }, selection: { anchor: 13 }, userEvent: 'input.type' }))
  expect(screen.getByRole('heading', { name: 'Before' })).toBeVisible()
  expect(await screen.findByRole('heading', { name: 'After' })).toBeVisible()
  await waitFor(() => expect(currentCompletions(cm.state).map(o => o.label)).toEqual(['Beta.md']))
})

it('copies only code and supports task write-back in read mode', async () => {
  const { backend } = await start('```js\nconst a = 2\n```\n\n* [X] test')
  const writeText = vi.fn(async () => {})
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  try {
    click('复制')
    expect(await screen.findByText('已复制')).toBeVisible()
    expect(writeText).toHaveBeenCalledWith('const a = 2')
    fireEvent.click(screen.getByLabelText('第 5 行任务'))
    await waitFor(() => expect(backend.requests('doc/save')).toHaveLength(1))
    expect(backend.requests('doc/save')[0]).toMatchObject({ text: '```js\nconst a = 2\n```\n\n* [ ] test' })
  } finally { Reflect.deleteProperty(navigator, 'clipboard') }
})
