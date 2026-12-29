import { FileArchive, Upload } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, type ApiClient } from '../../api/client'
import { Dialog } from '../../components/Dialog'
import { errorMessage, useWorkbench, useWorkbenchStore } from '../../store/workbenchStore'
import type { BundleImportPlan, BundleImportResult, BundlePlanRequest, BundleSource, ConflictPolicy, PostRoutes } from '../../types/api'
import { BundleImportTarget } from './BundleImportTarget'
import { buildBundleTarget, formatBundleBytes, missingDirectoriesSignature, type BundleTargetDraft } from './bundleHelpers'
import './bundle.css'

interface Configuration {
  conflictPolicy: ConflictPolicy
  targets: Record<string, BundleTargetDraft>
}
type Preview = PostRoutes['bundle/inspect'][1] & { source: BundleSource; fileName: string }

function defaultConfiguration(preview: Preview): Configuration {
  return {
    conflictPolicy: preview.defaultPlan.conflictPolicy,
    targets: Object.fromEntries(preview.defaultPlan.items.map(({ entryId, mode }) => [entryId, { mode }])),
  }
}

function planRequest(preview: Preview, configuration: Configuration): BundlePlanRequest {
  return {
    source: preview.source,
    conflictPolicy: configuration.conflictPolicy,
    targets: preview.manifest.entries.map(({ entryId }) => buildBundleTarget(entryId, configuration.targets[entryId])),
  }
}

async function verifyPackage(api: ApiClient, preview: Preview, plan: BundleImportPlan, signal?: AbortSignal) {
  if (preview.source.kind !== 'path' || plan.planDigest === preview.defaultPlan.planDigest) return
  // Compare the default plans on either side of a plan with edited destinations.
  const verified = await api.post('bundle/inspect', { source: preview.source }, signal)
  if (verified.defaultPlan.planDigest !== preview.defaultPlan.planDigest) {
    throw new Error('分享包或原目录在重新检查期间发生变化，请重新检查。')
  }
}

const conflictPolicies: { value: ConflictPolicy; label: string }[] = [
  { value: 'skip', label: '跳过已有文件（默认）' },
  { value: 'overwrite', label: '覆盖已有文件（自动留快照）' },
  { value: 'rename', label: '重命名保留两者' },
]

function ImportSummary({ result }: { result: BundleImportResult }) {
  const newMounts = result.mountedRoots.filter(root => root.newlyMounted)
  return <>
    <p>{result.importedFiles} 个文件已导入，跳过 {result.skippedFiles} 个，覆盖 {result.overwrittenFiles} 个，重命名 {result.renamedFiles} 个</p>
    <p>导入 {result.importedAssets} 张集中图片，复用 {result.reusedAssets} 张</p>
    {result.backupDir && <p className="bundle-path"><strong>被覆盖的附件/图片/未挂载文件已备份至：</strong><code>{result.backupDir}</code></p>}
    {result.createdDirs.length > 0 && <section>
      <h4>新创建目录</h4>
      <ul className="bundle-list">{result.createdDirs.map(path => <li key={path}><code>{path}</code></li>)}</ul>
    </section>}
    {newMounts.length > 0 && <section>
      <h4>新增挂载目录</h4>
      <ul className="bundle-list">{newMounts.map(root => <li key={root.id}>{root.name} <code>{root.path}</code></li>)}</ul>
    </section>}
    {result.warnings.length > 0 && <ul className="bundle-warning bundle-list">{result.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>}
  </>
}

export function ImportBundleModal({ close }: { close: () => void }) {
  const store = useWorkbenchStore()
  const api = useWorkbench(state => state.api)
  const roots = useWorkbench(state => state.roots)
  const tauri = useWorkbench(state => state.tauri)
  const nativePicker = useWorkbench(state => state.capabilities.nativePicker)
  const [manualPath, setManualPath] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [configuration, setConfiguration] = useState<Configuration | null>(null)
  const [checked, setChecked] = useState<{ configuration: Configuration; plan: BundleImportPlan } | null>(null)
  const [planFailure, setPlanFailure] = useState<{ configuration: Configuration; message: string } | null>(null)
  const [confirmedSignature, setConfirmedSignature] = useState<string | null>(null)
  const [packageRefresh, setPackageRefresh] = useState<'checking' | 'failed' | 'updated' | 'entriesChanged' | null>(null)
  const [showFiles, setShowFiles] = useState(false)
  const [result, setResult] = useState<BundleImportResult | null>(null)
  const [operation, setBusy] = useState<'source' | 'folder' | 'import' | null>(null)
  const busy = packageRefresh === 'checking' ? 'refresh' : operation
  const [error, setError] = useState('')
  const [dragging, setDragging] = useState(false)
  const requestId = useRef(0)
  const fileInput = useRef<HTMLInputElement>(null)
  const chooseButton = useRef<HTMLButtonElement>(null)
  const stageTitle = useRef<HTMLHeadingElement>(null)
  const writableRoots = roots.filter(root => root.exists && !root.readOnly)
  const request = useMemo(() => preview && configuration && planRequest(preview, configuration), [preview, configuration])

  const plan = checked?.configuration === configuration ? checked?.plan : undefined
  const planError = planFailure?.configuration === configuration ? planFailure?.message : undefined
  const inspectionBlocked = packageRefresh === 'checking' || packageRefresh === 'failed'
  const planning = !!preview && !inspectionBlocked && !plan && !planError
  const missingSignature = missingDirectoriesSignature(plan?.missingDirectories ?? [])
  const confirmed = missingSignature !== null && missingSignature === confirmedSignature
  const invalidTarget = Object.values(configuration?.targets ?? {}).some(target =>
    (target.mode === 'customPath' && !target.customPath?.trim()) ||
    (target.mode === 'existingRoot' && !writableRoots.some(root => root.id === target.existingRootId)))
  const canImport = !!plan?.canImport && !plan.items.some(item => item.error) &&
    !invalidTarget && !inspectionBlocked && !planning && !busy && (!missingSignature || confirmed)

  useEffect(() => { if (preview || result) stageTitle.current?.focus() }, [preview, result])
  useEffect(() => { if (!preview && !busy) chooseButton.current?.focus() }, [preview, busy])
  useEffect(() => {
    if (!request || !configuration || plan || inspectionBlocked) return
    const id = ++requestId.current
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const nextPlan = await api.post('bundle/plan', request, controller.signal)
        if (id !== requestId.current || controller.signal.aborted) return
        if (preview && packageRefresh) await verifyPackage(api, preview, nextPlan, controller.signal)
        if (id !== requestId.current || controller.signal.aborted) return
        const signature = missingDirectoriesSignature(nextPlan.missingDirectories)
        setConfirmedSignature(previous => previous === signature ? previous : null)
        setChecked({ configuration, plan: nextPlan })
      } catch (reason) {
        if (id === requestId.current && !controller.signal.aborted) {
          setPlanFailure({ configuration, message: errorMessage(reason) })
        }
      }
    }, 250)
    return () => { clearTimeout(timer); controller.abort() }
  }, [api, configuration, inspectionBlocked, packageRefresh, plan, preview, request])

  async function inspect(source: BundleSource, fileName: string) {
    setError('')
    const data = await api.post('bundle/inspect', { source })
    const next = { ...data, source, fileName }
    const initial = defaultConfiguration(next)
    setConfirmedSignature(null)
    setConfiguration(initial)
    setChecked({ configuration: initial, plan: data.defaultPlan })
    setPreview(next)
  }

  async function refreshPackage(previous: Preview, draft: Configuration) {
    requestId.current++
    setConfirmedSignature(null)
    setChecked(null)
    setPlanFailure(null)
    setError('')
    setPackageRefresh('checking')
    try {
      const { source, fileName } = previous
      const data = await api.post('bundle/inspect', { source })
      const next = { ...data, source, fileName }
      const previousIds = new Set(previous.manifest.entries.map(entry => entry.entryId))
      const sameEntries = previousIds.size === next.manifest.entries.length &&
        next.manifest.entries.every(entry => previousIds.has(entry.entryId))
      const nextConfiguration = sameEntries ? draft : defaultConfiguration(next)
      const nextPlan = sameEntries ? await api.post('bundle/plan', planRequest(next, nextConfiguration)) : data.defaultPlan
      await verifyPackage(api, next, nextPlan)
      setPreview(next)
      setConfiguration(nextConfiguration)
      setChecked({ configuration: nextConfiguration, plan: nextPlan })
      setPackageRefresh(sameEntries ? 'updated' : 'entriesChanged')
    } catch (reason) {
      setError(errorMessage(reason))
      setPackageRefresh('failed')
    }
  }

  async function chooseSource(selection: File | (() => Promise<string | null>)) {
    if (busy) return
    setBusy('source')
    try {
      if (typeof selection === 'function') {
        const path = await selection()
        if (path) await inspect({ kind: 'path', path }, path.split('/').at(-1) || path)
      } else {
        if (!/\.zip$/i.test(selection.name)) throw new Error('请选择 .folio.zip 或 .zip 分享包')
        setError('')
        const upload = await api.uploadBundle(selection)
        await inspect({ kind: 'staged', stagedId: upload.stagedId }, upload.fileName)
      }
    } catch (reason) { setError(errorMessage(reason)) }
    finally { setBusy(null) }
  }

  function edit(update: (current: Configuration) => Configuration) {
    requestId.current++
    setError('')
    setConfiguration(current => current && update(current))
  }

  function changeTarget(entryId: string, patch: Partial<BundleTargetDraft>) {
    edit(current => {
      const target = current.targets[entryId]
      return { ...current, targets: { ...current.targets, [entryId]: {
        ...target,
        ...(patch.mode === 'existingRoot' && !target.existingRootId ? { existingRootId: writableRoots[0]?.id } : {}),
        ...patch,
      } } }
    })
  }

  function setAllModes(mode: 'original' | 'customPath') {
    edit(current => ({ ...current,
      targets: Object.fromEntries(Object.entries(current.targets).map(([id, target]) => [id, { ...target, mode }])),
    }))
  }

  async function chooseFolder(entryId: string) {
    setBusy('folder')
    try {
      const path = await store.getState().pickFolder()
      if (path !== null) changeTarget(entryId, { customPath: path })
    } catch (reason) { setError(errorMessage(reason)) }
    finally { setBusy(null) }
  }

  async function runImport() {
    if (!canImport || !plan || !request || !preview || !configuration) return
    setBusy('import')
    setError('')
    try {
      const imported = await api.post('bundle/import', { ...request, planDigest: plan.planDigest, createMissingDirs: confirmed })
      const workspace = store.getState()
      await workspace.refreshWorkspace()
      setResult(imported)
      workspace.notify('分享包已导入')
    } catch (reason) {
      if (reason instanceof ApiError && (reason.isConflict || reason.code === 'CONFLICT')) {
        await refreshPackage(preview, configuration)
      } else {
        edit(current => ({ ...current }))
        setError(errorMessage(reason))
      }
    } finally { setBusy(null) }
  }

  function reset() {
    requestId.current++
    setPreview(null)
    setConfiguration(null)
    setChecked(null)
    setPlanFailure(null)
    setConfirmedSignature(null)
    setPackageRefresh(null)
    setShowFiles(false)
    setError('')
  }

  const manifest = preview?.manifest
  const plannedItems = new Map(plan?.items.map(item => [item.entryId, item]))
  return <Dialog title="导入 Folio 分享包" close={close} wide={!!preview} dismissDisabled={!!busy || packageRefresh === 'checking'}>
    {result ? <>
      <div className="dialog-body bundle-body">
        <h3 ref={stageTitle} tabIndex={-1}>导入完成</h3>
        <ImportSummary result={result} />
      </div>
      <footer className="dialog-actions">
        <button type="button" className={`button${result.firstImportedDocId ? '' : ' primary'}`} onClick={close}>完成</button>
        {result.firstImportedDocId && <button type="button" className="button primary" onClick={() => {
          const workspace = store.getState()
          close()
          void workspace.openDoc(result.firstImportedDocId!)
          workspace.setView('read')
        }}>打开导入的文档</button>}
      </footer>
    </> : preview && configuration && manifest ? <>
      <div className="dialog-body bundle-body">
        <section className="bundle-card">
          <h3 ref={stageTitle} tabIndex={-1}>{preview.fileName}</h3>
          <p>{manifest.entryCount} 个条目，{manifest.docCount} 篇文档，{manifest.fileCount} 个文件，{manifest.assetCount} 张集中图片，{formatBundleBytes(manifest.totalBytes)}</p>
          <p>导出时间 <time dateTime={manifest.createdAt}>{new Date(manifest.createdAt).toLocaleString('zh-CN')}</time></p>
          <p className="bundle-path">本机 <code>$HOME</code>：<code>{preview.defaultPlan.homeDir}</code></p>
          <details onToggle={event => setShowFiles(event.currentTarget.open)}>
            <summary>包内文件</summary>
            {showFiles && manifest.entries.map(entry => <section key={entry.entryId}>
              <h4>{entry.root.name}{entry.relPath && ` / ${entry.relPath}`}</h4>
              <ul className="bundle-list">{entry.files.map(file => <li key={file.archivePath}>
                <code>{file.relPath}</code> <small>{formatBundleBytes(file.size)}</small>
              </li>)}</ul>
            </section>)}
          </details>
        </section>
        {packageRefresh && <p role="alert" className="bundle-warning">导入计划已变化。{{
          checking: '正在重新检查分享包与导入位置…',
          failed: '重新检查未完成，请重新检查或重新选包。',
          updated: '已刷新包清单并重新检测目录与冲突，请再次确认。',
          entriesChanged: '分享包条目已变化，导入目标已重置，请重新核对全部条目。',
        }[packageRefresh]}</p>}
        {packageRefresh === 'failed' && <button type="button" className="button pick-folder"
          disabled={!!busy} onClick={() => void refreshPackage(preview, configuration)}>重新检查分享包</button>}
        <div className="bundle-inline">
          <button type="button" className="button" disabled={!!busy} onClick={() => setAllModes('original')}>全部保留原目录</button>
          <button type="button" className="button" disabled={!!busy} onClick={() => setAllModes('customPath')}>全部定义新目录</button>
        </div>
        <fieldset className="bundle-fieldset bundle-policies" disabled={!!busy}>
          <legend>遇到同名文件时</legend>
          <div className="bundle-inline">
            {conflictPolicies.map(({ value, label }) => <label key={value} className="checkbox-label">
              <input type="radio" name="bundle-conflict" checked={configuration.conflictPolicy === value}
                onChange={() => edit(current => ({ ...current, conflictPolicy: value }))} />{label}
            </label>)}
          </div>
        </fieldset>
        {preview.defaultPlan.items.map(source => <BundleImportTarget key={source.entryId} source={source}
          planned={plannedItems.get(source.entryId)} target={configuration.targets[source.entryId]}
          writableRoots={writableRoots} disabled={!!busy} onChange={patch => changeTarget(source.entryId, patch)}
          chooseFolder={nativePicker ? () => void chooseFolder(source.entryId) : undefined} />)}
        {plan?.missingDirectories.length ? <section className="bundle-warning bundle-confirm">
          <h3>导入需要创建目录</h3>
          <ul className="bundle-list">{plan.missingDirectories.map(path => <li key={path}><code>{path}</code></li>)}</ul>
          <label className="checkbox-label"><input type="checkbox" disabled={!!busy} checked={confirmed}
            onChange={event => setConfirmedSignature(event.target.checked ? missingSignature : null)} />
            我确认创建以上 {plan.missingDirectories.length} 个不存在的目录
          </label>
        </section> : null}
        {planning && <p role="status">正在检查导入位置…</p>}
        {planError && <div className="bundle-inline"><p className="form-error" role="alert">{planError}</p>
          <button type="button" className="button" disabled={!!busy} onClick={() => {
            if (packageRefresh) void refreshPackage(preview, configuration)
            else edit(current => ({ ...current }))
          }}>重新检查</button>
        </div>}
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
      <footer className="dialog-actions">
        <button type="button" className="button" disabled={!!busy} onClick={reset}>重新选包</button>
        <button type="button" className="button primary" disabled={!canImport} onClick={() => void runImport()}>
          {busy === 'import' ? '正在导入…' : '开始导入'}
        </button>
      </footer>
    </> : <>
      <div className="dialog-body bundle-body" aria-busy={busy === 'source'}>
        {tauri ? <>
          <button type="button" ref={chooseButton} className="button pick-folder" data-initial-focus disabled={!!busy}
            onClick={() => void chooseSource(api.pickOpenBundleFile)}><FileArchive />选择分享包（.folio.zip）</button>
          <details>
            <summary>手动输入路径</summary>
            <form className="bundle-path-input" onSubmit={event => {
              event.preventDefault()
              if (manualPath.trim()) void chooseSource(async () => manualPath.trim())
            }}>
              <label>分享包路径<input required disabled={!!busy} placeholder="~/Downloads/笔记.folio.zip" value={manualPath}
                onChange={event => setManualPath(event.target.value)} /></label>
              <button type="submit" className="button" disabled={!!busy || !manualPath.trim()}>预览分享包</button>
            </form>
            <small>支持 ~/ 和 $HOME/ 路径。</small>
          </details>
        </> : <div className="bundle-dropzone" data-dragging={dragging || undefined} onDragOver={event => {
          event.preventDefault()
          event.dataTransfer.dropEffect = busy ? 'none' : 'copy'
          if (!busy) setDragging(true)
        }} onDragLeave={event => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false)
        }} onDrop={event => {
          event.preventDefault()
          setDragging(false)
          const file = event.dataTransfer.files[0]
          if (file) void chooseSource(file)
        }}>
          <input ref={fileInput} type="file" aria-label="分享包文件" accept=".zip,.folio.zip" hidden disabled={!!busy} onChange={event => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            if (file) void chooseSource(file)
          }} />
          <button type="button" ref={chooseButton} className="button" data-initial-focus disabled={!!busy}
            onClick={() => fileInput.current?.click()}><Upload />选择分享包（.folio.zip）</button>
          <small>也可以将分享包拖到这里</small>
        </div>}
        {busy && <p role="status">{tauri ? '正在打开分享包…' : '正在上传并检查分享包…'}</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
      <footer className="dialog-actions"><button type="button" className="button" disabled={!!busy} onClick={close}>取消</button></footer>
    </>}
  </Dialog>
}
