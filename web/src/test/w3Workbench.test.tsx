import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { App } from '../App'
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
