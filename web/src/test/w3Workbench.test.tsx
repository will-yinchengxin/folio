import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../App'
import { TabPopup } from '../components/TabPopup'
import { createDraftStore } from '../store/drafts'
import { createWorkbenchStore, WorkbenchContext } from '../store/workbenchStore'
import { localDate, templateContent, templates } from '../utils/templates'
import { alpha, beta, docResponse, fakeBackend, file, rootNode } from './fixtures'

const charlie = 'default:Charlie.md'
const delta = 'default:Delta.md'
const echo = 'default:Echo.md'

async function start(backend = fakeBackend(), drafts = createDraftStore()) {
  const store = createWorkbenchStore(backend.client, drafts)
  const rendered = render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
  await act(() => store.getState().bootstrap())
  return { backend, drafts, store, ...rendered }
}

const button = (name: string) => screen.getByRole('button', { name })
const click = (name: string) => fireEvent.click(button(name))

describe('toolbar more menu', () => {
  const more = () => button('更多')
  const menu = () => screen.getByRole('menu', { name: '更多操作' })
  const item = (name: string) => within(menu()).getByRole('menuitem', { name })
  const expectClosed = () => {
    expect(screen.queryByRole('menu', { name: '更多操作' })).not.toBeInTheDocument()
    expect(more()).toHaveAttribute('aria-expanded', 'false')
  }

  it('opens the eight actions in order and toggles closed from either the button or its icon', async () => {
    await start()
    expect(more()).toHaveAttribute('aria-haspopup', 'menu')
    expect(more()).toHaveAttribute('data-tooltip', '更多操作')
    expect(more()).toHaveAttribute('aria-expanded', 'false')
    for (const target of [more(), more().querySelector('svg')!]) {
      fireEvent.pointerDown(target)
      fireEvent.click(target)
      expect(more()).toHaveAttribute('aria-expanded', 'true')
      expect(menu().parentElement).toBe(document.body)
      expect(within(menu()).getAllByRole('menuitem').map(item => item.textContent)).toEqual([
        '历史快照', '复制为富文本', '导出标准 Markdown (.zip)', '导出 HTML', '打印或保存 PDF', '复制全文', '保存', '在文件管理器中显示',
      ])
      expect(item('历史快照')).toHaveFocus()
      fireEvent.pointerDown(target)
      expect(menu()).toBeVisible()
      act(() => more().focus())
      expect(menu()).toBeVisible()
      fireEvent.click(target)
      expectClosed()
    }
  })

  it.each(['click', 'focus', 'window blur', 'stopped capture', 'stopped bubble'])('dismisses on outside %s', async reason => {
    await start()
    const stop = vi.fn((event: Event) => event.stopPropagation())
    const capture = reason === 'stopped capture'
    const outside = render(<div><button type="button">外部按钮</button></div>)
    const container = outside.container.firstElementChild!
    if (reason.startsWith('stopped')) container.addEventListener('pointerdown', stop, capture)
    try {
      click('更多')
      const target = button('外部按钮')
      if (reason === 'focus') {
        act(() => target.focus())
        expect(target).toHaveFocus()
      } else if (reason === 'window blur') {
        fireEvent.blur(window)
      } else {
        fireEvent.pointerDown(target)
        if (reason.startsWith('stopped')) expect(stop).toHaveBeenCalledOnce()
      }
      expectClosed()
    } finally {
      container.removeEventListener('pointerdown', stop, capture)
    }
  })

  it.each(['Escape', 'Tab'])('prevents %s and restores trigger focus', async key => {
    await start()
    click('更多')
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    fireEvent(item('历史快照'), event)
    expect(event.defaultPrevented).toBe(true)
    expectClosed()
    expect(more()).toHaveFocus()
  })

  it('skips disabled Save in both directions and wraps keyboard navigation', async () => {
    await start()
    click('更多')
    expect(item('保存')).toBeDisabled()
    fireEvent.keyDown(item('历史快照'), { key: 'ArrowUp' })
    expect(item('在文件管理器中显示')).toHaveFocus()
    fireEvent.keyDown(item('在文件管理器中显示'), { key: 'ArrowUp' })
    expect(item('复制全文')).toHaveFocus()
    fireEvent.keyDown(item('复制全文'), { key: 'ArrowDown' })
    expect(item('在文件管理器中显示')).toHaveFocus()
    fireEvent.keyDown(item('在文件管理器中显示'), { key: 'ArrowDown' })
    expect(item('历史快照')).toHaveFocus()
    fireEvent.keyDown(item('历史快照'), { key: 'End' })
    expect(item('在文件管理器中显示')).toHaveFocus()
    fireEvent.keyDown(item('在文件管理器中显示'), { key: 'Home' })
    expect(item('历史快照')).toHaveFocus()
  })

  it.each([false, true])('focuses a valid popup target when the first action is disabled (all disabled: %s)', allDisabled => {
    render(<button type="button">弹层触发器</button>)
    const anchor = { trigger: button('弹层触发器') }
    render(<TabPopup anchor={anchor} label="弹层" close={() => {}}>
      <button type="button" role="menuitem" disabled>禁用操作</button>
      <button type="button" role="menuitem" disabled={allDisabled}>另一操作</button>
    </TabPopup>)
    const expected = allDisabled ? screen.getByRole('menu', { name: '弹层' }) : screen.getByRole('menuitem', { name: '另一操作' })
    expect(expected).toHaveFocus()
  })

  it('copies, reveals and saves the active document, dismissing on each action', async () => {
    const backend = fakeBackend()
    let finishSave: () => void
    backend.on('doc/save', ({ docId, text }) => new Promise(resolve => {
      finishSave = () => resolve(docResponse(docId, text, 'saved'))
    }))
    backend.on('system/reveal', () => ({ ok: true }))
    const { store } = await start(backend)
    const text = '# Updated content'
    act(() => store.getState().edit(alpha, text))
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const select = (name: string) => {
      click('更多')
      fireEvent.click(item(name))
      expectClosed()
      expect(more()).toHaveFocus()
    }
    try {
      select('复制全文')
      expect(writeText).toHaveBeenCalledExactlyOnceWith(text)
      await screen.findByText('已复制')
      select('在文件管理器中显示')
      expect(backend.requests('system/reveal')).toEqual([{ docId: alpha }])
      select('保存')
      expect(backend.requests('doc/save')).toEqual([{ docId: alpha, text, version: 'v1' }])
      click('更多')
      expect(item('保存')).toBeDisabled()
      await act(async () => finishSave())
      await waitFor(() => expect(store.getState().tabs[0]).toMatchObject({ dirty: false, saving: false, baseVersion: 'saved' }))
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard')
    }
  })

  it('disables Save on a read-only document even when it has changes', async () => {
    const backend = fakeBackend()
    backend.docs.get(alpha)!.doc.readOnly = true
    const { store } = await start(backend)
    act(() => store.setState(state => ({ tabs: state.tabs.map(tab => ({ ...tab, dirty: true })) })))
    click('更多')
    expect(item('保存')).toBeDisabled()
    fireEvent.click(item('保存'))
    expect(menu()).toBeVisible()
    expect(backend.requests('doc/save')).toEqual([])
  })

  it('clears the menu when switching, closing or unloading the active document', async () => {
    const { store } = await start()
    await act(() => store.getState().openDoc(beta))
    click('更多')
    expect(menu()).toBeVisible()
    await act(() => store.getState().openDoc(alpha))
    expectClosed()
    click('更多')
    expect(menu()).toBeVisible()
    act(() => store.getState().closeTab(alpha))
    expectClosed()
    expect(store.getState().activeDocId).toBe(beta)

    click('更多')
    expect(menu()).toBeVisible()
    const { tabs } = store.getState()
    act(() => store.setState({ tabs: tabs.map(tab => ({ ...tab, document: null })) }))
    expect(screen.queryByRole('button', { name: '更多' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menu', { name: '更多操作' })).not.toBeInTheDocument()
    act(() => store.setState({ tabs }))
    expectClosed()
    click('更多')
    expect(menu()).toBeVisible()
    act(() => store.getState().closeTab(beta))
    expect(screen.queryByRole('button', { name: '更多' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menu', { name: '更多操作' })).not.toBeInTheDocument()
  })

  it.each(['所有已打开标签', '标签页操作 Alpha.md'])('switches to and from %s with one popup open', async name => {
    await start()
    const label = name === '所有已打开标签' ? name : '标签页操作'
    const press = (target: HTMLElement) => {
      fireEvent.pointerDown(target)
      act(() => target.focus())
      fireEvent.click(target)
    }
    press(more())
    expect(menu()).toBeVisible()
    press(button(name))
    expectClosed()
    expect(screen.getByRole('menu', { name: label })).toBeVisible()
    expect(button(name)).toHaveAttribute('aria-expanded', 'true')
    press(more())
    expect(screen.getAllByRole('menu')).toEqual([menu()])
    expect(button(name)).toHaveAttribute('aria-expanded', 'false')
  })

  it('aligns the popup with the trigger and clamps to both viewport edges', async () => {
    await start()
    const rect = vi.spyOn(more(), 'getBoundingClientRect').mockReturnValue(new DOMRect(650, 12, 24, 24))
    const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(236)
    try {
      click('更多')
      expect(parseFloat(menu().style.left) + menu().offsetWidth).toBe(674)
      expect(menu().style.top).toBe('40px')
      rect.mockReturnValue(new DOMRect(window.innerWidth - 24, 12, 24, 24))
      fireEvent.resize(window)
      expect(parseFloat(menu().style.left) + menu().offsetWidth).toBe(window.innerWidth - 6)
      rect.mockReturnValue(new DOMRect(0, 12, 24, 24))
      fireEvent.resize(window)
      expect(menu().style.left).toBe('6px')
    } finally {
      rect.mockRestore()
      width.mockRestore()
    }
  })

  it.each(['dismissal', 'unmount'])('removes pointerdown, resize and blur listeners on %s', async exit => {
    const { unmount } = await start()
    const documentAdd = vi.spyOn(document, 'addEventListener')
    const documentRemove = vi.spyOn(document, 'removeEventListener')
    const windowAdd = vi.spyOn(window, 'addEventListener')
    const windowRemove = vi.spyOn(window, 'removeEventListener')
    try {
      click('更多')
      const pointer = documentAdd.mock.calls.find(([type, , capture]) => type === 'pointerdown' && capture === true)
      const resize = windowAdd.mock.calls.find(([type]) => type === 'resize')
      const blur = windowAdd.mock.calls.find(([type]) => type === 'blur')
      expect(pointer).toBeDefined()
      expect(resize).toBeDefined()
      expect(blur).toBeDefined()
      if (exit === 'unmount') unmount()
      else click('更多')
      expect(documentRemove).toHaveBeenCalledWith(...pointer!)
      expect(windowRemove).toHaveBeenCalledWith(...resize!)
      expect(windowRemove).toHaveBeenCalledWith(...blur!)
    } finally {
      documentAdd.mockRestore()
      documentRemove.mockRestore()
      windowAdd.mockRestore()
      windowRemove.mockRestore()
    }
  })
})

function tabAction(name: RegExp, action: string, keyboard = false) {
  const tab = screen.getByRole('tab', { name })
  if (keyboard) fireEvent.keyDown(tab, { key: 'F10', shiftKey: true })
  else fireEvent.contextMenu(tab, { clientX: 40, clientY: 40 })
  fireEvent.click(within(screen.getByRole('menu', { name: '标签页操作' })).getByRole('menuitem', { name: action }))
}

it('pins and switches tabs, and protects pinned and dirty tabs in every batch scope', async () => {
  const { store, backend } = await start()
  for (const id of [charlie, delta, echo]) backend.docs.set(id, docResponse(id, id))
  await act(async () => {
    for (const id of [beta, charlie, delta, echo]) await store.getState().openDoc(id)
    store.getState().edit(delta, '未写入磁盘的更改')
  })
  const ids = () => store.getState().tabs.map(tab => tab.id)
  tabAction(/Charlie/, '固定标签', true)
  expect(ids()).toEqual([charlie, alpha, beta, delta, echo])
  expect(within(screen.getByRole('tab', { name: /Charlie/ })).getByLabelText('已固定')).toBeInTheDocument()

  click('所有已打开标签')
  const menu = within(screen.getByRole('menu', { name: '所有已打开标签' }))
  expect(menu.getByRole('menuitem', { name: /Echo/ })).toHaveFocus()
  expect(menu.getByLabelText('未保存')).toBeInTheDocument()
  fireEvent.click(menu.getByRole('menuitem', { name: /Beta/ }))
  expect(store.getState().activeDocId).toBe(beta)
  tabAction(/Beta/, '关闭右侧标签')
  expect(ids()).toEqual([charlie, alpha, beta, delta])
  expect(screen.getByText('已保留有草稿或正在编辑、保存的标签')).toBeVisible()

  tabAction(/Beta/, '关闭其他标签')
  expect(ids()).toEqual([charlie, beta, delta])
  tabAction(/Beta/, '关闭全部已保存标签')
  expect(ids()).toEqual([charlie, delta])
  expect(store.getState().tabs.find(tab => tab.id === delta)?.text).toBe('未写入磁盘的更改')
  await waitFor(() => expect(backend.requests('prefs/update')).toContainEqual(expect.objectContaining({
    preferences: expect.objectContaining({ pinnedTabs: [charlie] }),
  })))
  tabAction(/Charlie/, '取消固定')
  tabAction(/Delta/, '关闭当前标签')
  const confirm = within(screen.getByRole('dialog', { name: '关闭标签页' }))
  fireEvent.click(confirm.getByRole('button', { name: '取消' }))
  expect(ids()).toEqual([charlie, delta])
  tabAction(/Delta/, '关闭当前标签')
  fireEvent.click(within(screen.getByRole('dialog', { name: '关闭标签页' })).getByRole('button', { name: '关闭标签页' }))
  expect(ids()).toEqual([charlie])
  expect(store.getState().listDrafts().find(draft => draft.docId === delta)?.text).toBe('未写入磁盘的更改')
})

it('keeps dormant drafts during batch close and restores persisted pin ordering', async () => {
  const drafts = createDraftStore()
  drafts.set(beta, { text: '尚未加载的草稿', baseVersion: 'v1' })
  const { store } = await start(fakeBackend({ openTabs: [beta, alpha], lastDocId: alpha, pinnedTabs: [alpha] }), drafts)
  expect(store.getState().tabs.map(tab => tab.id)).toEqual([alpha, beta])
  expect(store.getState().tabs[1].document).toBeNull()
  act(() => store.getState().closeTabs(alpha, 'saved'))
  expect(store.getState().tabs.map(tab => tab.id)).toEqual([alpha, beta])
})

it('copies a tab path and wiki link, and focuses its file tree row without changing documents', async () => {
  const { store } = await start()
  await act(() => store.getState().openDoc(beta))
  const writeText = vi.fn(async () => {})
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  try {
    fireEvent.click(button('标签页操作 Beta.md'))
    expect(screen.getByRole('menu', { name: '标签页操作' })).toBeVisible()
    fireEvent.keyDown(screen.getByRole('menuitem', { name: '固定标签' }), { key: 'Escape' })
    expect(button('标签页操作 Beta.md')).toHaveFocus()
    tabAction(/Alpha/, '复制相对路径')
    tabAction(/Alpha/, '复制双链')
    expect(writeText.mock.calls).toEqual([['folder/Alpha.md'], ['[[folder/Alpha.md]]']])
    tabAction(/Alpha/, '在文件树中定位')
    const row = document.querySelector('[data-file-key="default:folder/Alpha.md"] button')
    await waitFor(() => expect(row).toHaveFocus())
    expect(store.getState().activeDocId).toBe(beta)
  } finally { Reflect.deleteProperty(navigator, 'clipboard') }
})

it('shows all templates, writes title and local date in content, and preserves blank and code creation', async () => {
  const { store, backend } = await start()
  const target = { rootId: 'default', folderPath: '', name: 'Notes' }
  backend.on('doc/create', ({ name, content }) => {
    const id = 'default:' + name
    const result = docResponse(id, content ?? '')
    backend.docs.set(id, result)
    return { doc: result.doc, tree: [rootNode()] }
  })
  async function create(name: string, choice?: string) {
    act(() => store.getState().setModal({ type: 'create', target }))
    const dialog = within(screen.getByRole('dialog', { name: '新建文档' }))
    fireEvent.change(dialog.getByLabelText('名称'), { target: { value: name } })
    if (name.endsWith('.json')) expect(dialog.queryByRole('radio')).toBeNull()
    else {
      expect(dialog.getAllByRole('radio')).toHaveLength(6)
      expect(dialog.getByRole('radio', { name: '空白文档' })).toBeChecked()
    }
    if (choice) fireEvent.click(dialog.getByRole('radio', { name: choice }))
    fireEvent.click(dialog.getByRole('button', { name: '新建文档' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '新建文档' })).toBeNull())
  }
  await create('周会', '会议纪要')
  await create('新文档')
  await create('配置.json')
  expect(backend.requests('doc/create')).toEqual([
    { rootId: 'default', folderPath: '', name: '周会.md', content: expect.stringContaining('# 周会\n\n日期：' + localDate()) },
    { rootId: 'default', folderPath: '', name: '新文档.md' },
    { rootId: 'default', folderPath: '', name: '配置.json' },
  ])
  for (const template of templates.slice(1)) {
    expect(templateContent(template.id, 'RFC.v2.md', new Date(2031, 0, 2))).toContain('# RFC.v2\n\n日期：2031-01-02')
  }
})

it('highlights literal terms, shows counts and sections, and jumps to an expanded search match', async () => {
  const backend = fakeBackend()
  backend.on('search', ({ query }) => ({
    query, totalDocs: 1, totalMatches: 3, truncated: false,
    results: [{ ...file(alpha), rootName: 'Notes', filenameMatch: false, matchCount: 3, matches: [
      { lineNumber: 3, line: '[a](b) <img src=x> [a](b) TEST', sectionTitle: '第一节' },
      { lineNumber: 8, line: 'second [a](b) test', sectionTitle: '第二节' },
    ] }],
  }))
  const { store } = await start(backend)
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  const search = screen.getByRole('combobox', { name: '搜索文档或命令' })
  fireEvent.change(search, { target: { value: '[a](b) test' } })
  const hit = await screen.findByRole('option', { name: /第一节/ })
  expect(hit).toHaveTextContent('3 处匹配')
  expect([...hit.querySelectorAll('mark')].map(mark => mark.textContent)).toEqual(['[a](b)', '[a](b)', 'TEST'])
  expect(hit).toHaveTextContent('<img src=x>')
  expect(hit.querySelector('img')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /展开其他命中/ }))
  expect(screen.getByRole('option', { name: /第二节/ })).toHaveTextContent('L8')
  fireEvent.keyDown(search, { key: 'ArrowDown' })
  fireEvent.keyDown(search, { key: 'Enter' })
  expect(store.getState().jump).toMatchObject({ docId: alpha, line: 8 })
})

it('folds individual branches and all outline branches, and opens shortcut help by three entry points', async () => {
  const backend = fakeBackend({ outlineOpen: true })
  backend.docs.set(alpha, docResponse(alpha, '# Parent\n## Child\n### Grandchild\n# Other\n## Sibling'))
  await start(backend)
  click('折叠 Parent')
  expect(screen.queryByRole('button', { name: 'Child' })).toBeNull()
  expect(button('Sibling')).toBeVisible()
  click('全部折叠')
  expect(screen.queryByRole('button', { name: 'Sibling' })).toBeNull()
  click('全部展开')
  expect(button('Grandchild')).toBeVisible()

  fireEvent.keyDown(window, { key: '/', ctrlKey: true })
  const help = () => screen.getByRole('dialog', { name: '快捷键速查' })
  expect(help()).toHaveTextContent('编辑与格式')
  expect(within(help()).getByRole('button', { name: '完成' })).toHaveFocus()
  fireEvent.keyDown(window, { key: 'Escape' })
  click('快捷键速查')
  fireEvent.click(within(help()).getByRole('button', { name: '完成' }))
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  const search = screen.getByRole('combobox', { name: '搜索文档或命令' })
  fireEvent.change(search, { target: { value: '> shortcuts' } })
  fireEvent.keyDown(search, { key: 'Enter' })
  expect(help()).toBeVisible()
})

it.each(['menu', 'palette'])('copies and downloads unsaved text through the %s', async entry => {
  const { store, backend } = await start()
  const draft = '# 草稿'
  act(() => store.getState().edit(alpha, draft))
  function choose(label: string, term: string) {
    if (entry === 'menu') {
      click('更多')
      fireEvent.click(screen.getByRole('menuitem', { name: label }))
    } else {
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
      const input = screen.getByRole('combobox', { name: '搜索文档或命令' })
      fireEvent.change(input, { target: { value: '> ' + term } })
      fireEvent.click(screen.getByRole('option', { name: label }))
    }
  }
  const write = vi.fn(async (_items: { data: Record<string, Blob> }[]) => {})
  class Item { constructor(readonly data: Record<string, Blob>) {} }
  Object.defineProperty(globalThis, 'ClipboardItem', { configurable: true, value: Item })
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } })
  const create = vi.fn(() => 'blob:test')
  const originalURL = globalThis.URL
  globalThis.URL = class extends originalURL {
    static override createObjectURL = create
    static override revokeObjectURL = vi.fn()
  }
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  try {
    choose('复制为富文本', 'feishu')
    await screen.findByText('已复制为富文本')
    expect(write.mock.calls[0][0][0].data['text/plain'].size).toBe(new Blob([draft]).size)
    const warnings = entry === 'menu' ? 0 : 1
    backend.fetcher.mockResolvedValueOnce(new Response('zip', { headers: {
      'Content-Disposition': "attachment; filename=\"fallback.zip\"; filename*=UTF-8''%E8%8D%89%E7%A8%BF.zip",
      'X-Folio-Export-Assets': '2', 'X-Folio-Export-Warnings': String(warnings),
    } }))
    choose('导出标准 Markdown (.zip)', 'portable assets')
    await screen.findByText(warnings ? /已导出标准 Markdown.*1 张图片未能打包/ : '已导出标准 Markdown（含 2 张图片）')
    expect(backend.requests('doc/export-markdown')).toEqual([{ docId: alpha, text: draft }])
    expect(backend.fetcher).toHaveBeenCalledWith('/api/v1/doc/export-markdown', expect.objectContaining({
      method: 'POST', headers: { 'X-Workspace-Token': 'test', 'Content-Type': 'application/json' },
    }))
    expect(download).toHaveBeenCalledOnce()
    expect(download.mock.contexts[0]).toMatchObject({ download: '草稿.zip', href: 'blob:test', isConnected: false })
    expect(backend.requests('doc/save')).toEqual([])
  } finally {
    download.mockRestore()
    Reflect.deleteProperty(navigator, 'clipboard')
    Reflect.deleteProperty(globalThis, 'ClipboardItem')
    globalThis.URL = originalURL
  }
})

it.each(['code', 'structured-txt'] as const)('offers rich text for %s and limits portable ZIP to notes', async kind => {
  const backend = fakeBackend()
  const response = docResponse(alpha)
  response.doc.kind = kind
  response.doc.readOnly = true
  backend.docs.set(alpha, response)
  await start(backend)
  click('更多')
  expect(screen.getByRole('menuitem', { name: '复制为富文本' })).toBeEnabled()
  const zip = '导出标准 Markdown (.zip)'
  expect(!!screen.queryByRole('menuitem', { name: zip })).toBe(kind === 'structured-txt')
  click('更多')
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
  const input = screen.getByRole('combobox', { name: '搜索文档或命令' })
  fireEvent.change(input, { target: { value: '> copy rich text html wechat feishu' } })
  expect(screen.getByRole('option', { name: '复制为富文本' })).toBeVisible()
  fireEvent.change(input, { target: { value: '> export markdown zip portable assets' } })
  expect(!!screen.queryByRole('option', { name: zip })).toBe(kind === 'structured-txt')
})
