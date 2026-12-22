import { X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { formatBytes } from '../features/editor/imageUpload'
import { errorMessage, parentPath, useWorkbench, useWorkbenchStore } from '../store/workbenchStore'
import type { ModalState, Preferences } from '../types/ui'
import type { PostRoutes } from '../types/api'
import { Dialog } from './Dialog'
import { folderOptions } from './FileTree'

type ConfirmModal = Exclude<ModalState, { type: 'mount' | 'prefs' | 'palette' | 'disk-version' | 'history' }>
const titles: Record<ConfirmModal['type'], string> = {
  create: '新建文档', 'create-folder': '新建文件夹', rename: '重命名', move: '移动到',
  delete: '移入回收站', unmount: '移除挂载', restore: '选择恢复位置',
  'trash-delete': '彻底删除', 'empty-trash': '清空回收站', discard: '放弃草稿', 'save-empty': '保存空文档',
  'asset-trash': '移入图片回收站', 'asset-delete': '彻底删除图片', 'empty-asset-trash': '清空图片回收站',
}

export function ConfirmDialogs({ modal, close }: { modal: ConfirmModal; close: () => void }) {
  const tree = useWorkbench(state => state.tree)
  const store = useWorkbenchStore()
  const [value, setValue] = useState(modal.type === 'rename' ? modal.target.name : modal.type === 'create' ? modal.suggestedName ?? '' : '')
  const availableRoots = tree.filter(root => root.exists && !root.readOnly)
  const item = modal.type === 'restore' || modal.type === 'trash-delete' ? modal.item : null
  const [rootId, setRootId] = useState(availableRoots.find(root => root.id === item?.originalRootId)?.id ?? availableRoots.at(0)?.id ?? '')
  const [folder, setFolder] = useState(modal.type === 'move' ? (modal.target.docId ? modal.target.folderPath : parentPath(modal.target.folderPath)) :
    rootId === item?.originalRootId ? parentPath(item.originalRelPath ?? '') : '')
  const [error, setError] = useState('')
  const [manualPath, setManualPath] = useState(false)
  const [busy, setBusy] = useState(false)
  const inspect = modal.type === 'delete' && !modal.target.docId ? modal.target : null
  const [inventory, setInventory] = useState<PostRoutes['folder/inspect'][1]>()
  useEffect(() => {
    if (!inspect) return
    const { rootId, folderPath } = inspect
    const controller = new AbortController()
    const { signal } = controller
    void store.getState().api.post('folder/inspect', { rootId, folderPath }, signal)
      .then(count => { if (!signal.aborted) setInventory(count) })
      .catch(reason => { if (!signal.aborted) setError(errorMessage(reason)) })
    return () => controller.abort()
  }, [inspect, store])
  const alias = modal.type === 'rename' && modal.target.root
  const naming = modal.type === 'rename' || modal.type === 'create' || modal.type === 'create-folder'
  const relocating = modal.type === 'move' || modal.type === 'restore'
  const dangerous = ['delete', 'trash-delete', 'empty-trash', 'discard', 'asset-trash', 'asset-delete', 'empty-asset-trash'].includes(modal.type)
  const locations = modal.type === 'move' ? folderOptions(tree, modal.target.rootId, modal.target.docId ? '' : modal.target.folderPath) : folderOptions(tree, rootId)
  const destination = manualPath ? folder.trim() : locations.some(entry => entry.value === folder) ? folder : locations[0]?.value ?? ''
  const explanation = (() => {
    switch (modal.type) {
      case 'delete': return `将「${modal.target.name}」移入回收站。此路径下的草稿也会移除。`
      case 'unmount': return `从工作台移除「${modal.target.name}」的挂载。磁盘中的文件会保留。`
      case 'restore': return `为「${modal.item.name}」选择一个可写目录。恢复时保留原有名称。`
      case 'trash-delete': return `永久删除「${modal.item.name}」。该操作无法撤销。`
      case 'empty-trash': return '永久删除回收站内的所有项目。该操作无法撤销。'
      case 'discard': return '删除未保存的草稿，并重新读取磁盘版本。'
      case 'save-empty': return '将磁盘中的正文替换为空白。'
      case 'asset-trash': {
        const refNames = modal.item.references.map(r => r.name).slice(0, 3).join('、')
        if (modal.item.references.length > 0) {
          return `「${modal.item.originalName}」正被 ${refNames}${modal.item.references.length > 3 ? ` 等 ${modal.item.references.length} 篇文档` : ''} 引用。移入图片回收站后这些文档中的图片将暂时无法显示（随时可恢复）。`
        }
        if (modal.item.trashRefCount > 0) {
          return `「${modal.item.originalName}」仍被回收站中的文档引用。移入图片回收站后随时可恢复。`
        }
        return `「${modal.item.originalName}」可能仍在未保存草稿中引用，确定移入图片回收站？`
      }
      case 'asset-delete': return `永久删除图片「${modal.item.originalName}」（${formatBytes(modal.item.size)}）。该操作无法撤销。`
      case 'empty-asset-trash': return `永久删除图片回收站中的 ${modal.count} 张图片，释放 ${formatBytes(modal.bytes)} 空间。该操作无法撤销。`
      default: return null
    }
  })()
  async function run() {
    const state = store.getState()
    const name = value.trim()
    switch (modal.type) {
      case 'create': await state.create(modal.target, name.includes('.') ? name : name + '.md', false); break
      case 'create-folder': await state.create(modal.target, name, true); break
      case 'rename': await state.rename(modal.target, name); break
      case 'move': await state.move(modal.target, { rootId: modal.target.rootId, folderPath: destination }); break
      case 'delete': await state.remove(modal.target); break
      case 'unmount': await state.unmount(modal.target.rootId); break
      case 'restore': await state.restoreTrash({ id: modal.item.id, targetRootId: rootId, targetFolder: destination }); break
      case 'trash-delete': await state.purgeTrash(modal.item.id); break
      case 'empty-trash': await state.purgeTrash(); break
      case 'discard': await state.reload(modal.docId, false); break
      case 'save-empty': await state.save(modal.docId, true); break
      case 'asset-trash': await state.trashAssets([modal.item.id], true); break
      case 'asset-delete': await state.deleteAssets([modal.item.id]); break
      case 'empty-asset-trash': await state.cleanupAssets('empty_trash'); break
    }
  }
  const disabled = busy || (naming && !value.trim()) || (relocating && !locations.length) || (!!inspect && !inventory)
  return <Dialog title={alias ? '重命名挂载显示名' : titles[modal.type]} close={close}>
    <form onSubmit={async event => {
      event.preventDefault()
      if (disabled) return
      setBusy(true)
      setError('')
      try { await run(); close() }
      catch (reason) { setError(errorMessage(reason)) }
      finally { setBusy(false) }
    }}>
      <div className="dialog-body">
        {explanation && <p>{explanation}</p>}
        {alias && <p>仅更改工作区显示名，磁盘目录名保持不变。</p>}
        {inspect && <p role="status">{inventory ?
          `包含 ${inventory.files} 个文件（其中 ${inventory.documents} 篇文档）和 ${inventory.folders} 个子目录。` :
          error ? '无法确认内容，已阻止删除。' : '正在统计目录内容…'}</p>}
        {naming && <label>名称<input data-initial-focus required maxLength={255} value={value} onChange={event => setValue(event.target.value)}
          placeholder={modal.type === 'create' ? '新笔记.md' : undefined} /></label>}
        {modal.type === 'restore' && <label>挂载目录<select value={rootId} onChange={event => { setRootId(event.target.value); setFolder('') }}>
          {!availableRoots.length && <option value="">没有可写目录</option>}
          {availableRoots.map(root => <option value={root.id} key={root.id}>{root.name}</option>)}
        </select></label>}
        {relocating && !manualPath && <label>目标文件夹<select data-initial-focus value={destination} onChange={event => setFolder(event.target.value)}>
          {locations.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select></label>}
        {manualPath && <label>同一挂载内的相对路径<input autoFocus placeholder="留空移至根目录" value={folder}
          onChange={event => setFolder(event.target.value)} /></label>}
        {modal.type === 'move' && <button className="text-button" type="button" onClick={() => setManualPath(!manualPath)}>
          {manualPath ? '从列表选择' : '输入目标路径…'}</button>}
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
      <footer className="dialog-actions">
        <button type="button" className="button" data-initial-focus={!naming && !relocating ? '' : undefined} onClick={close}>取消</button>
        <button type="submit" className={`button ${dangerous ? 'danger' : 'primary'}`} disabled={disabled}>
          {busy ? '处理中…' : modal.type === 'restore' ? '恢复' : modal.type === 'move' ? '移动' : titles[modal.type]}
        </button>
      </footer>
    </form>
  </Dialog>
}

export function PreferencesDialog({ close }: { close: () => void }) {
  const prefs = useWorkbench(state => state.prefs)
  const setPrefs = useWorkbench(state => state.setPrefs)
  return <Dialog title="偏好设置" close={close}>
    <div className="dialog-body prefs-fields">
      <label>主题<select data-initial-focus value={prefs.theme} onChange={event => setPrefs({ theme: event.target.value as Preferences['theme'] })}>
        <option value="native">现代原生</option><option value="paper">暖白纸张</option><option value="pro">专业效率</option><option value="graphite">石墨深色</option><option value="auto">跟随系统</option>
      </select></label>
      <label>正文字号<select value={prefs.fontSize} onChange={event => setPrefs({ fontSize: event.target.value as Preferences['fontSize'] })}>
        <option value="sm">小</option><option value="md">中</option><option value="lg">大</option>
      </select></label>
      <label>正文版心<select value={prefs.contentWidth} onChange={event => setPrefs({ contentWidth: event.target.value as Preferences['contentWidth'] })}>
        <option value="narrow">窄版</option><option value="comfortable">标准版心</option><option value="wide">宽版</option>
      </select></label>
    </div>
    <footer className="dialog-actions"><button type="button" className="button primary" onClick={close}>完成</button></footer>
  </Dialog>
}

export function Toast() {
  const toast = useWorkbench(state => state.toast)
  const clear = useWorkbench(state => state.clearToast)
  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => clear(toast.id), 6000)
    return () => clearTimeout(timer)
  }, [toast, clear])
  if (!toast) return null
  return <div className="toast popup" role="status">
    <span>{toast.message}</span><button type="button" className="icon-button" aria-label="关闭通知" onClick={() => clear(toast.id)}><X /></button>
  </div>
}
