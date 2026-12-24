import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from '../App'
import { createDraftStore, draftPrefix } from '../store/drafts'
import { createWorkbenchStore, WorkbenchContext, type WorkbenchStore } from '../store/workbenchStore'
import { alpha, beta, bootstrapResponse, docResponse, fakeBackend } from './fixtures'

const stores: WorkbenchStore[] = []
async function start(workspaceId = 'ws-a') {
  const backend = fakeBackend()
  backend.on('bootstrap', () => ({ ...bootstrapResponse(), workspaceId }))
  const drafts = createDraftStore()
  const store = createWorkbenchStore(backend.client, drafts)
  stores.push(store)
  await store.getState().bootstrap()
  return { drafts, store, backend, state: store.getState }
}
afterEach(() => {
  vi.restoreAllMocks()
  stores.splice(0).forEach(store => store.dispose())
  vi.useRealTimers()
})
const keys = () => Object.keys(localStorage).filter(key => key.startsWith('folio:draft:'))
function change(key: string) {
  window.dispatchEvent(new StorageEvent('storage', { key, newValue: localStorage.getItem(key) }))
}

it.each([draftPrefix, 'folio:draft:'])('claims legacy %s once and isolates workspaces on disk and on events', async prefix => {
  localStorage.setItem(prefix + alpha, JSON.stringify({ docId: alpha, text: 'legacy', baseVersion: 'v1' }))
  const a = await start()
  expect(a.state().tabs[0].text).toBe('legacy')
  expect(a.state().toast?.message).toContain('恢复')
  expect(localStorage.getItem(prefix + alpha)).toBeNull()
  const b = await start('ws-b')
  expect(b.state().listDrafts()).toEqual([])
  b.state().edit(alpha, 'only B')
  b.drafts.flush()
  change(keys().find(key => key.includes('ws-b'))!)
  expect(a.state().listDrafts().map(item => item.text)).toEqual(['legacy'])
  expect(a.state().draftConflicts).toEqual([])
  expect((await start('ws-b')).state().tabs[0].text).toBe('only B')
})

it('keeps competing sessions on events, reopen, switching, continued typing and targeted discard', async () => {
  const a = await start(), b = await start()
  a.state().edit(alpha, 'first')
  b.state().edit(alpha, 'second')
  a.drafts.flush()
  b.drafts.flush()
  expect(keys()).toHaveLength(2)
  change(keys().find(key => key.includes(b.drafts.windowId))!)
  expect(a.state().draftConflicts).toContain(alpha)
  const reopened = await start()
  expect(reopened.state().tabs[0].dirty).toBe(false)
  expect(reopened.state().draftConflicts).toContain(alpha)
  render(<WorkbenchContext.Provider value={a.store}><App /></WorkbenchContext.Provider>)
  fireEvent.click(screen.getByText('保留当前版本'))
  expect(a.state().tabs[0].text).toBe('first')
  expect(a.state().listDrafts()).toHaveLength(2)
  act(() => change(keys().find(key => key.includes(b.drafts.windowId))!))
  fireEvent.click(screen.getByText('管理竞争草稿'))
  const item = screen.getByText('second').closest('li')!
  fireEvent.click(within(item).getByText('切换到此草稿'))
  await screen.findByLabelText('文档编辑器')
  expect(a.state().tabs[0].text).toBe('second')
  act(() => { a.state().edit(alpha, 'third'); a.drafts.flush() })
  expect(a.state().listDrafts().map(item => item.text).sort()).toEqual(['first', 'second', 'third'])
  const old = a.state().listDrafts().find(item => item.text === 'first')!
  await act(() => a.state().discardDraft(old))
  expect(a.state().listDrafts().map(item => item.text).sort()).toEqual(['second', 'third'])
})

it('merges rapid edits and restores a single new draft in a clean window', async () => {
  const a = await start(), b = await start()
  vi.useFakeTimers()
  const write = vi.spyOn(Storage.prototype, 'setItem')
  for (let i = 0; i < 80; i++) a.state().edit(alpha, String(i))
  expect(a.drafts.get(alpha)?.text).toBe('79')
  vi.advanceTimersByTime(299)
  expect(write).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(write).toHaveBeenCalledTimes(1)
  change(keys()[0])
  expect(b.state().tabs[0]).toMatchObject({ text: '79', dirty: true })
})

it.each(['pagehide', 'beforeunload', 'hidden', 'openDoc', 'save', 'dispose'])('flushes the last key synchronously on %s', async event => {
  const a = await start()
  a.state().edit(alpha, 'last')
  expect(keys()).toHaveLength(0)
  let done
  if (event === 'dispose') a.state().dispose()
  else if (event === 'openDoc') done = a.state().openDoc(beta)
  else if (event === 'save') {
    a.backend.on('doc/save', () => docResponse(alpha, 'last', 'v2'))
    done = a.state().save(alpha)
  } else if (event === 'hidden') {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
  } else window.dispatchEvent(new Event(event))
  expect(JSON.parse(localStorage.getItem(keys()[0])!).text).toBe('last')
  await done
})

it('keeps quota warnings visible after toast expiry and retries the actual data', async () => {
  const a = await start()
  render(<WorkbenchContext.Provider value={a.store}><App /></WorkbenchContext.Provider>)
  vi.useFakeTimers()
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('', 'QuotaExceededError') })
  act(() => { a.state().edit(alpha, 'safe'); vi.advanceTimersByTime(301) })
  act(() => vi.advanceTimersByTime(6500))
  expect(screen.getByRole('alert')).toHaveTextContent('草稿空间已满')
  expect(screen.getByText('查看本地草稿')).toBeVisible()
  write.mockRestore()
  fireEvent.click(screen.getByText('重试保存草稿'))
  expect(a.state().draftWarning).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(JSON.parse(localStorage.getItem(keys()[0])!).text).toBe('safe')
})

it('disposes storage, lifecycle flush and auto-save listeners idempotently', async () => {
  vi.useFakeTimers()
  const a = await start()
  a.state().setUiPrefs({ autoSave: true })
  a.state().edit(alpha, 'a')
  a.store.dispose()
  a.state().dispose()
  const snapshot = a.state()
  const b = await start()
  b.drafts.set(alpha, { text: 'b', baseVersion: 'v1' })
  change(keys().find(key => key.includes(b.drafts.windowId))!)
  const write = vi.spyOn(Storage.prototype, 'setItem')
  a.drafts.scheduleWrite(alpha, { text: 'pending', baseVersion: 'v1' })
  window.dispatchEvent(new Event('pagehide'))
  expect(write).not.toHaveBeenCalled()
  vi.advanceTimersByTime(3000)
  expect(a.state()).toBe(snapshot)
  expect(a.backend.requests('doc/save')).toEqual([])
})

it('leaves a changed version alone when a stale discard is requested and saves only the selected session', async () => {
  const a = await start(), b = await start()
  a.state().edit(alpha, 'from A')
  b.state().edit(alpha, 'from B')
  a.state().retryDrafts()
  b.state().retryDrafts()
  const old = a.state().listDrafts().find(item => item.text === 'from B')!
  b.state().edit(alpha, 'from B later')
  b.state().retryDrafts()
  await expect(a.state().discardDraft(old)).rejects.toThrow('已变化')
  a.backend.on('doc/save', () => docResponse(alpha, 'from A', 'v2'))
  expect(await a.state().save(alpha)).toBe(true)
  expect(a.state().listDrafts()).toMatchObject([{ text: 'from B later' }])
})

it('preserves both sessions when one selects the other after closing its tab', async () => {
  const a = await start(), b = await start()
  a.state().edit(alpha, 'one')
  a.state().closeTab(alpha)
  b.state().edit(alpha, 'two')
  b.state().retryDrafts()
  const second = a.state().listDrafts().find(item => item.text === 'two')!
  await a.state().openDraft(second)
  a.state().edit(alpha, 'three')
  a.state().retryDrafts()
  expect(a.state().listDrafts().map(item => item.text).sort()).toEqual(['one', 'three', 'two'])
})

it('remaps every session and cursor on a move without merging draft contents', async () => {
  const a = await start(), b = await start()
  a.state().edit(alpha, 'first')
  a.state().setCursor(alpha, { line: 4, column: 5 })
  b.state().edit(alpha, 'second')
  b.state().retryDrafts()
  const next = 'default:folder/Moved.md'
  a.backend.on('doc/rename', () => ({ tree: [], doc: docResponse(next).doc, oldDocId: alpha, moved: true }))
  await a.state().rename({ docId: alpha, rootId: 'default', folderPath: 'folder', name: 'Alpha.md' }, 'Moved')
  expect(a.state().tabs[0].cursor).toEqual({ line: 4, column: 5 })
  expect(a.drafts.list(alpha)).toEqual([])
  expect(a.drafts.list(next).map(item => item.text).sort()).toEqual(['first', 'second'])
})

it('checks a clean cached tab again when activated after a missed storage event', async () => {
  const a = await start(), b = await start()
  await a.state().openDoc(beta)
  b.drafts.set(alpha, { text: 'while away', baseVersion: 'v1' })
  await a.state().openDoc(alpha)
  expect(a.state().tabs[0]).toMatchObject({ text: 'while away', dirty: true })
})

it('retries failed legacy migration without deleting the only durable copy', async () => {
  const key = draftPrefix + alpha
  localStorage.setItem(key, JSON.stringify({ docId: alpha, workspaceId: 'ws-a', text: 'preserved', baseVersion: 'v1' }))
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('', 'QuotaExceededError') })
  const a = await start()
  expect(a.state().draftWarning).toContain('空间已满')
  expect(localStorage.getItem(key)).not.toBeNull()
  expect(a.state().tabs[0].text).toBe('preserved')
  expect((await start('ws-b')).state().listDrafts()).toEqual([])
  write.mockRestore()
  a.state().retryDrafts()
  expect(a.state().draftWarning).toBeNull()
  expect(localStorage.getItem(key)).toBeNull()
  expect((await start()).state().tabs[0].text).toBe('preserved')
})
