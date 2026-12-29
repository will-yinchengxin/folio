import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { App } from '../App'
import { createDraftStore } from '../store/drafts'
import { createWorkbenchStore, WorkbenchContext } from '../store/workbenchStore'
import { alpha, beta, bootstrapResponse, docResponse, fakeBackend, rootNode, trashItem } from './fixtures'

async function start(builtin = true) {
  const backend = fakeBackend({ outlineOpen: true })
  const root = { ...rootNode(), builtin }
  const initial = bootstrapResponse({ outlineOpen: true })
  initial.workspace.roots = initial.tree = [root]
  backend.on('bootstrap', () => initial)
  backend.on('tree', () => ({ roots: [root], tree: [root] }))
  backend.on('roots/update', ({ name, readOnly }) => {
    if (name !== undefined) root.name = name
    if (readOnly !== undefined) root.readOnly = readOnly
    return { root, roots: [root], tree: [root] }
  })
  const drafts = createDraftStore()
  const store = createWorkbenchStore(backend.client, drafts, true)
  render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
  await act(() => store.getState().bootstrap())
  return { backend, store, drafts, root }
}
function menu(name: string) {
  fireEvent.contextMenu(screen.getByRole('treeitem', { name }), { clientX: 30, clientY: 200 })
  return within(document.querySelector<HTMLElement>('.tree-menu')!)
}
function choose(name: string, action: string) {
  const item = menu(name).getByRole('menuitem', { name: action })
  fireEvent.pointerDown(item)
  fireEvent.mouseDown(item)
  expect(item).toBeInTheDocument()
  fireEvent.pointerUp(item)
  fireEvent.mouseUp(item)
  fireEvent.click(item)
  expect(document.querySelector('.tree-menu')).toBeNull()
}
async function submit(label: string, name?: string) {
  const dialog = within(screen.getByRole('dialog'))
  if (name) fireEvent.change(dialog.getByLabelText('名称'), { target: { value: name } })
  fireEvent.click(dialog.getByRole('button', { name: label }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
}

it('keeps folder actions alive through pointerdown and creates at the clicked path', async () => {
  const { backend, root } = await start()
  expect(menu('archive').getAllByRole('menuitem').map(b => b.textContent)).toEqual([
    '新建文档', '新建文件夹', '重命名', '移动到…', '打包导出…', '在 Finder 中显示', '删除文件夹',
  ])
  fireEvent.pointerDown(document.body)
  expect(document.querySelector('.tree-menu')).toBeNull()
  backend.on('doc/folder', () => ({ folderPath: 'archive/示例', tree: [root] }))
  choose('archive', '新建文件夹')
  await submit('新建文件夹', '示例')
  expect(backend.requests('doc/folder')).toEqual([{ rootId: 'default', parentPath: 'archive', name: '示例' }])
  const result = docResponse('default:archive/备注.txt')
  backend.docs.set(result.doc.docId, result)
  backend.on('doc/create', () => ({ tree: [root], doc: result.doc }))
  choose('archive', '新建文档')
  await submit('新建文档', '备注.txt')
  expect(backend.requests('doc/create')).toEqual([{ rootId: 'default', folderPath: 'archive', name: '备注.txt' }])
})

it('remaps an open dirty subtree on rename then moves it to the root with an empty target', async () => {
  const { backend, store, drafts, root } = await start()
  act(() => store.getState().edit(alpha, '本地备注'))
  const folder = root.children[0]
  if (folder.type !== 'folder') throw Error()
  backend.on('folder/rename', () => {
    folder.name = folder.relPath = '资料'
    return { oldFolderPath: 'folder', folderPath: '资料', tree: [root], moved: true, movedDocs: [] }
  })
  choose('folder', '重命名')
  await submit('重命名', '资料')
  expect(backend.requests('folder/rename')).toEqual([{ rootId: 'default', folderPath: 'folder', newName: '资料' }])
  expect(store.getState().activeDocId).toBe('default:资料/Alpha.md')
  expect(drafts.get('default:资料/Alpha.md')?.text).toBe('本地备注')
  expect(drafts.get(alpha)).toBeNull()
  backend.on('folder/move', ({ folderPath, targetFolder }) => {
    const path = targetFolder ? 'archive/资料' : '资料'
    folder.relPath = path
    return { oldFolderPath: folderPath, folderPath: path, tree: [root], moved: true, movedDocs: [] }
  })
  for (const value of ['archive', '']) {
    choose('资料', '移动到…')
    const select = screen.getByLabelText('目标文件夹')
    expect(within(select).queryByRole('option', { name: '资料' })).toBeNull()
    fireEvent.change(select, { target: { value } })
    await submit('移动')
  }
  expect(backend.requests('folder/move')).toEqual([
    { rootId: 'default', folderPath: '资料', targetFolder: 'archive' },
    { rootId: 'default', folderPath: 'archive/资料', targetFolder: '' },
  ])
  expect(drafts.get('default:资料/Alpha.md')?.text).toBe('本地备注')
})

it('blocks folder deletion until inventory arrives and shows inclusive counts', async () => {
  const { backend } = await start()
  let release!: () => void
  backend.on('folder/inspect', () => new Promise(resolve => {
    release = () => resolve({ files: 6, documents: 4, folders: 2 })
  }))
  backend.on('folder/delete', () => ({ tree: [], trashItem, removedCount: { files: 6, folders: 2 },
    deletedFolderPath: 'folder', deletedDocIds: [alpha] }))
  choose('folder', '删除文件夹')
  expect(screen.getByRole('button', { name: '移入回收站' })).toBeDisabled()
  expect(backend.requests('folder/delete')).toEqual([])
  await act(async () => release())
  expect(screen.getByRole('dialog')).toHaveTextContent('6 个文件（其中 4 篇文档）和 2 个子目录')
  await submit('移入回收站')
  for (const route of ['folder/inspect', 'folder/delete']) {
    expect(backend.requests(route)).toEqual([{ rootId: 'default', folderPath: 'folder' }])
  }
})

it('updates mount aliases and protects builtin permissions', async () => {
  const { backend, store } = await start()
  expect(menu('Notes').queryByText('切换为只读')).toBeNull()
  choose('Notes', '重命名挂载显示名')
  await submit('重命名', '示例笔记')
  expect(backend.requests('roots/update')).toEqual([{ rootId: 'default', name: '示例笔记' }])
  expect(store.getState().tabs[0].document?.doc.rootName).toBe('示例笔记')
  expect(screen.getByRole('treeitem', { name: '示例笔记' })).toBeVisible()
})

it('toggles protection on every open tab without dropping drafts or Finder access', async () => {
  const { backend, store, drafts } = await start(false)
  backend.on('system/reveal', () => ({ ok: true }))
  await act(() => store.getState().openDoc(beta))
  act(() => store.getState().edit(alpha, '草稿'))
  choose('Notes', '切换为只读')
  await waitFor(() => expect(store.getState().tabs.map(t => t.document?.doc.readOnly)).toEqual([true, true]))
  expect(menu('folder').getAllByRole('menuitem').map(button => button.textContent)).toEqual(['打包导出…', '在 Finder 中显示'])
  choose('folder', '在 Finder 中显示')
  expect(backend.requests('system/reveal')).toEqual([{ rootId: 'default', folderPath: 'folder' }])
  expect(drafts.get(alpha)?.text).toBe('草稿')
  await expect(store.getState().create({ rootId: 'default', folderPath: '' }, '备注', true)).rejects.toThrow('只读')
  expect(backend.requests('doc/folder')).toEqual([])
  expect(document.querySelector('.drag-handle')).toBeNull()
  choose('Notes只读', '切换为可写')
  await waitFor(() => expect(store.getState().tabs.map(t => t.document?.doc.readOnly)).toEqual([false, false]))
  expect(backend.requests('roots/update')).toEqual([{ rootId: 'default', readOnly: true }, { rootId: 'default', readOnly: false }])
})

it('drops a folder into a writable sibling with a WebKit text payload', async () => {
  const { backend, root } = await start()
  backend.on('folder/move', () => ({ oldFolderPath: 'folder', folderPath: 'archive/folder', tree: [root], moved: true, movedDocs: [] }))
  const dataTransfer = { setData: vi.fn() }
  const destination = screen.getByRole('treeitem', { name: 'archive' })
  fireEvent.dragStart(screen.getByRole('treeitem', { name: 'folder' }), { dataTransfer })
  expect(dataTransfer.setData).toHaveBeenCalledWith('text/plain', 'folder')
  fireEvent.dragOver(destination, { dataTransfer })
  expect(destination.closest('.tree-row')).toHaveClass('drop-target')
  fireEvent.drop(destination, { dataTransfer })
  await waitFor(() => expect(backend.requests('folder/move')).toEqual([
    { rootId: 'default', folderPath: 'folder', targetFolder: 'archive' },
  ]))
})

it('keeps deletion blocked on a failed inventory and rejects manual descendant paths', async () => {
  const { backend } = await start()
  backend.fetcher.mockResolvedValueOnce(Response.json({ error: '无法盘点', code: 'IO_ERROR' }, { status: 500 }))
  choose('folder', '删除文件夹')
  expect(await screen.findByRole('alert')).toHaveTextContent('无法盘点')
  expect(screen.getByRole('button', { name: '移入回收站' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: '取消' }))
  choose('folder', '移动到…')
  fireEvent.click(screen.getByText('输入目标路径…'))
  fireEvent.change(screen.getByLabelText('同一挂载内的相对路径'), { target: { value: 'folder/子目录' } })
  fireEvent.click(screen.getByRole('button', { name: '移动' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('不能移动到自身或子目录')
  expect(backend.requests('folder/delete')).toEqual([])
  expect(backend.requests('folder/move')).toEqual([])
})

it('drops a file into a sibling folder without navigating to it', async () => {
  const { backend, root, store } = await start()
  backend.on('doc/move', () => ({ oldDocId: beta, doc: docResponse('default:archive/Beta.md').doc, tree: [root], moved: true }))
  const dataTransfer = { setData: vi.fn() }
  const destination = screen.getByRole('treeitem', { name: 'archive' })
  fireEvent.dragStart(screen.getByRole('treeitem', { name: 'Beta.md' }), { dataTransfer })
  fireEvent.dragOver(destination, { dataTransfer })
  fireEvent.drop(destination, { dataTransfer })
  await waitFor(() => expect(backend.requests('doc/move')).toEqual([{ docId: beta, targetFolder: 'archive' }]))
  expect(store.getState().activeDocId).toBe(alpha)
})
