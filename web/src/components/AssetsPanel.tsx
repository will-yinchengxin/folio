import { AlertTriangle, Copy, FileText, Image as ImageIcon, RotateCcw, Sparkles, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { formatBytes } from '../features/editor/imageUpload'
import { errorMessage, tabAssetIds, useWorkbench, useWorkbenchStore } from '../store/workbenchStore'
import type { AssetItem } from '../types/api'
import { copyText } from '../utils/clipboard'
import { ImageLightbox } from './ImageLightbox'

type AssetFilter = 'all' | 'referenced' | 'unreferenced' | 'trashed'

const statusLabel: Record<AssetItem['status'], string> = {
  referenced: '已引用',
  unreferenced: '未引用',
  trash_referenced: '回收站文档引用',
  trashed: '图片回收站',
}

export function AssetsPanel() {
  const store = useWorkbenchStore()
  const items = useWorkbench(state => state.assets)
  const summary = useWorkbench(state => state.assetSummary)
  const loading = useWorkbench(state => state.assetsLoading)
  const tabs = useWorkbench(state => state.tabs)
  const assetRawUrl = useWorkbench(state => state.assetRawUrl)
  const openDoc = useWorkbench(state => state.openDoc)
  const setModal = useWorkbench(state => state.setModal)
  const notify = useWorkbench(state => state.notify)

  const [filter, setFilter] = useState<AssetFilter>('all')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [cleaning, setCleaning] = useState(false)
  const [preview, setPreview] = useState<AssetItem | null>(null)

  const draftIds = tabAssetIds(tabs)

  const visible = items.filter(item => {
    if (filter === 'all') return item.status !== 'trashed'
    if (filter === 'referenced') return item.status === 'referenced' || item.status === 'trash_referenced'
    if (filter === 'unreferenced') return item.status === 'unreferenced'
    return item.status === 'trashed'
  })

  const cleanableCount = items.filter(item => item.status === 'unreferenced' && !draftIds.has(item.id)).length
  const activeCount = summary.totalCount - summary.trashedCount

  async function moveToTrash(item: AssetItem) {
    if (item.snapshotReferenced || item.references.length > 0 || item.trashRefCount > 0 || draftIds.has(item.id)) {
      setModal({ type: 'asset-trash', item })
      return
    }
    setBusyId(item.id)
    try { await store.getState().trashAssets([item.id], false) }
    catch (error) { notify(errorMessage(error)) }
    finally { setBusyId(null) }
  }

  async function restore(item: AssetItem) {
    setBusyId(item.id)
    try { await store.getState().restoreAssets([item.id]) }
    catch (error) { notify(errorMessage(error)) }
    finally { setBusyId(null) }
  }

  async function cleanupUnreferenced() {
    setCleaning(true)
    try { await store.getState().cleanupAssets('trash_unreferenced') }
    catch (error) { notify(errorMessage(error)) }
    finally { setCleaning(false) }
  }

  function copyMarkdown(item: AssetItem) {
    const alt = (item.originalName || '截图').replace(/[\\[\]]/g, '\\$&')
    void copyText(`![${alt}](${item.markdownPath})`, notify)
  }

  return <>
    <div className="sidebar-controls assets-controls">
      <div className="assets-summary">
        <span><strong>{activeCount}</strong> 张 · {formatBytes(summary.totalBytes - summary.trashedBytes)}</span>
        {summary.savedBytes > 1024 && <small className="assets-saved">已省 {formatBytes(summary.savedBytes)}</small>}
      </div>
      <div className="segmented tree-filters assets-filters" role="group" aria-label="图片筛选">
        <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>全部</button>
        <button type="button" aria-pressed={filter === 'referenced'} onClick={() => setFilter('referenced')}>已引用</button>
        <button type="button" aria-pressed={filter === 'unreferenced'} onClick={() => setFilter('unreferenced')}>
          未引用{summary.unreferencedCount > 0 ? ` ${summary.unreferencedCount}` : ''}
        </button>
        <button type="button" aria-pressed={filter === 'trashed'} onClick={() => setFilter('trashed')}>
          回收{summary.trashedCount > 0 ? ` ${summary.trashedCount}` : ''}
        </button>
      </div>
      {summary.offlineRoots && (
        <div className="assets-warning" role="status">
          <AlertTriangle /><span>部分挂载目录离线，清理前请确认引用关系</span>
        </div>
      )}
      {filter !== 'trashed' && cleanableCount > 0 && (
        <div className="assets-action-bar">
          <span>{cleanableCount} 张未引用</span>
          <button type="button" className="text-button assets-clean-btn" disabled={cleaning}
            onClick={() => void cleanupUnreferenced()}>
            <Sparkles />{cleaning ? '清理中…' : '移入回收站'}
          </button>
        </div>
      )}
      {filter === 'trashed' && summary.trashedCount > 0 && (
        <div className="assets-action-bar">
          <span>{summary.trashedCount} 张 · {formatBytes(summary.trashedBytes)}</span>
          <button type="button" className="text-button danger-text" disabled={!!busyId}
            onClick={() => setModal({ type: 'empty-asset-trash', count: summary.trashedCount, bytes: summary.trashedBytes })}>
            清空图片回收站
          </button>
        </div>
      )}
    </div>
    <div className="panel-scroll list-pane">
      {!visible.length && <p className="panel-empty">
        {loading ? '正在扫描图片库…' : filter === 'trashed' ? '图片回收站为空' : filter === 'unreferenced' ? '没有未引用的图片' : '暂无本地图片，在编辑或段落编辑时可直接 ⌘V 粘贴截图'}
      </p>}
      <ul className="asset-list">
        {visible.map(item => {
          const trashed = item.status === 'trashed'
          const inDraft = !trashed && item.status === 'unreferenced' && draftIds.has(item.id)
          const thumbUrl = assetRawUrl(item.id, trashed)
          const dims = item.width && item.height ? `${item.width}×${item.height}` : ''
          return <li key={item.id} className="asset-card">
            <button type="button" className="asset-thumb" data-tooltip="预览图片" aria-label={`预览 ${item.originalName}`} onClick={event => { event.currentTarget.focus(); setPreview(item) }}>
              <img src={thumbUrl} alt={item.originalName} loading="lazy" />
            </button>
            <div className="asset-meta">
              <div className="asset-title-row">
                <strong className="truncate" title={item.originalName}>{item.originalName}</strong>
                <span className={`asset-badge status-${inDraft ? 'draft' : item.status}`}>
                  {inDraft ? '草稿引用' : item.snapshotReferenced && !item.references.length ? '历史快照引用' :
                    item.status === 'referenced' ? `引用 ${item.references.length}` : statusLabel[item.status]}
                </span>
              </div>
              <small className="truncate">
                {[formatBytes(item.size), dims, new Date(item.createdAtMs).toLocaleDateString()].filter(Boolean).join(' · ')}
              </small>
              {item.references.length > 0 && (
                <div className="asset-refs">
                  {item.references.slice(0, 2).map(ref => (
                    <button key={ref.docId} type="button" className="asset-ref-link truncate" title={`${ref.rootName} / ${ref.relPath}`}
                      onClick={() => void openDoc(ref.docId)}>
                      <FileText />{ref.name}
                    </button>
                  ))}
                  {item.references.length > 2 && <small>+{item.references.length - 2} 篇</small>}
                </div>
              )}
              <div className="asset-actions">
                {!trashed ? <>
                  <button type="button" className="icon-button" data-tooltip="复制 Markdown 引用" aria-label={`复制引用 ${item.originalName}`}
                    onClick={() => copyMarkdown(item)}><Copy /></button>
                  <button type="button" className="icon-button danger-text" disabled={busyId === item.id}
                    data-tooltip="移入图片回收站" aria-label={`移入回收站 ${item.originalName}`}
                    onClick={() => void moveToTrash(item)}><Trash2 /></button>
                </> : <>
                  <button type="button" className="icon-button" disabled={busyId === item.id}
                    data-tooltip="恢复图片" aria-label={`恢复 ${item.originalName}`}
                    onClick={() => void restore(item)}><RotateCcw /></button>
                  <button type="button" className="icon-button danger-text" disabled={busyId === item.id}
                    data-tooltip="彻底删除" aria-label={`彻底删除 ${item.originalName}`}
                    onClick={() => setModal({ type: 'asset-delete', item })}><Trash2 /></button>
                </>}
              </div>
            </div>
          </li>
        })}
      </ul>
    </div>
    {preview && <ImageLightbox
      image={{
        src: assetRawUrl(preview.id, preview.status === 'trashed'),
        alt: preview.originalName,
        markdownRef: preview.status !== 'trashed' ? `![${(preview.originalName || '截图').replace(/[\\[\]]/g, '\\$&')}](${preview.markdownPath})` : undefined,
        meta: [
          formatBytes(preview.size),
          preview.width && preview.height ? `${preview.width} × ${preview.height}` : '',
          preview.relPath,
        ].filter(Boolean).join(' · '),
      }}
      notify={notify}
      close={() => setPreview(null)}
      footer={preview.references.length > 0 ? <div className="lightbox-refs">
        <span><ImageIcon /> 被以下文档引用：</span>
        {preview.references.map(ref => (
          <button key={ref.docId} type="button" className="text-button"
            onClick={() => { setPreview(null); void openDoc(ref.docId) }}>
            {ref.rootName} / {ref.relPath}
          </button>
        ))}
      </div> : undefined}
    />}
  </>
}
