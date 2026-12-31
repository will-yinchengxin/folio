import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from '../App'
import { externalDiff } from '../features/diff/externalDiff'
import { createDraftStore, draftPrefix } from '../store/drafts'
import { createWorkbenchStore, WorkbenchContext, type WorkbenchStore } from '../store/workbenchStore'
import type { DocumentResult, ExternalOpenPayload, PendingExternalFiles } from '../types/api'
import { defaultAppState, desktopFixture } from './desktopFixtures'
import { alpha, beta, bootstrapResponse, docResponse, fakeBackend } from './fixtures'

const notes = { docId: 'ext:notes', path: '/Users/lee/Desktop/Imported.md', name: 'Imported.md', error: null, generation: 1 } as const
const log = { docId: 'ext:log', path: '/tmp/debug.log', name: 'debug.log', error: null, generation: 2 } as const
const txt = { docId: 'ext:txt', path: '/private/tmp/Other/Notes.txt', name: 'Notes.txt', error: null, generation: 3 } as const
const invalid = { docId: null, path: '/tmp/binary.md', name: null, error: '无法打开文件：无效的 UTF-8 文本', generation: null }
const diskDoc = (file: typeof notes | typeof log | typeof txt, text: string, version = 'v1') => {
  const result = docResponse(file.docId, text, version)
  return { ...result, doc: { ...result.doc, name: file.name, rootId: 'external', rootName: '外部文件',
    relPath: file.name, source: 'external' as const, externalPath: file.path,
    ...(file === log ? { kind: 'code' as const, ext: '.log' } :
      file === txt ? { kind: 'structured-txt' as const, ext: '.txt' } : {}) } }
}

let store: WorkbenchStore
afterEach(() => store?.dispose())

function launch(files: Omit<ExternalOpenPayload, 'seq'>[] = [], options: {
  strict?: boolean
  openedOnLaunch?: boolean
  setup?(backend: ReturnType<typeof fakeBackend>, host: ReturnType<typeof desktopFixture>): void
} = {}) {
  const backend = fakeBackend()
  const host = desktopFixture(defaultAppState(), { files, openedOnLaunch: options.openedOnLaunch ?? true })
  backend.on('bootstrap', () => {
    host.order.push('bootstrap')
    const bootstrap = bootstrapResponse({ outlineOpen: true, inspectorTab: 'backlinks', openTabs: [notes.docId, alpha],
      pinnedTabs: [notes.docId], lastDocId: notes.docId })
    bootstrap.workspace.recentDocs = [notes.docId, alpha]
    bootstrap.workspace.starredDocs = [notes.docId]
    return bootstrap
  })
  backend.docs.set(notes.docId, diskDoc(notes, '# 外部笔记\n\n## 外部章节\n\n第一版'))
  backend.docs.set(log.docId, diskDoc(log, '# 日志'))
  backend.on('doc/check', ({ docId }) => {
    const doc = backend.docs.get(docId)?.doc
    return doc ? { docId, exists: true, version: doc.version, mtimeMs: doc.mtimeMs, readOnly: doc.readOnly } :
      { docId, exists: false, version: null, mtimeMs: null }
  })
  backend.on('doc/external/close', () => ({ ok: true, closed: true }))
  backend.on('system/reveal', () => ({ ok: true }))
  backend.on('doc/save', ({ docId, text, version }) => {
    const doc = backend.docs.get(docId)!
    if (doc.doc.version !== version) return Response.json({ error: '磁盘版本已变化', code: 'CONFLICT' }, { status: 409 })
    const saved = { ...doc, doc: { ...doc.doc, text, version: version + '-saved' } }
    backend.docs.set(docId, saved)
    return saved
  })
  options.setup?.(backend, host)
  store = createWorkbenchStore(backend.client, undefined, true)
  const app = <WorkbenchContext.Provider value={store}><App runtime={host.runtime} /></WorkbenchContext.Provider>
  const view = render(options.strict ? <StrictMode>{app}</StrictMode> : app)
  return { backend, host, view, app }
}

const externalImageSource = [
  '# 外部图片', '', '## 图片章节', '', '![相对](./assets/pic.png)', '', '![绝对](</Users/lee/Desktop/assets/中文 截图.png>)', '',
  '![本机](file://localhost/Users/lee/Desktop/assets/local.png)', '',
  '![集中资源](folio-asset://0123456789abcdef.png)', '', '![目录外](file:///etc/passwd)',
].join('\n')
const externalImagePaths = ['./assets/pic.png', 'assets/中文 截图.png', 'assets/local.png']

function expectImageUrl(image: Element, docId: string, path: string, generation?: number) {
  const src = image.getAttribute('src') ?? ''
  expect(src).toContain('docId=' + encodeURIComponent(docId))
  const url = new URL(src, window.location.href)
  expect(url.pathname).toBe('/api/v1/assets/raw')
  expect(url.searchParams.get('docId')).toBe(docId)
  expect(url.searchParams.get('path')).toBe(path)
  expect(url.searchParams.get('token')).toBe('test')
  expect(url.searchParams.get('generation')).toBe(generation === undefined ? null : String(generation))
}

it('scopes read, split and lightbox images to their external tab and refreshes them on reopen', async () => {
  const { backend, host, view } = launch([txt, notes], { setup: server => {
    server.docs.set(notes.docId, diskDoc(notes, externalImageSource))
    server.docs.set(txt.docId, diskDoc(txt, [
      '# 外部文本', '![相对](./assets/pic.png)', '附件: ![绝对](/tmp/Other/assets/pic%25.png)',
      '![本机](file:///private/tmp/Other/assets/local.png)', '![集中资源](folio-asset://0123456789abcdef.png)',
    ].join('\n')))
  } })
  const reader = () => view.container.querySelector('.canvas-reader')!
  const image = (alt: string) => within(reader() as HTMLElement).getByAltText(alt)
  const preview = (alt: string, docId: string, path: string, generation: number) => {
    fireEvent.click(image(alt))
    const dialog = within(screen.getByRole('dialog', { name: alt }))
    expectImageUrl(dialog.getByRole('img'), docId, path, generation)
    expect(dialog.getByRole('button', { name: '复制图片引用' })).toBeEnabled()
    fireEvent.click(dialog.getByRole('button', { name: '关闭预览' }))
  }
  await screen.findByRole('heading', { name: '外部图片' })
  expectImageUrl(image('相对'), notes.docId, externalImagePaths[0], notes.generation)
  expectImageUrl(image('绝对'), notes.docId, externalImagePaths[1], notes.generation)
  expectImageUrl(image('本机'), notes.docId, externalImagePaths[2], notes.generation)
  expect(image('绝对')).toHaveAttribute('data-asset-src', externalImagePaths[1])
  expect(reader().querySelectorAll('img')).toHaveLength(3)
  expect(reader()).toHaveTextContent('集中资源')
  expect(reader()).toHaveTextContent('目录外')
  preview('绝对', notes.docId, externalImagePaths[1], notes.generation)

  const transfer = { files: [new File(['image'], 'upload.png', { type: 'image/png' })], items: [] }
  const actions = within(screen.getByRole('group', { name: '图片章节 的操作' }))
  fireEvent.click(actions.getByRole('button', { name: '追加内容' }))
  const inline = screen.getByRole('textbox', { name: '追加内容' })
  expect(fireEvent.paste(inline, { clipboardData: transfer })).toBe(false)
  expect(fireEvent.drop(inline, { dataTransfer: transfer })).toBe(false)
  expect(inline).toHaveValue('')
  expect(screen.queryByRole('button', { name: '插入图片' })).not.toBeInTheDocument()
  fireEvent.keyDown(inline, { key: 'Escape' })

  fireEvent.click(screen.getByRole('button', { name: '分栏' }))
  const editor = await screen.findByRole('textbox', { name: '文档编辑器' })
  preview('相对', notes.docId, externalImagePaths[0], notes.generation)
  expect(fireEvent.paste(editor, { clipboardData: transfer })).toBe(false)
  expect(fireEvent.drop(editor, { dataTransfer: transfer })).toBe(false)
  expect(screen.getByText('外部文件不支持上传图片')).toBeVisible()
  expect(screen.queryByRole('button', { name: /插入图片|上传图片/ })).not.toBeInTheDocument()
  expect(backend.requests('assets/upload')).toEqual([])
  expect(store.getState().tabs.find(tab => tab.id === notes.docId)).toMatchObject({ text: externalImageSource, dirty: false })

  fireEvent.click(screen.getByRole('tab', { name: 'Notes.txt · 外部' }))
  await screen.findByRole('heading', { name: '外部文本' })
  expectImageUrl(image('相对'), txt.docId, './assets/pic.png', txt.generation)
  expectImageUrl(image('绝对'), txt.docId, 'assets/pic%.png', txt.generation)
  expectImageUrl(image('本机'), txt.docId, 'assets/local.png', txt.generation)
  expect(reader().querySelectorAll('img')).toHaveLength(3)
  expect(reader()).toHaveTextContent('集中资源')
  preview('相对', txt.docId, './assets/pic.png', txt.generation)
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  const writeText = vi.fn(async (_text: string) => {})
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  try {
    fireEvent.click(image('绝对'))
    const lightbox = within(screen.getByRole('dialog', { name: '绝对' }))
    fireEvent.click(lightbox.getByRole('button', { name: '复制图片引用' }))
    expect(writeText).toHaveBeenCalledExactlyOnceWith('![绝对](assets/pic%25.png)')
    await screen.findByText('已复制')
    fireEvent.click(lightbox.getByRole('button', { name: '关闭预览' }))
  } finally {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
    else Reflect.deleteProperty(navigator, 'clipboard')
  }

  fireEvent.click(screen.getByRole('tab', { name: 'Imported.md · 外部' }))
  const oldSrc = image('相对').getAttribute('src')
  act(() => store.getState().closeTab(notes.docId))
  expect(backend.requests('doc/external/close')).toContainEqual({ docId: notes.docId, generation: notes.generation })
  act(() => host.emit([{ ...notes, generation: 4 }]))
  await screen.findByRole('heading', { name: '外部图片' })
  expectImageUrl(image('相对'), notes.docId, './assets/pic.png', 4)
  expect(image('相对')).not.toHaveAttribute('src', oldSrc)
  preview('相对', notes.docId, './assets/pic.png', 4)
})

it('closes an open lightbox when the same external document gets a new grant', async () => {
  const { host } = launch([notes], { setup: server => {
    server.docs.set(notes.docId, diskDoc(notes, externalImageSource))
  } })
  fireEvent.click(await screen.findByAltText('相对'))
  const dialog = screen.getByRole('dialog', { name: '相对' })
  expectImageUrl(within(dialog).getByRole('img'), notes.docId, './assets/pic.png', notes.generation)
  act(() => host.emit([{ ...notes, generation: 8 }]))
  await waitFor(() => expect(dialog).not.toBeInTheDocument())
  const current = screen.getByAltText('相对')
  expectImageUrl(current, notes.docId, './assets/pic.png', 8)
  fireEvent.click(current)
  expectImageUrl(within(screen.getByRole('dialog', { name: '相对' })).getByRole('img'), notes.docId, './assets/pic.png', 8)
})

function blobText(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(blob)
  })
}

function mockRichClipboard() {
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  const clipboardItem = Object.getOwnPropertyDescriptor(globalThis, 'ClipboardItem')
  class Item { constructor(readonly data: Record<string, Blob | Promise<Blob>>) {} }
  const write = vi.fn(async (_items: Item[]) => {})
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } })
  Object.defineProperty(globalThis, 'ClipboardItem', { configurable: true, value: Item })
  function restoreClipboard() {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
    else Reflect.deleteProperty(navigator, 'clipboard')
    if (clipboardItem) Object.defineProperty(globalThis, 'ClipboardItem', clipboardItem)
    else Reflect.deleteProperty(globalThis, 'ClipboardItem')
  }
  return { write, restoreClipboard }
}

it('copies only document-local table images from an external grant without exposing the token', async () => {
  const png = 'data:image/png;base64,AAAA'
  const { backend } = launch([notes], { setup: server => {
    server.docs.set(notes.docId, diskDoc(notes, [
      '| 图片 |', '| --- |', '| ![本机](file:///Users/lee/Desktop/assets/a%20b.png) ![集中](folio-asset://0123456789abcdef.png) |',
    ].join('\n')))
    server.on('doc/read', ({ docId, imagePath }) => imagePath ? { image: png } : server.docs.get(docId)!)
  } })
  expectImageUrl(await screen.findByAltText('本机'), notes.docId, 'assets/a b.png', notes.generation)
  const { write, restoreClipboard } = mockRichClipboard()
  try {
    fireEvent.click(screen.getByRole('button', { name: '复制表格' }))
    await screen.findByText('已复制表格')
    const html = await blobText(await write.mock.calls[0][0][0].data['text/html'])
    expect(html).not.toMatch(/token=|\/api\/v1\/assets\/raw|\/api\/asset|data-asset-src|file:|folio-asset:/i)
    const doc = new DOMParser().parseFromString(html, 'text/html')
    expect(Array.from(doc.images, img => img.src)).toEqual([png])
    expect(doc.body.textContent).toContain('集中')
    expect(backend.requests('doc/read').filter(body => (body as { imagePath?: string }).imagePath !== undefined))
      .toEqual([{ docId: notes.docId, imagePath: 'assets/a b.png' }])
  } finally {
    restoreClipboard()
  }
})

it('keeps absolute, file URL and centralized images together in the workspace preview', async () => {
  launch([notes], { setup: server => {
    server.docs.set(alpha, docResponse(alpha, [
      '# 工作区图片', '', '![绝对](/tmp/notes/folder/assets/pic.png)',
      '![本机](file:///tmp/notes/folder/assets/local.png)', '![集中](folio-asset://0123456789abcdef.png)',
    ].join('\n')))
  } })
  await screen.findByRole('heading', { name: '外部笔记' })
  fireEvent.click(screen.getByRole('tab', { name: 'Alpha.md' }))
  expectImageUrl(await screen.findByAltText('绝对'), alpha, 'assets/pic.png')
  expectImageUrl(screen.getByAltText('本机'), alpha, 'assets/local.png')
  expectImageUrl(screen.getByAltText('集中'), alpha, 'folio-asset://0123456789abcdef.png')
})

it('uses authenticated external images in both the edit-mode print view and the menu print snapshot', async () => {
  const { view } = launch([notes], { setup: server => {
    server.docs.set(notes.docId, diskDoc(notes, externalImageSource))
  } })
  await screen.findByRole('heading', { name: '外部图片' })
  fireEvent.click(screen.getByRole('button', { name: '编辑' }))
  await screen.findByRole('textbox', { name: '文档编辑器' })
  const hidden = view.container.querySelector('.stage-canvas .print-only')!
  const checkImages = (article: Element) => {
    const images = Array.from(article.querySelectorAll('img'))
    expect(images).toHaveLength(3)
    images.forEach((image, i) => expectImageUrl(image, notes.docId, externalImagePaths[i], notes.generation))
    expect(article).toHaveTextContent('集中资源')
    expect(article).toHaveTextContent('目录外')
    expect(article.innerHTML).not.toMatch(/file:|folio-asset:/i)
  }
  window.dispatchEvent(new Event('beforeprint'))
  checkImages(hidden)
  window.dispatchEvent(new Event('afterprint'))
  expect(hidden).toBeEmptyDOMElement()

  let snapshot: Element | undefined
  const print = vi.spyOn(window, 'print').mockImplementation(() => {
    window.dispatchEvent(new Event('beforeprint'))
    snapshot = view.container.querySelector('.workbench > .print-only') ?? undefined
    window.dispatchEvent(new Event('afterprint'))
  })
  try {
    fireEvent.click(screen.getByRole('button', { name: '更多' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '打印或保存 PDF' }))
    await waitFor(() => expect(print).toHaveBeenCalledOnce())
    expect(snapshot).toHaveAttribute('data-doc-id', notes.docId)
    checkImages(snapshot!)
    expect(view.container.querySelector('.workbench > .print-only')).toBeNull()
    expect(hidden).toBeEmptyDOMElement()
  } finally {
    print.mockRestore()
    window.dispatchEvent(new Event('afterprint'))
  }
})

it('copies and downloads external images as data URLs using only normalized document-local reads', async () => {
  const png = 'data:image/png;base64,iVBORw0KGgo='
  const { backend } = launch([notes], { setup: server => {
    const doc = diskDoc(notes, externalImageSource)
    server.docs.set(notes.docId, doc)
    server.on('doc/read', ({ docId, imagePath }) => imagePath ? { image: png } : server.docs.get(docId)!)
  } })
  await screen.findByRole('heading', { name: '外部图片' })
  const choose = (label: string) => {
    fireEvent.click(screen.getByRole('button', { name: '更多' }))
    expect(screen.queryByRole('menuitem', { name: /导出标准 Markdown/ })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitem', { name: label }))
  }
  const assertEmbedded = (html: string) => {
    const root = new DOMParser().parseFromString(html, 'text/html')
    const images = (root.querySelector('main') ?? root.body).querySelectorAll('img')
    expect(Array.from(images, image => [image.alt, image.getAttribute('src')])).toEqual([
      ['相对', png], ['绝对', png], ['本机', png],
    ])
    expect(root.body.textContent).toContain('集中资源')
    expect(root.body.textContent).toContain('目录外')
    expect(html).not.toMatch(/file:|folio-asset:|\/api\/v1\/assets\/raw/i)
  }
  const { write, restoreClipboard } = mockRichClipboard()
  const create = vi.fn((_blob: Blob) => 'blob:external-export')
  const originalURL = globalThis.URL
  globalThis.URL = class extends originalURL {
    static override createObjectURL = create
    static override revokeObjectURL = vi.fn()
  }
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  try {
    choose('复制为富文本')
    await screen.findByText('已复制为富文本')
    expect(write).toHaveBeenCalledOnce()
    const [{ data }] = write.mock.calls[0][0]
    assertEmbedded(await blobText(await data['text/html']))
    expect(await blobText(await data['text/plain'])).toBe(externalImageSource)
    choose('导出 HTML')
    await waitFor(() => expect(click).toHaveBeenCalledOnce())
    expect(click.mock.contexts[0]).toHaveProperty('download', 'Imported.html')
    assertEmbedded(await blobText(create.mock.calls[0][0]))
    expect(backend.requests('doc/read').filter(body => (body as { imagePath?: string }).imagePath !== undefined)).toEqual(
      [...externalImagePaths, ...externalImagePaths].map(imagePath => ({ docId: notes.docId, imagePath })))
    expect(backend.requests('doc/export-markdown')).toEqual([])
  } finally {
    click.mockRestore()
    globalThis.URL = originalURL
    restoreClipboard()
  }
})

it('subscribes before bootstrapping, drains Finder launch files in order, and skips onboarding even with an invalid payload', async () => {
  const { host, backend, view } = launch([log, notes, invalid])
  const selected = await screen.findByRole('tab', { name: 'Imported.md · 外部', selected: true })
  expect(selected).toHaveAttribute('title', '~/Desktop/Imported.md')
  expect(screen.getByRole('tab', { name: 'debug.log · 外部' })).toBeInTheDocument()
  expect(await screen.findByRole('heading', { name: '外部笔记' })).toBeVisible()
  expect(screen.getByText(/binary\.md.*无效的 UTF-8/)).toBeInTheDocument()
  expect(store.getState().tabs.map(tab => tab.id)).toEqual([alpha, log.docId, notes.docId])
  expect(host.order).toEqual(['listen', 'bootstrap', 'pending', 'ack', 'default-apps'])
  expect(host.desktop.ackExternalFiles).toHaveBeenCalledExactlyOnceWith(3)
  expect(host.snapshot().files).toEqual([])
  expect(backend.requests('doc/read')).toEqual([{ docId: alpha }, { docId: log.docId }, { docId: notes.docId }])
  expect(screen.queryByRole('dialog', { name: '选择 Folio 默认打开的文件类型' })).not.toBeInTheDocument()
  view.unmount()
  await waitFor(() => expect(host.unlisten).toHaveBeenCalledOnce())
})

it('deduplicates hot opens, refreshes clean files, checks conflicts on focus and visibility, and saves with the compared version', async () => {
  const { host, backend } = launch([notes])
  await screen.findByRole('heading', { name: '外部笔记' })
  await act(async () => { store.getState().edit(notes.docId, '工作中的外部文字') })
  backend.docs.set(notes.docId, diskDoc(notes, '更改后的磁盘内容', 'v2'))
  fireEvent(window, new Event('focus'))
  fireEvent(document, new Event('visibilitychange'))
  fireEvent.click(await screen.findByRole('button', { name: '对比差异' }))
  const comparison = await screen.findByRole('region', { name: '内容差异' })
  expect(comparison).toHaveTextContent('更改后的磁盘内容')
  expect(comparison).toHaveTextContent('工作中的外部文字')
  expect(backend.requests('doc/diff')).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: '以比较版本覆盖' }))
  await waitFor(() => expect(backend.docs.get(notes.docId)?.doc.text).toBe('工作中的外部文字'))
  expect(backend.requests('doc/save')).toEqual([{ docId: notes.docId, text: '工作中的外部文字', version: 'v2', confirmEmpty: false }])
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '对照磁盘版本' })).not.toBeInTheDocument())
  fireEvent.click(screen.getByRole('tab', { name: 'Alpha.md' }))
  backend.docs.set(notes.docId, diskDoc(notes, '# Finder 更新', 'v3'))
  act(() => host.emit([notes, notes]))
  expect(await screen.findByRole('heading', { name: 'Finder 更新' })).toBeVisible()
  expect(screen.getAllByRole('tab', { name: 'Imported.md · 外部' })).toHaveLength(1)
  expect(screen.getByRole('tab', { name: 'Imported.md · 外部' })).toHaveAttribute('aria-selected', 'true')
  fireEvent.keyDown(window, { key: 'w', metaKey: true })
  await waitFor(() => expect(backend.requests('doc/external/close')).toEqual([{ docId: notes.docId, generation: notes.generation }]))
  expect(store.getState().history).not.toContain(notes.docId)
  expect(screen.queryByRole('tab', { name: 'Imported.md · 外部' })).not.toBeInTheDocument()
})

it('keeps external edits in the session while preserving split, outline jumps, export and Finder actions', async () => {
  const { backend, host } = launch([notes])
  await screen.findByRole('heading', { name: '外部笔记' })
  expect(document.querySelector('.tab-bar .star-toggle')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /收藏章节|仅收藏|反向链接/ })).not.toBeInTheDocument()
  expect(within(screen.getByRole('tree')).queryByRole('treeitem', { selected: true })).not.toBeInTheDocument()
  expect(screen.getByRole('navigation', { name: '文档路径' })).toHaveTextContent('~/Desktop/Imported.md')
  fireEvent.click(screen.getByRole('button', { name: '分栏' }))
  expect(await screen.findByRole('textbox', { name: '文档编辑器' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /插入图片|上传图片/ })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '外部章节' }))
  expect(store.getState().jump).toMatchObject({ docId: notes.docId, line: 3 })
  fireEvent.click(screen.getByRole('button', { name: '标签页操作 Imported.md' }))
  expect(screen.queryByRole('menuitem', { name: /固定|在文件树中定位|重命名|移动|删除/ })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('menuitem', { name: '在 Finder 中显示' }))
  expect(backend.requests('system/reveal')).toEqual([{ docId: notes.docId }])
  fireEvent.click(screen.getByRole('button', { name: '更多' }))
  expect(screen.queryByRole('menuitem', { name: /历史快照|导出标准 Markdown/ })).not.toBeInTheDocument()
  expect(screen.getByRole('menuitem', { name: '导出 HTML' })).toBeEnabled()
  expect(screen.getByRole('menuitem', { name: '打印或保存 PDF' })).toBeEnabled()
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })

  await act(async () => {
    const state = store.getState()
    await state.openDoc(beta)
    state.togglePin(beta)
    await state.openDoc(notes.docId)
    state.edit(notes.docId, '# 仅在当前会话')
    state.retryDrafts()
    state.togglePin(notes.docId)
    state.toggleStar(notes.docId)
    state.setDocPrefs(notes.docId, { stars: ['section'] })
    state.setModal({ type: 'history', docId: notes.docId })
  })
  const state = store.getState()
  expect(state.modal).toBeNull()
  expect(state.recent).toEqual([beta, alpha])
  expect(state.stars).toEqual([])
  expect(state.tabs.find(tab => tab.id === notes.docId)).toMatchObject({ dirty: true, text: '# 仅在当前会话' })
  expect(state.tabs.find(tab => tab.id === notes.docId)?.pinned).toBeFalsy()
  expect(state.listDrafts()).toEqual([])
  expect(Object.keys(localStorage).filter(key => key.includes('draft'))).toEqual([])
  const target = { docId: notes.docId, rootId: 'external', folderPath: '', name: notes.name }
  await expect(state.rename(target, 'renamed')).rejects.toThrow('外部文件不支持重命名')
  await expect(state.move(target, target)).rejects.toThrow('外部文件不支持移动')
  await expect(state.remove(target)).rejects.toThrow('外部文件不支持删除')
  await expect(state.restoreSnapshot(notes.docId, 'snapshot', 'v1', false)).rejects.toThrow('外部文件不支持恢复快照')
  await expect(state.api.uploadAsset(notes.docId, 'image.png', 'aW1hZ2U=')).rejects.toThrow('外部文件不支持')
  await expect(state.api.post('doc/history', { docId: notes.docId })).rejects.toThrow('外部文件不支持')
  for (const route of ['doc/rename', 'doc/move', 'doc/delete', 'doc/history', 'doc/restore', 'assets/upload']) {
    expect(backend.requests(route)).toEqual([])
  }
  expect(backend.requests('doc/backlinks')).not.toContainEqual({ docId: notes.docId })
  await waitFor(() => expect(backend.requests('prefs/update')).toContainEqual({
    preferences: { openTabs: [beta, alpha], pinnedTabs: [beta], lastDocId: beta }, recentDocs: [beta, alpha],
  }))
  expect(JSON.stringify(backend.requests('prefs/update'))).not.toContain('ext:')
  fireEvent.keyDown(window, { key: 'w', metaKey: true })
  const dialog = screen.getByRole('dialog', { name: '关闭标签页' })
  expect(dialog).toHaveTextContent('关闭此外部标签页将丢弃未保存的改动。')
  expect(backend.requests('doc/external/close')).toEqual([])
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
  expect(store.getState().tabs.find(tab => tab.id === notes.docId)?.dirty).toBe(true)
  fireEvent.keyDown(window, { key: 'w', metaKey: true })
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '关闭标签页' }))
  expect(backend.requests('doc/external/close')).toEqual([{ docId: notes.docId, generation: notes.generation }])
  act(() => host.emit([invalid]))
  expect(await screen.findByText(/binary\.md.*无效的 UTF-8/)).toBeVisible()
  expect(store.getState().tabs.map(tab => tab.id)).toEqual([beta, alpha])
})

it('ignores stale external drafts and retains a dirty tab in memory when its file disappears and returns', async () => {
  const drafts = createDraftStore()
  const content = { text: 'not durable', baseVersion: 'v1' }
  drafts.set(notes.docId, content)
  drafts.scheduleWrite(notes.docId, content)
  drafts.flush()
  expect(localStorage.length).toBe(0)
  localStorage.setItem(draftPrefix + notes.docId, JSON.stringify({ docId: notes.docId, ...content }))
  expect(drafts.get(notes.docId)).toBeNull()
  expect(drafts.legacyRecords()).toEqual([])

  const { backend } = launch([notes])
  await screen.findByRole('heading', { name: '外部笔记' })
  act(() => store.getState().edit(notes.docId, '仍在内存'))
  backend.docs.delete(notes.docId)
  fireEvent(document, new Event('visibilitychange'))
  expect(await screen.findByText(/磁盘上的原文件已被移动或删除/)).toBeVisible()
  expect(screen.queryByRole('button', { name: '另存为' })).not.toBeInTheDocument()
  expect(store.getState().tabs.find(tab => tab.id === notes.docId)?.text).toBe('仍在内存')
  backend.docs.set(notes.docId, diskDoc(notes, '重新出现', 'v2'))
  fireEvent(window, new Event('focus'))
  expect(await screen.findByRole('button', { name: '对比差异' })).toBeVisible()
})

it('aligns separated external edits and bounds the line diff for large changes', () => {
  const original = ['first', ...Array.from({ length: 8 }, (_, i) => 'context ' + i), 'last'].join('\n')
  const changed = original.replace('first', 'begin').replace('last', 'end')
  const result = externalDiff(original, changed)
  expect(result).toMatchObject({ added: 2, removed: 2 })
  expect(result?.hunks).toHaveLength(2)
  expect(externalDiff('a\r\n', 'a\n')?.hasChanges).toBe(false)
  expect(externalDiff('a\n', 'a')?.hasChanges).toBe(true)
  expect(externalDiff('old\n'.repeat(1001), 'new\n'.repeat(1001))).toBeNull()
})

function deferred<T>() {
  let resolve!: (result: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

it('pulls and acknowledges a failed Finder launch even if event registration fails', async () => {
  const { host } = launch([invalid], { setup: (_backend, fixture) => {
    fixture.desktop.listenExternalFilesAvailable.mockRejectedValueOnce(new Error('监听失败'))
  } })
  expect(await screen.findByText(/binary\.md.*无效的 UTF-8/)).toBeVisible()
  await waitFor(() => expect(host.desktop.ackExternalFiles).toHaveBeenCalledExactlyOnceWith(1))
  expect(host.desktop.getDefaultAppState).toHaveBeenCalledOnce()
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

it('keeps the current batch unacknowledged while processing it and coalesces repeated wakeups in StrictMode', async () => {
  const slowRead = deferred<DocumentResult>()
  const { host, backend } = launch([notes], { strict: true, setup: (server, fixture) => {
    server.on('doc/read', ({ docId }) => {
      fixture.order.push(`read:${docId}`)
      return docId === notes.docId ? slowRead.promise : server.docs.get(docId)!
    })
  } })
  await waitFor(() => expect(backend.requests('doc/read')).toContainEqual({ docId: notes.docId }))
  expect(host.availableListeners.size).toBe(1)
  expect(host.closeListeners.size).toBe(1)
  expect(backend.requests('bootstrap')).toHaveLength(1)
  expect(host.desktop.getPendingExternalFiles).toHaveBeenCalledOnce()
  act(() => {
    host.emit([log])
    host.wake()
    host.wake()
  })
  expect(host.desktop.getPendingExternalFiles).toHaveBeenCalledOnce()
  expect(host.desktop.ackExternalFiles).not.toHaveBeenCalled()
  expect(host.snapshot().files.map(file => file.seq)).toEqual([1, 2])
  await act(async () => { slowRead.resolve(backend.docs.get(notes.docId)!) })
  await waitFor(() => expect(host.desktop.ackExternalFiles.mock.calls).toEqual([[1], [2]]))
  expect(host.desktop.getPendingExternalFiles).toHaveBeenCalledTimes(2)
  expect(host.order.slice(-3)).toEqual(['pending', `read:${log.docId}`, 'ack'])
  expect(host.snapshot().files).toEqual([])
  expect(screen.getByRole('tab', { name: 'debug.log · 外部', selected: true })).toBeVisible()
})

it.each(['pull', 'read'] as const)('leaves a delivery pending after unmount during %s and acknowledges it on remount', async phase => {
  const pull = deferred<PendingExternalFiles>()
  const read = deferred<DocumentResult>()
  const { host, backend, view, app } = launch([notes], { setup: (server, fixture) => {
    if (phase === 'pull') fixture.desktop.getPendingExternalFiles.mockImplementationOnce(() => pull.promise)
    else server.on('doc/read', ({ docId }) => docId === notes.docId ? read.promise : server.docs.get(docId)!)
  } })
  await waitFor(() => {
    if (phase === 'pull') expect(host.desktop.getPendingExternalFiles).toHaveBeenCalledOnce()
    else expect(backend.requests('doc/read')).toContainEqual({ docId: notes.docId })
  })
  view.unmount()
  if (phase === 'read') {
    render(app)
    await waitFor(() => expect(host.desktop.getPendingExternalFiles).toHaveBeenCalledTimes(2))
  }
  await act(async () => {
    pull.resolve(host.snapshot())
  })
  expect(host.desktop.ackExternalFiles).not.toHaveBeenCalled()
  expect(host.snapshot().files.map(file => file.seq)).toEqual([1])
  if (phase === 'pull') {
    expect(host.availableListeners.size).toBe(0)
    render(app)
  } else {
    expect(host.availableListeners.size).toBe(1)
    await act(async () => { read.resolve(backend.docs.get(notes.docId)!) })
  }
  await screen.findByRole('heading', { name: '外部笔记' })
  await waitFor(() => expect(host.desktop.ackExternalFiles).toHaveBeenCalledExactlyOnceWith(1))
  expect(host.snapshot().files).toEqual([])
})

it('refreshes the read-only flag and authorization generation without replacing same-version edits', async () => {
  const oldClose = deferred<void>()
  const closeResults: boolean[] = []
  const { host, backend } = launch([notes], { setup: server => {
    const { doc, ...result } = server.docs.get(notes.docId)!
    server.docs.set(notes.docId, { ...result, doc: { ...doc, externalGeneration: 3 } })
    server.on('doc/external/close', async ({ docId, generation }) => {
      if (generation === 7) await oldClose.promise
      const closed = generation === server.docs.get(docId)?.doc.externalGeneration
      closeResults.push(closed)
      return { ok: true, closed }
    })
  } })
  await screen.findByRole('heading', { name: '外部笔记' })
  const getTab = () => store.getState().tabs.find(tab => tab.id === notes.docId)
  expect(getTab()?.externalGeneration).toBe(3)
  act(() => store.getState().edit(notes.docId, '仅在窗口中'))
  const { doc, ...result } = backend.docs.get(notes.docId)!
  backend.docs.set(notes.docId, { ...result, doc: { ...doc, readOnly: true } })
  await act(async () => { await store.getState().openDoc(notes.docId) })
  expect(getTab()).toMatchObject({ text: '仅在窗口中', dirty: true, document: { doc: { readOnly: true, version: 'v1' } } })
  backend.docs.set(notes.docId, { ...result, doc: { ...doc, readOnly: false } })
  act(() => host.emit([{ ...notes, generation: 7 }, { ...notes, generation: 6 }]))
  await waitFor(() => expect(host.desktop.ackExternalFiles).toHaveBeenLastCalledWith(3))
  expect(getTab()).toMatchObject({ externalGeneration: 7, document: { doc: { readOnly: false, externalGeneration: 7 } } })
  expect(backend.requests('doc/read').filter(body => (body as { docId: string }).docId === notes.docId)).toHaveLength(1)
  act(() => store.getState().closeTab(notes.docId))
  expect(backend.requests('doc/external/close')).toEqual([{ docId: notes.docId, generation: 7 }])
  backend.docs.set(notes.docId, { ...result, doc: { ...doc, externalGeneration: 8 } })
  act(() => host.emit([{ ...notes, generation: 8 }]))
  await screen.findByRole('heading', { name: '外部笔记' })
  await act(async () => { oldClose.resolve() })
  expect(closeResults).toEqual([false])
  expect(getTab()?.externalGeneration).toBe(8)
  act(() => store.getState().closeTab(notes.docId))
  expect(backend.requests('doc/external/close')).toEqual([
    { docId: notes.docId, generation: 7 }, { docId: notes.docId, generation: 8 },
  ])
})

it('keeps results and history stable when switching back after closing an external tab', async () => {
  const { host, backend } = launch([], { setup: (server, fixture) => {
    server.on('bootstrap', () => {
      fixture.order.push('bootstrap')
      const result = bootstrapResponse({ openTabs: [alpha, beta], lastDocId: alpha })
      result.workspace.recentDocs = [beta, alpha]
      return result
    })
  } })
  await screen.findByRole('heading', { name: 'Alpha' })
  act(() => host.emit([notes]))
  await screen.findByRole('heading', { name: '外部笔记' })
  act(() => store.getState().closeTab(notes.docId))
  expect(store.getState().activeDocId).toBe(alpha)
  expect(store.getState().recent).toEqual([beta, alpha])
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)) })
  expect(backend.requests('prefs/update')).toEqual([])
})

it('keeps a clean orphaned external tab in the saved-tab sweep and explains why it is not synced', async () => {
  const { backend } = launch([notes])
  await screen.findByRole('heading', { name: '外部笔记' })
  act(() => store.getState().setConnection('online'))
  expect(screen.getByText('已同步')).toBeVisible()
  backend.docs.delete(notes.docId)
  await act(async () => { await store.getState().checkExternalFiles() })
  act(() => store.getState().closeTabs(notes.docId, 'saved'))
  expect(store.getState().tabs.map(tab => tab.id)).toEqual([notes.docId])
  expect(backend.requests('doc/external/close')).toEqual([])
  expect(screen.getByRole('heading', { name: '外部笔记' })).toBeVisible()
  expect(screen.getByText('原文件已移走或删除')).toBeVisible()
  expect(screen.queryByText('已同步')).not.toBeInTheDocument()
})

it('describes external deletion, inline editing and manual save without promising persisted drafts', async () => {
  launch([notes])
  await screen.findByRole('heading', { name: '外部笔记' })
  expect(screen.getByRole('button', { name: '自动保存：关' })).toHaveAttribute(
    'data-tooltip', '手动 ⌘S 保存（未保存改动仅保留在当前窗口）')
  const tools = within(screen.getByRole('group', { name: '外部章节 的操作' }))
  fireEvent.click(tools.getByRole('button', { name: '删除本段' }))
  const deletion = screen.getByRole('dialog', { name: '删除本段' })
  expect(deletion).toHaveTextContent('将直接修改原文件，不会创建历史快照')
  fireEvent.click(within(deletion).getByRole('button', { name: '取消' }))
  fireEvent.click(tools.getByRole('button', { name: '追加内容' }))
  expect(screen.getByRole('textbox', { name: '追加内容' })).toHaveAttribute(
    'placeholder', '输入内容，回车保存，Shift + 回车换行')
  expect(screen.queryByRole('button', { name: '插入图片' })).not.toBeInTheDocument()
})

it('bounds characters, lines and long individual lines before diffing and annotates trailing newlines', () => {
  expect(externalDiff('x'.repeat(8_001), 'y')).toBeNull()
  expect(externalDiff(('x'.repeat(1_000) + '\n').repeat(500), 'y')).toBeNull()
  expect(externalDiff('\n'.repeat(3_001), '\n'.repeat(3_000))).toBeNull()
  const result = externalDiff('first\r\nlast\r\n', 'first\nlast')
  expect(result?.hunks[0].lines).toEqual([
    { type: 'context', oldLine: 1, newLine: 1, text: 'first' },
    { type: 'del', oldLine: 2, newLine: null, text: 'last（末尾含换行符）' },
    { type: 'add', oldLine: null, newLine: 2, text: 'last（末尾无换行符）' },
  ])
})

function beforeUnload() {
  const event = new Event('beforeunload', { cancelable: true })
  Object.defineProperty(event, 'returnValue', { writable: true, value: undefined })
  const allowed = fireEvent(window, event)
  expect(event.returnValue).toBe(allowed ? undefined : '')
  return allowed
}

it('saves dirty external files sequentially, releases all grants and then exits', async () => {
  const firstSave = deferred<DocumentResult>()
  const release = deferred<{ ok: true; closed: boolean }>()
  const { host, backend } = launch([notes, log], { setup: server => {
    server.on('doc/save', ({ docId, text }) => {
      if (docId === notes.docId) return firstSave.promise
      const result = server.docs.get(docId)!
      return { ...result, doc: { ...result.doc, text, version: 'saved' } }
    })
    server.on('doc/external/close', ({ docId }) => docId === notes.docId ? release.promise : { ok: true, closed: true })
  } })
  await screen.findByRole('tab', { name: 'debug.log · 外部', selected: true })
  act(() => {
    store.getState().edit(notes.docId, '笔记改动')
    store.getState().edit(log.docId, '日志改动')
  })
  await waitFor(() => expect(host.desktop.setUnsavedExternalState.mock.calls).toEqual([[false], [true]]))
  expect(beforeUnload()).toBe(false)
  act(() => host.requestClose(true))
  const dialog = within(screen.getByRole('dialog', { name: '退出 Folio' }))
  expect(dialog.getAllByRole('listitem').map(item => item.textContent)).toEqual(['Imported.md', 'debug.log'])
  fireEvent.click(dialog.getByRole('button', { name: '保存并关闭' }))
  expect(dialog.getByRole('button', { name: '取消' })).toBeDisabled()
  expect(backend.requests('doc/save')).toEqual([{ docId: notes.docId, text: '笔记改动', version: 'v1' }])
  expect(backend.requests('doc/external/close')).toEqual([])
  const result = backend.docs.get(notes.docId)!
  await act(async () => { firstSave.resolve({ ...result, doc: { ...result.doc, version: 'saved', text: '笔记改动' } }) })
  expect(backend.requests('doc/save')).toEqual([
    { docId: notes.docId, text: '笔记改动', version: 'v1' },
    { docId: log.docId, text: '日志改动', version: 'v1' },
  ])
  expect(backend.requests('doc/external/close')).toEqual([
    { docId: notes.docId, generation: 1 }, { docId: log.docId, generation: 2 },
  ])
  expect(host.desktop.confirmCloseWindow).not.toHaveBeenCalled()
  await act(async () => { release.resolve({ ok: true, closed: true }) })
  expect(host.desktop.setUnsavedExternalState).toHaveBeenLastCalledWith(false)
  expect(host.desktop.confirmCloseWindow).toHaveBeenCalledExactlyOnceWith(true)
  expect(beforeUnload()).toBe(true)
})

it('stops native close on a 409, keeps unsaved edits and selects the conflicted tab', async () => {
  const { host, backend } = launch([notes, log])
  await screen.findByRole('tab', { name: 'debug.log · 外部', selected: true })
  act(() => store.getState().edit(notes.docId, '窗口内的更改'))
  backend.docs.set(notes.docId, diskDoc(notes, '# 磁盘上已有变化', 'v2'))
  act(() => host.requestClose(false))
  fireEvent.click(within(screen.getByRole('dialog', { name: '关闭窗口' })).getByRole('button', { name: '保存并关闭' }))
  const conflicted = await screen.findByRole('tab', { name: 'Imported.md · 外部', selected: true })
  await waitFor(() => expect(conflicted).toHaveFocus())
  expect(screen.queryByRole('dialog', { name: '关闭窗口' })).not.toBeInTheDocument()
  expect(backend.requests('doc/save')).toEqual([{ docId: notes.docId, text: '窗口内的更改', version: 'v1' }])
  expect(backend.requests('doc/external/close')).toEqual([])
  expect(host.desktop.confirmCloseWindow).not.toHaveBeenCalled()
  expect(beforeUnload()).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: '对比差异' }))
  const comparison = within(await screen.findByRole('dialog', { name: '对照磁盘版本' }))
  expect(comparison.getByText('未保存的改动仅保留在当前窗口。')).toBeVisible()
  expect(comparison.getByRole('button', { name: '复制当前改动' })).toBeVisible()
})

it('stops save and close for a read-only external tab with edits', async () => {
  const { host, backend } = launch([notes, log])
  await screen.findByRole('tab', { name: 'debug.log · 外部', selected: true })
  act(() => store.getState().edit(notes.docId, '无法写入的改动'))
  const result = backend.docs.get(notes.docId)!
  backend.docs.set(notes.docId, { ...result, doc: { ...result.doc, readOnly: true } })
  await act(async () => { await store.getState().checkExternalFiles() })
  act(() => host.requestClose(false))
  fireEvent.click(within(screen.getByRole('dialog', { name: '关闭窗口' })).getByRole('button', { name: '保存并关闭' }))
  expect(await screen.findByRole('tab', { name: 'Imported.md · 外部', selected: true })).toBeVisible()
  expect(backend.requests('doc/save')).toEqual([])
  expect(backend.requests('doc/external/close')).toEqual([])
  expect(host.desktop.confirmCloseWindow).not.toHaveBeenCalled()
  expect(beforeUnload()).toBe(false)
})

it('cancels closing without altering pending inline edits, then discards them on explicit close', async () => {
  const { host, backend } = launch([notes])
  await screen.findByRole('heading', { name: '外部笔记' })
  const tools = within(screen.getByRole('group', { name: '外部章节 的操作' }))
  fireEvent.click(tools.getByRole('button', { name: '追加内容' }))
  fireEvent.change(screen.getByRole('textbox', { name: '追加内容' }), { target: { value: '未提交的段落' } })
  await waitFor(() => expect(host.desktop.setUnsavedExternalState).toHaveBeenLastCalledWith(true))
  expect(beforeUnload()).toBe(false)
  act(() => host.requestClose(false))
  const dialog = () => within(screen.getByRole('dialog', { name: '关闭窗口' }))
  fireEvent.click(dialog().getByRole('button', { name: '取消' }))
  expect(screen.queryByRole('dialog', { name: '关闭窗口' })).not.toBeInTheDocument()
  expect(screen.getByRole('textbox', { name: '追加内容' })).toHaveValue('未提交的段落')
  expect(host.desktop.confirmCloseWindow).not.toHaveBeenCalled()
  expect(backend.requests('doc/external/close')).toEqual([])
  act(() => host.requestClose(false))
  fireEvent.click(dialog().getByRole('button', { name: '不保存直接关闭' }))
  await waitFor(() => expect(host.desktop.confirmCloseWindow).toHaveBeenCalledExactlyOnceWith(false))
  expect(backend.requests('doc/save')).toEqual([])
  expect(backend.requests('doc/external/close')).toEqual([{ docId: notes.docId, generation: 1 }])
  expect(beforeUnload()).toBe(true)
})

it('confirms a native close without a dialog when all external tabs are clean', async () => {
  const { host, backend } = launch([notes])
  await screen.findByRole('heading', { name: '外部笔记' })
  expect(beforeUnload()).toBe(true)
  act(() => host.requestClose(false))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  await waitFor(() => expect(host.desktop.confirmCloseWindow).toHaveBeenCalledExactlyOnceWith(false))
  expect(backend.requests('doc/external/close')).toEqual([{ docId: notes.docId, generation: 1 }])
})

it('retries an unacknowledged batch on the next wake without duplicating tabs', async () => {
  const { host } = launch([notes], { setup: (_server, fixture) => {
    fixture.desktop.ackExternalFiles.mockRejectedValueOnce(new Error('确认暂时失败'))
  } })
  expect(await screen.findByText('无法处理待打开的外部文件：确认暂时失败')).toBeVisible()
  expect(host.snapshot().files.map(file => file.seq)).toEqual([1])
  act(() => host.wake())
  await waitFor(() => expect(host.snapshot().files).toEqual([]))
  expect(host.desktop.ackExternalFiles.mock.calls).toEqual([[1], [1]])
  expect(screen.getAllByRole('tab', { name: 'Imported.md · 外部' })).toHaveLength(1)
})
