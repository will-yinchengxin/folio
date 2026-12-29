import { act, render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from '../App'
import { parseWorkspaceEvent } from '../api/events'
import { browserRuntime, resolveRuntime, showMainWindow } from '../api/runtime'
import { createWorkbenchStore, WorkbenchContext, type WorkbenchStore } from '../store/workbenchStore'
import { alpha, beta, docResponse, fakeBackend, rootNode, trashItem } from './fixtures'

const stores: WorkbenchStore[] = []
afterEach(() => {
  stores.splice(0).forEach(store => store.dispose())
  vi.useRealTimers()
})

const resync = parseWorkspaceEvent('{"type":"resync","reason":"lagged","skipped":4}')!

async function start(preferences = {}) {
  const backend = fakeBackend(preferences)
  const store = createWorkbenchStore(backend.client)
  stores.push(store)
  backend.on('doc/check', ({ docId }) => {
    const doc = backend.docs.get(docId)?.doc
    return doc ? { docId, exists: true, version: doc.version, mtimeMs: doc.mtimeMs } :
      { docId, exists: false, version: null, mtimeMs: null }
  })
  await store.getState().bootstrap()
  return { backend, store }
}

it('resyncs workspace lists and every open tab, coalescing the legacy tree notification after the first refresh', async () => {
  vi.useFakeTimers()
  const { store, backend } = await start()
  await store.getState().openDoc(beta)
  store.getState().edit(beta, 'my draft')
  backend.docs.set(alpha, docResponse(alpha, 'disk alpha', 'v2'))
  backend.docs.set(beta, docResponse(beta, 'disk beta', 'v3'))
  const tag = { tag: 'fresh', count: 1, docIds: [alpha] }
  const tree = [{ ...rootNode(), name: 'Refreshed workspace' }]
  backend.on('tree', () => ({ roots: tree, tree }))
  backend.on('tags', () => ({ tags: [tag] }))
  backend.on('trash/list', () => ({ items: [] }))

  expect(resync).toEqual({ type: 'resync', reason: 'lagged', skipped: 4 })
  expect(parseWorkspaceEvent('{"type":"resync","reason":"lagged","skipped":-1}')).toBeNull()
  await store.getState().onEvent(resync)
  await vi.advanceTimersByTimeAsync(115)
  await store.getState().onEvent({ type: 'tree_changed' })
  await vi.advanceTimersByTimeAsync(120)

  expect(backend.requests('doc/check')).toEqual([{ docId: alpha }, { docId: beta }])
  for (const route of ['tree', 'tags', 'trash/list']) expect(backend.requests(route)).toEqual([{}])
  expect(store.getState()).toMatchObject({ tree, tags: [tag], trash: [], trashCount: 0 })
  expect(store.getState().tabs.find(tab => tab.id === alpha)).toMatchObject({ text: 'disk alpha', dirty: false })
  expect(store.getState().tabs.find(tab => tab.id === beta)).toMatchObject({ text: 'my draft', dirty: true, externalChanged: true })
})

it.each(['success', 'error'])('checks a saving tab after %s and preserves the latest draft', async outcome => {
  vi.useFakeTimers()
  const { backend, store } = await start()
  await store.getState().openDoc(beta)
  backend.docs.delete(beta)
  let finish!: (result: ReturnType<typeof docResponse> | Response) => void
  backend.on('doc/save', () => new Promise(resolve => { finish = resolve }))
  store.getState().edit(alpha, 'submitted')
  const saving = store.getState().save(alpha)
  store.getState().edit(alpha, 'continued typing')
  await store.getState().onEvent(resync)
  expect(store.getState().tabs.find(tab => tab.id === beta)).toBeUndefined()
  expect(backend.requests('doc/check')).toEqual([{ docId: beta }])
  backend.docs.set(alpha, docResponse(alpha, 'external write', 'v3'))
  finish(outcome === 'success' ? docResponse(alpha, 'submitted', 'v2') : new Response('{}', { status: 500 }))
  await expect(saving).resolves.toBe(outcome === 'success')
  await vi.waitFor(() => {
    expect(backend.requests('doc/check')).toEqual([{ docId: beta }, { docId: alpha }])
    expect(store.getState().tabs[0]).toMatchObject({ saving: false, dirty: true, externalChanged: true, text: 'continued typing' })
  })
})

it.each(['trash/delete', 'trash/empty'] as const)('reports recycleWarning after %s succeeds', async route => {
  const { backend, store } = await start()
  const result = { trashCount: 0, recycledAssets: 0, recycleWarning: '图片库暂不可用' }
  backend.on('trash/delete', ({ id }) => ({ ...result, deletedId: id }))
  backend.on('trash/empty', () => ({ ...result, removedCount: 1 }))
  render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
  await act(() => store.getState().purgeTrash(route === 'trash/delete' ? trashItem.id : undefined))
  expect(screen.getByText('已彻底删除。自动回收图片时出现问题：图片库暂不可用')).toBeVisible()
  expect(store.getState().trashCount).toBe(0)
  expect(backend.requests(route)).toEqual([route === 'trash/delete' ? { id: trashItem.id } : {}])
})

it('applies saved and system themes synchronously when local storage is available or blocked', () => {
  const source = readFileSync('src/theme-init.js', 'utf8')
  const run = (getItem: () => string | null) => {
    const documentElement = { dataset: { theme: '' }, style: { backgroundColor: '' } }
    runInNewContext(source, { localStorage: { getItem }, document: { documentElement },
      window: { matchMedia: () => ({ matches: true }) } })
    return documentElement
  }
  expect(run(() => 'paper')).toMatchObject({
    dataset: { theme: 'paper' }, style: { backgroundColor: 'var(--bg-app, #FCFBF8)' },
  })
  expect(run(() => { throw Error('blocked') }).dataset.theme).toBe('graphite')
  expect(run(() => 'auto').dataset.theme).toBe('graphite')
})

it.each([false, true])('requests the first desktop frame once after applying the React theme with IPC failure = %s', async failure => {
  vi.useFakeTimers()
  const { store } = await start({ theme: 'graphite' })
  const themes: (string | undefined)[] = []
  const invoke = vi.fn(async (command: string) => {
    if (command === 'get_server_info') return { port: 19000, token: 'desktop' }
    themes.push(document.documentElement.dataset.theme)
    if (failure) throw Error('window unavailable')
  })
  const host = Object.create(globalThis, { __TAURI_INTERNALS__: { value: { invoke } } })
  const runtime = await resolveRuntime(host)
  expect(showMainWindow(browserRuntime('', 'browser'))).toBeUndefined()
  render(<WorkbenchContext.Provider value={store}><App runtime={runtime} /></WorkbenchContext.Provider>)
  expect(invoke.mock.calls).toEqual([['get_server_info']])
  expect(document.documentElement.dataset.theme).toBe('graphite')
  await act(() => vi.advanceTimersByTimeAsync(300))
  expect(invoke.mock.calls).toEqual([['get_server_info'], ['show_main_window']])
  expect(themes).toEqual(['graphite'])
  expect(screen.getByRole('heading', { name: 'Alpha' })).toBeVisible()
})

it.each(['v1', 'v2'])('keeps an orphan isolated across resync, reconnect and reload after recreation at %s', async version => {
  vi.useFakeTimers()
  const { store, backend } = await start()
  const state = store.getState()
  state.setUiPrefs({ autoSave: true })
  state.edit(alpha, 'isolated draft')
  await state.onEvent({ type: 'doc_deleted', docId: alpha, rootId: 'default' })
  if (version === 'v2') backend.docs.set(alpha, docResponse(alpha, 'replacement', version))
  await state.onEvent(resync)
  state.setConnection('reconnecting')
  state.setConnection('online')
  await state.reload(alpha)
  await vi.advanceTimersByTimeAsync(4500)
  expect(backend.requests('doc/save')).toEqual([])
  expect(store.getState().tabs[0]).toMatchObject({ orphaned: true, dirty: true, text: 'isolated draft', baseVersion: 'v1' })
})

it('rechecks a queued deletion during resync before closing a clean tab', async () => {
  const { store, backend } = await start()
  const checking = store.getState().onEvent(resync)
  await store.getState().onEvent({ type: 'doc_deleted', docId: alpha, rootId: 'default' })
  await checking
  expect(store.getState().tabs[0]).toMatchObject({ id: alpha, dirty: false })
  expect(backend.requests('doc/check')).toEqual([{ docId: alpha }, { docId: alpha }])
})
