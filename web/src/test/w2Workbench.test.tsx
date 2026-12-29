import { EditorView } from '@codemirror/view'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../App'
import { createWorkbenchStore, WorkbenchContext } from '../store/workbenchStore'
import type { DocumentResult, Fields } from '../types/api'
import { alpha, docResponse, fakeBackend } from './fixtures'

const png = 'data:image/png;base64,iVBORw0KGgo='
const press = (key: string, options: KeyboardEventInit = {}) => fireEvent.keyDown(window, { key, ...options })

async function start(text = '# Alpha\n\nA note about #research', prefs?: Fields, doc?: Partial<DocumentResult['doc']>) {
  const backend = fakeBackend(prefs)
  const result = docResponse(alpha, text)
  Object.assign(result.doc, doc)
  backend.docs.set(alpha, result)
  const store = createWorkbenchStore(backend.client)
  const app = render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
  await act(() => store.getState().bootstrap())
  return { ...app, store, backend }
}

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
const originalWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')!
const clipboard = () => {
  const writeText = vi.fn(async () => {})
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  return writeText
}

afterEach(() => {
  Object.defineProperty(window, 'innerWidth', originalWidth)
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
  else Reflect.deleteProperty(navigator, 'clipboard')
})

describe('W2 workbench layout', () => {
  it('uses keyboard, toolbar, status and palette entries, with every panel restored after Escape', async () => {
    const { container, store } = await start(undefined, { outlineOpen: true })
    const layout = container.querySelector('.workbench')
    const panes = ['.rail', '.sidebar', '.inspector', '.status-bar'].map(selector => container.querySelector(selector))
    press('F', { ctrlKey: true, shiftKey: true })
    expect(layout).toHaveAttribute('data-zen', 'true')
    for (const pane of panes) expect(pane).toHaveAttribute('inert')
    expect(screen.queryByLabelText('文内查找')).toBeNull()
    expect(store.getState().prefs).toMatchObject({ sidebarClosed: false, outlineOpen: true })

    press('k', { metaKey: true })
    expect(screen.getByRole('dialog')).toBeVisible()
    press('Escape')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(store.getState().zenMode).toBe(true)
    press('Escape')
    expect(layout).not.toHaveAttribute('data-zen')
    for (const pane of panes) expect(pane).not.toHaveAttribute('inert')

    fireEvent.click(screen.getByRole('button', { name: '专注模式' }))
    const leave = screen.getByRole('button', { name: '退出专注模式' })
    expect(leave).toHaveFocus()
    fireEvent.click(leave)
    fireEvent.click(screen.getByRole('button', { name: '切换专注模式' }))
    press('k', { metaKey: true })
    fireEvent.change(screen.getByRole('combobox', { name: '搜索文档或命令' }), { target: { value: '> focus' } })
    fireEvent.click(screen.getByRole('option', { name: /退出专注模式/ }))
    expect(store.getState().zenMode).toBe(false)
  })

  it('locates the root and nested folder, clears tree filters and copies the current path', async () => {
    const writeText = clipboard()
    const { store } = await start(undefined, { sidebarClosed: true }, { readOnly: true })
    const path = screen.getByRole('navigation', { name: '文档路径' })
    expect(path).toHaveTextContent('NotesfolderAlpha.md')
    expect(screen.getByText('只读挂载')).toBeVisible()

    fireEvent.click(within(path).getByRole('button', { name: '定位目录：Notes' }))
    const sidebar = screen.getByRole('complementary', { name: '文件' })
    expect(store.getState().treeFocus).toEqual({ rootId: 'default', folderPath: '' })
    await waitFor(() => expect(within(sidebar).getByRole('treeitem', { name: 'Notes' })).toHaveFocus())
    const filter = screen.getByRole('textbox', { name: '筛选文件树' })
    fireEvent.change(filter, { target: { value: 'beta' } })
    expect(within(sidebar).getByRole('status')).toHaveTextContent('1 项')
    fireEvent.click(screen.getByRole('button', { name: '清除文件筛选' }))
    expect(filter).toHaveFocus()
    expect(filter).toHaveValue('')
    fireEvent.change(filter, { target: { value: 'missing' } })

    fireEvent.click(within(path).getByRole('button', { name: '定位目录：folder' }))
    expect(filter).toHaveValue('')
    const folder = within(sidebar).getByRole('treeitem', { name: 'folder' })
    expect(folder).toHaveAttribute('aria-expanded', 'true')
    await waitFor(() => expect(folder).toHaveFocus())
    fireEvent.click(within(path).getByRole('button', { name: '复制文档路径：Alpha.md' }))
    expect(writeText).toHaveBeenCalledWith('folder/Alpha.md')
    expect(await screen.findByText('已复制')).toBeVisible()
  })

  it('reports connection, live statistics and CodeMirror cursor in edit and split', async () => {
    const { store } = await start('one\nsecond')
    const status = within(screen.getByRole('contentinfo', { name: '工作台状态' }))
    expect(status.getByText('2 字词')).toBeVisible()
    expect(status.getByTitle('预计阅读时长')).toHaveTextContent('约 1 分钟')
    expect(status.getByText('Markdown')).toBeVisible()
    expect(status.queryByText(/行 \d/)).toBeNull()
    act(() => store.getState().setConnection('reconnecting'))
    expect(status.getByText('正在重连')).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    const editor = EditorView.findFromDOM(await screen.findByLabelText('文档编辑器'))!
    act(() => editor.dispatch({ selection: { anchor: 7 } }))
    expect(status.getByText('行 2, 列 4')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '分栏' }))
    act(() => editor.dispatch({ changes: { from: 10, insert: ' three' } }))
    expect(status.getByText('3 字词')).toBeVisible()
    expect(status.getByText('草稿未保存')).toBeVisible()
    expect(status.getByText('行 2, 列 4')).toBeVisible()
  })

  it('cycles all views at 410px, restores drawer focus and preserves the open drawer through Zen mode', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 410 })
    const { container, store } = await start()
    for (const [label, view] of [['编辑', 'edit'], ['分栏', 'split'], ['阅读', 'read']] as const) {
      fireEvent.click(screen.getByRole('button', { name: '切换视图至' + label }))
      expect(store.getState().view).toBe(view)
    }
    const trigger = within(screen.getByRole('navigation', { name: '工作台导航' })).getByRole('button', { name: '文件' })
    fireEvent.click(trigger)
    expect(screen.getByRole('button', { name: '隐藏侧栏' })).toHaveFocus()
    press('F', { metaKey: true, shiftKey: true })
    expect(store.getState().compactPanel).toBe('sidebar')
    expect(screen.queryByRole('complementary', { name: '文件' })).toBeNull()
    press('Escape')
    expect(screen.getByRole('button', { name: '隐藏侧栏' })).toHaveFocus()
    fireEvent.click(container.querySelector('.drawer-scrim')!)
    expect(trigger).toHaveFocus()

    const inspector = screen.getByRole('button', { name: '切换检查器' })
    fireEvent.click(inspector)
    const close = screen.getByRole('button', { name: '隐藏检查器' })
    expect(close).toHaveFocus()
    fireEvent.click(close)
    expect(inspector).toHaveFocus()
    expect(store.getState().prefs).toMatchObject({ sidebarClosed: false, outlineOpen: false })
  })

  it('starts a resize at the displayed width and clamps both pointer directions to that viewport', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 900 })
    const { container, store } = await start(undefined, { sidebarWidth: 480, inspectorWidth: 520, outlineOpen: true })
    const layout = container.querySelector<HTMLElement>('.workbench')!
    for (const [panel, label, max, direction] of [
      ['sidebar', '调整文件侧栏宽度', 234, 1], ['inspector', '调整检查器宽度', 225, -1],
    ] as const) {
      const handle = screen.getByRole('separator', { name: label })
      Object.assign(handle, { setPointerCapture: vi.fn(), hasPointerCapture: () => false })
      expect(layout.style.getPropertyValue(`--${panel}-width`)).toBe(`${max}px`)
      expect(handle).toHaveAttribute('aria-valuenow', String(max))
      fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 300 })
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 300 - direction * 10 })
      expect(layout.style.getPropertyValue(`--${panel}-drag-width`)).toBe(`${max - 10}px`)
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 300 + direction * 500 })
      expect(handle).toHaveAttribute('aria-valuenow', String(max))
      fireEvent.pointerUp(handle, { pointerId: 1 })
      expect(layout.style.getPropertyValue(`--${panel}-drag-width`)).toBe('')
    }
    expect(store.getState().prefs).toMatchObject({ sidebarWidth: 234, inspectorWidth: 225 })
  })
})

describe('W2 reader controls', () => {
  it('folds only blocks over 24 lines and copies the full highlighted source', async () => {
    const writeText = clipboard()
    const long = Array.from({ length: 25 }, (_, i) => `const n${i} = ${i};`).join('\n')
    const short = Array.from({ length: 24 }, () => 'short').join('\n')
    const { container } = await start(['```js', long, '```', '', '```text', short, '```'].join('\n'))
    const blocks = [...container.querySelectorAll<HTMLElement>('pre.reader-code')]
    expect(blocks).toHaveLength(2)
    expect(blocks[0]).toHaveAttribute('data-collapsed', 'true')
    expect(within(blocks[1]).queryByRole('button', { name: /展开/ })).toBeNull()
    fireEvent.click(within(blocks[0]).getByRole('button', { name: '复制' }))
    expect(writeText).toHaveBeenCalledWith(long)
    expect(await within(blocks[0]).findByRole('button', { name: '已复制' })).toBeVisible()
    const fold = within(blocks[0]).getByRole('button', { name: '展开全部 (25 行)' })
    fireEvent.click(fold)
    expect(fold).toHaveAttribute('aria-expanded', 'true')
    expect(blocks[0]).toHaveAttribute('data-collapsed', 'false')
    fireEvent.click(within(blocks[0]).getByRole('button', { name: '收起' }))
    expect(fold).toHaveAttribute('aria-expanded', 'false')
  })

  it('labels standalone code and copies it with the original line endings', async () => {
    const writeText = clipboard()
    const source = 'const x = 1;\r\n// comment\r\n'
    const { container } = await start(source, undefined, { kind: 'code', ext: '.ts' })
    const block = within(container.querySelector<HTMLElement>('.code-document')!)
    expect(block.getByText('ts')).toBeVisible()
    fireEvent.click(block.getByRole('button', { name: '复制' }))
    expect(writeText).toHaveBeenCalledWith(source)
    expect(await block.findByRole('button', { name: '已复制' })).toBeVisible()
  })

  it('opens an image by keyboard, traps focus, resets zoom on cycling, and closes before leaving Zen', async () => {
    const { store, container } = await start(`![第一张](${png})\n\n![第二张](${png})`)
    press('F', { metaKey: true, shiftKey: true })
    const trigger = screen.getByRole('button', { name: '预览图片：第二张' })
    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'Enter' })
    const dialog = screen.getByRole('dialog', { name: '第二张' })
    const gallery = within(dialog)
    const close = gallery.getByRole('button', { name: '关闭预览' })
    const actual = gallery.getByRole('button', { name: '100%' })
    expect(close).toHaveFocus()
    expect(container).toHaveAttribute('inert')
    expect(gallery.getByText('第 2 / 2 张')).toBeVisible()
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })
    expect(actual).toHaveFocus()
    fireEvent.keyDown(actual, { key: 'Tab' })
    expect(close).toHaveFocus()

    fireEvent.keyDown(close, { key: '+' })
    expect(gallery.getByLabelText('缩放比例')).toHaveTextContent('125%')
    fireEvent.wheel(dialog.querySelector('.lightbox-stage')!, { deltaY: -100 })
    expect(gallery.getByLabelText('缩放比例')).toHaveTextContent('153%')
    fireEvent.keyDown(close, { key: 'ArrowRight' })
    expect(gallery.getByRole('img', { name: '第一张' })).toBeVisible()
    expect(gallery.getByText('第 1 / 2 张')).toBeVisible()
    expect(gallery.getByLabelText('缩放比例')).toHaveTextContent('适应窗口')
    fireEvent.click(actual)
    expect(gallery.getByLabelText('缩放比例')).toHaveTextContent('100%')
    fireEvent.keyDown(close, { key: '-' })
    expect(gallery.getByLabelText('缩放比例')).toHaveTextContent('80%')
    fireEvent.keyDown(close, { key: 'ArrowLeft' })
    expect(gallery.getByText('第 2 / 2 张')).toBeVisible()
    fireEvent.keyDown(close, { key: 'Escape' })
    expect(trigger).toHaveFocus()
    expect(container).not.toHaveAttribute('inert')
    expect(store.getState().zenMode).toBe(true)
    press('Escape')
    expect(store.getState().zenMode).toBe(false)
  })

  it('opens a single image with Space and omits navigation', async () => {
    await start(`![独照](${png})`)
    const trigger = screen.getByRole('button', { name: '预览图片：独照' })
    trigger.focus()
    fireEvent.keyDown(trigger, { key: ' ' })
    const gallery = within(screen.getByRole('dialog', { name: '独照' }))
    expect(gallery.getByText('第 1 / 1 张')).toBeVisible()
    expect(gallery.queryByRole('button', { name: '下一张' })).toBeNull()
    const close = gallery.getByRole('button', { name: '关闭预览' })
    fireEvent.keyDown(close, { key: 'ArrowLeft' })
    expect(gallery.getByRole('img', { name: '独照' })).toBeVisible()
    fireEvent.click(gallery.getByRole('button', { name: '放大' }))
    fireEvent.keyDown(close, { key: '0' })
    expect(gallery.getByLabelText('缩放比例')).toHaveTextContent('适应窗口')
    fireEvent.click(close)
    expect(trigger).toHaveFocus()
  })
})
