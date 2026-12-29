import { HistoryModal } from '../features/diff/HistoryModal'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from '../App'
import { AssetsPanel } from '../components/AssetsPanel'
import { PreferencesDialog } from '../components/PreferencesDialog'
import { markdownParser } from '../features/outline/outlineParser'
import { markdownFeatures, markdownHtml } from '../features/reader/markdownPipeline'
import { createDraftStore, draftPrefix } from '../store/drafts'
import { createWorkbenchStore, WorkbenchContext, type WorkbenchStore } from '../store/workbenchStore'
import { alpha, beta, bootstrapResponse, docResponse, fakeBackend, removed } from './fixtures'

const stores: WorkbenchStore[] = []
const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
async function start(workspaceId = 'A', disk = docResponse(alpha), storage?: Storage) {
  const backend = fakeBackend()
  backend.docs.set(alpha, disk)
  backend.on('bootstrap', () => ({ ...bootstrapResponse(), workspaceId }))
  const drafts = createDraftStore(storage)
  const store = createWorkbenchStore(backend.client, drafts)
  stores.push(store)
  await store.getState().bootstrap()
  return { backend, store, drafts, state: store.getState }
}
afterEach(() => {
  if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
  else Reflect.deleteProperty(navigator, 'clipboard')
  vi.restoreAllMocks()
  stores.splice(0).forEach(store => store.dispose())
  vi.useRealTimers()
})
function change(key: string, oldValue: string | null = null) {
  window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue: localStorage.getItem(key) }))
}
function preferences(store: WorkbenchStore) {
  return render(<WorkbenchContext.Provider value={store}><PreferencesDialog close={() => {}} /></WorkbenchContext.Provider>)
}

it('leaves unowned legacy drafts untouched in another workspace and its preferences', async () => {
  const key = draftPrefix + alpha
  const raw = JSON.stringify({ docId: alpha, text: 'from A', baseVersion: 'v1' })
  localStorage.setItem(key, raw)
  const b = await start('B', docResponse(alpha, 'B', 'v2'))
  expect(b.state().tabs[0].text).toBe('B')
  expect(b.drafts.list()).toEqual([])
  const dialog = preferences(b.store)
  expect(screen.getByText('未归属旧草稿')).toBeVisible()
  expect(screen.getByText('认领到此工作区')).toBeVisible()
  expect(localStorage.getItem(key)).toBe(raw)
  dialog.unmount()
  const a = await start()
  expect(a.state().tabs[0].text).toBe('from A')
  expect(a.drafts.list()).toMatchObject([{ workspaceId: 'A', text: 'from A' }])
  expect(localStorage.getItem(key)).toBeNull()
})

it.each(['认领到此工作区', '丢弃草稿'])('requires an explicit legacy action %s without opening the file', async action => {
  const key = 'folio:draft:v1:' + beta
  localStorage.setItem(key, JSON.stringify({ docId: beta, text: 'legacy', baseVersion: 'old' }))
  const a = await start()
  preferences(a.store)
  expect(screen.getByText('未归属旧草稿')).toBeVisible()
  expect(localStorage.getItem(key)).not.toBeNull()
  fireEvent.click(screen.getByText(action))
  if (action === '丢弃草稿') fireEvent.click(screen.getByText('确认丢弃'))
  await waitFor(() => expect(screen.queryByText('未归属旧草稿')).toBeNull())
  expect(localStorage.getItem(key)).toBeNull()
  expect(a.drafts.list().map(d => d.text)).toEqual(action === '丢弃草稿' ? [] : ['legacy'])
  expect(a.backend.requests('doc/read')).toHaveLength(1)
})

it('withdraws a passive draft on owner undo without ever auto-saving it', async () => {
  const a = await start(), b = await start()
  vi.useFakeTimers()
  b.state().setUiPrefs({ autoSave: true })
  const disk = a.state().tabs[0].text
  a.state().edit(alpha, 'temporary')
  a.drafts.flush()
  const key = a.drafts.keyFor(alpha)
  change(key)
  expect(b.state().tabs[0]).toMatchObject({ text: 'temporary', dirty: true })
  await vi.advanceTimersByTimeAsync(2200)
  expect(b.backend.requests('doc/save')).toEqual([])
  const previous = localStorage.getItem(key)
  a.state().edit(alpha, disk)
  expect(localStorage.getItem(key)).toBeNull()
  change(key, previous)
  await vi.advanceTimersByTimeAsync(2200)
  expect(b.backend.requests('doc/save')).toEqual([])
  expect(b.state().tabs[0]).toMatchObject({ text: disk, dirty: false, localEdited: false })
})

it('takes over an unchanged inherited draft after flush and never revives it', async () => {
  const a = await start()
  a.drafts.set(alpha, { text: 'D1', baseVersion: 'v1' })
  a.store.dispose()
  const b = await start()
  expect(b.state().tabs[0].text).toBe('D1')
  b.state().edit(alpha, 'D2')
  b.drafts.flush()
  expect(b.state().draftConflicts).toEqual([])
  expect(b.drafts.list().map(d => d.text)).toEqual(['D2'])
  const saved = docResponse(alpha, 'D2', 'v2')
  b.backend.on('doc/save', () => saved)
  expect(await b.state().save(alpha)).toBe(true)
  b.backend.docs.set(alpha, saved)
  b.state().closeTab(alpha)
  await b.state().openDoc(alpha)
  expect(b.state().tabs[0]).toMatchObject({ text: 'D2', baseVersion: 'v2', dirty: false })
  expect(b.drafts.list()).toEqual([])
})

it('retains a rewritten source and reports a conflict during takeover', async () => {
  const a = await start()
  a.drafts.set(alpha, { text: 'D1', baseVersion: 'v1' })
  const b = await start()
  b.state().edit(alpha, 'D2')
  a.drafts.set(alpha, { text: 'D3', baseVersion: 'v1' })
  b.drafts.flush()
  expect(b.drafts.list().map(d => d.text).sort()).toEqual(['D2', 'D3'])
  expect(b.state().draftConflicts).toContain(alpha)
})

it('keeps the inherited copy on quota failure until manual save succeeds', async () => {
  const a = await start()
  a.drafts.set(alpha, { text: 'D1', baseVersion: 'v1' })
  const b = await start()
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('', 'QuotaExceededError') })
  b.state().edit(alpha, 'D2')
  expect(b.drafts.flush()).toBe('quota')
  expect(localStorage.getItem(a.drafts.keyFor(alpha))).not.toBeNull()
  b.backend.on('doc/save', () => docResponse(alpha, 'D2', 'v2'))
  expect(await b.state().save(alpha)).toBe(true)
  expect(b.drafts.list()).toEqual([])
})

it('retains, copies, saves as and discards debounced input after a remote rename', async () => {
  const b = await start()
  const writeText = vi.fn()
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  b.state().edit(alpha, 'latest')
  expect(b.drafts.hasPending(alpha)).toBe(true)
  b.backend.docs.delete(alpha)
  await b.state().onEvent({ type: 'doc_deleted', rootId: 'default', docId: alpha })
  expect(b.state().tabs[0]).toMatchObject({ orphaned: true, text: 'latest', dirty: true })
  expect(b.drafts.hasPending(alpha)).toBe(false)
  expect(JSON.parse(localStorage.getItem(b.drafts.keyFor(alpha))!).text).toBe('latest')
  render(<WorkbenchContext.Provider value={b.store}><App /></WorkbenchContext.Provider>)
  expect(screen.getByText('原文件已被移动或删除，未保存正文已保留')).toBeVisible()
  fireEvent.click(screen.getByText('复制正文'))
  expect(writeText).toHaveBeenCalledWith('latest')
  const copy = 'default:Copy.md'
  b.backend.docs.set(copy, docResponse(copy, 'latest'))
  b.backend.on('doc/create', () => ({ tree: [], doc: docResponse(copy, 'latest').doc }))
  fireEvent.click(screen.getByText('另存为'))
  fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'Copy.md' } })
  fireEvent.click(within(screen.getByRole('dialog', { name: '另存为' })).getByRole('button', { name: '另存为' }))
  await waitFor(() => expect(b.state().activeDocId).toBe(copy))
  expect(b.backend.requests('doc/create')[0]).toMatchObject({ name: 'Copy.md', content: 'latest' })
  await act(() => b.state().openDoc(alpha))
  const discard = screen.getByText('关闭并丢弃草稿')
  const confirmation = () => within(screen.getByRole('dialog', { name: '放弃孤立草稿' }))
  fireEvent.click(discard)
  expect(confirmation().getByRole('button', { name: '取消' })).toHaveFocus()
  fireEvent.click(confirmation().getByRole('button', { name: '取消' }))
  expect(discard).toHaveFocus()
  expect(b.state().tabs.find(tab => tab.id === alpha)).toMatchObject({ text: 'latest', orphaned: true })
  fireEvent.click(discard)
  await act(async () => { fireEvent.click(confirmation().getByRole('button', { name: '放弃孤立草稿' })) })
  expect(b.state().tabs.some(t => t.id === alpha)).toBe(false)
  expect(b.drafts.list()).toEqual([])
  expect(b.backend.requests('doc/save')).toEqual([])
})

it('copies and discards a missing file draft from preferences without a disk read', async () => {
  const a = await start()
  const writeText = vi.fn()
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  a.drafts.set(removed, { text: 'lost file', baseVersion: 'v1' })
  preferences(a.store)
  expect(screen.getByText('原文件不可用，可复制草稿内容')).toBeVisible()
  fireEvent.click(screen.getByText('复制内容'))
  expect(writeText).toHaveBeenCalledWith('lost file')
  fireEvent.click(screen.getByText('丢弃草稿'))
  fireEvent.click(screen.getByText('确认丢弃'))
  await screen.findByText('暂无本地草稿')
  expect(a.backend.requests('doc/read')).toHaveLength(1)
})

it.each(['save', 'restore', 'reload', 'open'] as const)('isolates late %s completion after bootstrap', async operation => {
  const a = await start()
  let finish!: (result: ReturnType<typeof docResponse>) => void
  const pending = new Promise<ReturnType<typeof docResponse>>(resolve => { finish = resolve })
  if (operation === 'open') a.state().closeTab(alpha)
  if (operation === 'save') a.state().edit(alpha, 'submitted')
  a.backend.on('doc/save', () => pending)
  a.backend.on('doc/restore', () => pending)
  a.backend.on('doc/read', () => pending)
  const request = operation === 'save' ? a.state().save(alpha) : operation === 'restore' ?
    a.state().restoreSnapshot(alpha, 'snapshot', 'v1', false) : operation === 'reload' ?
      a.state().reload(alpha, false) : a.state().openDoc(alpha)
  a.backend.on('bootstrap', () => ({ ...bootstrapResponse(), workspaceId: 'B' }))
  a.backend.on('doc/read', () => docResponse(alpha, 'B', 'b1'))
  await a.state().bootstrap()
  const tabs = a.state().tabs
  const storage = { ...localStorage }
  finish(docResponse(alpha, 'submitted', 'a2'))
  await request
  expect(a.state().tabs[0]).toMatchObject({ text: 'B', baseVersion: 'b1', dirty: false, saving: false })
  expect(a.state().tabs).toBe(tabs)
  expect({ ...localStorage }).toEqual(storage)
  expect(a.drafts.list()).toEqual([])
})

it('offers the main editor image picker for structured TXT without markdown controls', async () => {
  const txt = docResponse(alpha)
  txt.doc.kind = 'structured-txt'
  const a = await start('A', txt)
  a.state().setView('edit')
  render(<WorkbenchContext.Provider value={a.store}><App /></WorkbenchContext.Provider>)
  expect(await screen.findByRole('button', { name: '插入图片' })).toBeVisible()
  expect(screen.queryByText('沉浸写作')).toBeNull()
})

it('keeps math fences literal while rendering actual math and prose highlights', async () => {
  const tree = markdownParser.parse('```math\nx==y==\n```\n\n> ```math\n> a+b\n> ```\n\n$x$ ==prose==')
  const features = markdownFeatures(tree)
  await features.pending
  const html = markdownHtml(tree, features)
  const node = document.createElement('div')
  node.innerHTML = html
  expect(node.querySelectorAll('pre code.language-plaintext')).toHaveLength(2)
  expect(node.querySelector('pre code')?.textContent).toBe('x==y==\n')
  expect(node.querySelectorAll('.katex')).toHaveLength(1)
  expect(node.querySelectorAll('mark')).toHaveLength(1)
})

it('shows snapshot-only references and protects inline images in both cleanup modes', async () => {
  const a = await start()
  const id = '1234567890abcdef.png'
  a.state().setInline(alpha, { sessionId: 1, mode: 'append', title: '', start: 1, end: 1,
    source: a.state().tabs[0].text, value: 'folio-asset://' + id })
  const summary = a.state().assetSummary
  a.backend.on('assets/cleanup', () => ({ summary, affectedCount: 0 }))
  for (const mode of ['trash_unreferenced', 'empty_trash'] as const) await a.state().cleanupAssets(mode)
  expect(a.backend.requests('assets/cleanup')).toEqual([
    { mode: 'trash_unreferenced', excludeIds: [id] }, { mode: 'empty_trash', excludeIds: [id] },
  ])
  a.store.setState({ assets: [{ id, originalName: 'snapshot', mime: 'image/png', relPath: id,
    markdownPath: 'folio-asset://' + id, size: 1, originalSize: 1, createdAtMs: 1,
    status: 'referenced', snapshotReferenced: true, references: [], trashRefCount: 0 }] })
  render(<WorkbenchContext.Provider value={a.store}><AssetsPanel /></WorkbenchContext.Provider>)
  expect(screen.getByText('历史快照引用')).toBeVisible()
  expect(screen.queryByText('引用 0')).toBeNull()
})

it('preserves an orphan when an earlier save succeeds after deletion', async () => {
  const a = await start()
  let complete!: () => void
  a.backend.on('doc/save', () => new Promise(resolve => { complete = () => resolve(docResponse(alpha, 'latest', 'v2')) }))
  a.state().edit(alpha, 'latest')
  const saving = a.state().save(alpha)
  await a.state().onEvent({ type: 'doc_deleted', docId: alpha, rootId: 'default' })
  complete()
  await saving
  expect(a.state().tabs[0]).toMatchObject({ orphaned: true, dirty: true, text: 'latest', saving: false })
  expect(a.drafts.get(alpha)?.text).toBe('latest')
})

it('ignores stale save errors and leaves the new workspace save queue intact', async () => {
  const a = await start()
  let fail!: () => void
  a.backend.on('doc/save', () => new Promise((_, reject) => { fail = () => reject(new Error('old error')) }))
  a.state().edit(alpha, 'old')
  const old = a.state().save(alpha)
  a.backend.on('bootstrap', () => ({ ...bootstrapResponse(), workspaceId: 'B' }))
  await a.state().bootstrap()
  let finish!: () => void
  a.backend.on('doc/save', () => new Promise(resolve => { finish = () => resolve(docResponse(alpha, 'new', 'v2')) }))
  a.state().edit(alpha, 'new')
  const current = a.state().save(alpha)
  a.state().edit(alpha, 'newest')
  await a.state().save(alpha)
  fail()
  await old
  expect(a.state().tabs[0]).toMatchObject({ saving: true, text: 'newest' })
  expect(a.state().toast).toBeNull()
  a.backend.on('doc/save', () => docResponse(alpha, 'newest', 'v3'))
  finish()
  await current
  await waitFor(() => expect(a.state().tabs[0]).toMatchObject({ dirty: false, text: 'newest', baseVersion: 'v3' }))
})

it('preserves an updated source when a manual save races its original owner', async () => {
  const a = await start()
  a.drafts.set(alpha, { text: 'old', baseVersion: 'v1' })
  const b = await start()
  b.backend.on('doc/save', () => {
    a.drafts.set(alpha, { text: 'new', baseVersion: 'v1' })
    return docResponse(alpha, 'old', 'v2')
  })
  expect(await b.state().save(alpha)).toBe(true)
  expect(b.drafts.list().map(d => d.text)).toEqual(['new'])
  expect(b.state().draftConflicts).toContain(alpha)
})

it('blocks individual permanent deletion of an inline image', async () => {
  const a = await start()
  const id = '1111111111111111.gif'
  a.state().setInline(alpha, { sessionId: 1, mode: 'append', title: '', start: 1, end: 1,
    source: a.state().tabs[0].text, value: 'folio-asset://' + id })
  await expect(a.state().deleteAssets([id])).rejects.toThrow('草稿引用')
  expect(a.backend.requests('assets/delete')).toEqual([])
})

it('keeps a newer bootstrap when an earlier workspace finishes last', async () => {
  const a = await start()
  let finish!: () => void
  a.backend.on('bootstrap', () => new Promise(resolve => {
    finish = () => resolve({ ...bootstrapResponse(), workspaceId: 'old' })
  }))
  const old = a.state().bootstrap()
  a.backend.on('bootstrap', () => ({ ...bootstrapResponse(), workspaceId: 'new' }))
  const current = a.state().bootstrap()
  finish()
  await Promise.all([old, current])
  expect(a.drafts.keyFor(alpha)).toContain(':new:')
  expect(a.state().bootstrapEpoch).toBe(3)
  expect(a.backend.requests('doc/read')).toHaveLength(2)
})

it('keeps local input when a passive source is withdrawn before flush', async () => {
  const a = await start(), b = await start()
  a.drafts.set(alpha, { text: 'first', baseVersion: 'v1' })
  const key = a.drafts.keyFor(alpha)
  change(key)
  b.state().edit(alpha, 'local')
  const first = localStorage.getItem(key)
  a.drafts.remove(alpha)
  change(key, first)
  b.drafts.flush()
  expect(b.state().tabs[0]).toMatchObject({ text: 'local', localEdited: true })
  expect(b.drafts.list().map(d => d.text)).toEqual(['local'])
})

it('reloads v2 when doc_changed precedes withdrawal of a passively restored D1', async () => {
  const a = await start()
  a.state().edit(alpha, 'D1')
  a.drafts.flush()
  const key = a.drafts.keyFor(alpha)
  const old = localStorage.getItem(key)
  const b = await start()
  expect(b.state().tabs[0]).toMatchObject({ text: 'D1', localEdited: false, dirty: true, baseVersion: 'v1' })
  const saved = docResponse(alpha, 'D1', 'v2')
  a.backend.on('doc/save', () => saved)
  expect(await a.state().save(alpha)).toBe(true)
  expect(localStorage.getItem(key)).toBeNull()
  await b.state().onEvent({ type: 'doc_changed', rootId: 'default', docId: alpha, version: 'v2', mtimeMs: 2000 })
  expect(b.state().tabs[0]).toMatchObject({ externalChanged: true, document: { doc: { version: 'v1' } } })
  let finish!: () => void
  b.backend.on('doc/read', () => new Promise(resolve => { finish = () => resolve(saved) }))
  change(key, old)
  expect(b.backend.requests('doc/read')).toHaveLength(2)
  expect(b.state().tabs[0]).toMatchObject({ text: 'D1', externalChanged: true })
  finish()
  await waitFor(() => expect(b.state().tabs[0]).toMatchObject({
    text: 'D1', baseVersion: 'v2', dirty: false, localEdited: false, externalChanged: false,
    document: { doc: { text: 'D1', version: 'v2' } },
  }))
  expect(b.state().tabs[0].restoredFrom).toBeUndefined()
})

it('rechecks a withdrawn passive draft after cancelling inline editing', async () => {
  const a = await start()
  a.drafts.set(alpha, { text: 'passive', baseVersion: 'v1' })
  const b = await start()
  const key = a.drafts.keyFor(alpha), old = localStorage.getItem(key)
  b.state().setInline(alpha, { sessionId: 1, mode: 'edit', title: '', start: 1, end: 1,
    source: 'passive', value: 'inline input' })
  a.drafts.remove(alpha)
  change(key, old)
  expect(b.state().tabs[0]).toMatchObject({ text: 'passive', inline: { value: 'inline input' } })
  expect(b.backend.requests('doc/read')).toHaveLength(1)
  b.backend.docs.set(alpha, docResponse(alpha, 'new disk', 'v2'))
  b.state().setInline(alpha)
  await waitFor(() => expect(b.state().tabs[0]).toMatchObject({
    text: 'new disk', dirty: false, baseVersion: 'v2', localEdited: false, externalChanged: false,
  }))
  expect(b.state().tabs[0].restoredFrom).toBeUndefined()
  expect(b.backend.requests('doc/save')).toEqual([])
})

it('keeps local input typed during the disk reload for a withdrawn source', async () => {
  const a = await start()
  a.drafts.set(alpha, { text: 'D1', baseVersion: 'v1' })
  const b = await start()
  const key = a.drafts.keyFor(alpha), old = localStorage.getItem(key)
  let finish!: () => void
  b.backend.on('doc/read', () => new Promise(resolve => { finish = () => resolve(docResponse(alpha, 'D1', 'v2')) }))
  a.drafts.remove(alpha)
  change(key, old)
  b.state().edit(alpha, 'local input')
  finish()
  await waitFor(() => expect(b.state().tabs[0]).toMatchObject({
    text: 'local input', dirty: true, localEdited: true, externalChanged: true, baseVersion: 'v1',
    document: { doc: { version: 'v2' } },
  }))
})

it('uses a replacement source published during reload and ignores late revision removal', async () => {
  const a = await start()
  a.drafts.set(alpha, { text: 'D1', baseVersion: 'v1' })
  const b = await start()
  const key = a.drafts.keyFor(alpha), old = localStorage.getItem(key)
  let finish!: () => void
  b.backend.on('doc/read', () => new Promise(resolve => { finish = () => resolve(docResponse(alpha, 'D1', 'v2')) }))
  a.drafts.remove(alpha)
  change(key, old)
  a.drafts.set(alpha, { text: 'replacement', baseVersion: 'v2' })
  finish()
  await waitFor(() => expect(b.state().tabs[0]).toMatchObject({
    text: 'replacement', baseVersion: 'v2', dirty: true, localEdited: false, externalChanged: false,
    document: { doc: { version: 'v2' } }, restoredFrom: { rev: 2 },
  }))
  const previous = a.drafts.keyFor(alpha), value = localStorage.getItem(previous)
  a.drafts.set(alpha, { text: 'latest', baseVersion: 'v2' })
  change(a.drafts.keyFor(alpha))
  change(previous, value)
  expect(b.state().tabs[0]).toMatchObject({ text: 'latest', restoredFrom: { rev: 3 }, localEdited: false })
  expect(b.backend.requests('doc/read')).toHaveLength(2)
  expect(b.state().toast?.message).not.toContain('清除')
})

it('preserves D3 published between getItem and removeItem during D1 takeover', async () => {
  const a = await start()
  a.drafts.set(alpha, { text: 'D1', baseVersion: 'v1' })
  const first = a.drafts.keyFor(alpha)
  expect(first).toBe(`folio:draft:v2:A:${a.drafts.windowId}:1:${encodeURIComponent(alpha)}`)
  let armed = false, read = false
  let published: string | null = null
  const storage: Storage = {
    get length() { return localStorage.length },
    key: index => localStorage.key(index),
    clear: () => localStorage.clear(),
    setItem: (key, value) => localStorage.setItem(key, value),
    getItem(key) {
      if (armed && key === first) read = true
      return localStorage.getItem(key)
    },
    removeItem(key) {
      if (read && key === first) {
        a.drafts.set(alpha, { text: 'D3', baseVersion: 'v1', updatedAt: 999, label: 'A' })
        published = localStorage.getItem(a.drafts.keyFor(alpha))
      }
      localStorage.removeItem(key)
    },
  }
  const b = await start('A', docResponse(alpha), storage)
  expect(b.state().tabs[0].restoredFrom?.storageKey).toBe(first)
  b.state().edit(alpha, 'D2')
  armed = true
  expect(b.drafts.flush()).toBe('stored')
  expect(published).not.toBeNull()
  expect(localStorage.getItem(first)).toBeNull()
  const next = `folio:draft:v2:A:${a.drafts.windowId}:2:${encodeURIComponent(alpha)}`
  expect(localStorage.getItem(next)).toBe(published)
  expect(JSON.parse(localStorage.getItem(next)!)).toEqual({
    workspaceId: 'A', docId: alpha, text: 'D3', ownerId: a.drafts.windowId, rev: 2,
    updatedAt: 999, label: 'A', baseVersion: 'v1',
  })
  expect(b.drafts.list(alpha).map(item => item.text).sort()).toEqual(['D2', 'D3'])
  expect(b.state().draftConflicts).toContain(alpha)
})

it('keeps the durable revision on quota failure and deduplicates stale and unversioned v2 keys', async () => {
  const a = await start()
  const first = { text: 'older', baseVersion: 'v1', updatedAt: 100 }
  a.drafts.set(alpha, first)
  const key = a.drafts.keyFor(alpha), raw = localStorage.getItem(key)!
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new DOMException('', 'QuotaExceededError')
  })
  expect(a.drafts.set(alpha, { ...first, text: 'newest', updatedAt: 1 })).toBe('quota')
  expect(localStorage.getItem(key)).toBe(raw)
  expect(a.drafts.list(alpha).map(d => d.text)).toEqual(['newest'])
  write.mockRestore()
  expect(a.drafts.flush()).toBe('stored')
  expect(localStorage.getItem(key)).toBeNull()
  const newest = a.drafts.keyFor(alpha)
  localStorage.setItem(key, raw)
  localStorage.setItem(`folio:draft:v2:A:${a.drafts.windowId}:${encodeURIComponent(alpha)}`, raw)
  const legacy = `folio:draft:v2:A:another:${encodeURIComponent(alpha)}`
  localStorage.setItem(legacy, JSON.stringify({ ...JSON.parse(raw), ownerId: 'another', text: 'compatible' }))
  expect(a.drafts.list(alpha)).toMatchObject([
    { storageKey: legacy, text: 'compatible' }, { storageKey: newest, text: 'newest', rev: 2 },
  ])
})

it('discards only the orphan owner’s latest draft after another window moves it', async () => {
  const a = await start(), b = await start()
  const next = 'default:folder/Renamed.md'
  a.state().edit(alpha, 'other window')
  b.state().edit(alpha, 'latest')
  a.backend.on('doc/rename', async () => {
    expect(b.drafts.hasPending(alpha)).toBe(true)
    b.backend.docs.delete(alpha)
    await b.state().onEvent({ type: 'doc_deleted', docId: alpha, rootId: 'default' })
    expect(b.drafts.hasPending(alpha)).toBe(false)
    expect(b.drafts.get(alpha)?.text).toBe('latest')
    return { tree: [], doc: docResponse(next).doc, oldDocId: alpha, moved: true }
  })
  await a.state().rename({ docId: alpha, rootId: 'default', folderPath: 'folder', name: 'Alpha.md' }, 'Renamed')
  expect(b.drafts.list(alpha)).toEqual([])
  expect(b.drafts.list(next).map(d => d.text).sort()).toEqual(['latest', 'other window'])
  render(<WorkbenchContext.Provider value={b.store}><App /></WorkbenchContext.Provider>)
  const discard = screen.getByText('关闭并丢弃草稿')
  const confirmation = () => within(screen.getByRole('dialog', { name: '放弃孤立草稿' }))
  fireEvent.click(discard)
  expect(confirmation().getByRole('button', { name: '取消' })).toHaveFocus()
  fireEvent.click(confirmation().getByRole('button', { name: '取消' }))
  expect(discard).toHaveFocus()
  expect(b.state().tabs.find(tab => tab.id === alpha)).toMatchObject({ text: 'latest', orphaned: true })
  fireEvent.click(discard)
  await act(async () => { fireEvent.click(confirmation().getByRole('button', { name: '放弃孤立草稿' })) })
  expect(b.state().tabs).toEqual([])
  expect(a.drafts.list()).toMatchObject([{ docId: next, ownerId: a.drafts.windowId, text: 'other window' }])
  expect(b.backend.requests('doc/save')).toEqual([])
})

it('keeps an earlier move of the same path when discarding a later orphan revision', async () => {
  const a = await start(), b = await start()
  const earlier = 'default:Earlier.md', later = 'default:Later.md'
  b.drafts.set(alpha, { text: 'earlier', baseVersion: 'v1' })
  expect(a.drafts.move(alpha, earlier)).toBe('stored')
  b.state().edit(alpha, 'latest')
  await b.state().onEvent({ type: 'doc_deleted', docId: alpha, rootId: 'default' })
  expect(a.drafts.move(alpha, later)).toBe('stored')
  expect(a.drafts.move(later, beta)).toBe('stored')
  b.state().discardOrphan(alpha)
  expect(a.drafts.list()).toMatchObject([{ docId: earlier, ownerId: b.drafts.windowId, text: 'earlier' }])
})

it('blocks legacy actions and workspace writes until bootstrap binds B and its asset exclusions', async () => {
  const a = await start()
  const id = '1234567890abcdef.png'
  const b = createDraftStore()
  b.setWorkspace('B')
  b.set(beta, { text: 'folio-asset://' + id, baseVersion: 'v1' })
  const key = draftPrefix + beta
  localStorage.setItem(key, JSON.stringify({ docId: beta, text: 'legacy', baseVersion: 'old' }))
  const [legacy] = a.state().listLegacyDrafts()
  const before = { ...localStorage }
  const old = a.state()
  let finish!: () => void
  a.backend.on('bootstrap', () => new Promise(resolve => {
    finish = () => resolve({ ...bootstrapResponse(), workspaceId: 'B' })
  }))
  const switching = old.bootstrap()
  expect(a.state()).toMatchObject({ ready: false, bootstrapEpoch: old.bootstrapEpoch + 1 })
  old.claimLegacyDraft(legacy)
  await old.discardDraft(legacy)
  await old.cleanupAssets('empty_trash')
  await old.deleteAssets([id])
  await old.trashAssets([id])
  await old.restoreAssets([id])
  await old.purgeTrash()
  await expect(old.api.uploadAsset(alpha, 'a.png', 'AA==')).rejects.toThrow('工作区')
  expect({ ...localStorage }).toEqual(before)
  expect(a.drafts.list()).toEqual([])
  for (const route of ['assets/cleanup', 'assets/delete', 'assets/trash', 'assets/restore', 'assets/upload', 'trash/empty']) {
    expect(a.backend.requests(route)).toEqual([])
  }
  finish()
  await switching
  expect(a.state().ready).toBe(true)
  a.backend.on('assets/cleanup', () => ({ summary: a.state().assetSummary, affectedCount: 0 }))
  await a.state().cleanupAssets('empty_trash')
  expect(a.backend.requests('assets/cleanup')).toEqual([{ mode: 'empty_trash', excludeIds: [id] }])
  expect(localStorage.getItem(key)).not.toBeNull()
})

it.each(['new', 'edit'] as const)('protects inline.title assets in %s sections from both cleanups and deletion', async mode => {
  const a = await start()
  const id = '1111111111111111.gif'
  a.state().setInline(alpha, { sessionId: 1, mode, title: '![title](folio-asset://' + id + ')', start: 1, end: 1,
    source: a.state().tabs[0].text, value: 'plain body' })
  a.backend.on('assets/cleanup', () => ({ summary: a.state().assetSummary, affectedCount: 0 }))
  await a.state().cleanupAssets('trash_unreferenced')
  await a.state().cleanupAssets('empty_trash')
  expect(a.backend.requests('assets/cleanup')).toEqual([
    { mode: 'trash_unreferenced', excludeIds: [id] }, { mode: 'empty_trash', excludeIds: [id] },
  ])
  await expect(a.state().deleteAssets([id])).rejects.toThrow('草稿引用')
  expect(a.backend.requests('assets/delete')).toEqual([])
})

it('reattaches only a successful explicit save-as to the orphan’s original path', async () => {
  const a = await start()
  a.state().edit(alpha, 'recovered')
  await a.state().onEvent({ type: 'doc_deleted', docId: alpha, rootId: 'default' })
  const saved = docResponse(alpha, 'recovered', 'created')
  a.backend.on('doc/create', () => ({ tree: [], doc: saved.doc }))
  render(<WorkbenchContext.Provider value={a.store}><App /></WorkbenchContext.Provider>)
  fireEvent.click(screen.getByText('另存为'))
  fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'Alpha.md' } })
  fireEvent.change(screen.getByLabelText('目标文件夹'), { target: { value: 'folder' } })
  await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '另存为' })) })
  expect(a.backend.requests('doc/create')).toEqual([{ rootId: 'default', folderPath: 'folder', name: 'Alpha.md', content: 'recovered' }])
  expect(a.state().tabs[0]).toMatchObject({ dirty: false, orphaned: false, baseVersion: 'created', externalChanged: false,
    document: { doc: saved.doc } })
  expect(a.drafts.list()).toEqual([])
})

it.each([true, false])('rejects stale history confirmation when the draft owner advances (storage event %s)', async delivered => {
  const a = await start()
  a.state().edit(alpha, 'draft-1')
  a.drafts.flush()
  const b = await start()
  expect(b.state().tabs[0].text).toBe('draft-1')
  b.backend.on('doc/history', () => ({ docId: alpha, snapshots: [
    { name: 'old', snapshotId: 's', original: false, size: 3, mtimeMs: 1 },
  ] }))
  b.backend.on('doc/preview', () => ({ snapshotId: 's', version: 'v', currentVersion: 'v1', readonly: false, text: 'old',
    diff: { raw: '', hasChanges: false, added: 0, removed: 0, hunks: [] } }))
  b.backend.on('doc/restore', () => docResponse(alpha, 'old', 'v2'))
  render(<WorkbenchContext.Provider value={b.store}><HistoryModal docId={alpha} close={() => {}} /></WorkbenchContext.Provider>)
  await screen.findByText('old')
  fireEvent.click(screen.getByText('恢复快照'))
  const confirm = screen.getByText('确认恢复')
  a.state().edit(alpha, 'draft-2')
  a.drafts.flush()
  if (delivered) act(() => change(a.drafts.keyFor(alpha)))
  await act(async () => { fireEvent.click(confirm) })
  expect(b.backend.requests('doc/restore')).toEqual([])
  expect(b.drafts.list()).toMatchObject([{ text: 'draft-2' }])
  expect(screen.getByText(/请重新确认/)).toBeVisible()
})

it('clears the exact orphan revision even if a remote rename moved its storage key', async () => {
  const a = await start(), b = await start()
  b.state().edit(alpha, 'recovered')
  await b.state().onEvent({ type: 'doc_deleted', docId: alpha, rootId: 'default' })
  expect(a.drafts.move(alpha, beta)).toBe('stored')
  a.drafts.set(alpha, { baseVersion: 'v1', text: 'another draft' })
  b.backend.on('doc/create', () => ({ tree: [], doc: docResponse(alpha, 'recovered', 'created').doc }))
  await b.state().create({ rootId: 'default', folderPath: 'folder' }, 'Alpha.md', false, 'recovered', b.state().tabs[0])
  expect(b.state().tabs[0]).toMatchObject({ dirty: false, orphaned: false, baseVersion: 'created' })
  expect(b.drafts.list()).toMatchObject([{ docId: alpha, text: 'another draft', ownerId: a.drafts.windowId }])
})

it('preserves a newer source published while doc/restore is in flight', async () => {
  const a = await start()
  a.drafts.set(alpha, { text: 'draft-1', baseVersion: 'v1' })
  const b = await start()
  const expected = b.state().captureRestore(b.state().tabs[0], 's')
  b.backend.on('doc/restore', () => {
    a.drafts.set(alpha, { text: 'draft-2', baseVersion: 'v1' })
    change(a.drafts.keyFor(alpha))
    const disk = docResponse(alpha, 'old', 'v2')
    b.backend.docs.set(alpha, disk)
    return disk
  })
  await expect(b.state().restoreSnapshot(alpha, 's', 'v1', false, expected)).rejects.toThrow(/保留草稿/)
  expect(b.drafts.list()).toMatchObject([{ text: 'draft-2' }])
  await waitFor(() => expect(b.state().tabs[0]).toMatchObject({ dirty: true, text: 'draft-2', externalChanged: true }))
})
