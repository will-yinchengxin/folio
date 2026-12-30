import { isExternalDocId } from '../../types/api'
import { Copy, ImagePlus, Pencil, Plus, Trash2 } from 'lucide-react'
import { memo, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { createPortal } from 'react-dom'
import { Dialog } from '../../components/Dialog'
import { errorMessage, useWorkbench, useWorkbenchStore } from '../../store/workbenchStore'
import type { DocKind } from '../../types/api'
import type { InlineEdit } from '../../types/ui'
import { copyText } from '../../utils/clipboard'
import type { RenderedDocument } from '../../utils/document'
import { imageFiles, supportsImages, uploadImageDetailed, uploadNotice } from '../editor/imageUpload'
import { entryValue } from './TxtReader'
import {
  appendNewSection, appendToSectionRange, deleteSectionRange, deleteSingleLine,
  replaceSectionRange, replaceSingleLine, sectionText,
} from './sectionOps'

interface Target {
  start: number
  end: number
  entry?: HTMLElement
  label: string
  host: HTMLElement
}
let nextInlineSession = 0

// Attach controls beside sanitized blocks. Keep buttons out of headings, links,
// code and the exported HTML, and keep the original source-line anchors intact.
function attach(article: HTMLElement, content: RenderedDocument, text: string) {
  const targets: Target[] = []
  const cleanup: (() => void)[] = []
  const headings = new Map(content.headings.map(h => [h.line, h]))
  for (const node of Array.from(article.children)) {
    if (!(node instanceof HTMLElement)) continue
    const start = Number(node.dataset.sourceLine)
    const heading = headings.get(start)
    if (!heading && !node.dataset.entryEnd) continue
    const row = document.createElement('div')
    row.className = heading ? 'reader-heading' : 'reader-entry'
    const host = document.createElement('div')
    host.className = 'reader-controls'
    node.before(row)
    row.append(node, host)
    cleanup.push(() => row.replaceWith(node))
    targets.push({ start, end: heading?.endLine ?? Number(node.dataset.entryEnd), host,
      entry: heading ? undefined : node, label: heading?.text ?? '第 ' + start + ' 行' })
  }
  if (!headings.size) {
    const end = text.split(/\r\n?|\n/).length - Number(/[\r\n]$/.test(text))
    if (end >= content.bodyLine && text) {
      const host = document.createElement('div')
      host.className = 'reader-controls reader-body-tools'
      const front = content.bodyLine > 1 && article.querySelector(':scope > [data-source-line="1"]')
      if (front) front.after(host)
      else article.prepend(host)
      cleanup.push(() => host.remove())
      targets.push({ start: content.bodyLine, end, host, label: '正文' })
    }
  }
  const footer = document.createElement('div')
  footer.className = 'reader-controls reader-add'
  article.append(footer)
  cleanup.push(() => footer.remove())
  return { targets, footer, destroy: () => cleanup.forEach(fn => fn()) }
}

export function ReaderActions({ article, content, docId, text }: {
  article: HTMLElement; content: RenderedDocument; docId: string; text: string
}) {
  const store = useWorkbenchStore()
  const tab = useWorkbench(useShallow(state => {
    const current = state.tabs.find(t => t.id === docId)
    return current && { document: current.document, inline: current.inline, externalChanged: current.externalChanged,
      saving: current.saving, matchesPreview: current.text === text }
  }))
  const changing = useWorkbench(state => state.changingTree)
  const kind = tab?.document?.doc.kind
  const [slots, setSlots] = useState<ReturnType<typeof attach>>()
  const [deletion, setDeletion] = useState<{ target: Target; source: string }>()
  useLayoutEffect(() => {
    if (!kind || kind === 'code') return
    const result = attach(article, content, text)
    setSlots(result)
    return result.destroy
  }, [article, content, kind, text])
  const inline = tab?.inline
  const locked = !tab?.document || tab.document.doc.readOnly || tab.externalChanged || tab.saving || changing || !tab.matchesPreview
  const { setInline, commitText, notify } = store.getState()
  const actions = useMemo(() => ({
    open(target: Target, append = false) {
      const { start, end, entry } = target
      const mode = append ? 'append' : entry ? 'line' : 'edit'
      const raw = sectionText(text, start, end)
      setInline(docId, { sessionId: ++nextInlineSession, start, end, source: text, mode, title: '',
        value: append ? '' : entry && start === end ? raw.replace(/(?:\r\n?|\n)$/, '') : raw })
    },
    copy(target: Target) {
      void copyText(target.entry ? entryValue(target.entry) : sectionText(text, target.start, target.end), notify)
    },
    remove(target: Target) { setDeletion({ target, source: text }) },
  }), [docId, text, notify, setInline])
  if (!slots || !kind || kind === 'code') return null
  const newLabel = kind === 'markdown' ? '新建章节' : '新建文本段'
  const stale = inline && inline.source !== text
  const editorHost = inline && !stale && slots.targets.find(t => t.start === inline.start && !!t.entry === (inline.mode === 'line'))?.host
  function submit(edit: InlineEdit) {
    if (!kind || locked || stale) return
    const { start, end, mode, value, title } = edit
    const next = mode === 'new' ? appendNewSection(text, kind, title, value) :
      mode === 'append' ? appendToSectionRange(text, start, end, value) :
      mode === 'line' && start === end ? replaceSingleLine(text, start, value) : replaceSectionRange(text, start, end, value)
    void commitText(docId, text, next, '已保存段落', { inline: edit })
  }
  function remove(target: Target) {
    const { start, end, entry } = target
    const next = entry && start === end ? deleteSingleLine(text, start) : deleteSectionRange(text, start, end)
    setDeletion(undefined)
    void commitText(docId, text, next, entry ? '已删除该行' : '已删除段落', { confirmEmpty: !next.trim() || undefined })
  }
  return <>
    {slots.targets.map(t => createPortal(<Tools target={t} actions={actions} locked={locked || !!inline} />,
      t.host, (t.entry ? 'line' : 'section') + t.start))}
    {!locked && !inline && createPortal(<button type="button" className="text-button" onClick={() =>
      setInline(docId, { sessionId: ++nextInlineSession, mode: 'new', start: 0, end: 0, value: '', title: '', source: text })}>
      <Plus />{newLabel}</button>, slots.footer)}
    {inline && createPortal(<InlineEditor key={inline.sessionId} docId={docId} kind={kind} edit={inline} locked={locked || !!stale}
      change={edit => setInline(docId, edit)} save={() => submit(inline)} />, editorHost || slots.footer)}
    {deletion && <Dialog title={deletion.target.entry ? '删除该行' : '删除本段'} close={() => setDeletion(undefined)}>
      <div className="dialog-body"><p>确定从原文件删除「{deletion.target.label}」
        {deletion.target.entry ? '' : '及其全部内容（包含子章节）'}？{isExternalDocId(docId)
          ? '将直接修改原文件，不会创建历史快照。' : '保存前将创建历史快照。'}</p></div>
      <footer className="dialog-actions">
        <button className="button" data-initial-focus onClick={() => setDeletion(undefined)}>取消</button>
        <button className="button danger" disabled={locked || deletion.source !== text} onClick={() => remove(deletion.target)}>确认删除</button>
      </footer>
    </Dialog>}
  </>
}

type Actions = { open(t: Target, append?: boolean): void; copy(t: Target): void; remove(t: Target): void }
const Tools = memo(function Tools({ target, actions, locked }: { target: Target; actions: Actions; locked: boolean }) {
  const { entry, label } = target
  return <div className="reader-tools toolbar" role="group" aria-label={label + ' 的操作'}>
    {!locked && <>
      <button className="icon-button" aria-label={entry ? '编辑该行' : '编辑本段'} data-tooltip={entry ? '编辑该行' : '编辑本段'} onClick={() => actions.open(target)}><Pencil /></button>
      {!entry && <button className="icon-button" aria-label="追加内容" data-tooltip="追加内容" onClick={() => actions.open(target, true)}><Plus /></button>}
    </>}
    <button className="icon-button" aria-label={entry ? '复制值' : '复制本段'} data-tooltip={entry ? '复制值' : '复制本段'} onClick={() => actions.copy(target)}><Copy /></button>
    {!locked && <button className="icon-button danger-text" aria-label={entry ? '删除该行' : '删除本段'} data-tooltip={entry ? '删除该行' : '删除本段'} onClick={() => actions.remove(target)}><Trash2 /></button>}
  </div>
})

function InlineEditor({ docId, kind, edit, locked, change, save }: {
  docId: string; kind: DocKind; edit: InlineEdit; locked: boolean; change(value?: InlineEdit): void; save(): void
}) {
  const store = useWorkbenchStore()
  const fieldRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const mounted = useRef(false)
  const uploadInProgress = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const [uploading, setUploading] = useState(false)
  const { mode, value, title } = edit
  const single = mode === 'line' && edit.start === edit.end
  const canImage = !locked && !isExternalDocId(docId) && supportsImages(kind)
  const invalid = locked || uploading || (mode === 'new' && !title.trim()) || (mode === 'append' && !value.trim())

  async function attachImages(files: File[]) {
    if (!files.length || !canImage || uploadInProgress.current) return
    const { api, notify } = store.getState()
    function liveEdit() {
      const state = store.getState()
      const tab = state.tabs.find(item => item.id === docId)
      const inline = tab?.inline
      if (!mounted.current || state.activeDocId !== docId || !tab?.document || tab.document.doc.readOnly ||
        tab.externalChanged || tab.saving || state.changingTree || !inline || inline.sessionId !== edit.sessionId ||
        inline.start !== edit.start || inline.end !== edit.end || tab.text !== edit.source || inline.source !== edit.source) return
      return inline
    }
    const el = fieldRef.current
    const start = el?.selectionStart ?? edit.value.length
    const end = el?.selectionEnd ?? start
    uploadInProgress.current = true
    setUploading(true)
    const snippets: string[] = []
    let notice: string | null = null
    try {
      for (const file of files) {
        if (!liveEdit()) return
        try {
          const uploaded = await uploadImageDetailed(file, docId, false, api.uploadAsset)
          if (!liveEdit()) return
          snippets.push(uploaded.markdown)
          notice = uploadNotice(uploaded) ?? notice
        } catch (error) {
          if (liveEdit()) notify(errorMessage(error))
        }
      }
      const current = liveEdit()
      if (snippets.length && current) {
        const insert = snippets.join(single ? ' ' : '\n')
        const unchanged = current.value === edit.value
        const pos = unchanged ? start : fieldRef.current?.selectionEnd ?? current.value.length
        const stop = unchanged ? end : pos
        const nextValue = current.value.slice(0, pos) + insert + current.value.slice(stop)
        change({ ...current, value: nextValue })
        if (notice) notify(notice)
        if (store.getState().rail === 'assets') void store.getState().refreshAssets()
        requestAnimationFrame(() => {
          const target = fieldRef.current
          if (target && liveEdit()) {
            const caret = pos + insert.length
            target.focus()
            target.setSelectionRange(caret, caret)
          }
        })
      }
    } finally {
      uploadInProgress.current = false
      if (mounted.current) setUploading(false)
    }
  }

  function handlePaste(e: ClipboardEvent) {
    const files = imageFiles(e.clipboardData)
    if (!files.length) return
    e.preventDefault()
    e.stopPropagation()
    void attachImages(files)
  }

  function handleDrop(e: DragEvent) {
    const files = imageFiles(e.dataTransfer)
    if (!files.length) return
    e.preventDefault()
    e.stopPropagation()
    void attachImages(files)
  }

  function handleDragOver(e: DragEvent) {
    if (canImage && e.dataTransfer?.types.includes('Files')) e.preventDefault()
  }

  function keyDown(e: KeyboardEvent) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') { e.preventDefault(); change(); return }
    if (((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') ||
        (e.key === 'Enter' && !e.shiftKey && (single || mode === 'append'))) {
      e.preventDefault()
      if (!invalid) save()
    }
  }
  return <div className={single && !locked ? 'inline-editor inline-line' : 'inline-editor'}
    onKeyDown={keyDown} onPaste={handlePaste} onDragOver={handleDragOver} onDrop={handleDrop}>
    {locked && <span role="status">原文或权限已变化，请复制编辑内容后取消。</span>}
    {mode === 'new' && <input autoFocus aria-label="标题" placeholder="标题" value={title}
      onChange={e => change({ ...edit, title: e.target.value })} />}
    {single ? <input ref={node => { fieldRef.current = node }} autoFocus aria-label="编辑该行" value={value}
      onChange={e => change({ ...edit, value: e.target.value })} /> :
      <textarea ref={node => { fieldRef.current = node }} autoFocus={mode !== 'new'} aria-label={mode === 'append' ? '追加内容' : '段落原文'} value={value}
        rows={mode === 'append' ? 2 : Math.min(18, Math.max(5, edit.end - edit.start + 2))}
        placeholder={mode === 'append'
          ? (canImage ? '输入内容或直接粘贴截图，回车保存，Shift + 回车换行' : '输入内容，回车保存，Shift + 回车换行')
          : (canImage ? '正文（支持直接粘贴或拖入截图）' : '正文')}
        onChange={e => change({ ...edit, value: e.target.value })} />}
    <div className="toolbar">
      {canImage && <>
        <input ref={fileRef} type="file" accept="image/*" multiple hidden aria-label="选择图片文件"
          onChange={e => {
            const files = Array.from(e.target.files ?? [])
            e.target.value = ''
            if (files.length) void attachImages(files)
          }} />
        <button type="button" className="text-button inline-image-btn" disabled={uploading}
          data-tooltip="插入图片（支持粘贴截图）" data-tooltip-shortcut="⌘V" aria-label="插入图片"
          onClick={() => fileRef.current?.click()}><ImagePlus />{uploading ? '上传中…' : '贴图'}</button>
      </>}
      <button className="text-button" onClick={() => change()}>取消 <kbd>Esc</kbd></button>
      <button className="button primary" disabled={invalid} onClick={save}>保存 {single || mode === 'append' ? '↵' : '⌘S'}</button>
    </div>
  </div>
}
