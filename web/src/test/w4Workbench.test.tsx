import { Profiler } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from '../App'
import { AssetsPanel } from '../components/AssetsPanel'
import { TabBar } from '../components/TabBar'
import { FileTree } from '../components/FileTree'
import { HistoryModal } from '../features/diff/HistoryModal'
import { createWorkbenchStore, WorkbenchContext, type WorkbenchStore } from '../store/workbenchStore'
import type { PostRoutes } from '../types/api'
import * as pipeline from '../utils/document'
import { alpha, beta, fakeBackend, rootNode } from './fixtures'

let store: WorkbenchStore
async function start() {
  const backend = fakeBackend()
  store = createWorkbenchStore(backend.client)
  await store.getState().bootstrap()
  return backend
}
afterEach(() => {
  store.dispose()
  vi.restoreAllMocks()
})

it('skips rich renders throughout editing and immediately refreshes split, read and native print', async () => {
  await start()
  store.getState().setView('edit')
  const renderDocument = vi.spyOn(pipeline, 'renderDocument')
  const { container } = render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
  await screen.findByLabelText('文档编辑器')
  for (const text of ['# One', '# Two', '# Three']) act(() => store.getState().edit(alpha, text))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 160)) })
  expect(renderDocument).not.toHaveBeenCalled()
  act(() => store.getState().edit(alpha, '# latest'))
  act(() => store.getState().setView('split'))
  expect(screen.getByRole('heading', { name: 'latest' })).toBeVisible()
  act(() => store.getState().setView('edit'))
  act(() => store.getState().edit(alpha, '# printable'))
  window.dispatchEvent(new Event('beforeprint'))
  expect(container.querySelector('.print-only h1')).toHaveTextContent('printable')
  window.dispatchEvent(new Event('afterprint'))
  act(() => store.getState().setView('read'))
  expect(screen.getByRole('heading', { name: 'printable' })).toBeVisible()
})

it('keeps tabs stable and skips TabBar and AssetsPanel renders on cursor moves', async () => {
  await start()
  const commits = vi.fn()
  render(<WorkbenchContext.Provider value={store}>
    <Profiler id="tabs" onRender={commits}><TabBar /></Profiler>
    <Profiler id="assets" onRender={commits}><AssetsPanel /></Profiler>
  </WorkbenchContext.Provider>)
  commits.mockClear()
  const tabs = store.getState().tabs
  for (let line = 1; line <= 30; line++) act(() => store.getState().setCursor(alpha, { line, column: 2 }))
  expect(commits).not.toHaveBeenCalled()
  expect(store.getState().tabs).toBe(tabs)
  expect(tabs[0].cursor).toEqual({ line: 30, column: 2 })
  act(() => { store.getState().edit(alpha, 'edited'); store.getState().togglePin(alpha) })
  act(() => store.getState().setCursor(alpha, { line: 1, column: 3 }))
  expect(store.getState().tabs[0].cursor.column).toBe(3)
})

const treeItem = (name: string) => screen.getByRole('treeitem', { name })
const menuItem = (name: string) => screen.getByRole('menuitem', { name })
const button = (name: string) => screen.getByRole('button', { name })
const key = (key: string, options = {}) => fireEvent.keyDown(document.activeElement!, { key, ...options })
it('navigates only visible rows, collapses, opens, renames, confirms deletion and restores menu focus', async () => {
  await start()
  store.setState({ tree: [{ ...rootNode(), truncated: true }] })
  render(<WorkbenchContext.Provider value={store}><FileTree /></WorkbenchContext.Provider>)
  expect(screen.getByRole('status')).toHaveTextContent('仅显示部分')
  const folder = treeItem('folder')
  const file = treeItem('Alpha.md')
  folder.focus()
  key('ArrowRight')
  expect(file).toHaveFocus()
  key('ArrowLeft')
  expect(folder).toHaveFocus()
  key('ArrowLeft')
  expect(folder).toHaveAttribute('aria-expanded', 'false')
  key('ArrowDown')
  expect(treeItem('archive')).toHaveFocus()
  key('ArrowUp')
  key('Enter')
  expect(folder).toHaveAttribute('aria-expanded', 'true')
  key('ArrowLeft')
  key('ArrowRight')
  key('ArrowRight')
  const current = treeItem('Alpha.md')
  expect(current).toHaveFocus()
  for (const shortcut of ['F10', 'ContextMenu']) {
    key(shortcut, { shiftKey: shortcut === 'F10' })
    expect(menuItem('收藏文档')).toHaveFocus()
    key('ArrowDown')
    expect(menuItem('重命名')).toHaveFocus()
    key('Escape')
    expect(current).toHaveFocus()
    expect(screen.queryByText('重命名')).toBeNull()
  }
  key('F2')
  expect(store.getState().modal).toMatchObject({ type: 'rename', target: { docId: alpha } })
  for (const shortcut of ['Delete', 'Backspace']) {
    store.getState().setModal(null)
    key(shortcut, { metaKey: shortcut === 'Backspace' })
    expect(store.getState().modal).toMatchObject({ type: 'delete', target: { docId: alpha } })
  }
  store.getState().setModal(null)
  treeItem('Beta.md').focus()
  await act(async () => { key('Enter') })
  expect(store.getState().activeDocId).toBe(beta)
})

it('protects read-only mounts, folders and files from destructive shortcuts', async () => {
  await start()
  const root = rootNode()
  root.readOnly = true
  store.setState({ tree: [root] })
  render(<WorkbenchContext.Provider value={store}><FileTree /></WorkbenchContext.Provider>)
  for (const label of ['Notes', 'folder', 'Alpha.md']) {
    treeItem(label === 'Notes' ? 'Notes只读' : label).focus()
    key('F2')
    expect(store.getState().modal).toBeNull()
    key('Delete')
    key('Backspace', { ctrlKey: true })
    expect(store.getState().modal).toBeNull()
  }
})

it('shows loading and ignores a stale snapshot even when the transport ignores abort', async () => {
  const backend = await start()
  backend.on('doc/history', () => ({ docId: alpha, snapshots: ['old', 'new'].map(name => ({
    name, snapshotId: name, original: false, size: 2, mtimeMs: 1,
  })) }))
  backend.on('doc/check', () => ({ docId: alpha, exists: true, version: 'v1', mtimeMs: 1 }))
  type Preview = PostRoutes['doc/preview'][1]
  const resolve = new Map<string, (preview: Preview) => void>()
  backend.on('doc/preview', ({ snapshotId }) => new Promise<Preview>(done => resolve.set(snapshotId, done)))
  const preview = (snapshotId: string) => ({ snapshotId, version: 'v', currentVersion: 'v1', readonly: snapshotId === 'new', text: snapshotId + ' text',
    diff: { raw: '', hasChanges: false, added: 0, removed: 0, hunks: [] } })
  render(<WorkbenchContext.Provider value={store}><HistoryModal docId={alpha} close={() => {}} /></WorkbenchContext.Provider>)
  await waitFor(() => expect(resolve.has('old')).toBe(true))
  fireEvent.click(screen.getByTitle('new'))
  expect(screen.getByRole('status')).toHaveTextContent('正在加载快照对比')
  expect(button('恢复快照')).toBeDisabled()
  await waitFor(() => expect(resolve.has('new')).toBe(true))
  await act(async () => resolve.get('new')!(preview('new')))
  expect(await screen.findByText('new text')).toBeVisible()
  expect(button('恢复快照')).toBeDisabled()
  await act(async () => resolve.get('old')!(preview('old')))
  expect(screen.getByText('new text')).toBeVisible()
  expect(screen.queryByText('old text')).toBeNull()
  expect(screen.queryByRole('status')).toBeNull()
})

it('prunes each branch once, preserves matching ancestors and counts all descendants of a matching folder', async () => {
  await start()
  const root = rootNode()
  const folder = root.children[0]
  if (folder.type !== 'folder') throw Error('fixture requires folder')
  const leaf = folder.children[0]
  const reads = vi.fn(() => 'Alpha.md')
  Object.defineProperty(leaf, 'name', { get: reads })
  const { filterTree } = await import('../components/fileTreeModel')
  const found = filterTree([root], 'alpha')
  expect(reads).toHaveBeenCalledOnce()
  expect(found.count).toBe(1)
  expect(found.roots[0].children).toHaveLength(1)
  expect(found.roots[0].children[0].name).toBe('folder')
  expect(root.children).toHaveLength(3)
  expect(filterTree([root], 'notes').count).toBe(2)
  expect(filterTree([root], 'missing').roots).toEqual([])
})

it('guards a read-only item within a writable root and routes folder shortcuts through confirmation', async () => {
  await start()
  const root = rootNode()
  root.children[2].readOnly = true
  store.setState({ tree: [root] })
  render(<WorkbenchContext.Provider value={store}><FileTree /></WorkbenchContext.Provider>)
  treeItem('Beta.md').focus()
  key('F2')
  key('Backspace', { ctrlKey: true })
  expect(store.getState().modal).toBeNull()
  treeItem('folder').focus()
  key('F2')
  expect(store.getState().modal).toMatchObject({ type: 'rename', target: { folderPath: 'folder' } })
  key('Delete')
  expect(store.getState().modal).toMatchObject({ type: 'delete', target: { folderPath: 'folder' } })
})
