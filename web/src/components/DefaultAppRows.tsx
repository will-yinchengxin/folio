import type { ReactNode } from 'react'
import type { DefaultAppMutationResult, DefaultAppRuntimeStatus, ExtensionHandlerStatus, FileAssociationItem } from '../types/api'

export const externalFileNotice = '外部打开的文件不会加入收藏和挂载目录。'

export function DefaultAppGroups({ items, render }: { items: FileAssociationItem[]; render(item: FileAssociationItem): ReactNode }) {
  const categories = new Map<string, FileAssociationItem[]>()
  for (const item of items) {
    const group = categories.get(item.category) ?? []
    group.push(item)
    categories.set(item.category, group)
  }
  return <div className="default-app-groups">{[...categories].map(([key, group]) =>
    <section key={key} aria-label={group[0].categoryLabel}>
      <h3>{group[0].categoryLabel}</h3>
      <ul>{group.map(item => <li key={item.id}>{render(item)}</li>)}</ul>
    </section>)}</div>
}

export function ExtensionNames({ extensions }: { extensions: string[] }) {
  return <code className="default-app-extensions">{extensions.map(ext => <span key={ext}>.{ext}</span>)}</code>
}

export function handlerLabel(item: Pick<FileAssociationItem, 'isFolio' | 'isPartialFolio' | 'primaryHandler'>) {
  if (item.isFolio) return 'Folio（当前默认）'
  if (item.isPartialFolio) return '部分为 Folio'
  return item.primaryHandler ? `当前：${item.primaryHandler.appName}` : '未指定'
}

export function handlerDetails(details: ExtensionHandlerStatus[]) {
  return details.map(({ ext, current, isFolio }) => `.${ext} · ${isFolio ? 'Folio' : current?.appName ?? '未指定'}`).join('\n')
}

export function overwriteLabel(details: ExtensionHandlerStatus[]) {
  const names = [...new Set(details.flatMap(({ isFolio, current }) => !isFolio && current ? [current.appName] : []))]
  return names.length ? `将覆盖 ${names.join('、')}` : undefined
}

export function restorableHandlers(details: ExtensionHandlerStatus[]) {
  return details.flatMap(({ ext, previous, isFolio }) =>
    isFolio && previous?.existsOnDisk ? [{ ext, name: previous.appName }] : [])
}

export function DefaultAppRowActions({ details, isFolio, isPartialFolio = false, extensions, disabled, change }: {
  details: ExtensionHandlerStatus[]
  isFolio: boolean
  isPartialFolio?: boolean
  extensions: string[]
  disabled: boolean
  change(extensions: string[], restore?: boolean): void
}) {
  const previous = restorableHandlers(details)
  if (isFolio && !previous.length) return <span className="default-app-already">已是默认</span>
  const names = [...new Set(previous.map(item => item.name))]
  const remaining = isPartialFolio ? details.filter(item => !item.isFolio).map(item => item.ext) : extensions
  return <>
    {!isFolio && <button className="button" type="button" disabled={disabled} onClick={() => change(remaining)}>
      {isPartialFolio ? '设为 Folio（补齐剩余）' : '设为 Folio'}
    </button>}
    {!!previous.length && <button className="button" type="button" disabled={disabled}
      onClick={() => change(previous.map(item => item.ext), true)}>
      {isPartialFolio ? '恢复已改项' : `恢复 ${names.join('、')}`}
    </button>}
  </>
}

export function DefaultAppAvailability({ runtime }: { runtime: DefaultAppRuntimeStatus }) {
  return runtime.canManageDefaults ? null : <p className="default-app-notice" role="status">
    {runtime.unsupportedReason || '当前运行环境无法更改系统默认打开方式。'}
  </p>
}

export function DefaultAppFeedback({ error, result }: { error?: string; result?: DefaultAppMutationResult }) {
  return <>
    {error && <p className="default-app-feedback" role="alert">{error}</p>}
    {!!result?.failed.length && <div className="default-app-feedback" role="alert">
      <strong>部分扩展名未能更新</strong>
      <ul>{result.failed.map(({ ext, error }) => <li key={ext}><code>.{ext}</code> · {error}</li>)}</ul>
    </div>}
    {!!result?.updated.length && <p role="status">已更新 {result.updated.map(ext => '.' + ext).join('、')}</p>}
  </>
}
