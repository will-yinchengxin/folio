import { X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { formatBytes } from '../features/editor/imageUpload'
import { documentName, errorMessage, isUnsavedExternal, parentPath, useWorkbench, useWorkbenchStore } from '../store/workbenchStore'
import type { ModalState, Tab } from '../types/ui'
import { isExternalDocId } from '../types/api'
import type { PostRoutes } from '../types/api'
import { isMarkdownName, templateContent, templates, type TemplateId } from '../utils/templates'
import { Dialog } from './Dialog'
import { folderOptions } from './FileTree'

type ConfirmModal = Exclude<ModalState, { type: 'mount' | 'prefs' | 'palette' | 'disk-version' | 'history' | 'shortcuts' | 'bundle-export' | 'bundle-import' | 'defaultAppsOnboarding' }>
const titles: Record<ConfirmModal['type'], string> = {
  'save-as': '另存为', create: '新建文档', 'create-folder': '新建文件夹', rename: '重命名', move: '移动到',
  delete: '移入回收站', unmount: '移除挂载', restore: '选择恢复位置',
  'trash-delete': '彻底删除', 'empty-trash': '清空回收站', discard: '放弃草稿', 'discard-orphan': '放弃孤立草稿', 'save-empty': '保存空文档', 'close-tab': '关闭标签页',
  'asset-trash': '移入图片回收站', 'asset-delete': '彻底删除图片', 'empty-asset-trash': '清空图片回收站',
}

export function ConfirmDialogs({ modal, close, onConfirmed }: { modal: ConfirmModal; close: () => void; onConfirmed?: () => void }) {
  const tree = useWorkbench(state => state.tree)
  const store = useWorkbenchStore()
  const expected = useRef<Tab | undefined>(modal.type === 'discard' || modal.type === 'discard-orphan'
    ? store.getState().tabs.find(tab => tab.id === modal.docId) : undefined)
  const [value, setValue] = useState(modal.type === 'rename' ? modal.target.name : modal.type === 'create' ? modal.suggestedName ?? '' : '')
  const [template, setTemplate] = useState<TemplateId>('blank')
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
  const savingAs = modal.type === 'save-as'
  const naming = savingAs || modal.type === 'rename' || modal.type === 'create' || modal.type === 'create-folder'
  const relocating = savingAs || modal.type === 'move' || modal.type === 'restore'
  const externalClose = modal.type === 'close-tab' && isExternalDocId(modal.docId)
  const dangerous = externalClose || ['delete', 'trash-delete', 'empty-trash', 'discard', 'discard-orphan', 'asset-trash', 'asset-delete', 'empty-asset-trash'].includes(modal.type)
  const locations = modal.type === 'move' ? folderOptions(tree, modal.target.rootId, modal.target.docId ? '' : modal.target.folderPath) : folderOptions(tree, rootId)
  const destination = manualPath ? folder.trim() : locations.some(entry => entry.value === folder) ? folder : locations[0]?.value ?? ''
  const explanation = (() => {
    switch (modal.type) {
      case 'delete': return `将「${modal.target.name}」移入回收站。此路径下的草稿也会移除。`
      case 'unmount': return `仅从工作台移除「${modal.target.name}」的挂载入口，磁盘中的原文件不会被删除。`
      case 'restore': return `为「${modal.item.name}」选择一个可写目录。恢复时保留原有名称。`
      case 'trash-delete': return `永久删除「${modal.item.name}」。该操作无法撤销。`
      case 'empty-trash': return '永久删除回收站内的所有项目。该操作无法撤销。'
      case 'discard': return isExternalDocId(modal.docId)
        ? '放弃当前窗口中未保存的改动，并重新读取磁盘版本。' : '删除未保存的草稿，并重新读取磁盘版本。'
      case 'discard-orphan': return '关闭标签页并永久删除当前窗口的未保存草稿。'
      case 'close-tab': return externalClose ? '关闭此外部标签页将丢弃未保存的改动。' :
        '此文档有未保存的改动。关闭标签页后可从本地草稿继续编辑。'
      case 'save-empty': return '将磁盘中的正文替换为空白。'
      case 'asset-trash': {
        const refNames = modal.item.references.map(r => r.name).slice(0, 3).join('、')
        if (modal.item.references.length > 0) {
          return `「${modal.item.originalName}」正被 ${refNames}${modal.item.references.length > 3 ? ` 等 ${modal.item.references.length} 篇文档` : ''} 引用。移入图片回收站后这些文档中的图片将暂时无法显示（随时可恢复）。`
        }
        if (modal.item.snapshotReferenced) return `「${modal.item.originalName}」仍被历史快照引用，确定移入图片回收站？`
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
      case 'save-as': {
        const tab = state.tabs.find(item => item.id === modal.docId)
        if (!tab?.orphaned || !tab.document || tab.inline) throw new Error('正文已变化，请重新选择。')
        const filename = name.includes('.') ? name : name + tab.document.doc.ext
        await state.create({ rootId, folderPath: destination }, filename, false, tab.text, tab)
        break
      }
      case 'create': {
        const filename = name.includes('.') ? name : name + '.md'
        await state.create(modal.target, filename, false, templateContent(template, filename))
        break
      }
      case 'create-folder': await state.create(modal.target, name, true); break
      case 'rename': await state.rename(modal.target, name); break
      case 'move': await state.move(modal.target, { rootId: modal.target.rootId, folderPath: destination }); break
      case 'delete': await state.remove(modal.target); break
      case 'unmount': await state.unmount(modal.target.rootId); break
      case 'restore': await state.restoreTrash({ id: modal.item.id, targetRootId: rootId, targetFolder: destination }); break
      case 'trash-delete': await state.purgeTrash(modal.item.id); break
      case 'empty-trash': await state.purgeTrash(); break
      case 'discard':
        if (!expected.current) throw new Error('草稿已变化，请重新确认。')
        await state.reload(modal.docId, false, expected.current)
        break
      case 'discard-orphan':
        if (!expected.current) throw new Error('草稿已变化，请重新确认。')
        state.discardOrphan(modal.docId, expected.current)
        break
      case 'close-tab': state.closeTab(modal.docId); break
      case 'save-empty': await state.save(modal.docId, true); break
      case 'asset-trash': await state.trashAssets([modal.item.id], true); break
      case 'asset-delete': await state.deleteAssets([modal.item.id]); break
      case 'empty-asset-trash': await state.cleanupAssets('empty_trash'); break
    }
  }
  const disabled = busy || (naming && !value.trim()) || (relocating && !locations.length) || (!!inspect && !inventory)
  return <Dialog title={alias ? '重命名挂载显示名' : titles[modal.type]} close={close} dismissDisabled={busy}>
    <form onSubmit={async event => {
      event.preventDefault()
      if (disabled) return
      setBusy(true)
      setError('')
      const epoch = store.getState().bootstrapEpoch
      try {
        await run()
        if (store.getState().bootstrapEpoch === epoch) {
          close()
          onConfirmed?.()
        }
      }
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
        {modal.type === 'create' && isMarkdownName(value.trim()) && <fieldset className="template-choices">
          <legend>文档模板</legend>
          {templates.map(item => <label key={item.id}>
            <input type="radio" name="template" value={item.id} checked={template === item.id} onChange={() => setTemplate(item.id)} />
            {item.label}
          </label>)}
        </fieldset>}
        {(savingAs || modal.type === 'restore') && <label>挂载目录<select value={rootId} onChange={event => { setRootId(event.target.value); setFolder('') }}>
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
        <button type="button" className="button" data-initial-focus={!naming && !relocating ? '' : undefined} disabled={busy} onClick={close}>取消</button>
        <button type="submit" className={`button ${dangerous ? 'danger' : 'primary'}`} disabled={disabled}>
          {busy ? '处理中…' : modal.type === 'restore' ? '恢复' : modal.type === 'move' ? '移动' : titles[modal.type]}
        </button>
      </footer>
    </form>
  </Dialog>
}

export function ExternalCloseDialog({ exitApp, busy, close, finish }: {
  exitApp: boolean
  busy: boolean
  close(): void
  finish(save: boolean): void
}) {
  const tabs = useWorkbench(state => state.tabs)
  return <Dialog title={exitApp ? '退出 Folio' : '关闭窗口'} close={close} dismissDisabled={busy} className="external-close-dialog">
    <div className="dialog-body">
      <p>以下外部文件有未保存的改动。未保存的改动仅保留在当前窗口。</p>
      <ul>{tabs.filter(isUnsavedExternal).map(tab => <li key={tab.id}>{documentName(tab)}</li>)}</ul>
    </div>
    <footer className="dialog-actions">
      <button className="button" data-initial-focus disabled={busy} onClick={close}>取消</button>
      <button className="button danger" disabled={busy} onClick={() => finish(false)}>不保存直接关闭</button>
      <button className="button primary" disabled={busy} onClick={() => finish(true)}>{busy ? '处理中…' : '保存并关闭'}</button>
    </footer>
  </Dialog>
}

export function Toast({ inert = false }: { inert?: boolean }) {
  const toast = useWorkbench(state => state.toast)
  const clear = useWorkbench(state => state.clearToast)
  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => clear(toast.id), 6000)
    return () => clearTimeout(timer)
  }, [toast, clear])
  if (!toast) return null
  return <div className="toast popup" role="status" inert={inert}>
    <span>{toast.message}</span><button type="button" className="icon-button" aria-label="关闭通知" data-tooltip="关闭通知" onClick={() => clear(toast.id)}><X /></button>
  </div>
}
