import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { App } from '../App'
import { AUTO_SAVE_DELAY } from '../store/autoSave'
import { createDraftStore } from '../store/drafts'
import { createWorkbenchStore, WorkbenchContext } from '../store/workbenchStore'
import { alpha, beta, docResponse, fakeBackend } from './fixtures'

it('toggles auto-save from the status bar, persists it and syncs with preferences', async () => {
  const backend = fakeBackend()
  const store = createWorkbenchStore(backend.client)
  render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
  await act(() => store.getState().bootstrap())
  const status = within(screen.getByRole('contentinfo', { name: '工作台状态' }))
  const toggle = status.getByRole('button', { name: '自动保存：关', pressed: false })
  expect(toggle).toHaveAttribute('data-tooltip', '手动 ⌘S 保存（本地草稿会自动保留），点击开启自动保存')

  fireEvent.click(toggle)
  expect(status.getByRole('button', { name: '自动保存：开', pressed: true })).toBe(toggle)
  expect(toggle).toHaveAttribute('data-tooltip', '停止编辑 2 秒后自动保存，点击关闭')
  expect(JSON.parse(localStorage.getItem('folio:ui-prefs')!).autoSave).toBe(true)
  const fresh = createWorkbenchStore(backend.client)
  expect(fresh.getState().uiPrefs.autoSave).toBe(true)
  fresh.dispose()

  fireEvent.click(screen.getByRole('button', { name: '偏好设置' }))
  const checkbox = screen.getByRole('checkbox', { name: /自动保存/ })
  expect(checkbox).toBeChecked()
  fireEvent.click(checkbox)
  expect(toggle).toHaveTextContent('自动保存：关')
  expect(toggle).toHaveAttribute('aria-pressed', 'false')
  expect(JSON.parse(localStorage.getItem('folio:ui-prefs')!).autoSave).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: '完成' }))

  fireEvent.click(toggle)
  fireEvent.click(toggle)
  expect(toggle).toHaveAttribute('aria-pressed', 'false')
  expect(JSON.parse(localStorage.getItem('folio:ui-prefs')!).autoSave).toBe(false)
  store.dispose()
})

it('persists font and displays, opens, and explicitly discards local drafts', async () => {
  const backend = fakeBackend()
  const drafts = createDraftStore()
  drafts.set(beta, { text: '# Beta\n\n本地摘要', baseVersion: 'v1', updatedAt: 1765600800000 })
  const store = createWorkbenchStore(backend.client, drafts)
  const { container } = render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
  await act(() => store.getState().bootstrap())

  function prefs() {
    fireEvent.click(screen.getByRole('button', { name: '偏好设置' }))
    return within(screen.getByRole('dialog', { name: '偏好设置' }))
  }
  let settings = prefs()
  expect(container.querySelector('.workbench')).toHaveAttribute('data-font', 'auto')
  expect(settings.getByRole('checkbox', { name: /自动保存/ })).not.toBeChecked()
  for (const font of ['sans', 'serif', 'mono']) {
    fireEvent.change(settings.getByLabelText('正文字体'), { target: { value: font } })
    expect(container.querySelector('.workbench')).toHaveAttribute('data-font', font)
  }
  const fresh = createWorkbenchStore(backend.client, drafts)
  expect(fresh.getState().uiPrefs).toEqual({ font: 'mono', autoSave: false })
  fresh.dispose()

  expect(settings.getByText('Beta.md')).toBeVisible()
  expect(settings.getByText('# Beta 本地摘要')).toBeVisible()
  expect(settings.getByText('# Beta 本地摘要').parentElement?.querySelector('time')).toHaveAttribute('datetime')
  fireEvent.click(settings.getByRole('button', { name: '打开文档' }))
  expect(await screen.findByLabelText('文档编辑器')).toHaveTextContent('本地摘要')
  expect(store.getState().activeDocId).toBe(beta)
  settings = prefs()
  fireEvent.click(settings.getByRole('button', { name: '丢弃草稿' }))
  expect(settings.getByText('丢弃后将无法恢复此草稿。')).toBeVisible()
  fireEvent.click(settings.getByRole('button', { name: '取消' }))
  expect(drafts.get(beta)?.text).toContain('本地摘要')
  fireEvent.click(settings.getByRole('button', { name: '丢弃草稿' }))
  fireEvent.click(settings.getByRole('button', { name: '确认丢弃' }))
  await waitFor(() => expect(settings.getByText('暂无本地草稿')).toBeVisible())
  expect(drafts.get(beta)).toBeNull()
  expect(store.getState().tabs.find(tab => tab.id === beta)).toMatchObject({ dirty: false, text: '# Beta\n\nSee [[Alpha]]' })
  expect(backend.requests('doc/save')).toEqual([])
  store.dispose()
})

it('debounces auto-save when enabled, persists opt-in and blocks conflicted or read-only documents', async () => {
  const backend = fakeBackend()
  const store = createWorkbenchStore(backend.client)
  backend.on('doc/save', ({ docId, text }) => docResponse(docId, text, 'v2'))
  render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
  await act(() => store.getState().bootstrap())
  vi.useFakeTimers()
  try {
    act(() => store.getState().edit(alpha, '默认仅保留草稿'))
    await act(() => vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY))
    expect(backend.requests('doc/save')).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: '偏好设置' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /自动保存/ }))
    expect(JSON.parse(localStorage.getItem('folio:ui-prefs')!).autoSave).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    await act(() => vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY - 100))
    act(() => store.getState().edit(alpha, '防抖后的正文'))
    await act(() => vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY - 1))
    expect(backend.requests('doc/save')).toEqual([])
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(backend.requests('doc/save')).toEqual([{ docId: alpha, version: 'v1', text: '防抖后的正文' }])

    act(() => store.getState().edit(alpha, '冲突草稿'))
    await act(() => store.getState().onEvent({ type: 'doc_changed', rootId: 'default', docId: alpha, version: 'v3', mtimeMs: 2000 }))
    expect(screen.getByText('此文档的自动保存已暂停，请先处理磁盘冲突。')).toBeVisible()
    await act(() => vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY))
    expect(backend.requests('doc/save')).toHaveLength(1)
    act(() => store.setState(state => ({ tabs: state.tabs.map(tab => ({
      ...tab, document: { ...tab.document!, doc: { ...tab.document!.doc, readOnly: true } }, externalChanged: false,
    })) })))
    act(() => {
      store.getState().setUiPrefs({ autoSave: false })
      store.getState().setUiPrefs({ autoSave: true })
    })
    await act(() => vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY))
    expect(backend.requests('doc/save')).toHaveLength(1)
  } finally {
    vi.useRealTimers()
    store.dispose()
  }
})

it('preserves drafts and stops auto-save retries after a write error', async () => {
  const backend = fakeBackend()
  const store = createWorkbenchStore(backend.client)
  backend.on('doc/save', () => { throw new Error('磁盘写入失败') })
  await store.getState().bootstrap()
  vi.useFakeTimers()
  try {
    store.getState().setUiPrefs({ autoSave: true })
    store.getState().edit(alpha, '第一次自动保存')
    await vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY)
    expect(store.getState().toast?.message).toBe('无法连接 Folio 服务')
    expect(store.getState().listDrafts()[0].text).toBe('第一次自动保存')
    store.getState().edit(alpha, '后续仍可编辑')
    await vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY * 2)
    expect(backend.requests('doc/save')).toHaveLength(1)
    expect(store.getState().listDrafts()[0].text).toBe('后续仍可编辑')
  } finally {
    vi.useRealTimers()
    store.dispose()
  }
})

it('requires explicit confirmation for an empty replacement and resumes when text is added', async () => {
  const backend = fakeBackend()
  const store = createWorkbenchStore(backend.client)
  backend.on('doc/save', ({ docId, text }) => docResponse(docId, text, 'v2'))
  await store.getState().bootstrap()
  vi.useFakeTimers()
  try {
    store.getState().setUiPrefs({ autoSave: true })
    store.getState().edit(alpha, '')
    await vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY)
    expect(backend.requests('doc/save')).toEqual([])
    expect(store.getState().modal).toBeNull()
    expect(store.getState().toast?.message).toMatch(/手动确认/)
    store.getState().edit(alpha, '新正文')
    await vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY)
    expect(backend.requests('doc/save')).toEqual([{ docId: alpha, version: 'v1', text: '新正文' }])
  } finally {
    vi.useRealTimers()
    store.dispose()
  }
})
