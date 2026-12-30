import { EditorView } from '@codemirror/view'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../App'
import { parseSearch } from '../components/CommandPalette'
import { createWorkbenchStore, WorkbenchContext } from '../store/workbenchStore'
import { alpha, beta, docResponse, fakeBackend, file, rootNode } from './fixtures'

async function start(backend = fakeBackend()) {
  const store = createWorkbenchStore(backend.client)
  render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
  await act(() => store.getState().bootstrap())
  return { backend, store }
}

describe('Swiss Ink workbench interactions', () => {
  it('bootstraps reader, switches tabs and uses keyboard history', async () => {
    await start()
    expect(screen.getByRole('heading', { name: 'Alpha' })).toBeVisible()
    const files = screen.getByRole('tree', { name: '文件列表' })
    fireEvent.click(within(files).getByRole('treeitem', { name: 'Beta.md' }))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Beta' })).toBeVisible())
    expect(screen.getByRole('tab', { name: 'Beta.md' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(window, { key: '[', metaKey: true })
    expect(screen.getByRole('tab', { name: 'Alpha.md' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(window, { key: ']', metaKey: true })
    expect(screen.getByRole('tab', { name: 'Beta.md' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(window, { key: 'w', metaKey: true })
    expect(screen.getByRole('tab', { name: 'Alpha.md' })).toHaveAttribute('aria-selected', 'true')
  })

  it('follows backlinks and tag-filtered documents', async () => {
    const { store } = await start(fakeBackend({ outlineOpen: true }))
    fireEvent.click(screen.getByRole('button', { name: /^反向链接/ }))
    fireEvent.click(screen.getByRole('button', { name: /Beta.md.*See/ }))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Beta' })).toBeVisible())
    expect(store.getState().jump).toMatchObject({ docId: beta, line: 3 })
    await act(() => store.getState().openDoc(alpha))
    fireEvent.click(screen.getByRole('button', { name: '标签' }))
    fireEvent.click(screen.getByRole('button', { name: /research/ }))
    const panel = screen.getByRole('complementary', { name: '标签' })
    fireEvent.click(within(panel).getByRole('button', { name: 'Beta.md' }))
    expect(screen.getByRole('heading', { name: 'Beta' })).toBeVisible()
  })

  it('keeps a dirty CodeMirror document intact and displays the external-change indicators', async () => {
    const { backend, store } = await start()
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    const editor = await screen.findByRole('textbox', { name: '文档编辑器' })
    const view = EditorView.findFromDOM(editor)!
    act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'My draft' } }))
    backend.docs.set(alpha, docResponse(alpha, '# External edit', 'v2'))
    await act(() => store.getState().onEvent({ type: 'doc_changed', rootId: 'default', docId: alpha, version: 'v2', mtimeMs: 2000 }))
    expect(editor).toBeInTheDocument()
    expect(editor.textContent).toBe('My draft')
    expect(view.state.doc.toString()).toBe('My draft')
    expect(store.getState().tabs[0]).toMatchObject({ text: 'My draft', dirty: true })
    expect(screen.getByText('磁盘版本已变更，草稿仍保留。')).toBeVisible()
    expect(screen.getByText('外部变更', { exact: true })).toBeVisible()
  })

  it('lets the user inspect the disk version before rebasing a conflicted draft', async () => {
    const { backend, store } = await start()
    backend.on('doc/diff', () => ({ docId: alpha, version: 'v2', diff: {
      hasChanges: true, removed: 1, added: 1, raw: '', hunks: [{ header: '@@ -1 +1 @@', lines: [
        { type: 'del', oldLine: 1, newLine: null, text: '# Disk revision' },
        { type: 'add', oldLine: null, newLine: 1, text: 'My draft' },
      ] }],
    } }))
    act(() => store.getState().edit(alpha, 'My draft'))
    backend.docs.set(alpha, docResponse(alpha, '# Disk revision', 'v2'))
    await act(() => store.getState().onEvent({ type: 'doc_changed', rootId: 'default', docId: alpha, version: 'v2', mtimeMs: 2000 }))
    fireEvent.click(screen.getByRole('button', { name: '对比差异' }))
    const dialog = screen.getByRole('dialog', { name: '对照磁盘版本' })
    expect(await within(dialog).findByText('# Disk revision')).toBeVisible()
    fireEvent.click(within(dialog).getByRole('button', { name: '全文对照' }))
    expect(await within(dialog).findByLabelText('磁盘版本')).toHaveValue('# Disk revision')
    expect(within(dialog).getByLabelText('你的草稿')).toHaveValue('My draft')
    fireEvent.click(within(dialog).getByRole('button', { name: '使用此版本作为基准' }))
    expect(store.getState().tabs[0]).toMatchObject({
      text: 'My draft', baseVersion: 'v2', dirty: true, externalChanged: false,
    })
  })

  it('uses keyboard resize handles and persists panel widths', async () => {
    const { backend } = await start(fakeBackend({ outlineOpen: true }))
    fireEvent.keyDown(screen.getByRole('separator', { name: '调整文件侧栏宽度' }), { key: 'ArrowRight' })
    fireEvent.keyDown(screen.getByRole('separator', { name: '调整检查器宽度' }), { key: 'ArrowLeft' })
    await waitFor(() => expect(backend.requests('prefs/update')).toContainEqual({
      preferences: { sidebarWidth: 256, inspectorWidth: 256 },
    }))
  })

  it('restores from the trash with one click', async () => {
    const { backend } = await start()
    fireEvent.click(screen.getByRole('button', { name: '回收站' }))
    fireEvent.click(await screen.findByRole('button', { name: '恢复 Removed.md' }))
    expect(await screen.findByText('已恢复')).toBeVisible()
    expect(screen.queryByRole('button', { name: '恢复 Removed.md' })).not.toBeInTheDocument()
    expect(backend.requests('trash/restore')).toEqual([{ id: 'trash-1' }])
  })

  it('offers alternate restore locations on a name conflict', async () => {
    const backend = fakeBackend()
    const original = backend.fetcher.getMockImplementation()!
    backend.fetcher.mockImplementation(async (url, init) => {
      if (String(url).endsWith('/trash/restore') && !JSON.parse(String(init?.body)).targetFolder) {
        return Response.json({ error: '目标已存在', code: 'CONFLICT', details: {} }, { status: 409 })
      }
      return original(url, init)
    })
    await start(backend)
    fireEvent.click(screen.getByRole('button', { name: '回收站' }))
    fireEvent.click(await screen.findByRole('button', { name: '恢复 Removed.md' }))
    const dialog = await screen.findByRole('dialog', { name: '选择恢复位置' })
    fireEvent.change(within(dialog).getByLabelText('目标文件夹'), { target: { value: 'archive' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '恢复' }))
    await waitFor(() => expect(dialog).not.toBeInTheDocument())
    expect(backend.requests('trash/restore').at(-1)).toEqual({ id: 'trash-1', targetRootId: 'default', targetFolder: 'archive' })
  })

  it('issues filtered live search and runs a command from the same palette', async () => {
    const backend = fakeBackend()
    backend.on('search', body => ({
      query: body.query, results: [{ ...file(beta), rootName: 'Notes', filenameMatch: true, matchCount: 1, matches: [] }],
      totalDocs: 1, totalMatches: 1, truncated: false,
    }))
    await start(backend)
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    const input = screen.getByRole('combobox', { name: '搜索文档或命令' })
    fireEvent.change(input, { target: { value: 'Beta root:Notes kind:markdown tag:research' } })
    await screen.findByRole('option', { name: /Beta.md/ })
    expect(backend.requests('search').at(-1)).toEqual({ query: 'Beta', rootId: 'default', kind: 'markdown', tag: 'research' })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Beta' })).toBeVisible())
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    const command = screen.getByRole('combobox', { name: '搜索文档或命令' })
    fireEvent.change(command, { target: { value: '> settings' } })
    fireEvent.keyDown(command, { key: 'Enter' })
    expect(screen.getByRole('dialog', { name: '偏好设置' })).toBeVisible()
    expect(parseSearch('some docs root:"Local notes" ext:.md')).toEqual({ query: 'some docs', rootId: 'Local notes', ext: '.md' })
  })

  it('picks a native folder and mounts with the chosen display name and write policy', async () => {
    const backend = fakeBackend()
    backend.on('dialog/pick-folder', () => ({ path: '/tmp/new-notes' }))
    backend.on('roots/add', () => ({ roots: [rootNode()], tree: [rootNode()], root: rootNode() }))
    await start(backend)
    const rail = screen.getByRole('navigation', { name: '工作台导航' })
    fireEvent.click(within(rail).getByRole('button', { name: '挂载目录' }))
    const dialog = screen.getByRole('dialog', { name: '挂载目录' })
    expect(within(dialog).getByText(/直接读写本地文件夹中的原文件，不会复制文件。.*磁盘中的原文件会保留/)).toBeVisible()
    const readOnly = within(dialog).getByRole('checkbox', { name: '以只读方式挂载' })
    expect(readOnly).toHaveAccessibleDescription('只读挂载可浏览和搜索，不会修改磁盘文件。')
    fireEvent.click(within(dialog).getByRole('button', { name: '选择文件夹' }))
    const path = within(dialog).getByLabelText('目录路径')
    await waitFor(() => expect(path).toHaveValue('/tmp/new-notes'))
    fireEvent.change(within(dialog).getByLabelText(/显示名称/), { target: { value: 'My archive' } })
    fireEvent.click(within(dialog).getByLabelText('以只读方式挂载'))
    fireEvent.click(within(dialog).getByRole('button', { name: '挂载目录' }))
    await waitFor(() => expect(dialog).not.toBeInTheDocument())
    expect(backend.requests('roots/add')).toEqual([{ path: '/tmp/new-notes', name: 'My archive', readOnly: true }])
  })

  it('explains that removing a mount preserves the original files', async () => {
    const { store } = await start()
    act(() => store.getState().setModal({ type: 'unmount', target: { rootId: 'archive', folderPath: '', name: 'My archive', root: true } }))
    const dialog = within(screen.getByRole('dialog', { name: '移除挂载' }))
    expect(dialog.getByText('仅从工作台移除「My archive」的挂载入口，磁盘中的原文件不会被删除。')).toBeVisible()
  })

  it('exports a Blob from the action bar and exposes print', async () => {
    const { store } = await start()
    const create = vi.fn(() => 'blob:folio')
    const revoke = vi.fn()
    const createDescriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
    const revokeDescriptor = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: create })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revoke })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const print = vi.spyOn(window, 'print').mockImplementation(() => {
      expect(screen.queryByRole('menu', { name: '更多操作' })).not.toBeInTheDocument()
    })
    vi.useFakeTimers()
    try {
      const more = screen.getByRole('button', { name: '更多' })
      fireEvent.click(more)
      fireEvent.click(screen.getByRole('menuitem', { name: '导出 HTML' }))
      expect(screen.queryByRole('menu', { name: '更多操作' })).not.toBeInTheDocument()
      expect(more).toHaveFocus()
      await vi.waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({ type: 'text/html;charset=utf-8' })))
      expect(click).toHaveBeenCalledOnce()
      fireEvent.click(more)
      fireEvent.click(screen.getByRole('menuitem', { name: '打印或保存 PDF' }))
      await vi.waitFor(() => expect(print).toHaveBeenCalledOnce())
      expect(print.mock.results[0].type).toBe('return')
      expect(more).toHaveFocus()
      act(() => store.getState().closeTab(alpha))
      expect(screen.getByRole('button', { name: /查找文档/ })).toBeVisible()
      vi.advanceTimersByTime(1000)
      expect(revoke).toHaveBeenCalledWith('blob:folio')
    } finally {
      vi.useRealTimers()
      click.mockRestore()
      print.mockRestore()
      if (createDescriptor) Object.defineProperty(URL, 'createObjectURL', createDescriptor)
      else Reflect.deleteProperty(URL, 'createObjectURL')
      if (revokeDescriptor) Object.defineProperty(URL, 'revokeObjectURL', revokeDescriptor)
      else Reflect.deleteProperty(URL, 'revokeObjectURL')
    }
  })
})

describe('appearance and compact workspace', () => {
  it('switches and persists each appearance through the rail and command palette', async () => {
    const { backend, store } = await start()
    const trigger = screen.getByRole('button', { name: '外观主题' })
    expect(document.documentElement.dataset.theme).toBe('native')
    for (const [name, theme] of [['宣纸书卷', 'paper'], ['建筑手稿', 'pro'], ['墨韵夜读', 'graphite'], ['晴岚画廊', 'native'], ['跟随系统', 'auto']] as const) {
      fireEvent.click(trigger)
      fireEvent.click(screen.getByRole('menuitemradio', { name: new RegExp(name) }))
      expect(screen.queryByRole('menu', { name: '外观主题' })).not.toBeInTheDocument()
      expect(trigger).toHaveFocus()
      expect(store.getState().prefs.theme).toBe(theme)
      expect(localStorage.getItem('folio.theme')).toBe(theme)
      expect(document.documentElement.dataset.theme).toBe(theme === 'auto' ? 'native' : theme)
      await waitFor(() => expect(backend.requests('prefs/update').some((request: any) => request.preferences?.theme === theme)).toBe(true))
    }
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    fireEvent.change(screen.getByRole('combobox', { name: '搜索文档或命令' }), { target: { value: '> 墨韵夜读' } })
    fireEvent.click(screen.getByRole('option', { name: /墨韵夜读/ }))
    expect(store.getState().prefs.theme).toBe('graphite')
  })

  it('updates the applied theme on system changes and offers the same themes in preferences', async () => {
    const scheme = Object.assign(new EventTarget(), { matches: false })
    const original = Object.getOwnPropertyDescriptor(window, 'matchMedia')
    Object.defineProperty(window, 'matchMedia', { configurable: true, value: (query: string) =>
      query === '(prefers-color-scheme: dark)' ? scheme : { matches: false } })
    try {
      const { store } = await start(fakeBackend({ theme: 'auto' }))
      expect(document.documentElement.dataset.theme).toBe('native')
      act(() => {
        scheme.matches = true
        scheme.dispatchEvent(new Event('change'))
      })
      expect(document.documentElement.dataset.theme).toBe('graphite')
      expect(store.getState().prefs.theme).toBe('auto')
      expect(localStorage.getItem('folio.theme')).toBe('auto')
      act(() => {
        scheme.matches = false
        scheme.dispatchEvent(new Event('change'))
      })
      expect(document.documentElement.dataset.theme).toBe('native')

      fireEvent.click(screen.getByRole('button', { name: '偏好设置' }))
      const select = screen.getByRole('combobox', { name: '主题' })
      expect(within(select).getAllByRole('option').map(option => option.textContent))
        .toEqual(['晴岚画廊', '宣纸书卷', '建筑手稿', '墨韵夜读', '跟随系统'])
      fireEvent.change(select, { target: { value: 'paper' } })
      act(() => {
        scheme.matches = true
        scheme.dispatchEvent(new Event('change'))
      })
      expect(document.documentElement.dataset.theme).toBe('paper')
      expect(store.getState().prefs.theme).toBe('paper')
    } finally {
      if (original) Object.defineProperty(window, 'matchMedia', original)
      else Reflect.deleteProperty(window, 'matchMedia')
    }
  })

  it('focuses the selected theme and toggles the menu from the trigger and its SVG', async () => {
    await start(fakeBackend({ theme: 'paper' }))
    const trigger = screen.getByRole('button', { name: '外观主题' })
    const icon = trigger.querySelector('svg')!
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    for (const target of [trigger, icon]) {
      fireEvent.click(trigger)
      const menu = screen.getByRole('menu', { name: '外观主题' })
      expect(trigger).toHaveAttribute('aria-expanded', 'true')
      const options = within(menu).getAllByRole('menuitemradio')
      expect(options).toHaveLength(5)
      expect(options.slice(0, 4).map(option => option.querySelector('.theme-preview-canvas')?.textContent)).toEqual(['Aa', 'Aa', 'Aa', 'Aa'])
      expect(options[4]).toHaveAccessibleName('跟随系统')
      const selected = within(menu).getByRole('menuitemradio', { name: /宣纸书卷 人文典籍/, checked: true })
      expect(selected).toHaveFocus()
      fireEvent.keyDown(selected, { key: 'ArrowDown' })
      expect(within(menu).getByRole('menuitemradio', { name: /建筑手稿 瑞士精密/ })).toHaveFocus()
      fireEvent.keyDown(document.activeElement!, { key: 'End' })
      expect(options[4]).toHaveFocus()

      fireEvent.pointerDown(target)
      act(() => trigger.focus())
      expect(menu).toBeInTheDocument()
      fireEvent.click(target)
      expect(menu).not.toBeInTheDocument()
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
    }
  })

  it('dismisses the appearance menu on outside pointerdown, focus departure, window blur, and zen mode', async () => {
    const { store } = await start()
    const trigger = screen.getByRole('button', { name: '外观主题' })
    const stopPointerDown = vi.fn()
    render(<div onPointerDown={event => { event.stopPropagation(); stopPointerDown() }}><button>外部按钮</button></div>)
    const outside = screen.getByRole('button', { name: '外部按钮' })

    for (const dismiss of [
      () => fireEvent.pointerDown(document.body),
      () => fireEvent.pointerDown(outside),
      () => act(() => outside.focus()),
      () => fireEvent.blur(window),
      () => act(() => store.getState().setZenMode(true)),
    ]) {
      fireEvent.click(trigger)
      const menu = screen.getByRole('menu', { name: '外观主题' })
      dismiss()
      expect(menu).not.toBeInTheDocument()
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
    }

    expect(stopPointerDown).toHaveBeenCalledOnce()
    act(() => store.getState().setZenMode(false))
    expect(screen.queryByRole('menu', { name: '外观主题' })).not.toBeInTheDocument()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
  })

  it('navigates the five themes and restores trigger focus on Escape and Tab', async () => {
    await start(fakeBackend({ theme: 'paper' }))
    const trigger = screen.getByRole('button', { name: '外观主题' })
    fireEvent.click(trigger)
    const menu = screen.getByRole('menu', { name: '外观主题' })
    const items = within(menu).getAllByRole('menuitemradio')
    expect(items[1]).toHaveFocus()

    for (const [key, index] of [['ArrowDown', 2], ['ArrowUp', 1], ['End', 4], ['ArrowDown', 0], ['ArrowUp', 4], ['Home', 0]] as const) {
      fireEvent.keyDown(document.activeElement!, { key })
      expect(items[index]).toHaveFocus()
    }

    expect(fireEvent.keyDown(items[0], { key: 'Escape' })).toBe(false)
    expect(menu).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(trigger)
    const reopened = screen.getByRole('menu', { name: '外观主题' })
    expect(fireEvent.keyDown(document.activeElement!, { key: 'Tab' })).toBe(false)
    expect(reopened).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
  })

  it('positions the appearance menu to the right with bottom alignment and clamps it on resize', async () => {
    await start()
    const trigger = screen.getByRole('button', { name: '外观主题' })
    const triggerRect = vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(12, 300, 32, 32))
    fireEvent.click(trigger)
    const menu = screen.getByRole('menu', { name: '外观主题' })
    Object.defineProperties(menu, {
      offsetWidth: { value: 210 },
      offsetHeight: { value: 180 },
    })
    fireEvent.resize(window)
    expect(menu).toHaveStyle({ left: '50px', top: '152px' })

    const { innerWidth, innerHeight } = window
    try {
      Object.assign(window, { innerWidth: 245, innerHeight: 210 })
      fireEvent.resize(window)
      expect(menu).toHaveStyle({ left: '29px', top: '24px' })

      triggerRect.mockReturnValue(new DOMRect(12, 8, 32, 32))
      fireEvent.resize(window)
      expect(menu).toHaveStyle({ left: '29px', top: '6px' })
      Object.assign(window, { innerWidth: 4, innerHeight: 4 })
      fireEvent.resize(window)
      expect(menu).toHaveStyle({ left: '6px', top: '6px' })
    } finally {
      Object.assign(window, { innerWidth, innerHeight })
      triggerRect.mockRestore()
    }
  })

  it('switches writing and source modes without replacing the editor, and keeps the status compact', async () => {
    const { store } = await start()
    expect(store.getState().prefs.outlineOpen).toBe(false)
    expect(document.querySelectorAll('.tab-bar')).toHaveLength(1)
    expect(document.querySelector('.breadcrumb-bar')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    const textbox = await screen.findByLabelText('文档编辑器')
    const view = EditorView.findFromDOM(textbox)!
    expect(textbox.closest('.canvas-editor')).toHaveClass('editor-writing')
    fireEvent.click(screen.getByRole('button', { name: '源码' }))
    expect(textbox.closest('.canvas-editor')).toHaveClass('editor-source')
    expect(EditorView.findFromDOM(textbox)).toBe(view)
    fireEvent.click(screen.getByRole('button', { name: '沉浸写作' }))
    expect(textbox.closest('.canvas-editor')).toHaveClass('editor-writing')
    act(() => store.getState().setConnection('online'))
    const status = screen.getByRole('contentinfo', { name: '工作台状态' })
    expect(within(status).getByText('已同步')).toBeVisible()
    expect(within(status).getByText(/字词/)).toBeVisible()
    expect(within(status).queryByLabelText('正文字号')).toBeNull()
  })
})
