import { readFileSync } from 'node:fs'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from '../App'
import { FileTree } from '../components/FileTree'
import { TagExplorer } from '../components/TagExplorer'
import { createWorkbenchStore, WorkbenchContext, type WorkbenchStore } from '../store/workbenchStore'
import { alpha, beta, fakeBackend, file, rootNode, trashItem } from './fixtures'
import type { TreeNode } from '../types/api'

const stores: WorkbenchStore[] = []
const viewport = Object.getOwnPropertyDescriptor(window, 'innerWidth')!
const resize = (value: number) => Object.defineProperty(window, 'innerWidth', { configurable: true, value })
afterEach(() => {
  stores.splice(0).forEach(store => store.dispose())
  Object.defineProperty(window, 'innerWidth', viewport)
  vi.restoreAllMocks()
})

async function start(backend = fakeBackend(), component = <App />) {
  const store = createWorkbenchStore(backend.client)
  stores.push(store)
  await store.getState().bootstrap()
  return { store, backend, ...render(<WorkbenchContext.Provider value={store}>{component}</WorkbenchContext.Provider>) }
}

function luminance(hex: string) {
  const channels = hex.match(/[\da-f]{2}/gi)!.map(pair => parseInt(pair, 16) / 255)
    .map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4)
  return .2126 * channels[0] + .7152 * channels[1] + .0722 * channels[2]
}

const themeCss = readFileSync('src/styles/themes.css', 'utf8')
it.each(['native', 'paper', 'pro', 'graphite'])('meets WCAG AA text contrast in %s', theme => {
  const block = themeCss.match(new RegExp(`:root\\[data-theme="${theme}"\\]\\s*\\{([^}]+)`))![1]
  const token = (name: string): string => {
    const value = block.match(new RegExp(`--${name}:\\s*(#[\\da-f]{6});`, 'i'))?.[1] ??
      themeCss.match(new RegExp(`--${name}:\\s*var\\(--([a-z-]+)\\);`))?.[1]
    if (!value) throw new Error(`Missing token --${name} in ${theme}`)
    return value.startsWith('#') ? value : token(value)
  }
  const contrast = (fg: string, bg: string) => {
    const values = [luminance(token(fg)), luminance(token(bg))]
    expect((Math.max(...values) + .05) / (Math.min(...values) + .05), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5)
  }
  contrast('text-selected', 'bg-selected')
  for (const bg of ['bg-surface', 'bg-sidebar']) {
    contrast('text-muted', bg)
    contrast('warning', bg)
  }
  contrast('warning', 'warning-bg')
  expect(new Set(['border', 'border-interactive', 'border-strong', 'text-muted'].map(token)).size).toBe(4)
})

it('uses named containers for stage, TXT and Diff and reserves space for the short-window rail controls', () => {
  const layout = readFileSync('src/styles/layout.css', 'utf8')
  const prose = readFileSync('src/styles/prose.css', 'utf8')
  const components = readFileSync('src/styles/components.css', 'utf8')
  expect(layout).toMatch(/\.stage\s*\{[^}]*container: stage \/ inline-size/)
  expect(layout).toMatch(/@container stage \(width < 680px\)\s*\{[^}]*grid-template-rows:\s*repeat\(2/)
  expect(prose).toMatch(/\.document-body\s*\{[^}]*container: prose \/ inline-size/)
  expect(prose).toMatch(/@container prose \(width < 520px\)\s*\{[^}]*\.txt-field\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\)/)
  expect(prose).toMatch(/\.diff-view\s*\{[^}]*container: diff \/ inline-size/)
  expect(prose).toMatch(/@container diff \(width < 640px\)\s*\{[^}]*\.diff-pair\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\)/)
  expect(prose).toMatch(/\.diff-cell code\s*\{[^}]*overflow: auto hidden; white-space: pre/)
  expect(prose).toMatch(/data-theme="paper"\] \.workbench\[data-font="auto"\].*font-family:/)
  expect(components).toMatch(/\.rail-main\s*\{[^}]*min-height: 0; overflow: auto/)
  expect(components).toMatch(/\.dialog-backdrop\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\)/)
  expect(components).toMatch(/\.rail-bottom\s*\{[^}]*flex: none/)
  expect(readFileSync('src/styles/tokens.css', 'utf8')).toMatch(/--control: 28px;\s*--control-compact: 24px;/)
})

it('distinguishes a filtered tag list from a workspace with no tags', async () => {
  const { store } = await start(fakeBackend(), <TagExplorer />)
  const input = screen.getByRole('textbox', { name: '筛选标签' })
  fireEvent.change(input, { target: { value: 'missing' } })
  expect(screen.getByRole('status')).toHaveTextContent('没有匹配的标签')
  fireEvent.click(screen.getByRole('button', { name: '清除筛选' }))
  expect(input).toHaveValue('')
  expect(input).toHaveFocus()
  expect(screen.getByRole('button', { name: /research/ })).toBeVisible()
  act(() => store.setState({ tags: [] }))
  expect(screen.getByText(/当前工作区尚无标签/)).toBeVisible()
  expect(screen.queryByRole('button', { name: '清除筛选' })).toBeNull()
})

it('shows trash loading even with a zero count, then shows the error and retries', async () => {
  const { store, backend } = await start()
  let resolve!: (value: Response) => void
  backend.on('trash/list', () => new Promise<Response>(done => { resolve = done }))
  act(() => store.setState({ trashCount: 0 }))
  fireEvent.click(screen.getByRole('button', { name: '回收站' }))
  const panel = within(screen.getByRole('complementary', { name: '回收站' }))
  expect(panel.getByRole('status')).toHaveTextContent('正在读取回收站')
  expect(store.getState().trashStatus).toBe('loading')
  await act(async () => resolve(Response.json({ error: '暂时无法读取' }, { status: 500 })))
  expect(panel.getByRole('alert')).toHaveTextContent('暂时无法读取')
  expect(store.getState().trashStatus).toBe('error')
  backend.on('trash/list', () => ({ items: [trashItem] }))
  fireEvent.click(panel.getByRole('button', { name: '重试' }))
  expect(await panel.findByRole('button', { name: '恢复 Removed.md' })).toBeVisible()
  expect(store.getState()).toMatchObject({ trashStatus: 'ready', trashError: null, trashCount: 1 })
  expect(backend.requests('trash/list')).toHaveLength(2)
})

it('keeps the newest trash response when an older request finishes later', async () => {
  const { backend, store } = await start()
  let completeOld!: (value: { items: typeof trashItem[] }) => void
  backend.on('trash/list', () => new Promise(resolve => { completeOld = resolve }))
  fireEvent.click(screen.getByRole('button', { name: '回收站' }))
  backend.on('trash/list', () => ({ items: [] }))
  await act(() => store.getState().refreshTrash())
  expect(screen.getByText('回收站为空')).toBeVisible()
  await act(async () => { completeOld({ items: [trashItem] }) })
  expect(store.getState()).toMatchObject({ trashStatus: 'ready', trash: [], trashCount: 0 })
  expect(screen.getByText('回收站为空')).toBeVisible()
})

it('consumes one Escape for each layer in the required order', async () => {
  resize(600)
  const { container, store } = await start()
  const press = (key: string, modifiers = {}) =>
    fireEvent.keyDown(document.activeElement ?? window, { key, ...modifiers })
  press('f', { ctrlKey: true })
  expect(screen.getByRole('textbox', { name: '文内查找' })).toHaveFocus()
  fireEvent.click(screen.getByRole('button', { name: '文件' }))
  press('k', { metaKey: true })
  expect(screen.getByRole('dialog', { name: '搜索与命令' })).toBeVisible()
  press('Escape')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(container.querySelector('.reader-find')).toBeInTheDocument()
  expect(container.querySelector('.drawer-scrim')).toBeInTheDocument()
  press('Escape')
  expect(container.querySelector('.reader-find')).toBeNull()
  expect(container.querySelector('.drawer-scrim')).toBeInTheDocument()
  press('Escape')
  expect(container.querySelector('.drawer-scrim')).toBeNull()

  act(() => store.getState().setZenMode(true))
  press('f', { metaKey: true })
  expect(screen.getByRole('textbox', { name: '文内查找' })).toHaveFocus()
  press('Escape')
  expect(screen.queryByRole('textbox', { name: '文内查找' })).toBeNull()
  expect(store.getState().zenMode).toBe(true)
  press('Escape')
  expect(store.getState().zenMode).toBe(false)
})

it('uses visible drawer state for ARIA, isolates the main area, and restores focus to either trigger', async () => {
  resize(620)
  const { container } = await start(fakeBackend({ sidebarClosed: false, outlineOpen: true }))
  const stage = container.querySelector('.work-area')
  const files = screen.getByRole('button', { name: '文件' })
  const inspector = screen.getByRole('button', { name: '切换检查器' })
  for (const [trigger, id, closeName] of [[files, 'folio-sidebar', '隐藏侧栏'], [inspector, 'folio-inspector', '隐藏检查器']] as const) {
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toHaveAttribute('aria-controls', id)
    expect(document.getElementById(id)).not.toBeVisible()
    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(document.getElementById(id)).toBeVisible()
    expect(stage).toHaveAttribute('inert')
    const close = screen.getByRole('button', { name: closeName })
    expect(close).toHaveFocus()
    fireEvent.click(close)
    expect(stage).not.toHaveAttribute('inert')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toHaveFocus()
  }
})

it('scrolls the programmatically activated tab and uses draft-safe middle-click closing', async () => {
  const { store } = await start()
  await act(() => store.getState().openDoc(beta))
  const tab = screen.getByRole('tab', { name: 'Alpha.md' })
  const scroll = vi.fn()
  tab.scrollIntoView = scroll
  await act(() => store.getState().openDoc(alpha))
  expect(scroll).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest', behavior: 'smooth' })
  const list = screen.getByRole('tablist')
  expect(list.querySelectorAll('[tabindex="0"]')).toHaveLength(1)
  expect(within(list).getByRole('button', { name: '关闭 Alpha.md' })).toHaveAttribute('tabindex', '-1')
  act(() => store.getState().edit(alpha, 'unsaved text'))
  expect(fireEvent.mouseDown(tab, { button: 1 })).toBe(false)
  fireEvent(tab, new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }))
  const confirm = within(screen.getByRole('dialog', { name: '关闭标签页' }))
  expect(store.getState().tabs.find(item => item.id === alpha)?.text).toBe('unsaved text')
  fireEvent.click(confirm.getByRole('button', { name: '取消' }))
  expect(tab).toBeVisible()
  fireEvent(tab, new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }))
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '关闭标签页' })))
  expect(screen.queryByRole('tab', { name: 'Alpha.md' })).toBeNull()
  expect(store.getState().listDrafts().find(draft => draft.docId === alpha)?.text).toBe('unsaved text')
})

it('caps indentation while exposing the real depth and moving a single tree tab stop', async () => {
  const segments = Array.from({ length: 9 }, (_, i) => '层' + (i + 1))
  const path = segments.join('/') + '/Deep.md'
  const deep = file('default:' + path)
  const branch = segments.reduceRight<TreeNode>((child, name, i) => ({
    type: 'folder', rootId: 'default', name, relPath: segments.slice(0, i + 1).join('/'), children: [child],
  }), deep)
  const { store } = await start(fakeBackend(), <FileTree />)
  act(() => store.setState({ tree: [{ ...rootNode(), children: [branch] }] }))
  const tree = within(screen.getByRole('tree', { name: '文件列表' }))
  fireEvent.change(screen.getByRole('textbox', { name: '筛选文件树' }), { target: { value: 'Deep' } })
  const leaf = tree.getByRole('treeitem', { name: 'Deep.md' })
  expect(leaf).toHaveAttribute('aria-level', '11')
  expect(leaf).toHaveAttribute('aria-selected', 'false')
  expect(leaf).toHaveAttribute('title', path)
  expect(leaf.closest<HTMLElement>('.tree-row')!.style.getPropertyValue('--depth')).toBe('6')
  act(() => tree.getByRole('treeitem', { name: 'Notes' }).focus())
  fireEvent.keyDown(document.activeElement!, { key: 'End' })
  expect(leaf).toHaveFocus()
  fireEvent.keyDown(leaf, { key: 'ArrowLeft' })
  const parent = tree.getByRole('treeitem', { name: '层9' })
  expect(parent).toHaveFocus()
  expect(parent).toHaveAttribute('aria-expanded', 'true')
  expect([...screen.getByRole('tree').querySelectorAll('[tabindex="0"]')]).toEqual([parent])
  expect(tree.getByRole('button', { name: 'Deep.md 的操作' })).toHaveAttribute('tabindex', '-1')
  fireEvent.keyDown(parent, { key: 'ArrowRight' })
  fireEvent.keyDown(leaf, { key: 'F10', shiftKey: true })
  const menu = within(screen.getByRole('menu', { name: 'Deep.md 的操作' }))
  expect(menu.getByRole('menuitem', { name: '收藏文档' })).toHaveFocus()
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  expect(leaf).toHaveFocus()
})

it('labels filename and body hits and keeps the listbox free of nested buttons', async () => {
  const backend = fakeBackend()
  backend.on('search', ({ query }) => ({
    query, totalDocs: 2, totalMatches: 3, truncated: false,
    results: [
      { ...file(alpha), rootName: 'Notes', filenameMatch: true, matchCount: 0, matches: [] },
      { ...file(beta), rootName: 'Notes', filenameMatch: false, matchCount: query ? 3 : 0,
        matches: query ? [{ lineNumber: 2, line: 'First', sectionTitle: '' }, { lineNumber: 3, line: 'Next', sectionTitle: '' }] : [] },
    ],
  }))
  await start(backend)
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
  const input = screen.getByRole('combobox', { name: '搜索文档或命令' })
  const list = within(screen.getByRole('listbox'))
  expect(await list.findByRole('option', { name: /Alpha/ })).not.toHaveTextContent(/匹配/)
  expect(list.getByRole('option', { name: /Beta/ })).not.toHaveTextContent(/匹配/)
  fireEvent.change(input, { target: { value: 'folder' } })
  expect(await list.findByRole('option', { name: /路径匹配/ })).toHaveTextContent('folder/Alpha.md')
  fireEvent.change(input, { target: { value: 'Alpha' } })
  expect(await list.findByRole('option', { name: /文件名匹配/ })).toHaveTextContent('Alpha.md')
  expect(list.getByRole('option', { name: /Beta/ })).toHaveTextContent('3 处匹配')
  expect(list.queryByRole('button')).toBeNull()
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  fireEvent.keyDown(input, { key: 'ArrowRight', altKey: true })
  expect(list.getByRole('option', { name: /Next/ })).toHaveTextContent('L3')
  fireEvent.keyDown(input, { key: 'ArrowLeft', altKey: true })
  expect(list.queryByRole('option', { name: /Next/ })).toBeNull()
})
