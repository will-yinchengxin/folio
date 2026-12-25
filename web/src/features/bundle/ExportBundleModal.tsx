import { useEffect, useRef, useState } from 'react'
import { Dialog } from '../../components/Dialog'
import { baseName, errorMessage, useWorkbench } from '../../store/workbenchStore'
import type { BundleExportItem, BundleExportResult } from '../../types/api'
import { defaultBundleFileName, downloadBundleFile, formatBundleBytes } from './bundleHelpers'
import './bundle.css'

export function ExportBundleModal({ selection, close }: { selection?: BundleExportItem; close: () => void }) {
  const roots = useWorkbench(state => state.roots)
  const api = useWorkbench(state => state.api)
  const tauri = useWorkbench(state => state.tauri)
  const notify = useWorkbench(state => state.notify)
  const hasDraft = useWorkbench(state => state.tabs.some(tab => tab.dirty || tab.inline || tab.orphaned) || state.listDrafts().length > 0)
  const single = selection?.kind === 'file' || selection?.kind === 'folder' ? selection : null
  const sourceRoot = roots.find(root => root.id === single?.rootId)
  const onlineRoots = roots.filter(root => root.exists)
  const [selectedIds, setSelectedIds] = useState(() => {
    const initial = selection ? roots.find(root => root.id === selection.rootId && root.exists) : onlineRoots[0]
    return new Set(initial ? [initial.id] : [])
  })
  const [includeAttachments, setIncludeAttachments] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<BundleExportResult | null>(null)
  const resultHeading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { if (result) resultHeading.current?.focus() }, [result])

  const selectedRoots = onlineRoots.filter(root => selectedIds.has(root.id))
  const items: BundleExportItem[] = single
    ? sourceRoot?.exists ? [single] : []
    : selectedRoots.map(root => ({ rootId: root.id, kind: 'root' }))
  const fileName = defaultBundleFileName(single
    ? [{ kind: single.kind, name: baseName(single.relPath ?? '') }]
    : selectedRoots.map(root => ({ kind: 'root', name: root.name })))

  function toggleRoot(id: string) {
    setSelectedIds(previous => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function runExport() {
    if (busy || !items.length) return
    setBusy(true)
    try {
      if (tauri) {
        const outputPath = await api.pickSaveBundleFile(fileName)
        if (outputPath === null) return
        setError('')
        setResult(await api.post('bundle/export', { items, outputPath, includeAttachments }))
        notify('分享包已导出')
      } else {
        setError('')
        const download = await api.downloadBundle({ items, includeAttachments, fileName })
        downloadBundleFile(download.blob, download.fileName)
        notify('分享包已开始下载')
        close()
      }
    } catch (reason) { setError(errorMessage(reason)) }
    finally { setBusy(false) }
  }

  const action = tauri ? '选择位置并导出' : '打包并下载'
  return <Dialog title="打包导出" close={close} dismissDisabled={busy}>
    {result ? <>
      <div className="dialog-body bundle-body">
        <h3 ref={resultHeading} tabIndex={-1}>分享包已保存</h3>
        <p>{result.fileCount} 个文件，{result.docCount} 篇文档，{result.assetCount} 张集中图片</p>
        <p>归档大小 {formatBundleBytes(result.archiveBytes)}</p>
        <p className="bundle-path"><strong>保存路径</strong> <code>{result.outputPath}</code></p>
        {result.warnings.length > 0 && <ul className="bundle-warning bundle-list">{result.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>}
      </div>
      <footer className="dialog-actions"><button type="button" className="button primary" onClick={close}>完成</button></footer>
    </> : <>
      <div className="dialog-body bundle-body" aria-busy={busy}>
        {single ? <section className="bundle-card">
          <h3>{single.kind === 'file' ? '单个文件' : '子目录'}</h3>
          <p>来源根目录：{sourceRoot?.name ?? single.rootId}{!sourceRoot?.exists && '（离线）'}</p>
          <p className="bundle-path"><code>{single.relPath}</code></p>
          <small>将自动携带文档引用的集中图片与相对图片。</small>
        </section> : <fieldset className="bundle-fieldset">
          <legend>选择要打包的根目录</legend>
          <div className="bundle-inline">
            <button type="button" className="text-button" disabled={busy || selectedRoots.length === onlineRoots.length}
              onClick={() => setSelectedIds(new Set(onlineRoots.map(root => root.id)))}>全选</button>
            <button type="button" className="text-button" disabled={busy || !selectedRoots.length}
              onClick={() => setSelectedIds(new Set())}>取消全选</button>
          </div>
          {roots.length === 0 ? <p>暂无挂载目录</p> : <div className="bundle-roots">
            {roots.map(root => <label key={root.id} className="checkbox-label bundle-root">
              <input type="checkbox" disabled={busy || !root.exists} checked={root.exists && selectedIds.has(root.id)}
                onChange={() => toggleRoot(root.id)} />
              <span><strong>{root.name}{!root.exists && '（离线）'}</strong><small>{root.path}</small></span>
            </label>)}
          </div>}
        </fieldset>}
        <div>
          <label className="checkbox-label"><input type="checkbox" checked={includeAttachments} disabled={busy}
            onChange={event => setIncludeAttachments(event.target.checked)} />包含非文档附件（如 PDF、压缩包、安装包等）</label>
          <small>自动排除 .git 与系统垃圾文件，文档引用的图片始终保留。</small>
        </div>
        {hasDraft && <p className="bundle-warning" role="status">当前有未保存草稿，打包将导出磁盘已保存内容。</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
      <footer className="dialog-actions">
        <button type="button" className="button" disabled={busy} onClick={close}>取消</button>
        <button type="button" className="button primary" disabled={busy || !items.length} onClick={() => void runExport()}>
          {busy ? '正在导出…' : action}
        </button>
      </footer>
    </>}
  </Dialog>
}
