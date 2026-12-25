import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { basicSetup } from 'codemirror'
import { EditorView, placeholder } from '@codemirror/view'
import { Compartment, EditorState, Transaction } from '@codemirror/state'
import { LanguageDescription } from '@codemirror/language'
import { searchPanelOpen } from '@codemirror/search'
import { languages } from '@codemirror/language-data'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { useWorkbench, useWorkbenchStore } from '../../store/workbenchStore'
import type { ContentTarget } from '../../types/ui'
import type { DocumentDto } from '../../types/api'
import { cmTheme } from './cmTheme'
import { useDark } from '../../utils/useDark'
import { wikilinkCompletion } from './wikilinkCompletion'
import { imageFiles, supportsImages } from './imageUpload'
import { EditorToolbar } from './EditorToolbar'
import { SelectionToolbar } from './SelectionToolbar'
import { tagCompletion, slashCompletion } from './writingCompletion'
import { imagePlaceholders, insertImageUploads } from './imagePlaceholders'
import { copyText } from '../../utils/clipboard'

const theme = new Compartment(), language = new Compartment(), access = new Compartment(), wrapping = new Compartment()
const inputHint = new Compartment()
const permissions = (readOnly: boolean) => [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly),
  EditorView.contentAttributes.of({ 'aria-label': '文档编辑器', 'aria-readonly': String(readOnly), tabindex: '0' })]

function placeholderFor(kind: DocumentDto['kind'], readOnly: boolean) {
  if (readOnly) return []
  switch (kind) {
    case 'markdown': return placeholder('输入 / 插入标题、表格或流程图，[[ 关联笔记，直接粘贴截图…')
    case 'structured-txt': return placeholder('开始记录内容，或直接粘贴截图…')
    default: return placeholder('在此输入内容…')
  }
}

export function CodeMirrorEditor({ doc, value, jump, view, onView }: {
  doc: DocumentDto; value: string; jump: ContentTarget | null
  view: EditorView | null; onView(view: EditorView | null): void
}) {
  const host = useRef<HTMLDivElement>(null)
  const insertImagesRef = useRef<(files: File[], pos?: number) => void>(() => {})
  const dark = useDark()
  const [wrap, setWrap] = useState(true)
  const preference = useWorkbench(state => state.prefs.theme)
  const [mode, setMode] = useState<'writing' | 'source'>(() => doc.kind !== 'markdown' || preference === 'pro' ? 'source' : 'writing')
  const store = useWorkbenchStore()
  const tree = useWorkbench(state => state.tree)
  const tags = useWorkbench(state => state.tags)
  const completeLink = useMemo(() => wikilinkCompletion(tree), [tree])
  const completeTag = useMemo(() => tagCompletion(tags), [tags])
  const { docId, readOnly, kind, relPath } = doc

  useLayoutEffect(() => {
    const { edit, setCursor, notify, api } = store.getState()
    let active = true
    const eol = value.match(/\r\n?|\n/)?.[0] ?? '\n'
    const editor = new EditorView({
      parent: host.current!, doc: value,
      extensions: [basicSetup, EditorState.allowMultipleSelections.of(true), wrapping.of(EditorView.lineWrapping), imagePlaceholders,
        theme.of(cmTheme(dark)), language.of([]), inputHint.of(placeholderFor(kind, readOnly)),
        access.of(permissions(readOnly)), EditorView.updateListener.of(update => {
          if (searchPanelOpen(update.state) && !searchPanelOpen(update.startState)) {
            const close = update.view.dom.querySelector<HTMLButtonElement>('.cm-search button[name="close"]')
            if (close) {
              close.dataset.tooltip = '关闭查找替换'
              close.dataset.tooltipShortcut = 'Esc'
            }
          }
          if (update.docChanged) {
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
    const cursor = store.getState().cursorByDocId[docId]
    if (cursor) {
      const line = editor.state.doc.line(Math.min(cursor.line, editor.state.doc.lines))
      editor.dispatch({ selection: { anchor: Math.min(line.to, line.from + cursor.column - 1) }, scrollIntoView: true })
    }
    function insertImages(files: File[], pos?: number) {
      if (!files.length) return
      if (editor.state.readOnly) return notify('当前挂载为只读，无法上传图片')
      if (!supportsImages(kind)) return notify('仅 Markdown 和文本笔记支持图片')
      insertImageUploads(editor, files, pos ?? editor.state.selection.main.head, docId, {
        upload: api.uploadAsset, active: () => active, notify,
        refresh() { if (store.getState().rail === 'assets') void store.getState().refreshAssets() },
      })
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
      active = false
      editor.dom.removeEventListener('dragover', allowDrop)
      editor.dom.removeEventListener('paste', receive, true)
      editor.dom.removeEventListener('drop', receive, true)
      editor.destroy()
      onView(null)
    }
  }, [store, docId, kind, onView])

  useLayoutEffect(() => {
    if (!view || view.dom.parentNode !== host.current) return
    view.dispatch({ effects: [theme.reconfigure(cmTheme(dark)), access.reconfigure(permissions(readOnly)),
      inputHint.reconfigure(placeholderFor(kind, readOnly))] })
  }, [view, dark, readOnly, kind])
  useLayoutEffect(() => {
    if (!view || view.dom.parentNode !== host.current) return
    let active = true
    if (kind === 'markdown') {
      view.dispatch({ effects: language.reconfigure([markdown({ base: markdownLanguage, codeLanguages: languages }),
        EditorState.languageData.of(() => [{ autocomplete: completeLink }, { autocomplete: slashCompletion },
          { autocomplete: completeTag }])]) })
    } else {
      const filename = relPath.replace(/\.(zsh|bash)$/i, '.sh').replace(/\.(cfg|conf)$/i, '.ini')
      const lang = LanguageDescription.matchFilename(languages, filename)
      view.dispatch({ effects: language.reconfigure([]) })
      void lang?.load().then(extension => {
        if (active) view.dispatch({ effects: language.reconfigure(extension) })
      }).catch(() => { if (active) store.getState().notify('语言包未加载，已切换为纯文本') })
    }
    return () => { active = false }
  }, [view, kind, relPath, completeLink, completeTag, store])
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
  const readyView = view?.dom.parentNode === host.current ? view : null
  return <div className={`canvas-editor editor-${mode}`}>
    {!readOnly && readyView && <EditorToolbar view={readyView} mode={mode} onMode={setMode} kind={kind}
      wrap={wrap} onWrap={() => {
        readyView.dispatch({ effects: wrapping.reconfigure(wrap ? [] : EditorView.lineWrapping) })
        setWrap(!wrap)
      }}
      onCopy={() => {
        const { tabs, notify } = store.getState()
        void copyText(tabs.find(tab => tab.id === docId)?.text ?? value, notify)
      }}
      onPickImages={files => insertImagesRef.current(files)} />}
    {!readOnly && readyView && kind === 'markdown' && <SelectionToolbar view={readyView} />}
    <div className="cm-host" ref={host} />
  </div>
}
