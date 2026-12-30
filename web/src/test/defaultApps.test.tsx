import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from '../App'
import { browserRuntime, resolveRuntime } from '../api/runtime'
import { createWorkbenchStore, WorkbenchContext, type WorkbenchStore } from '../store/workbenchStore'
import { THEME_CATALOG } from '../theme/catalog'
import { defaultAppState, desktopFixture } from './desktopFixtures'
import { fakeBackend } from './fixtures'
import { themeContrast } from './themeStyles'

let store: WorkbenchStore
afterEach(() => store?.dispose())

function openDesktop(host = desktopFixture()) {
  store = createWorkbenchStore(fakeBackend().client, undefined, true)
  const view = render(<WorkbenchContext.Provider value={store}><App runtime={host.runtime} /></WorkbenchContext.Provider>)
  return { host, view }
}
const onboarding = () => screen.findByRole('dialog', { name: '选择 Folio 默认打开的文件类型' })
const row = (label: string, group: string) =>
  within(within(screen.getByRole('region', { name: group })).getByText(label, { exact: true }).closest('li')!)

it('opens onboarding on first launch, applies selected groups, and remembers completion on the next launch', async () => {
  const { host, view } = openDesktop()
  const dialog = within(await onboarding())
  expect(dialog.getByText('外部打开的文件不会加入收藏和挂载目录。')).toBeVisible()
  const markdown = dialog.getByRole('checkbox', { name: /Markdown 文档/ })
  expect(markdown).toBeChecked()
  expect(markdown.closest('label')).toHaveTextContent('将覆盖 TextEdit')
  fireEvent.click(dialog.getByRole('button', { name: '全选' }))
  expect(dialog.getByRole('button', { name: /已选 11 项/ })).toBeEnabled()
  fireEvent.click(dialog.getByRole('button', { name: '清空' }))
  expect(dialog.getByRole('button', { name: /已选 0 项/ })).toBeDisabled()
  fireEvent.click(dialog.getByRole('checkbox', { name: /纯文本/ }))
  fireEvent.click(dialog.getByRole('button', { name: /已选 1 项/ }))
  await waitFor(() => expect(host.desktop.completeDefaultAppOnboarding).toHaveBeenCalledOnce())
  expect(host.desktop.setDefaultAppExtensions).toHaveBeenCalledWith(['txt'])
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  view.unmount()
  store.dispose()
  openDesktop(host)
  await waitFor(() => expect(host.desktop.getDefaultAppState).toHaveBeenCalledTimes(2))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

it('keeps onboarding open on partial failure and lets the user retry the failed group', async () => {
  const host = desktopFixture()
  host.failed.set('mdx', '用户拒绝了更改')
  openDesktop(host)
  const dialog = within(await onboarding())
  fireEvent.click(dialog.getByRole('button', { name: /已选 3 项/ }))
  expect(await dialog.findByRole('alert')).toHaveTextContent('.mdx · 用户拒绝了更改')
  expect(dialog.getByText('部分为 Folio')).toBeVisible()
  expect(dialog.getByText('已更新 .md、.markdown、.txt、.log')).toBeVisible()
  expect(host.desktop.completeDefaultAppOnboarding).not.toHaveBeenCalled()
  host.failed.clear()
  fireEvent.click(dialog.getByRole('button', { name: /已选 1 项/ }))
  await waitFor(() => expect(host.desktop.completeDefaultAppOnboarding).toHaveBeenCalledOnce())
  expect(host.desktop.setDefaultAppExtensions).toHaveBeenLastCalledWith(['md', 'markdown', 'mdx'])
})

it('manages individual, bulk, restore and custom associations from accessible preferences tabs and the command palette', async () => {
  const state = defaultAppState()
  state.shouldShowOnboarding = false
  const { host } = openDesktop(desktopFixture(state))
  await waitFor(() => expect(host.desktop.getDefaultAppState).toHaveBeenCalledOnce())
  act(() => store.getState().setModal({ type: 'prefs' }))
  const appearance = screen.getByRole('tab', { name: '外观与编辑', selected: true })
  fireEvent.keyDown(appearance, { key: 'ArrowRight' })
  expect(screen.getByRole('tab', { name: '默认打开方式', selected: true })).toHaveFocus()
  expect(await screen.findByText('已由 Folio 默认打开 0 / 11 类')).toBeVisible()

  fireEvent.click(row('Markdown 文档', '文档与笔记').getByRole('button', { name: '设为 Folio' }))
  expect(await screen.findByText('已由 Folio 默认打开 1 / 11 类')).toBeVisible()
  expect(host.desktop.setDefaultAppExtensions).toHaveBeenLastCalledWith(['md', 'markdown', 'mdx'])
  fireEvent.click(screen.getByRole('button', { name: '全部设为 Folio' }))
  expect(await screen.findByText('已由 Folio 默认打开 11 / 11 类')).toBeVisible()
  expect(host.desktop.setDefaultAppExtensions).toHaveBeenLastCalledWith(state.items.flatMap(item => item.extensions))
  fireEvent.click(row('纯文本', '文档与笔记').getByRole('button', { name: '恢复 TextEdit' }))
  expect(await screen.findByText('已由 Folio 默认打开 10 / 11 类')).toBeVisible()
  expect(host.desktop.restoreDefaultAppExtensions).toHaveBeenCalledWith(['txt'])

  const custom = screen.getByRole('textbox', { name: '自定义扩展名' })
  fireEvent.change(custom, { target: { value: '.html' } })
  fireEvent.click(screen.getByRole('button', { name: '查询' }))
  expect(await screen.findByText('当前：Safari')).toBeVisible()
  expect(host.desktop.queryCustomExtension).toHaveBeenCalledWith('.html', false)
  const customForm = within(custom.closest('form')!)
  fireEvent.click(customForm.getByRole('button', { name: '设为 Folio' }))
  const carried = within(await screen.findByRole('list', { name: '已记录的自定义扩展名' }))
  expect(carried.getByText('Folio（当前默认）')).toBeVisible()
  expect(host.desktop.queryCustomExtension).toHaveBeenCalledWith('html', true)
  expect(host.desktop.setDefaultAppExtensions).toHaveBeenLastCalledWith(['html'])
  fireEvent.click(carried.getByRole('button', { name: '恢复 Safari' }))
  expect(await carried.findByText('当前：Safari')).toBeVisible()
  fireEvent.click(carried.getByRole('button', { name: '移除 .html' }))
  await waitFor(() => expect(screen.queryByRole('list', { name: '已记录的自定义扩展名' })).not.toBeInTheDocument())
  expect(host.desktop.removeCustomExtension).toHaveBeenCalledWith('html')

  fireEvent.click(screen.getByRole('button', { name: '刷新状态' }))
  await waitFor(() => expect(host.desktop.getDefaultAppState).toHaveBeenCalledTimes(3))
  fireEvent.click(screen.getByRole('button', { name: '完成' }))
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  fireEvent.change(await screen.findByRole('combobox', { name: '搜索文档或命令' }), { target: { value: '> default apps' } })
  fireEvent.click(screen.getByRole('option', { name: '管理默认打开方式…' }))
  expect(screen.getByRole('tab', { name: '默认打开方式', selected: true })).toHaveFocus()
  expect(await screen.findByText('已由 Folio 默认打开 10 / 11 类')).toBeVisible()
})

it('skips automatic onboarding in development, shows live handlers and blocks mutations', async () => {
  const state = defaultAppState(false)
  const { host } = openDesktop(desktopFixture(state))
  await waitFor(() => expect(host.desktop.getDefaultAppState).toHaveBeenCalledOnce())
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  act(() => store.getState().setModal({ type: 'defaultAppsOnboarding', state }))
  const dialog = within(await onboarding())
  expect(dialog.getByText(/开发态未从 .app 运行/)).toBeVisible()
  expect(dialog.getByRole('button', { name: /设为默认打开方式/ })).toBeDisabled()
  expect(dialog.getByRole('button', { name: '暂不设置' })).toHaveFocus()
  fireEvent.click(dialog.getByRole('button', { name: '暂不设置' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(host.desktop.completeDefaultAppOnboarding).toHaveBeenCalledOnce()
  act(() => store.getState().setModal({ type: 'prefs', tab: 'defaultApps' }))
  expect(await screen.findByText(/开发态未从 .app 运行/)).toBeVisible()
  expect(row('Markdown 文档', '文档与笔记').getByText('当前：TextEdit')).toBeVisible()
  expect(row('Markdown 文档', '文档与笔记').getByRole('button', { name: '设为 Folio' })).toBeDisabled()
  expect(screen.getByRole('button', { name: '全部设为 Folio' })).toBeDisabled()
  fireEvent.change(screen.getByRole('textbox', { name: '自定义扩展名' }), { target: { value: '.env' } })
  fireEvent.click(screen.getByRole('button', { name: '查询' }))
  expect(await screen.findByText('当前：Safari')).toBeVisible()
  expect(host.desktop.queryCustomExtension).toHaveBeenCalledWith('.env', false)
  expect(host.desktop.setDefaultAppExtensions).not.toHaveBeenCalled()
})

it('keeps the desktop setup and command entries out of browser mode', async () => {
  store = createWorkbenchStore(fakeBackend().client)
  await store.getState().bootstrap()
  render(<WorkbenchContext.Provider value={store}><App runtime={browserRuntime('', 'test')} /></WorkbenchContext.Provider>)
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  act(() => store.getState().setModal({ type: 'prefs', tab: 'defaultApps' }))
  expect(screen.queryByRole('tablist', { name: '偏好设置分类' })).not.toBeInTheDocument()
  expect(screen.getByRole('combobox', { name: '主题' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '完成' }))
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  fireEvent.change(screen.getByRole('combobox', { name: '搜索文档或命令' }), { target: { value: '> default apps' } })
  expect(screen.getByText('没有匹配的命令')).toBeVisible()
})

it('offers completion and restoration for a partially changed group', async () => {
  const state = defaultAppState()
  state.shouldShowOnboarding = false
  const { host } = openDesktop(desktopFixture(state))
  await screen.findByRole('heading', { name: 'Alpha' })
  act(() => store.getState().setModal({ type: 'prefs', tab: 'defaultApps' }))
  await screen.findByText('已由 Folio 默认打开 0 / 11 类')
  const markdown = () => row('Markdown 文档', '文档与笔记')
  host.failed.set('mdx', '系统拒绝更改')
  fireEvent.click(markdown().getByRole('button', { name: '设为 Folio' }))
  expect(await markdown().findByText('部分为 Folio')).toBeVisible()
  expect(markdown().getByRole('button', { name: '设为 Folio（补齐剩余）' })).toBeEnabled()
  fireEvent.click(markdown().getByRole('button', { name: '恢复已改项' }))
  expect(await markdown().findByText('当前：TextEdit')).toBeVisible()
  expect(host.desktop.restoreDefaultAppExtensions).toHaveBeenCalledExactlyOnceWith(['md', 'markdown'])
  fireEvent.click(markdown().getByRole('button', { name: '设为 Folio' }))
  const complete = await markdown().findByRole('button', { name: '设为 Folio（补齐剩余）' })
  host.failed.clear()
  fireEvent.click(complete)
  expect(await markdown().findByText('Folio（当前默认）')).toBeVisible()
  expect(host.desktop.setDefaultAppExtensions).toHaveBeenLastCalledWith(['mdx'])
})

it('restores a previous handler directly from a custom extension query', async () => {
  const state = defaultAppState()
  state.shouldShowOnboarding = false
  const { host } = openDesktop(desktopFixture(state))
  await screen.findByRole('heading', { name: 'Alpha' })
  act(() => store.getState().setModal({ type: 'prefs', tab: 'defaultApps' }))
  await screen.findByText('已由 Folio 默认打开 0 / 11 类')
  const input = screen.getByRole('textbox', { name: '自定义扩展名' })
  const form = within(input.closest('form')!)
  fireEvent.change(input, { target: { value: '.html' } })
  fireEvent.click(form.getByRole('button', { name: '查询' }))
  expect(await screen.findByText('当前：Safari')).toBeVisible()
  fireEvent.click(form.getByRole('button', { name: '设为 Folio' }))
  fireEvent.click(await screen.findByRole('button', { name: '移除 .html' }))
  await waitFor(() => expect(screen.queryByRole('list', { name: '已记录的自定义扩展名' })).not.toBeInTheDocument())
  fireEvent.click(form.getByRole('button', { name: '查询' }))
  fireEvent.click(await form.findByRole('button', { name: '恢复 Safari' }))
  expect(await screen.findByText('当前：Safari')).toBeVisible()
  expect(host.desktop.restoreDefaultAppExtensions).toHaveBeenCalledExactlyOnceWith(['html'])
  expect(screen.queryByRole('list', { name: '已记录的自定义扩展名' })).not.toBeInTheDocument()
})

it('maps the native commands and unregisters both internally bridged Tauri events', async () => {
  const get = defaultAppState()
  const invoke = vi.fn(async (command: string, _args?: unknown) => {
    if (command === 'get_server_info') return { port: 18761, token: 'test' }
    if (command === 'plugin:event|listen') return 17
    if (command === 'get_default_app_state') return get
  })
  const transformCallback = vi.fn((_callback: (event: { payload: unknown }) => void) => 23)
  const unregisterCallback = vi.fn()
  const unregisterListener = vi.fn()
  const runtime = await resolveRuntime(Object.create(globalThis, {
    __TAURI_INTERNALS__: { value: { invoke, transformCallback, unregisterCallback } },
    __TAURI_EVENT_PLUGIN_INTERNALS__: { value: { unregisterListener } },
  }))
  if (runtime.mode !== 'tauri' || !runtime.desktopFiles) throw Error('desktop bridge missing')
  const desktop = runtime.desktopFiles
  const receive = vi.fn()
  const unlisten = await desktop.listenExternalFilesAvailable(receive)
  const close = vi.fn()
  const unlistenClose = await desktop.listenWindowCloseRequested(close)
  transformCallback.mock.calls[0][0]({ payload: null })
  expect(receive).toHaveBeenCalledExactlyOnceWith()
  transformCallback.mock.calls[1][0]({ payload: { exitApp: true } })
  expect(close).toHaveBeenCalledExactlyOnceWith({ exitApp: true })
  await desktop.getPendingExternalFiles()
  await desktop.ackExternalFiles(42)
  await desktop.setUnsavedExternalState(true)
  await desktop.confirmCloseWindow(false)
  expect(await desktop.getDefaultAppState()).toBe(get)
  await desktop.setDefaultAppExtensions(['md'])
  await desktop.restoreDefaultAppExtensions(['md'])
  await desktop.queryCustomExtension('.html', true)
  await desktop.removeCustomExtension('html')
  await desktop.completeDefaultAppOnboarding()
  await unlisten()
  await unlistenClose()
  expect(invoke.mock.calls).toEqual([
    ['get_server_info'],
    ['plugin:event|listen', { event: 'folio://external-files-available', handler: 23, target: { kind: 'Any' } }],
    ['plugin:event|listen', { event: 'folio://window-close-requested', handler: 23, target: { kind: 'Any' } }],
    ['get_pending_external_files'],
    ['ack_external_files', { upToSeq: 42 }],
    ['set_unsaved_external_state', { dirty: true }],
    ['confirm_close_window', { exitApp: false }],
    ['get_default_app_state'],
    ['set_default_app_extensions', { extensions: ['md'] }],
    ['restore_default_app_extensions', { extensions: ['md'] }],
    ['query_custom_extension', { extension: '.html', remember: true }],
    ['remove_custom_extension', { extension: 'html' }],
    ['complete_default_app_onboarding'],
    ['plugin:event|unlisten', { event: 'folio://external-files-available', eventId: 17 }],
    ['plugin:event|unlisten', { event: 'folio://window-close-requested', eventId: 17 }],
  ])
  expect(unregisterListener.mock.calls).toEqual([
    ['folio://external-files-available', 17], ['folio://window-close-requested', 17],
  ])
  expect(unregisterCallback).toHaveBeenCalledWith(23)
})

it.each(THEME_CATALOG.map(theme => theme.id))('%s default-app labels and states meet 4.5:1 contrast', theme => {
  const { ratio } = themeContrast(theme)
  expect(ratio('--ink', '--surface')).toBeGreaterThanOrEqual(4.5)
  expect(ratio('--secondary', '--surface')).toBeGreaterThanOrEqual(4.5)
  expect(ratio('--ink', '--panel')).toBeGreaterThanOrEqual(4.5)
  expect(ratio('--text-selected', '--selected')).toBeGreaterThanOrEqual(4.5)
  expect(ratio('--ink', '--selected')).toBeGreaterThanOrEqual(4.5)
  expect(ratio('--ink-on-button', '--accent')).toBeGreaterThanOrEqual(4.5)
  expect(ratio('--ink-on-button', '--accent-hover')).toBeGreaterThanOrEqual(4.5)
})
