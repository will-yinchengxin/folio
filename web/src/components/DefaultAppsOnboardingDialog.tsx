import { useState } from 'react'
import type { DesktopFiles } from '../api/runtime'
import { errorMessage } from '../store/workbenchStore'
import type { DefaultAppMutationResult, DefaultAppState } from '../types/api'
import { Dialog } from './Dialog'
import {
  DefaultAppAvailability, DefaultAppFeedback, DefaultAppGroups, ExtensionNames,
  externalFileNotice, handlerDetails, handlerLabel, overwriteLabel,
} from './DefaultAppRows'

export function DefaultAppsOnboardingDialog({ desktop, initialState, close }: {
  desktop: DesktopFiles; initialState: DefaultAppState; close(): void
}) {
  const [state, setState] = useState(initialState)
  const [selected, setSelected] = useState(() => new Set(initialState.items
    .filter(item => item.recommended && !item.isFolio).map(item => item.id)))
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<DefaultAppMutationResult>()
  const [error, setError] = useState('')
  const writable = state.runtime.canManageDefaults && !busy
  const selection = state.items.filter(item => selected.has(item.id))

  async function complete(apply: boolean) {
    if (busy || (apply && (!writable || !selection.length))) return
    setBusy(true)
    setError('')
    try {
      if (apply) {
        const response = await desktop.setDefaultAppExtensions(selection.flatMap(item => item.extensions))
        setState(response.state)
        setResult(response)
        if (response.failed.length || !response.ok) {
          const failed = new Set(response.failed.map(item => item.ext))
          if (failed.size) setSelected(new Set(selection
            .filter(item => item.extensions.some(ext => failed.has(ext))).map(item => item.id)))
          else setError('无法完成默认打开方式设置。')
          return
        }
      }
      await desktop.completeDefaultAppOnboarding()
      close()
    } catch (reason) { setError(errorMessage(reason)) }
    finally { setBusy(false) }
  }

  return <Dialog title="选择 Folio 默认打开的文件类型" className="default-app-onboarding" close={() => void complete(false)} dismissDisabled={busy}>
    <div className="default-app-content" aria-busy={busy}>
      <p>{externalFileNotice}</p>
      <DefaultAppAvailability runtime={state.runtime} />
      <div className="default-app-controls" aria-label="选择预设">
        <button className="button" type="button" data-initial-focus={writable || undefined} disabled={!writable}
          onClick={() => setSelected(new Set(state.items.filter(item => item.recommended).map(item => item.id)))}>推荐组合</button>
        <button className="button" type="button" disabled={!writable} onClick={() => setSelected(new Set(state.items.map(item => item.id)))}>全选</button>
        <button className="button" type="button" disabled={!writable || !selection.length} onClick={() => setSelected(new Set())}>清空</button>
      </div>
      <DefaultAppGroups items={state.items} render={item => {
        const checked = selected.has(item.id)
        const overwrite = checked && writable ? overwriteLabel(item.details) : undefined
        return <label className="default-app-row default-app-choice">
          <input type="checkbox" checked={checked} disabled={!writable} onChange={event => {
            const next = new Set(selected)
            if (event.target.checked) next.add(item.id)
            else next.delete(item.id)
            setSelected(next)
          }} />
          <span className="default-app-type"><ExtensionNames extensions={item.extensions} /><span>{item.label}</span></span>
          <span className="default-app-status" title={handlerDetails(item.details)}>
            <span>{handlerLabel(item)}</span>{overwrite && <small>{overwrite}</small>}
          </span>
        </label>
      }} />
      <DefaultAppFeedback error={error} result={result} />
    </div>
    <footer className="dialog-actions default-app-actions">
      <button className="button" type="button" data-initial-focus={!state.runtime.canManageDefaults || undefined} disabled={busy}
        onClick={() => void complete(false)}>暂不设置</button>
      <button className="button primary" type="button" disabled={!writable || !selection.length}
        onClick={() => void complete(true)}>设为默认打开方式（已选 {selection.length} 项）</button>
    </footer>
  </Dialog>
}
