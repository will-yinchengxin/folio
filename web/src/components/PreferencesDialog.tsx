import { useId, useMemo, useState } from 'react'
import type { DesktopFiles } from '../api/runtime'
import { errorMessage, idPath, treeDocIds, useWorkbench, useWorkbenchStore } from '../store/workbenchStore'
import { sameDraft, type Draft } from '../store/drafts'
import type { FontStyle } from '../store/uiPreferences'
import { THEME_CATALOG } from '../theme/catalog'
import type { Preferences, PreferencesTab } from '../types/ui'
import { copyText } from '../utils/clipboard'
import { Dialog } from './Dialog'
import { DefaultAppsPanel } from './DefaultAppsPanel'

const panels = [{ id: 'appearance', label: '外观与编辑' }, { id: 'defaultApps', label: '默认打开方式' }] as const

export function PreferencesDialog({ close, desktop, initialTab = 'appearance' }: {
  close: () => void; desktop?: DesktopFiles; initialTab?: PreferencesTab
}) {
  const [tab, setTab] = useState(initialTab)
  const id = useId()
  const selected = desktop ? tab : 'appearance'
  return <Dialog title="偏好设置" close={close} className={selected === 'defaultApps' ? 'default-app-preferences' : undefined}>
    {desktop && <div className="prefs-tabs segmented" role="tablist" aria-label="偏好设置分类">
      {panels.map(({ id: key, label }, index) => <button key={key} id={`${id}-${key}`} type="button" role="tab"
        aria-selected={selected === key} aria-controls={`${id}-panel-${key}`} tabIndex={selected === key ? 0 : -1}
        data-initial-focus={initialTab === 'defaultApps' && key === initialTab || undefined}
        onClick={() => setTab(key)} onKeyDown={event => {
          const next = event.key === 'Home' ? panels[0] : event.key === 'End' ? panels.at(-1) :
            ['ArrowLeft', 'ArrowRight'].includes(event.key) ? panels[(index + 1) % panels.length] : undefined
          if (!next) return
          event.preventDefault()
          setTab(next.id)
          document.getElementById(`${id}-${next.id}`)?.focus()
        }}>{label}</button>)}
    </div>}
    {desktop ? panels.map(({ id: key }) => <div key={key} role="tabpanel" id={`${id}-panel-${key}`}
      aria-labelledby={`${id}-${key}`} hidden={selected !== key}>
      {selected === key && (key === 'defaultApps' ? <DefaultAppsPanel desktop={desktop} /> : <AppearanceFields close={close} />)}
    </div>) : <AppearanceFields close={close} />}
    <footer className={selected === 'defaultApps' ? 'dialog-actions default-app-actions' : 'dialog-actions'}>
      <button type="button" className="button primary" onClick={close}>完成</button>
    </footer>
  </Dialog>
}

function AppearanceFields({ close }: { close: () => void }) {
  const prefs = useWorkbench(state => state.prefs)
  const setPrefs = useWorkbench(state => state.setPrefs)
  const uiPrefs = useWorkbench(state => state.uiPrefs)
  const setUiPrefs = useWorkbench(state => state.setUiPrefs)
  return <div className="dialog-body prefs-fields">
      <label>主题<select data-initial-focus value={prefs.theme} onChange={event => setPrefs({ theme: event.target.value as Preferences['theme'] })}>
        {THEME_CATALOG.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
        <option value="auto">跟随系统</option>
      </select></label>
      <label>正文字号<select value={prefs.fontSize} onChange={event => setPrefs({ fontSize: event.target.value as Preferences['fontSize'] })}>
        <option value="sm">小</option><option value="md">中</option><option value="lg">大</option>
      </select></label>
      <label>正文版心<select value={prefs.contentWidth} onChange={event => setPrefs({ contentWidth: event.target.value as Preferences['contentWidth'] })}>
        <option value="narrow">窄版</option><option value="comfortable">标准版心</option><option value="wide">宽版</option>
      </select></label>
      <label>正文字体<select value={uiPrefs.font} onChange={event => setUiPrefs({ font: event.target.value as FontStyle })}>
        <option value="auto">跟随主题</option><option value="sans">系统无衬线</option><option value="serif">人文衬线</option><option value="mono">等宽</option>
      </select></label>
      <label className="checkbox-label auto-save-setting">
        <input type="checkbox" checked={uiPrefs.autoSave} onChange={event => setUiPrefs({ autoSave: event.target.checked })} />
        自动保存
        <small>停止编辑 2 秒后保存。冲突、写入失败或清空正文时暂停。</small>
      </label>
      <LocalDrafts close={close} />
  </div>
}

function LocalDrafts({ close }: { close: () => void }) {
  const store = useWorkbenchStore()
  const { listDrafts, listLegacyDrafts, claimLegacyDraft, openDraft, discardDraft, notify } = store.getState()
  const revision = useWorkbench(state => state.draftRevision)
  const drafts = useMemo(() => [...listDrafts(), ...listLegacyDrafts()], [listDrafts, listLegacyDrafts, revision])
  const tree = useWorkbench(state => state.tree)
  const available = useMemo(() => treeDocIds(tree), [tree])
  const tabs = useWorkbench(state => state.tabs)
  const activeId = useWorkbench(state => state.activeDocId)
  const [confirm, setConfirm] = useState<Draft>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function run(action: () => Promise<void>, opening = false) {
    const epoch = store.getState().bootstrapEpoch
    setBusy(true)
    setError('')
    try {
      await action()
      setConfirm(undefined)
      if (opening && epoch === store.getState().bootstrapEpoch) close()
    } catch (reason) {
      setError(errorMessage(reason))
      setConfirm(undefined)
    } finally {
      setBusy(false)
    }
  }

  return <section className="local-drafts" aria-labelledby="local-drafts-heading">
    <h3 id="local-drafts-heading">本地草稿</h3>
    {!drafts.length && <p>暂无本地草稿</p>}
    {!!drafts.length && <ul>{drafts.map(draft => {
      const updated = new Date(draft.updatedAt)
      const tab = tabs.find(item => item.id === draft.docId)
      const missing = !draft.legacyKey && (!available.has(draft.docId) || tab?.orphaned || tab?.error)
      const active = !draft.legacyKey && activeId === draft.docId
      const selected = active && tab?.text === draft.text
      return <li key={draft.legacyKey ?? draft.docId + ':' + draft.ownerId}>
        <strong className="truncate" title={draft.docId}>{idPath(draft.docId)}</strong>
        {draft.updatedAt > 0 && Number.isFinite(updated.getTime()) && <time dateTime={updated.toISOString()}>{updated.toLocaleString()}</time>}
        <small>{draft.legacyKey ? '未归属旧草稿' : '会话 ' + draft.ownerId?.slice(0, 8)}{selected && ' · 当前正文'}</small>
        {missing && <small>原文件不可用，可复制草稿内容</small>}
        <p className="truncate">{draft.text.slice(0, 140).trim().replace(/\s+/g, ' ') || '（空白正文）'}</p>
        {confirm && sameDraft(confirm, draft)
          ? <div className="draft-actions"><span role="status">丢弃后将无法恢复此草稿。</span>
            <button type="button" className="button" disabled={busy} onClick={() => setConfirm(undefined)}>取消</button>
            <button type="button" className="button danger" disabled={busy} onClick={() => void run(() => discardDraft(confirm))}>确认丢弃</button>
          </div>
          : <div className="draft-actions">
            {draft.legacyKey ? <button type="button" className="text-button" disabled={busy}
              onClick={() => void run(async () => claimLegacyDraft(draft))}>认领到此工作区</button> :
              !missing && <button type="button" className="text-button" disabled={busy} onClick={() => void run(() => openDraft(draft), true)}>
                {active && !selected ? '切换到此草稿' : '打开文档'}
              </button>}
            <button type="button" className="text-button" disabled={busy} onClick={() => void copyText(draft.text, notify)}>复制内容</button>
            <button type="button" className="text-button danger-text" disabled={busy} onClick={() => { setConfirm(draft); setError('') }}>丢弃草稿</button>
          </div>}
      </li>
    })}</ul>}
    {error && <p role="alert" className="form-error">{error}</p>}
  </section>
}
