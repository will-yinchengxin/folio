import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from '../App'
import { TooltipLayer } from '../components/TooltipLayer'
import { createWorkbenchStore, WorkbenchContext } from '../store/workbenchStore'
import { fakeBackend } from './fixtures'

const tooltip = () => screen.queryByRole('tooltip')
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms))

function fixture() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  function controls(showSearch: boolean) {
    return <div className="panel-scroll" style={{ overflow: 'hidden' }}>
      {showSearch && <button aria-label="搜索" aria-describedby="search-help" data-tooltip="搜索文档"
        data-tooltip-shortcut="⌘K" data-tooltip-pos="right"><svg /></button>}
      <span id="search-help">打开命令面板</span>
      <button data-tooltip="偏好设置">偏好设置</button>
      <TooltipLayer />
    </div>
  }
  const view = render(controls(true))
  return {
    search: screen.getByRole('button', { name: '搜索' }),
    prefs: screen.getByRole('button', { name: '偏好设置' }),
    removeSearch: () => view.rerender(controls(false)),
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('delays the first hover, portals one shortcut tooltip and switches instantly between nearby buttons', () => {
  const { search, prefs } = fixture()
  const icon = search.querySelector('svg')!
  fireEvent.pointerOver(icon)
  advance(119)
  expect(tooltip()).toBeNull()
  advance(1)
  const overlay = screen.getByRole('tooltip')
  expect(overlay.parentElement).toBe(document.body)
  expect(overlay).toHaveTextContent('搜索文档')
  expect(overlay.querySelector('kbd')).toHaveTextContent('⌘K')
  expect(search).toHaveAttribute('aria-describedby', `search-help ${overlay.id}`)

  fireEvent.pointerOut(icon, { relatedTarget: search })
  fireEvent.pointerOver(search, { relatedTarget: icon })
  expect(tooltip()).toBe(overlay)
  fireEvent.pointerOut(search, { relatedTarget: prefs })
  expect(tooltip()).toBeNull()
  expect(search).toHaveAttribute('aria-describedby', 'search-help')
  advance(249)
  fireEvent.pointerOver(prefs, { relatedTarget: search })
  expect(screen.getByRole('tooltip')).toHaveTextContent('偏好设置')
  expect(screen.getAllByRole('tooltip')).toHaveLength(1)

  fireEvent.pointerOut(prefs)
  advance(251)
  fireEvent.pointerOver(search)
  expect(tooltip()).toBeNull()
  advance(120)
  expect(screen.getByRole('tooltip')).toHaveTextContent('搜索文档')
})

it.each(['pointerdown', 'click', 'Escape', 'scroll', 'blur'] as const)('dismisses on %s without leaving a pending hover', event => {
  const { search } = fixture()
  const dismiss = {
    pointerdown: () => fireEvent.pointerDown(search),
    click: () => fireEvent.click(search),
    Escape: () => fireEvent.keyDown(search, { key: 'Escape' }),
    scroll: () => fireEvent.scroll(search.parentElement!),
    blur: () => fireEvent.blur(window),
  }[event]
  fireEvent.pointerOver(search)
  dismiss()
  advance(120)
  expect(tooltip()).toBeNull()
  fireEvent.pointerOver(search)
  advance(120)
  expect(tooltip()).toBeInTheDocument()
  dismiss()
  expect(tooltip()).toBeNull()
})

it('shows on keyboard focus and clears when focus moves or the trigger is removed', async () => {
  const { search, prefs, removeSearch } = fixture()
  fireEvent.pointerDown(search)
  act(() => search.focus())
  expect(tooltip()).toBeNull()
  fireEvent.keyDown(search, { key: 'Tab' })
  act(() => prefs.focus())
  expect(tooltip()).toHaveTextContent('偏好设置')
  act(() => prefs.blur())
  expect(tooltip()).toBeNull()

  act(() => search.focus())
  expect(tooltip()).toHaveTextContent('搜索文档')
  await act(async () => removeSearch())
  expect(tooltip()).toBeNull()
})

it.each([
  ['right', new DOMRect(990, 2, 28, 28), 882, 8],
  ['left', new DOMRect(4, 360, 28, 28), 40, 359],
  ['bottom', new DOMRect(2, 734, 28, 28), 8, 696],
  ['top', new DOMRect(490, 2, 28, 28), 454, 38],
] as const)('flips the preferred %s side and clamps to the viewport', (side, rect, x, y) => {
  const { search } = fixture()
  search.dataset.tooltipPos = side
  vi.spyOn(search, 'getBoundingClientRect').mockReturnValue(rect)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 30))
  act(() => search.focus())
  expect(tooltip()).toHaveStyle({ left: `${x}px`, top: `${y}px` })
})

it('labels every activity and file toolbar button without a native tooltip', async () => {
  const store = createWorkbenchStore(fakeBackend().client)
  await store.getState().bootstrap()
  const { container, unmount } = render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
  try {
    const rail = within(screen.getByRole('navigation', { name: '工作台导航' }))
    const activityNames = ['文件', '搜索', '标签', '待办', '图片', '回收站', '挂载目录', '外观主题', '快捷键速查', '偏好设置']
    expect(rail.getAllByRole('button')).toHaveLength(activityNames.length)
    for (const name of activityNames) {
      const control = rail.getByRole('button', { name })
      expect(control).toHaveAttribute('aria-label', name)
      expect(control).toHaveAttribute('data-tooltip', name === '图片' ? '图片库' : name)
      expect(control).toHaveAttribute('data-tooltip-pos', 'right')
      expect(control).not.toHaveAttribute('title')
    }
    expect(rail.getByRole('button', { name: '搜索' })).toHaveAttribute('data-tooltip-shortcut', '⌘K')

    const toolbar = within(container.querySelector<HTMLElement>('.sidebar .panel-heading .toolbar')!)
    const sidebarNames = ['新建文档', '今日笔记', '挂载目录', '打包导出', '导入分享包', '隐藏侧栏']
    expect(toolbar.getAllByRole('button')).toHaveLength(sidebarNames.length)
    for (const name of sidebarNames) {
      const control = toolbar.getByRole('button', { name })
      expect(control).toHaveAttribute('aria-label', name)
      expect(control).toHaveAttribute('data-tooltip', name)
      expect(control).toHaveAttribute('data-tooltip-pos', 'bottom')
      expect(control).not.toHaveAttribute('title')
    }
    expect(toolbar.getByRole('button', { name: '隐藏侧栏' })).toHaveAttribute('data-tooltip-shortcut', '⌘B')
    expect(toolbar.getByRole('button', { name: '今日笔记' })).toHaveAttribute('data-tooltip-shortcut', '⌘⇧D')
  } finally {
    unmount()
    store.dispose()
  }
})
