import { FolderOpen } from 'lucide-react'
import { useId, useState } from 'react'
import { errorMessage, useWorkbench } from '../store/workbenchStore'
import { Dialog } from './Dialog'

export function MountDialog({ close }: { close: () => void }) {
  const capabilities = useWorkbench(state => state.capabilities)
  const pickFolder = useWorkbench(state => state.pickFolder)
  const mount = useWorkbench(state => state.mount)
  const readOnlyHint = useId()
  const [path, setPath] = useState('')
  const [name, setName] = useState('')
  const [readOnly, setReadOnly] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function choose() {
    setBusy(true)
    setError('')
    try {
      const selected = await pickFolder()
      if (selected !== null) setPath(selected)
    } catch (reason) { setError(errorMessage(reason)) }
    finally { setBusy(false) }
  }
  return <Dialog title="挂载目录" close={close}>
    <form onSubmit={async event => {
      event.preventDefault()
      setBusy(true)
      setError('')
      try { await mount(path.trim(), name.trim(), readOnly); close() }
      catch (reason) { setError(errorMessage(reason)) }
      finally { setBusy(false) }
    }}>
      <div className="dialog-body">
        <p>Folio 直接读写本地文件夹中的原文件，不会复制文件。移除挂载只会从工作台移除入口，磁盘中的原文件会保留。</p>
        {capabilities.nativePicker && <button type="button" className="button pick-folder" data-initial-focus disabled={busy} onClick={() => void choose()}><FolderOpen /> 选择文件夹</button>}
        <label>目录路径<input data-initial-focus={!capabilities.nativePicker ? '' : undefined} value={path} required
          placeholder="/Users/…/Notes" onChange={event => setPath(event.target.value)} /></label>
        <label>显示名称 <small>可选</small><input value={name} placeholder="使用文件夹名称" onChange={event => setName(event.target.value)} /></label>
        <div className="mount-access">
          <label className="checkbox-label"><input type="checkbox" checked={readOnly} aria-describedby={readOnlyHint}
            onChange={event => setReadOnly(event.target.checked)} /> 以只读方式挂载</label>
          <small id={readOnlyHint}>只读挂载可浏览和搜索，不会修改磁盘文件。</small>
        </div>
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
      <footer className="dialog-actions">
        <button type="button" className="button" onClick={close}>取消</button>
        <button type="submit" className="button primary" disabled={busy || !path.trim()}>挂载目录</button>
      </footer>
    </form>
  </Dialog>
}
