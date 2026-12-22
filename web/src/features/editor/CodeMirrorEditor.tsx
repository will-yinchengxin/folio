import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { basicSetup } from 'codemirror'
import { EditorView } from '@codemirror/view'
import { Compartment, EditorState, Transaction } from '@codemirror/state'
import { LanguageDescription } from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { useWorkbench, useWorkbenchStore, errorMessage } from '../../store/workbenchStore'
import type { ContentTarget } from '../../types/ui'
import type { DocumentDto } from '../../types/api'
import { cmTheme } from './cmTheme'
import { useDark } from '../../utils/useDark'
import { wikilinkCompletion } from './wikilinkCompletion'
import { uploadImageDetailed, uploadNotice, imageFiles, supportsImages } from './imageUpload'
import { EditorToolbar } from './EditorToolbar'

const theme = new Compartment(), language = new Compartment(), access = new Compartment()
const permissions = (readOnly: boolean) => [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly),
  EditorView.contentAttributes.of({ 'aria-label': '文档编辑器', 'aria-readonly': String(readOnly), tabindex: '0' })]

export function CodeMirrorEditor({ doc, value, jump, view, onView }: {
  doc: DocumentDto; value: string; jump: ContentTarget | null
  view: EditorView | null; onView(view: EditorView | null): void
}) {
  const host = useRef<HTMLDivElement>(null)
  const insertImagesRef = useRef<(files: File[], pos?: number) => void>(() => {})
  const dark = useDark()
  const preference = useWorkbench(state => state.prefs.theme)
  const [mode, setMode] = useState<'writing' | 'source'>(() => doc.kind !== 'markdown' || preference === 'pro' ? 'source' : 'writing')
  const store = useWorkbenchStore()
  const tree = useWorkbench(state => state.tree)
  const complete = useMemo(() => wikilinkCompletion(tree), [tree])
  const { docId, readOnly, kind, relPath } = doc

  useLayoutEffect(() => {
    const { edit, setCursor, notify, api } = store.getState()
    const pending = new Set<{ pos: number }>()
    const eol = value.match(/\r\n?|\n/)?.[0] ?? '\n'
    const editor = new EditorView({
      parent: host.current!, doc: value,
      extensions: [basicSetup, EditorState.allowMultipleSelections.of(true), EditorView.lineWrapping,
        theme.of(cmTheme(dark)), language.of([]),
        access.of(permissions(readOnly)), EditorView.updateListener.of(update => {
          if (update.docChanged) {
            for (const mark of pending) mark.pos = update.changes.mapPos(mark.pos, 1)
            if (!update.transactions.some(t => t.annotation(Transaction.remote))) {
              edit(docId, update.state.doc.sliceString(0, undefined, eol))
            }
          }
          if (update.docChanged || update.selectionSet) {
            const head = update.state.selection.main.head
            const line = update.state.doc.lineAt(head)
            setCursor(docId, { line: line.number, column: head - line.from + 1 })
          }
        })],
    })
    const cursor = store.getState().tabs.find(t => t.id === docId)?.cursor
    if (cursor) {
      const line = editor.state.doc.line(Math.min(cursor.line, editor.state.doc.lines))
      editor.dispatch({ selection: { anchor: Math.min(line.to, line.from + cursor.column - 1) }, scrollIntoView: true })
    }
    function insertImages(files: File[], pos?: number) {
      if (!files.length) return
      if (editor.state.readOnly) return notify('当前挂载为只读，无法上传图片')
      if (!supportsImages(kind)) return notify('仅 Markdown 和文本笔记支持图片')
      const mark = { pos: pos ?? editor.state.selection.main.head }
      pending.add(mark)
      void (async () => {
        let lastNotice: string | null = null
        let insertedCount = 0
        for (const file of files) {
          if (!pending.has(mark) || editor.state.readOnly) break
          try {
            const uploaded = await uploadImageDetailed(file, docId, editor.state.readOnly, api.uploadAsset)
            if (!pending.has(mark) || editor.state.readOnly) break
            const prefix = insertedCount > 0 ? '\n' : ''
            const insert = prefix + uploaded.markdown
            const follow = editor.state.selection.main.head === mark.pos
            editor.dispatch({ changes: { from: mark.pos, insert },
              selection: follow ? { anchor: mark.pos + insert.length } : undefined, scrollIntoView: follow })
            insertedCount++
            lastNotice = uploadNotice(uploaded) ?? lastNotice
          } catch (error) { notify(errorMessage(error)) }
        }
        pending.delete(mark)
        if (insertedCount > 0) {
          if (lastNotice) notify(lastNotice)
          if (store.getState().rail === 'assets') void store.getState().refreshAssets()
        }
      })()
    }
    insertImagesRef.current = insertImages
    function receive(event: ClipboardEvent | DragEvent) {
      const files = imageFiles('clipboardData' in event ? event.clipboardData : event.dataTransfer)
      if (!files.length) return
      event.preventDefault()
      event.stopPropagation()
      const at = 'clientX' in event && editor.scrollDOM.clientHeight ?
        editor.posAtCoords({ x: event.clientX, y: event.clientY }) : null
      insertImages(files, at ?? undefined)
    }
    function allowDrop(event: DragEvent) {
      if (event.dataTransfer?.types.includes('Files')) event.preventDefault()
    }
    editor.dom.addEventListener('dragover', allowDrop)
    editor.dom.addEventListener('paste', receive, true)
    editor.dom.addEventListener('drop', receive, true)
    if (!store.getState().modal) editor.focus()
    onView(editor)
    return () => {
      pending.clear()
      editor.dom.removeEventListener('dragover', allowDrop)
      editor.dom.removeEventListener('paste', receive, true)
      editor.dom.removeEventListener('drop', receive, true)
      editor.destroy()
      onView(null)
    }
  }, [store, docId, kind, onView])

  useLayoutEffect(() => {
    if (!view || view.dom.parentNode !== host.current) return
    view.dispatch({ effects: [theme.reconfigure(cmTheme(dark)), access.reconfigure(permissions(readOnly))] })
  }, [view, dark, readOnly])
  useLayoutEffect(() => {
    if (!view || view.dom.parentNode !== host.current) return
    let active = true
    if (kind === 'markdown') {
      view.dispatch({ effects: language.reconfigure([markdown({ base: markdownLanguage, codeLanguages: languages }),
        EditorState.languageData.of(() => [{ autocomplete: complete }])]) })
    } else {
      const filename = relPath.replace(/\.(zsh|bash)$/i, '.sh').replace(/\.(cfg|conf)$/i, '.ini')
      const lang = LanguageDescription.matchFilename(languages, filename)
      view.dispatch({ effects: language.reconfigure([]) })
      void lang?.load().then(extension => {
        if (active) view.dispatch({ effects: language.reconfigure(extension) })
      }).catch(() => { if (active) store.getState().notify('语言包未加载，已切换为纯文本') })
    }
    return () => { active = false }
  }, [view, kind, relPath, complete, store])
  useLayoutEffect(() => {
    if (!view || view.dom.parentNode !== host.current) return
    const text = value.replace(/\r\n?/g, '\n')
    if (view.state.doc.toString() === text) return
    const anchor = Math.min(text.length, view.state.selection.main.head)
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor },
      annotations: [Transaction.remote.of(true), Transaction.addToHistory.of(false)] })
  }, [view, value])
  useLayoutEffect(() => {
    if (!view || !jump || view.dom.parentNode !== host.current) return
    const anchor = view.state.doc.line(Math.max(1, Math.min(jump.line, view.state.doc.lines))).from
    view.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: 'start', yMargin: 0 }) })
  }, [view, jump])
  return <div className={`canvas-editor editor-${mode}`}>
    {!readOnly && view && <EditorToolbar view={view} mode={mode} onMode={setMode} markdown={kind === 'markdown'}
      allowImages={supportsImages(kind)} onPickImages={files => insertImagesRef.current(files)} />}
    <div className="cm-host" ref={host} />
  </div>
}
