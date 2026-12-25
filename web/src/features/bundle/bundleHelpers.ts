import type { BundleEntryTargetRequest, BundleKind, BundleTargetMode } from '../../types/api'

export function defaultBundleFileName(selections: readonly { kind: BundleKind; name: string }[]) {
  const [selection] = selections
  let name = selections.length === 1 ? selection.name : 'Folio 工作区'
  const extension = name.lastIndexOf('.')
  if (selections.length === 1 && selection.kind === 'file' && extension > 0) name = name.slice(0, extension)
  const safe = name.replace(/[<>:"/\\|?*;\u0000-\u001f\u007f]/g, '_').trim().replace(/^[.]+|[.]+$/g, '')
  // Leave room for the extension within the server's 120-character filename limit.
  return `${Array.from(safe).slice(0, 110).join('') || 'Folio 分享包'}.folio.zip`
}

export function formatBundleBytes(bytes: number) {
  const units = ['B', 'KB', 'MB', 'GB']
  let unit = 0
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024
    unit++
  }
  return `${unit ? bytes.toFixed(1) : bytes} ${units[unit]}`
}

export interface BundleTargetDraft {
  mode: BundleTargetMode
  existingRootId?: string
  subPath?: string
  customPath?: string
  rootName?: string
  mountAsRoot?: boolean
}

export function buildBundleTarget(entryId: string, draft: BundleTargetDraft): BundleEntryTargetRequest {
  const { mode } = draft
  if (mode === 'existingRoot') {
    const subPath = draft.subPath?.trim()
    return { entryId, mode, existingRootId: draft.existingRootId ?? '', ...(subPath ? { subPath } : {}) }
  }
  if (mode === 'customPath') {
    const rootName = draft.rootName?.trim()
    return {
      entryId, mode, customPath: draft.customPath?.trim() ?? '', mountAsRoot: draft.mountAsRoot ?? true,
      ...(rootName ? { rootName } : {}),
    }
  }
  return { entryId, mode }
}

export function missingDirectoriesSignature(paths: readonly string[]) {
  return paths.length ? JSON.stringify([...new Set(paths)].sort()) : null
}

export function downloadBundleFile(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.append(link)
  try { link.click() }
  finally {
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}
