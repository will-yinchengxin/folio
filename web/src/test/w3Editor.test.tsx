import { acceptCompletion, closeCompletion, currentCompletions, setSelectedCompletion, startCompletion } from '@codemirror/autocomplete'
import { EditorSelection } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { App } from '../App'
import { createWorkbenchStore, WorkbenchContext } from '../store/workbenchStore'
import type { DocKind, UploadAssetResult } from '../types/api'
import { localDate } from '../utils/templates'
import { alpha, docResponse, fakeBackend } from './fixtures'

async function start(text: string, kind: DocKind = 'markdown', readOnly = false) {
  const backend = fakeBackend()
  const doc = docResponse(alpha, text)
  const ext = { markdown: '.md', 'structured-txt': '.txt', code: '.js' }[kind]
  Object.assign(doc.doc, { kind, readOnly, ext, relPath: `Alpha${ext}` })
  backend.docs.set(alpha, doc)
  const store = createWorkbenchStore(backend.client)
  render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
  await act(() => store.getState().bootstrap())
  return { backend, store }
}

const button = (name: string) => screen.getByRole('button', { name })
async function editor(mode = '编辑') {
  fireEvent.click(button(mode))
  return EditorView.findFromDOM(await screen.findByLabelText('文档编辑器'))!
}
const image = () => ({ files: [new File(['image'], 'test.png', { type: 'image/png' })] })
const uploaded: UploadAssetResult = { relPath: 'assets/test.png', markdownPath: 'assets/test.png' }

function deferredUpload() {
  let resolve!: (result: UploadAssetResult) => void
  const promise = new Promise<UploadAssetResult>(done => { resolve = done })
  return { promise, resolve }
}

it.each([
  ['markdown', '输入 / 插入标题、表格或流程图，[[ 关联笔记，直接粘贴截图…'],
  ['structured-txt', '开始记录内容，或直接粘贴截图…'],
  ['code', '在此输入内容…'],
] as const)('shows the %s placeholder only while the writable document is empty', async (kind, hint) => {
  await start('', kind)
  const view = await editor()
  expect(view.contentDOM.querySelector('.cm-placeholder')).toHaveTextContent(hint)
  act(() => view.dispatch({ changes: { from: 0, insert: '记录' } }))
  expect(view.contentDOM.querySelector('.cm-placeholder')).toBeNull()
  act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length } }))
  expect(view.contentDOM.querySelector('.cm-placeholder')).toHaveTextContent(hint)
})

it('updates the placeholder when an empty document switches between read-only and writable', async () => {
  const { store } = await start('', 'markdown', true)
  const view = await editor()
  expect(view.contentDOM).toHaveAttribute('aria-readonly', 'true')
  expect(view.contentDOM.querySelector('.cm-placeholder')).toBeNull()

  for (const readOnly of [false, true]) {
    act(() => store.setState(state => ({ tabs: state.tabs.map(tab => ({
      ...tab, document: { ...tab.document!, doc: { ...tab.document!.doc, readOnly } },
    })) })))
    expect(EditorView.findFromDOM(screen.getByLabelText('文档编辑器'))).toBe(view)
    expect(view.contentDOM).toHaveAttribute('aria-readonly', String(readOnly))
    expect(view.contentDOM.querySelector('.cm-placeholder') !== null).toBe(!readOnly)
  }
})

it('shows the focused Markdown selection toolbar and formats every selection in one transaction', async () => {
  await start('alpha beta')
  const view = await editor()
  vi.spyOn(view, 'coordsAtPos').mockImplementation(position => ({ left: position * 8, right: position * 8, top: 100, bottom: 120 }))
  vi.spyOn(view.scrollDOM, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600))
  act(() => {
    view.focus()
    view.dispatch({ selection: EditorSelection.create([EditorSelection.range(0, 5), EditorSelection.range(10, 6)], 1) })
  })
  const floating = await screen.findByRole('toolbar', { name: '选区格式工具栏' })
  fireEvent.mouseDown(within(floating).getByRole('button', { name: '选区加粗' }))
  fireEvent.click(within(floating).getByRole('button', { name: '选区加粗' }))
  expect(view.state.doc.toString()).toBe('**alpha** **beta**')
  expect(view.state.selection.ranges.map(range => view.state.sliceDoc(range.from, range.to))).toEqual(['alpha', 'beta'])
  expect(view.state.selection.main.anchor).toBeGreaterThan(view.state.selection.main.head)

  act(() => view.dispatch({ selection: { anchor: 0 } }))
  await waitFor(() => expect(screen.queryByRole('toolbar', { name: '选区格式工具栏' })).toBeNull())
  act(() => view.dispatch({ selection: { anchor: 2, head: 7 } }))
  await screen.findByRole('toolbar', { name: '选区格式工具栏' })
  act(() => button('查找替换').focus())
  await waitFor(() => expect(screen.queryByRole('toolbar', { name: '选区格式工具栏' })).toBeNull())
})

it('renders Markdown highlights as text marks and leaves inline code literal', async () => {
  await start('A ==highlight== and `==literal==`.\n')
  expect(screen.getByText('highlight').tagName).toBe('MARK')
  expect(screen.getByText('==literal==').tagName).toBe('CODE')
})

it('offers only general toolbar actions for non-Markdown and reserves Mod+/ inside CodeMirror', async () => {
  await start('const id = 1', 'code')
  const view = await editor()
  const toolbar = within(screen.getByRole('toolbar', { name: '格式工具栏' }))
  expect(toolbar.getAllByRole('button').map(item => item.getAttribute('aria-label'))).toEqual(['查找替换', '自动换行', '复制全文'])
  expect(view.contentDOM).toHaveClass('cm-lineWrapping')
  fireEvent.click(toolbar.getByRole('button', { name: '自动换行' }))
  expect(view.contentDOM).not.toHaveClass('cm-lineWrapping')
  act(() => view.dispatch({ selection: { anchor: 0, head: 5 } }))
  expect(screen.queryByRole('toolbar', { name: '选区格式工具栏' })).toBeNull()
  fireEvent.keyDown(view.contentDOM, { key: '/', ctrlKey: true })
  expect(screen.getByRole('dialog', { name: '快捷键速查' })).toBeVisible()
  expect(view.state.doc.toString()).toBe('const id = 1')
})

it('applies Markdown slash table/date and workspace tag completions alongside wikilinks', async () => {
  const { store } = await start('')
  act(() => store.setState({ tags: [
    { tag: 'desk/research', count: 4, docIds: [] }, { tag: 'research', count: 1, docIds: [] },
  ] }))
  const view = await editor()
  async function complete(source: string, label: string) {
    act(() => {
      closeCompletion(view)
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: source }, selection: { anchor: source.length } })
      startCompletion(view)
    })
    await waitFor(() => expect(currentCompletions(view.state).some(option => option.label === label)).toBe(true))
    const options = currentCompletions(view.state)
    act(() => view.dispatch({ effects: setSelectedCompletion(options.findIndex(option => option.label === label)) }))
    await waitFor(() => {
      let accepted = false
      act(() => { accepted = acceptCompletion(view) })
      expect(accepted).toBe(true)
    })
    return options.map(option => option.label)
  }
  await complete('/table', '表格')
  expect(view.state.doc.toString()).toContain('| --- | --- |')
  await complete('记录 /date', '今日日期')
  expect(view.state.doc.toString()).toBe('记录 ' + localDate())
  expect(await complete('#rese', '#research')).toEqual(['#research', '#desk/research'])
  expect(view.state.doc.toString()).toBe('#research')
  await complete('[[Beta', 'Beta.md')
  expect(view.state.doc.toString()).toBe('[[Beta.md]]')
  act(() => {
    const text = '```md\n/table'
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: text.length } })
    startCompletion(view)
  })
  await waitFor(() => expect(view.dom.querySelector('.cm-tooltip-autocomplete')).toBeNull())
})

it('tracks an upload placeholder through surrounding edits and clears failed uploads', async () => {
  const { backend, store } = await start('left right')
  const view = await editor()
  const gate = deferredUpload()
  backend.on('assets/upload', () => gate.promise)
  act(() => view.dispatch({ selection: { anchor: 5 } }))
  fireEvent.paste(view.contentDOM, { clipboardData: image() })
  expect(screen.getByText('正在上传图片…')).toBeVisible()
  expect(store.getState().tabs[0].text).toBe('left right')
  await waitFor(() => expect(backend.requests('assets/upload')).toHaveLength(1))
  act(() => view.dispatch({ changes: { from: 0, insert: '+' } }))
  await act(async () => { gate.resolve(uploaded); await gate.promise })
  await waitFor(() => expect(view.state.doc.toString()).toBe('+left ![test.png](<assets/test.png>)right'))
  expect(screen.queryByText('正在上传图片…')).toBeNull()
  const text = view.state.doc.toString()

  backend.on('assets/upload', () => { throw new Error('上传失败，网络中断') })
  fireEvent.drop(view.contentDOM, { dataTransfer: image() })
  expect(screen.getByText('正在上传图片…')).toBeVisible()
  await waitFor(() => expect(screen.getByText('无法连接 Folio 服务')).toBeVisible())
  expect(screen.queryByText('正在上传图片…')).toBeNull()
  expect(view.state.doc.toString()).toBe(text)
})

it.each([false, true])('discards a canceled inline upload even if a new section is opened (%s)', async reopen => {
  const { backend, store } = await start('# First\nA\n# Second\nB')
  const gate = deferredUpload()
  backend.on('assets/upload', () => gate.promise)
  const editSection = (name: string) =>
    fireEvent.click(within(screen.getByRole('group', { name: name + ' 的操作' })).getByRole('button', { name: '编辑本段' }))
  editSection('First')
  fireEvent.paste(screen.getByLabelText('段落原文'), { clipboardData: image() })
  await waitFor(() => expect(backend.requests('assets/upload')).toHaveLength(1))
  fireEvent.click(button('取消 Esc'))
  if (reopen) editSection('Second')
  await act(async () => { gate.resolve(uploaded); await gate.promise })
  if (reopen) expect(screen.getByLabelText('段落原文')).toHaveValue('# Second\nB')
  else expect(screen.queryByLabelText('段落原文')).toBeNull()
  expect(store.getState().tabs[0].text).toBe('# First\nA\n# Second\nB')
  expect(backend.requests('doc/save')).toEqual([])
})

it('explains read-only, saving, stale preview and conflict task guards', async () => {
  const text = '# Tasks\n\n- [ ] One'
  const { backend, store } = await start(text, 'markdown', true)
  fireEvent.keyDown(button('第 3 行任务（只读）'), { key: ' ' })
  expect(screen.getByText('当前文档为只读，无法勾选任务。')).toBeVisible()
  act(() => store.setState(state => ({ tabs: state.tabs.map(tab => ({
    ...tab, document: docResponse(alpha, text), saving: true,
  })) })))
  fireEvent.click(screen.getByRole('checkbox', { name: '第 3 行任务' }))
  expect(screen.getByText('文档正在保存，请稍后再试。')).toBeVisible()
  act(() => store.setState(state => ({ tabs: state.tabs.map(tab => ({ ...tab, saving: false })) })))
  await editor('分栏')
  act(() => store.getState().edit(alpha, text + '\n- [ ] Two'))
  fireEvent.click(screen.getByRole('checkbox', { name: '第 3 行任务' }))
  expect(screen.getByText('预览正在更新，请稍后再勾选任务。')).toBeVisible()
  await act(() => store.getState().onEvent({ type: 'doc_changed', rootId: 'default', docId: alpha, version: 'v2', mtimeMs: 5 }))
  const task = screen.getByRole('checkbox', { name: '第 3 行任务' })
  fireEvent.click(task)
  expect(screen.getByText('磁盘版本有冲突，请先处理差异。')).toBeVisible()
  expect(task).not.toBeChecked()
  expect(backend.requests('doc/save')).toEqual([])
})
