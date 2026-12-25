import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { App } from '../App'
import { createDraftStore } from '../store/drafts'
import { createWorkbenchStore, WorkbenchContext } from '../store/workbenchStore'
import type { AssetItem, AssetSummary } from '../types/api'
import { alpha, beta, docResponse, fakeBackend } from './fixtures'

function makeSummary(items: AssetItem[]): AssetSummary {
  const active = items.filter(i => i.status !== 'trashed')
  const unref = items.filter(i => i.status === 'unreferenced')
  const trashed = items.filter(i => i.status === 'trashed')
  return {
    totalCount: items.length,
    totalBytes: items.reduce((s, i) => s + i.size, 0),
    savedBytes: items.reduce((s, i) => s + Math.max(0, i.originalSize - i.size), 0),
    referencedCount: active.filter(i => i.status === 'referenced').length,
    unreferencedCount: unref.length,
    unreferencedBytes: unref.reduce((s, i) => s + i.size, 0),
    trashedCount: trashed.length,
    trashedBytes: trashed.reduce((s, i) => s + i.size, 0),
    offlineRoots: false,
  }
}

describe('centralized assets library and inline image attachment', () => {
  it('supports inline paste in TXT, lightbox preview, and asset library cleanup with draft protection', async () => {
    const backend = fakeBackend()
    const txtDoc = docResponse(alpha, '# 重点记录\n说明正文')
    Object.assign(txtDoc.doc, { kind: 'structured-txt', ext: '.txt', name: 'Alpha.txt' })
    backend.docs.set(alpha, txtDoc)

    let assets: AssetItem[] = [
      {
        id: '1111111111111111.webp',
        relPath: '2026-12/1111111111111111.webp',
        markdownPath: 'folio-asset://1111111111111111.webp',
        originalName: '关键架构图.png',
        mime: 'image/webp',
        size: 40_000,
        originalSize: 200_000,
        width: 1200,
        height: 800,
        createdAtMs: 1_700_000_000_000,
        status: 'referenced',
        references: [{ docId: beta, name: 'Beta.md', rootName: 'Notes', relPath: 'Beta.md' }],
        trashRefCount: 0,
      },
      {
        id: '2222222222222222.webp',
        relPath: '2026-12/2222222222222222.webp',
        markdownPath: 'folio-asset://2222222222222222.webp',
        originalName: '草稿截图.png',
        mime: 'image/webp',
        size: 20_000,
        originalSize: 80_000,
        width: 800,
        height: 600,
        createdAtMs: 1_700_000_001_000,
        status: 'unreferenced',
        references: [],
        trashRefCount: 0,
      },
      {
        id: '3333333333333333.webp',
        relPath: '2026-12/3333333333333333.webp',
        markdownPath: 'folio-asset://3333333333333333.webp',
        originalName: '废弃截图.png',
        mime: 'image/webp',
        size: 30_000,
        originalSize: 90_000,
        width: 640,
        height: 480,
        createdAtMs: 1_700_000_002_000,
        status: 'unreferenced',
        references: [],
        trashRefCount: 0,
      },
    ]

    backend.on('assets/upload', () => ({
      assetId: '4444444444444444.webp',
      relPath: '2026-12/4444444444444444.webp',
      markdownPath: 'folio-asset://4444444444444444.webp',
      mime: 'image/webp',
      size: 15_000,
      originalSize: 60_000,
      deduplicated: false,
      restored: false,
    }))
    backend.on('doc/save', body => ({
      ...txtDoc,
      doc: { ...txtDoc.doc, text: body.text, version: 'v2' },
    }))
    backend.on('assets/list', () => ({ items: assets, summary: makeSummary(assets) }))
    backend.on('assets/cleanup', body => {
      const excluded = new Set(body.excludeIds ?? [])
      if (body.mode === 'trash_unreferenced') {
        let count = 0
        let bytes = 0
        assets = assets.map(item => {
          if (item.status === 'unreferenced' && !excluded.has(item.id)) {
            count++
            bytes += item.size
            return { ...item, status: 'trashed', trashedAtMs: Date.now() }
          }
          return item
        })
        return { affectedCount: count, freedBytes: bytes, summary: makeSummary(assets) }
      }
      const trashed = assets.filter(i => i.status === 'trashed')
      assets = assets.filter(i => i.status !== 'trashed')
      return {
        affectedCount: trashed.length,
        freedBytes: trashed.reduce((s, i) => s + i.size, 0),
        summary: makeSummary(assets),
      }
    })
    backend.on('assets/trash', body => {
      assets = assets.map(item => body.ids.includes(item.id) ? { ...item, status: 'trashed', trashedAtMs: Date.now() } : item)
      return { affectedCount: body.ids.length, summary: makeSummary(assets) }
    })
    backend.on('assets/restore', body => {
      assets = assets.map(item => body.ids.includes(item.id) ? { ...item, status: 'unreferenced', trashedAtMs: null } : item)
      return { affectedCount: body.ids.length, summary: makeSummary(assets) }
    })

    const drafts = createDraftStore()
    const store = createWorkbenchStore(backend.client, drafts)
    render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
    await act(() => store.getState().bootstrap())

    // 1. Paste a screenshot directly in Reading View InlineEditor for a .txt doc
    fireEvent.click(within(screen.getByRole('group', { name: '重点记录 的操作' })).getByRole('button', { name: '追加内容' }))
    const appendBox = screen.getByRole('textbox', { name: '追加内容' })
    const shot = new File(['abc'], '报错截图.png', { type: 'image/png' })
    fireEvent.paste(appendBox, {
      clipboardData: { files: [shot], items: [] },
    })
    await waitFor(() => expect(appendBox).toHaveValue('![报错截图.png](folio-asset://4444444444444444.webp)'))
    fireEvent.keyDown(appendBox, { key: 'Enter' })
    await waitFor(() => expect(backend.requests('doc/save')).toHaveLength(1))

    // Rendered TXT image opens Lightbox on click
    const renderedImg = await screen.findByAltText('报错截图.png')
    fireEvent.click(renderedImg)
    expect(screen.getByRole('dialog', { name: '报错截图.png' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '关闭预览' }))

    // Put 2222222222222222.webp into an unsaved draft so cleanup must protect it
    act(() => store.getState().edit(alpha, '# 重点记录\n![草稿](folio-asset://2222222222222222.webp)'))

    // 2. Open Assets Panel from ActivityRail
    fireEvent.click(screen.getByRole('button', { name: '图片' }))
    expect(await screen.findByText('关键架构图.png')).toBeVisible()
    expect(screen.getByText('草稿引用')).toBeVisible()

    // Trying to trash a referenced asset asks for confirmation first
    fireEvent.click(screen.getByRole('button', { name: '移入回收站 关键架构图.png' }))
    expect(screen.getByRole('dialog', { name: '移入图片回收站' })).toHaveTextContent('Beta.md')
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    // One-click cleanup unreferenced sends excludeIds for the draft image and only trashes 废弃截图.png
    fireEvent.click(screen.getByRole('button', { name: '移入回收站' }))
    await waitFor(() => expect(backend.requests('assets/cleanup')).toHaveLength(1))
    expect(backend.requests('assets/cleanup')[0]).toEqual({
      mode: 'trash_unreferenced',
      excludeIds: ['2222222222222222.webp'],
    })

    // Switch to Trash tab, restore then empty
    fireEvent.click(within(screen.getByRole('group', { name: '图片筛选' })).getByRole('button', { name: /^回收/ }))
    expect(await screen.findByText('废弃截图.png')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '清空图片回收站' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: '清空图片回收站' })).getByRole('button', { name: '清空图片回收站' }))
    await waitFor(() => expect(screen.getByText('图片回收站为空')).toBeVisible())
  })
})
