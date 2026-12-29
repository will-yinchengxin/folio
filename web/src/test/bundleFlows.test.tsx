import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../App'
import { ExportBundleModal } from '../features/bundle/ExportBundleModal'
import { ImportBundleModal } from '../features/bundle/ImportBundleModal'
import { createWorkbenchStore, WorkbenchContext } from '../store/workbenchStore'
import type { BundleEntry, BundleExportItem, BundleImportItemPlan, BundleImportPlan, BundleImportResult, ConflictPolicy, PostRoutes } from '../types/api'
import { alpha, beta, bootstrapResponse, fakeBackend, rootNode } from './fixtures'

const builtin = { ...rootNode(), name: '本地知识库' }
const mounted = (id: string) => ({ ...rootNode(), id, rootId: id, name: id, builtin: false, children: [] })
const roots = [builtin, mounted('tip'), mounted('kiwear-doc'), { ...mounted('只读目录'), readOnly: true }, { ...mounted('备份盘'), exists: false }]
const source = { kind: 'path', path: '/tmp/笔记.folio.zip' } as const
const originalTarget = { entryId: 'entry-0', mode: 'original' } as const
const inspectedDigest = 'a1'.repeat(32)
const updatedDigest = 'b2'.repeat(32)
const stagedId = 'c3'.repeat(32)
const missing = '/Users/local/tip'
const rootEntry: BundleEntry = {
  entryId: originalTarget.entryId, kind: 'root', archivePrefix: 'items/0', relPath: '',
  root: { originalId: 'tip', name: 'tip', builtin: false, readOnly: false,
    portablePath: '~/tip', originalPath: '/Users/remote/tip' },
  files: [
    { relPath: 'Alpha.md', archivePath: 'items/0/Alpha.md', size: 256, kind: 'document' },
    { relPath: 'Beta.md', archivePath: 'items/0/Beta.md', size: 512, kind: 'document' },
    { relPath: 'Appendix.pdf', archivePath: 'items/0/Appendix.pdf', size: 768, kind: 'attachment' },
  ],
  stats: { docCount: 2, fileCount: 3, totalBytes: 1536 },
}
const importItem: BundleImportItemPlan = {
  entryId: originalTarget.entryId, kind: 'root', sourceName: 'tip', sourceRootName: 'tip', sourceBuiltin: false,
  sourcePortablePath: rootEntry.root.portablePath, sourceOriginalPath: rootEntry.root.originalPath, sourceRelPath: '',
  mode: 'original', resolvedTargetDir: missing, resolvedMountDir: missing, resolvedRootName: 'tip',
  alreadyMountedRootId: null, willMountNewRoot: true, targetExists: false, needsCreateDir: true, homeMapped: true,
  ...rootEntry.stats, conflictCount: 0, conflictSamples: [], error: null,
}
function plan(item: Partial<BundleImportItemPlan> = {}, directories = [missing], conflictPolicy: ConflictPolicy = 'skip'): BundleImportPlan {
  return {
    planDigest: inspectedDigest, homeDir: '/Users/local', conflictPolicy, missingDirectories: directories, hasConflicts: !!item.conflictCount,
    canImport: !item.error, items: [{ ...importItem, ...item }],
  }
}
function inspection(defaultPlan = plan(), entries = [rootEntry]): PostRoutes['bundle/inspect'][1] {
  return {
    manifest: {
      schemaVersion: 1, format: 'folio-bundle', createdAt: '2026-12-24T00:00:00Z', appVersion: '0.3.0', includeAttachments: true,
      entries, assets: [], entryCount: entries.length, assetCount: 0,
      docCount: entries.reduce((total, entry) => total + entry.stats.docCount, 0),
      fileCount: entries.reduce((total, entry) => total + entry.stats.fileCount, 0),
      totalBytes: entries.reduce((total, entry) => total + entry.stats.totalBytes, 0),
    },
    defaultPlan,
  }
}
const imported: BundleImportResult = {
  backupDir: null,
  importedFiles: 3, skippedFiles: 1, overwrittenFiles: 2, renamedFiles: 1, importedAssets: 4, reusedAssets: 2,
  createdDirs: [missing], mountedRoots: [{ id: 'new-tip', name: '导入的 tip', path: missing, newlyMounted: true }],
  firstImportedDocId: beta, warnings: ['一张图片使用现有副本'],
}

async function setup(tauri = false) {
  const backend = fakeBackend()
  const initial = bootstrapResponse()
  initial.workspace.roots = initial.tree = roots
  backend.on('bootstrap', () => initial)
  backend.on('tree', () => ({ roots, tree: roots }))
  const pickOpenBundleFile = vi.fn().mockResolvedValue(source.path)
  const pickSaveBundleFile = vi.fn().mockResolvedValue('/tmp/Alpha.folio.zip')
  const close = vi.fn()
  const store = createWorkbenchStore({ ...backend.client, pickOpenBundleFile, pickSaveBundleFile }, undefined, tauri)
  await act(() => store.getState().bootstrap())
  return {
    ...backend, store, close, pickOpenBundleFile, pickSaveBundleFile,
    renderApp: () => render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>),
    renderExport: (selection?: BundleExportItem) => render(<WorkbenchContext.Provider value={store}>
      <ExportBundleModal selection={selection} close={close} />
    </WorkbenchContext.Provider>),
    renderImport: () => render(<WorkbenchContext.Provider value={store}><ImportBundleModal close={close} /></WorkbenchContext.Provider>),
  }
}
const choosePackage = () => fireEvent.click(screen.getByRole('button', { name: '选择分享包（.folio.zip）' }))
const importButton = () => screen.getByRole('button', { name: '开始导入' })
const confirmDirectory = () => screen.getByRole('checkbox', { name: '我确认创建以上 1 个不存在的目录' })
const closeDialog = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })

function rejectNextImport(test: Awaited<ReturnType<typeof setup>>, status = 409, code = 'CONFLICT') {
  const previous = test.fetcher.getMockImplementation()!
  let firstImport = true
  test.fetcher.mockImplementation((url, init) => {
    if (String(url).endsWith('/bundle/import') && firstImport) {
      firstImport = false
      return Promise.resolve(Response.json({ code, error: '导入计划已变化，请重新检查并确认', details: {} }, { status }))
    }
    return previous(url, init)
  })
}

describe('打包导出', () => {
  it('exports the selected file through the desktop save dialog and handles cancellation quietly', async () => {
    const test = await setup(true)
    test.pickSaveBundleFile.mockResolvedValueOnce(null)
    test.on('bundle/export', () => ({
      outputPath: '/tmp/Alpha.folio.zip', entryCount: 1, docCount: 1, fileCount: 2, assetCount: 1,
      totalBytes: 6000, archiveBytes: 4096, warnings: ['跳过一个不可用附件'],
    }))
    act(() => test.store.getState().edit(alpha, '草稿'))
    const selection = { rootId: 'default', kind: 'file', relPath: 'folder/Alpha.md' } as const
    test.renderExport(selection)
    expect(screen.getByText('folder/Alpha.md')).toBeVisible()
    expect(screen.getByText(/来源根目录.*本地知识库/)).toBeVisible()
    expect(screen.getByText(/当前有未保存草稿/)).toBeVisible()
    const save = screen.getByRole('button', { name: '选择位置并导出' })
    fireEvent.click(save)
    await waitFor(() => expect(save).toBeEnabled())
    expect(test.pickSaveBundleFile).toHaveBeenCalledExactlyOnceWith('Alpha.folio.zip')
    expect(test.requests('bundle/export')).toEqual([])
    expect(screen.queryByRole('alert')).toBeNull()
    expect(test.store.getState().toast).toBeNull()
    fireEvent.click(save)
    expect(await screen.findByRole('heading', { name: '分享包已保存' })).toHaveFocus()
    expect(screen.getByText('2 个文件，1 篇文档，1 张集中图片')).toBeVisible()
    expect(screen.getByText('归档大小 4.0 KB')).toBeVisible()
    expect(screen.getByText('/tmp/Alpha.folio.zip')).toBeVisible()
    expect(screen.getByText('跳过一个不可用附件')).toBeVisible()
    expect(test.requests('bundle/export')).toEqual([{ items: [selection], outputPath: '/tmp/Alpha.folio.zip', includeAttachments: true }])
    expect(test.store.getState().toast?.message).toBe('分享包已导出')
  })

  it('selects multiple online roots and downloads with the attachment toggle respected', async () => {
    const test = await setup()
    const previous = test.fetcher.getMockImplementation()!
    test.fetcher.mockImplementation((url, init) => String(url).endsWith('/bundle/export-download') ?
      Promise.resolve(new Response('zip', { headers: {
        'Content-Type': 'application/zip', 'Content-Disposition': "attachment; filename*=UTF-8''%E5%90%88%E9%9B%86.folio.zip",
      } })) : previous(url, init))
    const create = vi.fn(() => 'blob:bundle')
    const revoke = vi.fn()
    const descriptors = Object.getOwnPropertyDescriptors(URL)
    Object.defineProperties(URL, {
      createObjectURL: { configurable: true, value: create },
      revokeObjectURL: { configurable: true, value: revoke },
    })
    const downloads: string[] = []
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download)
    })
    try {
      test.renderExport({ rootId: 'tip', kind: 'root' })
      const rootCheck = (name: string) => screen.getByRole('checkbox', { name: new RegExp('^' + name) })
      expect(rootCheck('tip')).toBeChecked()
      expect(rootCheck('备份盘（离线）')).toBeDisabled()
      fireEvent.click(screen.getByRole('button', { name: '全选' }))
      expect(rootCheck('只读目录')).toBeChecked()
      fireEvent.click(screen.getByRole('button', { name: '取消全选' }))
      expect(screen.getByRole('button', { name: '打包并下载' })).toBeDisabled()
      for (const name of ['本地知识库', 'tip', 'kiwear-doc']) fireEvent.click(rootCheck(name))
      const attachments = screen.getByRole('checkbox', { name: /包含非文档附件/ })
      expect(attachments).toBeChecked()
      fireEvent.click(attachments)
      fireEvent.click(screen.getByRole('button', { name: '打包并下载' }))
      await waitFor(() => expect(test.close).toHaveBeenCalledOnce())
      expect(test.requests('bundle/export-download')).toEqual([{
        items: ['default', 'tip', 'kiwear-doc'].map(rootId => ({ kind: 'root', rootId })),
        fileName: 'Folio 工作区.folio.zip', includeAttachments: false,
      }])
      expect(test.pickSaveBundleFile).not.toHaveBeenCalled()
      expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ size: 3, type: 'application/zip' }))
      expect(downloads).toEqual(['合集.folio.zip'])
      expect(test.store.getState().toast?.message).toBe('分享包已开始下载')
      await waitFor(() => expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:bundle'), { timeout: 1800 })
    } finally {
      click.mockRestore()
      for (const key of ['createObjectURL', 'revokeObjectURL']) {
        if (descriptors[key]) Object.defineProperty(URL, key, descriptors[key])
        else Reflect.deleteProperty(URL, key)
      }
    }
  })
})

describe('导入分享包', () => {
  it('maps a native package, requires directory consent, refreshes the workspace and opens the result', async () => {
    const test = await setup(true)
    test.pickOpenBundleFile.mockResolvedValueOnce(null)
    test.on('bundle/inspect', () => inspection())
    test.on('bundle/import', () => imported)
    const refreshedRoots = [...roots, mounted('new-tip')]
    test.on('tree', () => ({ roots: refreshedRoots, tree: refreshedRoots }))
    test.renderImport()
    choosePackage()
    await waitFor(() => expect(screen.getByRole('button', { name: /选择分享包/ })).toHaveFocus())
    expect(test.requests('bundle/inspect')).toEqual([])
    expect(screen.queryByRole('alert')).toBeNull()
    choosePackage()
    expect(await screen.findByRole('heading', { name: '笔记.folio.zip' })).toHaveFocus()
    expect(screen.getByText('~/tip').closest('p')).toHaveTextContent('原目录：~/tip → 本机映射：/Users/local/tip')
    expect(screen.getByText('$HOME', { selector: 'code' }).closest('p')).toHaveTextContent('本机 $HOME：/Users/local')
    expect(screen.getByText('目录不存在（确认后自动创建）')).toBeVisible()
    expect(screen.queryByText('将新增挂载根目录：')).toBeNull()
    expect(test.requests('bundle/inspect')).toEqual([{ source }])
    expect(importButton()).toBeDisabled()
    expect(confirmDirectory()).not.toBeChecked()
    fireEvent.click(confirmDirectory())
    expect(importButton()).toBeEnabled()
    fireEvent.click(importButton())
    expect(await screen.findByRole('heading', { name: '导入完成' })).toHaveFocus()
    expect(test.requests('bundle/import')).toEqual([{
      source, conflictPolicy: 'skip', targets: [originalTarget], planDigest: inspectedDigest, createMissingDirs: true,
    }])
    expect(test.requests('tree')).toEqual([{}])
    expect(test.store.getState().roots).toEqual(refreshedRoots)
    expect(test.store.getState().tree).toEqual(refreshedRoots)
    expect(screen.getByText('3 个文件已导入，跳过 1 个，覆盖 2 个，重命名 1 个')).toBeVisible()
    expect(screen.getByText('导入 4 张集中图片，复用 2 张')).toBeVisible()
    expect(screen.getByText('一张图片使用现有副本')).toBeVisible()
    expect(screen.getByText(/导入的 tip/)).toBeVisible()
    expect(screen.queryByText(/被覆盖的附件\/图片\/未挂载文件已备份至/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '打开导入的文档' }))
    await waitFor(() => expect(test.store.getState().tabs.find(tab => tab.id === beta)?.document?.doc.docId).toBe(beta))
    expect(test.store.getState()).toMatchObject({ activeDocId: beta, view: 'read' })
  })

  it('plans both alternate modes with clean fields, filters roots and blocks backend errors', async () => {
    const test = await setup(true)
    const chosen = '/Users/local/New'
    const pickFolder = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(chosen)
    test.store.setState({ pickFolder })
    test.on('bundle/inspect', () => inspection())
    test.on('bundle/plan', ({ targets }) => {
      const [target] = targets
      if (target.mode === 'customPath') {
        return plan({ mode: 'customPath', resolvedTargetDir: target.customPath, resolvedMountDir: target.customPath,
          resolvedRootName: target.rootName || 'tip', willMountNewRoot: target.mountAsRoot ?? true, homeMapped: false }, [chosen])
      }
      return plan({ mode: 'existingRoot', resolvedTargetDir: '/local/notes', resolvedMountDir: '/local/notes',
        willMountNewRoot: false, homeMapped: false, error: '目标包含保留名称' }, [])
    })
    test.renderImport()
    choosePackage()
    await screen.findByRole('heading', { name: '笔记.folio.zip' })
    fireEvent.click(screen.getByRole('button', { name: '全部定义新目录' }))
    expect(screen.getByRole('combobox', { name: '导入位置' })).toHaveValue('customPath')
    expect(importButton()).toBeDisabled()
    const pathInput = screen.getByLabelText('新目录路径')
    fireEvent.change(pathInput, { target: { value: '$HOME/手动' } })
    const folderButton = screen.getByRole('button', { name: '选择文件夹' })
    fireEvent.click(folderButton)
    await waitFor(() => expect(folderButton).toBeEnabled())
    expect(pathInput).toHaveValue('$HOME/手动')
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(folderButton)
    await waitFor(() => expect(pathInput).toHaveValue(chosen))
    fireEvent.change(screen.getByLabelText('挂载显示名称（可选）'), { target: { value: '笔记副本' } })
    fireEvent.click(screen.getByRole('checkbox', { name: '导入后挂载到 Folio' }))
    await waitFor(() => expect(test.requests('bundle/plan').at(-1)).toEqual({
      source, conflictPolicy: 'skip', targets: [{
        entryId: originalTarget.entryId, mode: 'customPath', customPath: chosen, rootName: '笔记副本', mountAsRoot: false,
      }],
    }))
    fireEvent.change(screen.getByRole('combobox', { name: '导入位置' }), { target: { value: 'existingRoot' } })
    const root = screen.getByRole('combobox', { name: '已有知识库' })
    expect(within(root).getByRole('option', { name: '本地知识库' })).toBeInTheDocument()
    expect(within(root).queryByRole('option', { name: '只读目录' })).toBeNull()
    expect(within(root).queryByRole('option', { name: '备份盘' })).toBeNull()
    fireEvent.change(root, { target: { value: 'kiwear-doc' } })
    fireEvent.change(screen.getByLabelText('子目录路径（可选）'), { target: { value: '分享/笔记' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('目标包含保留名称')
    expect(importButton()).toBeDisabled()
    expect(test.requests('bundle/plan').at(-1)).toEqual({
      source, conflictPolicy: 'skip', targets: [{ entryId: originalTarget.entryId, mode: 'existingRoot', existingRootId: 'kiwear-doc', subPath: '分享/笔记' }],
    })
  })

  it('ignores a late plan and resets confirmation when a new set of paths is accepted', async () => {
    const test = await setup(true)
    let resolveOld!: (value: BundleImportPlan) => void
    const delayed = new Promise<BundleImportPlan>(resolve => { resolveOld = resolve })
    test.on('bundle/inspect', () => inspection())
    test.on('bundle/plan', ({ targets: [target] }) => target.customPath === '/tmp/old' ? delayed :
      plan({ mode: 'customPath', resolvedTargetDir: '/tmp/current', resolvedMountDir: '/tmp/current', homeMapped: false }, ['/tmp/current']))
    test.renderImport()
    choosePackage()
    await screen.findByRole('heading', { name: '笔记.folio.zip' })
    fireEvent.click(confirmDirectory())
    expect(importButton()).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: '全部定义新目录' }))
    const target = screen.getByLabelText('新目录路径')
    fireEvent.change(target, { target: { value: '/tmp/old' } })
    expect(importButton()).toBeDisabled()
    await waitFor(() => expect(test.requests('bundle/plan')).toHaveLength(1))
    fireEvent.change(target, { target: { value: '/tmp/current' } })
    await waitFor(() => expect(screen.getAllByText('/tmp/current')).toHaveLength(2))
    expect(confirmDirectory()).not.toBeChecked()
    expect(importButton()).toBeDisabled()
    fireEvent.click(confirmDirectory())
    await act(async () => resolveOld(plan({
      mode: 'customPath', resolvedTargetDir: '/tmp/old', resolvedMountDir: '/tmp/old', homeMapped: false,
    }, ['/tmp/old'])))
    expect(screen.queryByText('/tmp/old')).toBeNull()
    expect(confirmDirectory()).toBeChecked()
    expect(importButton()).toBeEnabled()
  })

  it.each([
    [409, 'CONFLICT'],
    [409, 'VALIDATION_ERROR'],
    [400, 'CONFLICT'],
  ] as const)('requires fresh consent after HTTP %i with %s and never resubmits automatically', async (status, code) => {
    const test = await setup(true)
    const latest = { ...plan({ conflictCount: 1, conflictSamples: ['Appendix.pdf'] }), planDigest: updatedDigest }
    let resolveInspection!: (value: ReturnType<typeof inspection>) => void
    const refreshedInspection = new Promise<ReturnType<typeof inspection>>(resolve => { resolveInspection = resolve })
    let inspectCount = 0
    test.on('bundle/inspect', () => ++inspectCount === 1 ? inspection() : refreshedInspection)
    test.on('bundle/import', () => imported)
    let resolvePlan!: (value: BundleImportPlan) => void
    const refreshedPlan = new Promise<BundleImportPlan>(resolve => { resolvePlan = resolve })
    test.on('bundle/plan', () => refreshedPlan)
    rejectNextImport(test, status, code)
    test.renderImport()
    choosePackage()
    await screen.findByRole('heading', { name: '笔记.folio.zip' })
    fireEvent.click(confirmDirectory())
    fireEvent.click(importButton())
    const request = { source, conflictPolicy: 'skip', targets: [originalTarget] }
    const first = { ...request, planDigest: inspectedDigest, createMissingDirs: true }
    expect(await screen.findByRole('alert')).toHaveTextContent('导入计划已变化')
    expect(importButton()).toBeDisabled()
    expect(test.requests('bundle/inspect')).toEqual([{ source }, { source }])
    expect(test.requests('bundle/plan')).toEqual([])
    await act(async () => resolveInspection(inspection(latest)))
    await waitFor(() => expect(test.requests('bundle/plan')).toEqual([request]))
    expect(test.requests('bundle/import')).toEqual([first])
    expect(test.requests('tree')).toEqual([])

    await act(async () => resolvePlan(latest))
    expect(screen.getByRole('alert')).toHaveTextContent('已刷新包清单并重新检测目录与冲突，请再次确认')
    expect(screen.getByText('Appendix.pdf')).toBeVisible()
    expect(confirmDirectory()).not.toBeChecked()
    expect(importButton()).toBeDisabled()
    fireEvent.click(importButton())
    expect(test.requests('bundle/import')).toEqual([first])
    fireEvent.click(confirmDirectory())
    expect(importButton()).toBeEnabled()
    expect(test.requests('bundle/import')).toEqual([first])
    fireEvent.click(importButton())
    await screen.findByRole('heading', { name: '导入完成' })
    expect(test.requests('bundle/plan')).toEqual([request])
    expect(test.requests('bundle/import')).toEqual([first, { ...first, planDigest: updatedDigest }])
  })

  it('refreshes the on-disk manifest after 409 and preserves targets when entry IDs match', async () => {
    const test = await setup(true)
    const targetDir = '/Users/local/shared'
    const target = { entryId: 'entry-0', mode: 'customPath', customPath: targetDir, rootName: '分享草稿', mountAsRoot: true }
    const draft = { source, conflictPolicy: 'rename', targets: [target] }
    const firstPlanDigest = 'd4'.repeat(32)
    const replannedDigest = 'e5'.repeat(32)
    const replacement: BundleEntry = {
      ...rootEntry,
      root: { ...rootEntry.root, name: '新版知识库', originalPath: '/Users/remote/revised', portablePath: '~/revised' },
      files: [{ relPath: 'Revised.md', archivePath: 'items/0/Revised.md', size: 3072, kind: 'document' }],
      stats: { docCount: 1, fileCount: 1, totalBytes: 3072 },
    }
    const revisedSource = {
      ...replacement.stats, sourceName: replacement.root.name, sourceRootName: replacement.root.name,
      sourcePortablePath: replacement.root.portablePath, sourceOriginalPath: replacement.root.originalPath,
    }
    const defaultPlan = {
      ...plan({ ...revisedSource, resolvedTargetDir: '/Users/local/revised', resolvedMountDir: '/Users/local/revised' }, ['/Users/local/revised']),
      planDigest: updatedDigest,
    }
    let replaced = false
    test.on('bundle/inspect', () => replaced ? inspection(defaultPlan, [replacement]) : inspection())
    test.on('bundle/plan', ({ conflictPolicy }) => ({
      ...plan({
        ...(replaced ? revisedSource : {}), mode: 'customPath', resolvedTargetDir: targetDir,
        resolvedMountDir: targetDir, resolvedRootName: '分享草稿', homeMapped: false,
      }, [targetDir], conflictPolicy),
      planDigest: replaced ? replannedDigest : firstPlanDigest,
    }))
    test.on('bundle/import', () => imported)
    rejectNextImport(test)
    test.renderImport()
    choosePackage()
    await screen.findByRole('heading', { name: '笔记.folio.zip' })
    expect(screen.getByText('1 个条目，2 篇文档，3 个文件，0 张集中图片，1.5 KB')).toBeVisible()
    const fileList = screen.getByText('包内文件').closest('details')!
    fileList.open = true
    fireEvent(fileList, new Event('toggle'))
    expect(await screen.findByText('Alpha.md', { selector: 'code' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '全部定义新目录' }))
    fireEvent.change(screen.getByLabelText('新目录路径'), { target: { value: targetDir } })
    fireEvent.change(screen.getByLabelText('挂载显示名称（可选）'), { target: { value: '分享草稿' } })
    fireEvent.click(screen.getByRole('radio', { name: '重命名保留两者' }))
    await waitFor(() => expect(test.requests('bundle/plan')).toEqual([draft]))
    await waitFor(() => expect(confirmDirectory()).not.toBeChecked())
    fireEvent.click(confirmDirectory())
    replaced = true
    fireEvent.click(importButton())

    expect(await screen.findByText('1 个条目，1 篇文档，1 个文件，0 张集中图片，3.0 KB')).toBeVisible()
    expect(screen.getByRole('group', { name: '新版知识库' })).toBeVisible()
    expect(screen.getByText('~/revised')).toBeVisible()
    expect(await screen.findByText('Revised.md')).toBeVisible()
    expect(screen.queryByText('Alpha.md', { selector: 'code' })).toBeNull()
    expect(screen.getByLabelText('新目录路径')).toHaveValue(targetDir)
    expect(screen.getByLabelText('挂载显示名称（可选）')).toHaveValue('分享草稿')
    expect(screen.getByRole('radio', { name: '重命名保留两者' })).toBeChecked()
    expect(confirmDirectory()).not.toBeChecked()
    expect(importButton()).toBeDisabled()
    const relevant = test.fetcher.mock.calls.map(([url]) => String(url).split('/').at(-1))
      .filter(route => route === 'inspect' || route === 'plan' || route === 'import')
    expect(relevant).toEqual(['inspect', 'plan', 'import', 'inspect', 'plan', 'inspect'])
    const first = { ...draft, planDigest: firstPlanDigest, createMissingDirs: true }
    expect(test.requests('bundle/import')).toEqual([first])
    fireEvent.click(confirmDirectory())
    fireEvent.click(importButton())
    await screen.findByRole('heading', { name: '导入完成' })
    expect(test.requests('bundle/import')).toEqual([first, { ...first, planDigest: replannedDigest }])
  })

  it('resets drafts to the new default plan when the replacement manifest has different entries', async () => {
    const test = await setup(true)
    const addedEntry: BundleEntry = { ...rootEntry, entryId: 'entry-1', archivePrefix: 'items/1',
      root: { ...rootEntry.root, name: '新增知识库' },
      files: rootEntry.files.map(file => ({ ...file, archivePath: `items/1/${file.relPath}` })),
    }
    const nextPlan = { ...plan(), planDigest: updatedDigest, items: [
      importItem, { ...importItem, entryId: addedEntry.entryId, sourceName: addedEntry.root.name },
    ] }
    let inspectCount = 0
    test.on('bundle/inspect', () => ++inspectCount === 1 ? inspection() : inspection(nextPlan, [rootEntry, addedEntry]))
    test.on('bundle/plan', ({ conflictPolicy }) => plan({ mode: 'customPath', homeMapped: false }, [missing], conflictPolicy))
    test.on('bundle/import', () => imported)
    rejectNextImport(test)
    test.renderImport()
    choosePackage()
    await screen.findByRole('heading', { name: '笔记.folio.zip' })
    fireEvent.click(screen.getByRole('button', { name: '全部定义新目录' }))
    fireEvent.change(screen.getByLabelText('新目录路径'), { target: { value: missing } })
    fireEvent.click(screen.getByRole('radio', { name: '重命名保留两者' }))
    await screen.findByRole('checkbox', { name: /我确认创建/ })
    fireEvent.click(confirmDirectory())
    fireEvent.click(importButton())

    expect(await screen.findByRole('group', { name: '新增知识库' })).toBeVisible()
    expect(screen.getByRole('alert')).toHaveTextContent('导入目标已重置，请重新核对全部条目')
    expect(screen.getByRole('radio', { name: '跳过已有文件（默认）' })).toBeChecked()
    for (const mode of screen.getAllByRole('combobox', { name: '导入位置' })) expect(mode).toHaveValue('original')
    expect(confirmDirectory()).not.toBeChecked()
    expect(importButton()).toBeDisabled()
    expect(test.requests('bundle/inspect')).toEqual([{ source }, { source }])
    const request = { source, conflictPolicy: 'rename', targets: [{ entryId: 'entry-0', mode: 'customPath', customPath: missing, mountAsRoot: true }] }
    expect(test.requests('bundle/plan')).toEqual([request])
    const first = { ...request, planDigest: inspectedDigest, createMissingDirs: true }
    expect(test.requests('bundle/import')).toEqual([first])
    fireEvent.click(confirmDirectory())
    fireEvent.click(importButton())
    await screen.findByRole('heading', { name: '导入完成' })
    expect(test.requests('bundle/import')).toEqual([first, {
      source, conflictPolicy: 'skip', targets: [originalTarget, { entryId: 'entry-1', mode: 'original' }],
      planDigest: updatedDigest, createMissingDirs: true,
    }])
  })

  it('blocks import if the native source changes again between inspection and planning', async () => {
    const test = await setup(true)
    const latest = { ...plan(), planDigest: 'f6'.repeat(32) }
    let inspectCount = 0
    test.on('bundle/inspect', () => {
      inspectCount++
      if (inspectCount === 1) return inspection()
      if (inspectCount === 2) return inspection({ ...plan(), planDigest: updatedDigest })
      return inspection(latest)
    })
    test.on('bundle/plan', () => latest)
    test.on('bundle/import', () => imported)
    rejectNextImport(test)
    test.renderImport()
    choosePackage()
    await screen.findByRole('heading', { name: '笔记.folio.zip' })
    fireEvent.click(confirmDirectory())
    fireEvent.click(importButton())
    expect(await screen.findByText('分享包或原目录在重新检查期间发生变化，请重新检查。')).toBeVisible()
    expect(importButton()).toBeDisabled()
    expect(test.requests('bundle/inspect')).toEqual([{ source }, { source }, { source }])
    expect(test.requests('bundle/import')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '重新检查分享包' }))
    await screen.findByRole('checkbox', { name: /我确认创建/ })
    expect(confirmDirectory()).not.toBeChecked()
    fireEvent.click(confirmDirectory())
    fireEvent.click(importButton())
    await screen.findByRole('heading', { name: '导入完成' })
    expect(test.requests('bundle/import')).toEqual([inspectedDigest, latest.planDigest].map(planDigest => ({
      source, conflictPolicy: 'skip', targets: [originalTarget], planDigest, createMissingDirs: true,
    })))
  })

  it('sends every manifest target and shows the distinct mount scope and overwrite backup', async () => {
    const test = await setup(true)
    const mountDir = '/Users/local/field-notes'
    const targetDir = mountDir + '/Deep'
    const backupDir = '/Users/local/Folio/backups/bundle-import-42'
    const fileEntry: BundleEntry = {
      entryId: 'entry-1', kind: 'file', archivePrefix: 'items/1', relPath: 'Deep/Report.md',
      root: { originalId: 'field-notes', name: '实地记录', builtin: false, readOnly: false,
        portablePath: '~/field-notes', originalPath: '/Users/remote/field-notes' },
      files: [{ relPath: 'Report.md', archivePath: 'items/1/Report.md', size: 256, kind: 'document' }],
      stats: { docCount: 1, fileCount: 1, totalBytes: 256 },
    }
    const existing = plan({
      alreadyMountedRootId: 'tip', willMountNewRoot: false, targetExists: true, needsCreateDir: false,
      conflictCount: 1, conflictSamples: ['Appendix.pdf'],
    }, [])
    const defaultPlan = { ...existing, items: [...existing.items, {
      ...importItem, ...fileEntry.stats, entryId: fileEntry.entryId, kind: fileEntry.kind,
      sourceName: 'Report.md', sourceRootName: fileEntry.root.name, sourceRelPath: fileEntry.relPath,
      sourcePortablePath: fileEntry.root.portablePath, sourceOriginalPath: fileEntry.root.originalPath,
      resolvedTargetDir: targetDir, resolvedMountDir: mountDir, resolvedRootName: fileEntry.root.name,
      targetExists: true, needsCreateDir: false,
    }] }
    const targets = [originalTarget, { entryId: fileEntry.entryId, mode: 'original' }]
    test.on('bundle/inspect', () => inspection(defaultPlan, [rootEntry, fileEntry]))
    test.on('bundle/plan', ({ conflictPolicy }) => ({ ...defaultPlan, conflictPolicy, planDigest: updatedDigest }))
    test.on('bundle/import', () => ({
      backupDir, importedFiles: 4, skippedFiles: 0, overwrittenFiles: 1, renamedFiles: 0, importedAssets: 0, reusedAssets: 0,
      createdDirs: [], mountedRoots: [{ id: 'field-notes', name: '实地记录', path: mountDir, newlyMounted: true }],
      firstImportedDocId: beta, warnings: [],
    }))
    test.renderImport()
    choosePackage()
    await screen.findByRole('heading', { name: '笔记.folio.zip' })
    const fileCard = within(screen.getByRole('group', { name: 'Report.md' }))
    expect(fileCard.getByText('实际落盘路径').closest('p')).toHaveTextContent(targetDir)
    expect(fileCard.getByText('将新增挂载根目录：').closest('p')).toHaveTextContent(mountDir)
    expect(screen.getAllByText('将新增挂载根目录：')).toHaveLength(1)
    fireEvent.click(screen.getByRole('radio', { name: /覆盖已有文件/ }))
    await waitFor(() => expect(importButton()).toBeEnabled())
    const request = { source, conflictPolicy: 'overwrite', targets }
    expect(test.requests('bundle/plan')).toEqual([request])
    fireEvent.click(importButton())
    await screen.findByRole('heading', { name: '导入完成' })
    expect(test.requests('bundle/import')).toEqual([{ ...request, planDigest: updatedDigest, createMissingDirs: false }])
    expect(screen.getByText('被覆盖的附件/图片/未挂载文件已备份至：').closest('p')).toHaveTextContent(backupDir)
  })

  it('uploads a browser file as raw bytes, inspects the staged source and imports it', async () => {
    const test = await setup()
    const previous = test.fetcher.getMockImplementation()!
    test.fetcher.mockImplementation((url, init) => String(url).endsWith('/bundle/upload') ?
      Promise.resolve(Response.json({ stagedId, fileName: '交流.folio.zip', sizeBytes: 3 })) : previous(url, init))
    test.on('bundle/inspect', () => inspection(plan({ targetExists: true, needsCreateDir: false, willMountNewRoot: false }, [])))
    test.on('bundle/import', () => ({ ...imported, createdDirs: [], firstImportedDocId: null }))
    test.renderImport()
    const input = screen.getByLabelText('分享包文件')
    expect(input).toHaveAttribute('accept', '.zip,.folio.zip')
    const picker = vi.spyOn(input, 'click')
    choosePackage()
    expect(picker).toHaveBeenCalledOnce()
    const file = new File(['zip'], '交流.folio.zip', { type: 'application/zip' })
    fireEvent.change(input, { target: { files: [file] } })
    await screen.findByRole('heading', { name: '交流.folio.zip' })
    const stagedSource = { kind: 'staged', stagedId }
    expect(test.fetcher).toHaveBeenCalledWith('/api/v1/bundle/upload', {
      method: 'POST', headers: { 'X-File-Name': encodeURIComponent(file.name), 'X-Workspace-Token': 'test' }, body: file,
    })
    expect(test.requests('bundle/inspect')).toEqual([{ source: stagedSource }])
    expect(test.pickOpenBundleFile).not.toHaveBeenCalled()
    fireEvent.click(importButton())
    await screen.findByRole('heading', { name: '导入完成' })
    expect(test.requests('bundle/import')).toEqual([{
      source: stagedSource, conflictPolicy: 'skip', targets: [originalTarget], planDigest: inspectedDigest, createMissingDirs: false,
    }])
    expect(screen.queryByRole('button', { name: '打开导入的文档' })).toBeNull()
  })

  it.each([
    ['skip', '跳过已有文件（默认）'],
    ['overwrite', '覆盖已有文件（自动留快照）'],
    ['rename', '重命名保留两者'],
  ] as const)('sends %s to both plan and import', async (policy, label) => {
    const test = await setup(true)
    const conflict = { targetExists: true, needsCreateDir: false, conflictCount: 1, conflictSamples: ['冲突.md'] }
    test.on('bundle/inspect', () => inspection(plan(conflict, [])))
    test.on('bundle/plan', ({ conflictPolicy }) => ({ ...plan(conflict, [], conflictPolicy), planDigest: updatedDigest }))
    test.on('bundle/import', () => imported)
    test.renderImport()
    choosePackage()
    await screen.findByRole('heading', { name: '笔记.folio.zip' })
    expect(screen.getByRole('radio', { name: /跳过已有文件/ })).toBeChecked()
    if (policy === 'skip') fireEvent.click(screen.getByRole('radio', { name: /覆盖已有文件/ }))
    fireEvent.click(screen.getByRole('radio', { name: label }))
    await waitFor(() => expect(importButton()).toBeEnabled())
    expect(screen.getByText('1 个文件冲突')).toBeVisible()
    expect(screen.getByText('冲突.md')).toBeVisible()
    const request = { source, conflictPolicy: policy, targets: [originalTarget] }
    expect(test.requests('bundle/plan').at(-1)).toEqual(request)
    fireEvent.click(importButton())
    await screen.findByRole('heading', { name: '导入完成' })
    expect(test.requests('bundle/import')).toEqual([{ ...request, planDigest: updatedDigest, createMissingDirs: false }])
  })
})

it('opens the share dialogs through the context menu, more menu, sidebar and command palette', async () => {
  const test = await setup()
  test.renderApp()
  const getExport = () => screen.findByRole('dialog', { name: '打包导出' })
  const getImport = () => screen.findByRole('dialog', { name: '导入 Folio 分享包' })
  const menuItem = () => screen.getByRole('menuitem', { name: '打包导出…' })
  fireEvent.contextMenu(screen.getByRole('treeitem', { name: 'Alpha.md' }))
  fireEvent.click(menuItem())
  expect(within(await getExport()).getByText('folder/Alpha.md')).toBeVisible()
  closeDialog()
  expect(screen.getByRole('treeitem', { name: 'Alpha.md' })).toHaveFocus()
  fireEvent.click(screen.getByRole('button', { name: 'archive 的操作' }))
  fireEvent.click(menuItem())
  expect(within(await getExport()).getByText('archive', { selector: 'code' })).toBeVisible()
  closeDialog()
  fireEvent.contextMenu(screen.getByRole('treeitem', { name: 'tip' }))
  fireEvent.click(menuItem())
  expect(within(await getExport()).getByRole('checkbox', { name: /^tip/ })).toBeChecked()
  closeDialog()
  fireEvent.click(screen.getByRole('button', { name: '备份盘 的操作' }))
  expect(screen.queryByRole('menuitem', { name: '打包导出…' })).toBeNull()
  closeDialog()

  fireEvent.click(screen.getByRole('button', { name: '打包导出' }))
  expect(await getExport()).toBeVisible()
  closeDialog()
  fireEvent.click(screen.getByRole('button', { name: '导入分享包' }))
  expect(await getImport()).toBeVisible()
  closeDialog()
  for (const [command, dialog] of [['打包导出工作区 / 目录…', getExport], ['导入 Folio 分享包…', getImport]] as const) {
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    const palette = within(screen.getByRole('dialog', { name: '搜索与命令' }))
    fireEvent.change(palette.getByRole('combobox', { name: '搜索文档或命令' }), { target: { value: '>' } })
    fireEvent.click(palette.getByRole('option', { name: command }))
    expect(await dialog()).toBeVisible()
    closeDialog()
  }
})

it('keeps an in-flight import open through Cmd+K, Ctrl+K, shortcut help and Escape', async () => {
  const test = await setup(true)
  test.on('bundle/inspect', () => inspection())
  let finish!: (result: BundleImportResult) => void
  test.on('bundle/import', () => new Promise<BundleImportResult>(resolve => { finish = resolve }))
  test.renderApp()
  fireEvent.click(screen.getByRole('button', { name: '导入分享包' }))
  const dialog = await screen.findByRole('dialog', { name: '导入 Folio 分享包' })
  choosePackage()
  await screen.findByRole('heading', { name: '笔记.folio.zip' })
  fireEvent.click(confirmDirectory())
  fireEvent.click(importButton())
  expect(dialog).toHaveAttribute('data-dismiss-disabled', 'true')
  for (const shortcut of [{ key: 'k', metaKey: true }, { key: 'k', ctrlKey: true },
    { key: '/', metaKey: true }, { key: 'Escape' }]) {
    fireEvent.keyDown(document.activeElement ?? window, shortcut)
    fireEvent.keyDown(window, shortcut)
    expect(screen.getByRole('dialog')).toBe(dialog)
    expect(test.store.getState().modal?.type).toBe('bundle-import')
  }
  expect(test.requests('bundle/import')).toHaveLength(1)
  await act(async () => finish(imported))
  expect(await screen.findByRole('heading', { name: '导入完成' })).toBeVisible()
  closeDialog()
  expect(screen.queryByRole('dialog')).toBeNull()
  test.store.dispose()
})
