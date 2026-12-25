import { FolderOpen } from 'lucide-react'
import { parentPath } from '../../store/workbenchStore'
import type { BundleImportItemPlan, BundleTargetMode, IndexedRoot } from '../../types/api'
import { formatBundleBytes, type BundleTargetDraft } from './bundleHelpers'

const targetModes: { mode: BundleTargetMode; label: string }[] = [
  { mode: 'original', label: '保留原目录' },
  { mode: 'customPath', label: '指定新目录' },
  { mode: 'existingRoot', label: '导入到已有知识库' },
]

function sourceDirectory(item: BundleImportItemPlan) {
  const portable = item.sourcePortablePath?.replace(/^\$(?:HOME|\{HOME\})(?=\/|$)/, '~')
  const root = portable ?? item.sourceOriginalPath
  const suffix = item.kind === 'file' ? parentPath(item.sourceRelPath) : item.sourceRelPath
  return root && suffix ? `${root.replace(/\/$/, '')}/${suffix}` : root
}

export function BundleImportTarget({ source, planned, target, writableRoots, disabled, onChange, chooseFolder }: {
  source: BundleImportItemPlan
  planned?: BundleImportItemPlan
  target: BundleTargetDraft
  writableRoots: IndexedRoot[]
  disabled: boolean
  onChange: (patch: Partial<BundleTargetDraft>) => void
  chooseFolder?: () => void
}) {
  const typeLabel = source.kind === 'file' ? '单个文件' : source.kind === 'folder' ? '子目录' :
    source.sourceBuiltin ? '内置知识库' : '挂载目录'
  const directory = sourceDirectory(source)
  const needsPath = target.mode === 'customPath' && !target.customPath?.trim()
  const existingRootId = writableRoots.some(root => root.id === target.existingRootId) ? target.existingRootId : ''
  return <fieldset className="bundle-fieldset bundle-card" disabled={disabled}>
    <legend>{source.sourceName}</legend>
    <div className="bundle-inline bundle-meta">
      <span className="bundle-kind">{typeLabel}</span>
      <span>{source.fileCount} 个文件，{source.docCount} 篇文档，{formatBundleBytes(source.totalBytes)}</span>
    </div>
    {source.sourceBuiltin ? <p>原目录对应本机内置知识库</p> : directory && <p className="bundle-path">
      原目录：<code>{directory}</code>
      {source.homeMapped && source.resolvedTargetDir && <> → 本机映射：<code>{source.resolvedTargetDir}</code></>}
    </p>}
    <label>导入位置<select value={target.mode} onChange={event => onChange({ mode: event.target.value as BundleTargetMode })}>
      {targetModes.map(({ mode, label }) => <option key={mode} value={mode}>{label}</option>)}
    </select></label>
    {target.mode === 'customPath' && <>
      <div className="bundle-path-input">
        <label>新目录路径<input required placeholder="~/Notes 或 $HOME/Notes" value={target.customPath ?? ''}
          onChange={event => onChange({ customPath: event.target.value })} /></label>
        {chooseFolder && <button type="button" className="button" onClick={chooseFolder}><FolderOpen /> 选择文件夹</button>}
      </div>
      <label>挂载显示名称（可选）<input value={target.rootName ?? ''} onChange={event => onChange({ rootName: event.target.value })} /></label>
      <label className="checkbox-label"><input type="checkbox" checked={target.mountAsRoot ?? true}
        onChange={event => onChange({ mountAsRoot: event.target.checked })} />导入后挂载到 Folio</label>
    </>}
    {target.mode === 'existingRoot' && <>
      <label>已有知识库<select required value={existingRootId}
        onChange={event => onChange({ existingRootId: event.target.value })}>
        <option value="" disabled>请选择一个可写知识库</option>
        {writableRoots.map(root => <option value={root.id} key={root.id}>{root.name}</option>)}
      </select></label>
      <label>子目录路径（可选）<input placeholder="例如 分享/笔记" value={target.subPath ?? ''}
        onChange={event => onChange({ subPath: event.target.value })} /></label>
    </>}
    {planned?.resolvedTargetDir && <div className="bundle-destination">
      <p className="bundle-path"><strong>实际落盘路径</strong> <code>{planned.resolvedTargetDir}</code></p>
      {planned.alreadyMountedRootId && <p>复用已有挂载「{planned.resolvedRootName}」</p>}
      {planned.willMountNewRoot && <p>将新增挂载为「{planned.resolvedRootName}」</p>}
      {planned.willMountNewRoot && planned.resolvedMountDir !== planned.resolvedTargetDir &&
        <p className="bundle-path"><strong>将新增挂载根目录：</strong><code>{planned.resolvedMountDir}</code></p>}
      {planned.needsCreateDir ? <p className="bundle-warning">目录不存在（确认后自动创建）</p> :
        planned.targetExists && <p>目录已存在</p>}
    </div>}
    {!!planned?.conflictCount && <div className="bundle-warning">
      <strong>{planned.conflictCount} 个文件冲突</strong>
      {planned.conflictSamples.length > 0 && <ul className="bundle-list">{planned.conflictSamples.map(path => <li key={path}>{path}</li>)}</ul>}
    </div>}
    {needsPath && <p>请输入新目录路径</p>}
    {planned?.error && <p role="alert" className="form-error">{planned.error}</p>}
  </fieldset>
}
