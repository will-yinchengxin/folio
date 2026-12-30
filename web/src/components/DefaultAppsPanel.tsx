import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { DesktopFiles } from '../api/runtime'
import { errorMessage } from '../store/workbenchStore'
import type { DefaultAppMutationResult, DefaultAppState, ExtensionHandlerStatus } from '../types/api'
import {
  DefaultAppAvailability, DefaultAppFeedback, DefaultAppGroups, DefaultAppRowActions, ExtensionNames,
  externalFileNotice, handlerDetails, handlerLabel, overwriteLabel,
} from './DefaultAppRows'

export function DefaultAppsPanel({ desktop }: { desktop: DesktopFiles }) {
  const [state, setState] = useState<DefaultAppState>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<DefaultAppMutationResult>()
  const [extension, setExtension] = useState('')
  const [lookup, setLookup] = useState<ExtensionHandlerStatus>()
  const busy = useRef(false)
  const inputId = useId()
  const run = useCallback(async (action: () => Promise<void>) => {
    if (busy.current) return
    busy.current = true
    setPending(true)
    setError('')
    setResult(undefined)
    try { await action() }
    catch (reason) { setError(errorMessage(reason)) }
    finally {
      busy.current = false
      setPending(false)
    }
  }, [])
  const refresh = useCallback(() => run(async () => {
    setState(await desktop.getDefaultAppState())
    setLookup(undefined)
  }), [desktop, run])
  useEffect(() => { void refresh() }, [refresh])

  async function mutate(extensions: string[], restore = false) {
    const response = restore ? await desktop.restoreDefaultAppExtensions(extensions) : await desktop.setDefaultAppExtensions(extensions)
    setState(response.state)
    setResult(response)
    if (lookup && extensions.includes(lookup.ext)) {
      const current = response.state.customItems.find(item => item.ext === lookup.ext) ??
        response.state.items.flatMap(item => item.details).find(item => item.ext === lookup.ext)
      setLookup(current ?? await desktop.queryCustomExtension(lookup.ext, false))
    }
  }
  const blocked = pending || !state?.runtime.canManageDefaults
  const folio = state?.items.filter(item => item.isFolio).length ?? 0
  const remembered = lookup && state?.customItems.some(item => item.ext === lookup.ext)

  const change = (extensions: string[], restore?: boolean) => { void run(() => mutate(extensions, restore)) }

  return <div className="default-app-content">
    <div className="default-app-summary default-app-controls">
      {state && <strong>已由 Folio 默认打开 {folio} / {state.items.length} 类</strong>}
      <button className="button" type="button" disabled={blocked || folio === state?.items.length}
        onClick={() => void run(async () => { if (state) await mutate(state.items.flatMap(item => item.extensions)) })}>全部设为 Folio</button>
      <button className="button" type="button" disabled={pending} onClick={() => void refresh()}>刷新状态</button>
    </div>
    {!state && pending && <p role="status">正在查询系统默认应用…</p>}
    {state && <DefaultAppAvailability runtime={state.runtime} />}
    <DefaultAppFeedback error={error} result={result} />
    {state && <>
      <DefaultAppGroups items={state.items} render={item => <div className="default-app-row">
        <span className="default-app-type"><ExtensionNames extensions={item.extensions} /><span>{item.label}</span></span>
        <span className="default-app-status" title={handlerDetails(item.details)}>
          <span>{handlerLabel(item)}</span>
          {!item.isFolio && <small>{overwriteLabel(item.details)}</small>}
        </span>
        <span className="default-app-row-actions"><DefaultAppRowActions details={item.details} extensions={item.extensions}
          isFolio={item.isFolio} isPartialFolio={item.isPartialFolio} disabled={blocked} change={change} /></span>
      </div>} />
      <section className="default-app-custom">
        <h3><label htmlFor={inputId}>自定义扩展名</label></h3>
        <form className="default-app-controls" onSubmit={event => {
          event.preventDefault()
          void run(async () => {
            setLookup(undefined)
            setLookup(await desktop.queryCustomExtension(extension.trim(), false))
          })
        }}>
          <input id={inputId} placeholder=".html、.env" value={extension} spellCheck={false} autoCapitalize="none"
            disabled={pending} onChange={event => { setExtension(event.target.value); setLookup(undefined) }} />
          <button type="submit" className="button" disabled={!extension.trim() || pending}>查询</button>
          {lookup?.isFolio && lookup.previous?.existsOnDisk
            ? <button type="button" className="button" disabled={blocked}
              onClick={() => change([lookup.ext], true)}>恢复 {lookup.previous.appName}</button>
            : <button type="button" className="button" disabled={blocked || !lookup || lookup.isFolio || remembered}
            onClick={() => void run(async () => {
              if (!lookup) return
              await desktop.queryCustomExtension(lookup.ext, true)
              await mutate([lookup.ext])
            })}>设为 Folio</button>}
        </form>
        {lookup && !remembered && <p className="default-app-lookup" role="status">
          <ExtensionNames extensions={[lookup.ext]} />
          {handlerLabel({ isFolio: lookup.isFolio, isPartialFolio: false, primaryHandler: lookup.current })}
          {overwriteLabel([lookup]) && <small>{overwriteLabel([lookup])}</small>}
        </p>}
        {!!state.customItems.length && <ul aria-label="已记录的自定义扩展名">{state.customItems.map(item => <li key={item.ext}>
          <div className="default-app-row">
            <ExtensionNames extensions={[item.ext]} />
            <span className="default-app-status">
              <span>{handlerLabel({ isFolio: item.isFolio, isPartialFolio: false, primaryHandler: item.current })}</span>
              {overwriteLabel([item]) && <small>{overwriteLabel([item])}</small>}
            </span>
            <span className="default-app-row-actions">
              <DefaultAppRowActions details={[item]} isFolio={item.isFolio} extensions={[item.ext]}
                disabled={blocked} change={change} />
              <button className="button" type="button" disabled={blocked} aria-label={`移除 .${item.ext}`}
                title="从列表移除，系统默认应用会保留" onClick={() => void run(async () => {
                  setState(await desktop.removeCustomExtension(item.ext))
                  setLookup(undefined)
                })}>移除</button>
            </span>
          </div>
        </li>)}</ul>}
      </section>
    </>}
    <p className="default-app-note">{externalFileNotice}</p>
  </div>
}
