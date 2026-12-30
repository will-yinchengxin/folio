import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { basicSetup } from 'codemirror'
import { EditorView, placeholder, type ViewUpdate } from '@codemirror/view'
import { Compartment, EditorState, Transaction, type Extension } from '@codemirror/state'
import { LanguageDescription } from '@codemirror/language'
import { searchPanelOpen } from '@codemirror/search'
import { languages } from '@codemirror/language-data'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { useWorkbench, useWorkbenchStore } from '../../store/workbenchStore'
import type { ContentTarget } from '../../types/ui'
import { isExternalDoc } from '../../types/api'
import type { DocumentDto } from '../../types/api'
import { cmTheme } from './cmTheme'
import { useDark } from '../../utils/useDark'
import { wikilinkCompletion } from './wikilinkCompletion'
import { imageFiles, supportsImages } from './imageUpload'
import { EditorToolbar } from './EditorToolbar'
import { SelectionToolbar, selectionToolbarListener } from './SelectionToolbar'
import { tagCompletion, slashCompletion } from './writingCompletion'
import { imagePlaceholders, insertImageUploads } from './imagePlaceholders'
import { copyText } from '../../utils/clipboard'
import type { ViewportHandoff } from '../../store/documentMemory'
import type { EditorActivity } from '../reader/scrollSync'

const theme = new Compartment(), language = new Compartment(), access = new Compartment(), wrapping = new Compartment()
const emptyLanguage: Extension = []
const markdownSupport = markdown({ base: markdownLanguage, codeLanguages: languages })
const inputHint = new Compartment(), listener = new Compartment(), completion = new Compartment()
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

function selectionFits(editor: EditorView, target: number) {
  const { doc, selection } = editor.state
  const first = doc.line(target)
  const height = editor.scrollDOM.clientHeight
  // Flush the initial estimate, without treating a tall heading as every row.
  editor.lineBlockAtHeight(0)
  return selection.ranges.every(range => {
    const distance = doc.lineAt(range.to).number - target
    return range.from >= first.from && distance <= 15 && (distance + 1) * editor.defaultLineHeight <= height
  })
}

function afterScrollMeasure(editor: EditorView, check: () => void) {
  editor.requestMeasure({
    read: view => view.scrollDOM.clientHeight,
    // CodeMirror applies scrollIntoView after its measure writes, in the same turn.
    write: height => { if (height) queueMicrotask(check) },
  })
}

function selectionVisible(editor: EditorView) {
  const top = editor.scrollDOM.scrollTop - editor.documentPadding.top
  const bottom = top + editor.scrollDOM.clientHeight
  return editor.state.selection.ranges.every(range => {
    const first = editor.lineBlockAt(range.from)
    const last = editor.lineBlockAt(range.to)
    return first.top >= top - 1 && last.top + last.height <= bottom + 1
  })
}

function restoreViewport(editor: EditorView, scrollTop: number, onRestored: () => void) {
  const pending = new AbortController()
  const { signal } = pending
  const cancel = () => pending.abort()
  const doc = editor.state.doc
  editor.scrollDOM.scrollTop = scrollTop
  const pane = editor.dom.closest('.stage-canvas') ?? editor.dom
  for (const event of ['wheel', 'pointerdown', 'touchstart', 'keydown']) {
    pane.addEventListener(event, cancel, { capture: true, passive: true, signal })
  }
  editor.scrollDOM.addEventListener('scroll', () => {
    if (editor.scrollDOM.scrollTop !== scrollTop) cancel()
  }, { passive: true, signal })
  editor.requestMeasure({
    read: () => scrollTop,
    write: top => queueMicrotask(() => {
      // CodeMirror may adjust the scroll anchor at the end of its first measure.
      if (signal.aborted) return
      cancel()
      if (editor.state.doc === doc && editor.scrollDOM.scrollTop !== top) {
        editor.scrollDOM.scrollTop = top
        onRestored()
      }
    }),
  })
  return pending
}

export function CodeMirrorEditor({ doc, value, revision, jump, view, onView, initialLine, onActivity, onJumpApplied }: {
  doc: DocumentDto; value: string; revision?: number; jump: ContentTarget | null
  view: EditorView | null; onView(view: EditorView | null): void
  initialLine?: ViewportHandoff | null; onActivity?(kind: EditorActivity): void
  onJumpApplied?(target: ContentTarget): void
}) {
  const host = useRef<HTMLDivElement>(null)
  const syncedValue = useRef(value)
  const lineEnding = useRef('\n')
  const appliedJump = useRef<number>(undefined)
  const presentation = useRef<{ wrap: boolean; mode: 'writing' | 'source' }>({ wrap: true, mode: 'writing' })
  const insertImagesRef = useRef<(files: File[], pos?: number) => void>(() => {})
  const dark = useDark()
  const [wrap, setWrap] = useState(true)
  const preference = useWorkbench(state => state.prefs.theme)
  const [mode, setMode] = useState<'writing' | 'source'>(() => doc.kind !== 'markdown' || preference === 'pro' ? 'source' : 'writing')
  const store = useWorkbenchStore()
  const tree = useWorkbench(state => state.tree)
  const tags = useWorkbench(state => state.tags)
  const external = isExternalDoc(doc)
  const completeLink = useMemo(() => external ? () => null : wikilinkCompletion(tree), [external, tree])
  const completeTag = useMemo(() => external ? () => null : tagCompletion(tags), [external, tags])
  const completions = useRef({ link: completeLink, tag: completeTag })
  const completionData = useMemo(() => {
    // Autocomplete uses source identity to retain an active completion session.
    const sources = [
      { autocomplete: (context: Parameters<typeof completeLink>[0]) => completions.current.link(context) },
      { autocomplete: slashCompletion },
      { autocomplete: (context: Parameters<typeof completeTag>[0]) => completions.current.tag(context) },
    ]
    return EditorState.languageData.of(() => sources)
  }, [])
  useLayoutEffect(() => { completions.current = { link: completeLink, tag: completeTag } }, [completeLink, completeTag])
  useLayoutEffect(() => { presentation.current = { wrap, mode } }, [wrap, mode])
  const { docId, readOnly, kind, relPath } = doc

  function extensions(state: EditorState | undefined, onUpdate: (update: ViewUpdate) => void): Extension[] {
    return [basicSetup, EditorState.allowMultipleSelections.of(true), imagePlaceholders,
      wrapping.of((state && wrapping.get(state)) ?? EditorView.lineWrapping),
      theme.of(cmTheme(dark)), access.of(permissions(readOnly)), inputHint.of(placeholderFor(kind, readOnly)),
      language.of((state && language.get(state)) ?? (kind === 'markdown' ? markdownSupport : emptyLanguage)),
      selectionToolbarListener.of((state && selectionToolbarListener.get(state)) ?? []),
      completion.of(kind === 'markdown' ? completionData : []),
      listener.of(EditorView.updateListener.of(onUpdate)),
    ]
  }
  const buildExtensions = useRef(extensions)
  useLayoutEffect(() => { buildExtensions.current = extensions })
  const listenerRef = useRef<(update: ViewUpdate) => void>(() => {})
  const activity = useRef(onActivity)
  useLayoutEffect(() => { activity.current = onActivity }, [onActivity])

  useLayoutEffect(() => {
    const { edit, setCursor, notify, api } = store.getState()
    let active = true
    let handoff: AbortController | undefined
    let restore: AbortController | undefined
    syncedValue.current = value
    lineEnding.current = value.match(/\r\n?|\n/)?.[0] ?? '\n'
    const cached = store.documentMemory.takeEditor(docId)
    const reuse = cached?.value === value && cached.kind === kind && cached.path === relPath ? cached : undefined
    function onUpdate(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet) handoff?.abort()
      if (restore?.signal.aborted) restore = undefined
      if (restore && (update.docChanged || update.selectionSet || update.transactions.some(t => t.scrollIntoView))) {
        restore.abort()
      }
      if (searchPanelOpen(update.state) && !searchPanelOpen(update.startState)) {
        const close = update.view.dom.querySelector<HTMLButtonElement>('.cm-search button[name="close"]')
        if (close) {
          close.dataset.tooltip = '关闭查找替换'
          close.dataset.tooltipShortcut = 'Esc'
        }
      }
      if (update.docChanged && !update.transactions.some(t => t.annotation(Transaction.remote))) {
        const next = update.state.doc.sliceString(0, undefined, lineEnding.current)
        syncedValue.current = next
        edit(docId, next)
        activity.current?.('edit')
      }
      if (update.docChanged || update.selectionSet) {
        const head = update.state.selection.main.head
        const line = update.state.doc.lineAt(head)
        setCursor(docId, { line: line.number, column: head - line.from + 1 })
      }
    }
    listenerRef.current = onUpdate
    const state = reuse ? reuse.state.update({ effects: [
      listener.reconfigure(EditorView.updateListener.of(onUpdate)),
      completion.reconfigure(kind === 'markdown' ? completionData : []),
    ] }).state : EditorState.create({ doc: value, extensions: buildExtensions.current(undefined, onUpdate) })
    const editor = new EditorView({ parent: host.current!, state })
    const cursor = store.getState().cursorByDocId[docId]
    appliedJump.current = reuse?.jumpSequence
    if (reuse) {
      presentation.current = { wrap: reuse.wrap, mode: reuse.mode }
      setWrap(reuse.wrap)
      setMode(reuse.mode)
    }
    if (!jump || jump.sequence === appliedJump.current) {
      if (initialLine) {
        const target = editor.state.doc.line(Math.max(1, Math.min(initialLine.line, editor.state.doc.lines)))
        const keepCursor = reuse && selectionFits(editor, target.number)
        editor.dispatch({
          selection: keepCursor ? undefined : { anchor: target.from },
          effects: EditorView.scrollIntoView(target.from, { y: 'start', yMargin: 0 }),
        })
        handoff = new AbortController()
        const { signal } = handoff
        const checkSelection = () => {
          if (signal.aborted) return
          handoff?.abort()
          if (!keepCursor || editor.state.doc !== state.doc || selectionVisible(editor)) return
          editor.dispatch({ selection: { anchor: target.from } })
        }
        const beforeInput = () => {
          // A first keystroke can replace the pending start scroll with a nearest
          // scroll. A measured layout read flushes that request before the keymap.
          editor.lineBlockAtHeight(0)
          checkSelection()
        }
        editor.dom.addEventListener('keydown', beforeInput, { capture: true, signal })
        editor.dom.addEventListener('beforeinput', beforeInput, { capture: true, signal })
        editor.dom.addEventListener('paste', beforeInput, { capture: true, signal })
        afterScrollMeasure(editor, checkSelection)
      } else if (reuse?.scrollTop !== undefined) {
        restore = restoreViewport(editor, reuse.scrollTop, () => activity.current?.('layout'))
      } else if (reuse) {
        editor.dispatch({ effects: EditorView.scrollIntoView(editor.state.selection.main.head) })
      } else if (cursor) {
        const line = editor.state.doc.line(Math.min(cursor.line, editor.state.doc.lines))
        editor.dispatch({ selection: { anchor: Math.min(line.to, line.from + cursor.column - 1) }, scrollIntoView: true })
      }
    }
    function insertImages(files: File[], pos?: number) {
      if (!files.length) return
      if (editor.state.readOnly) return notify('当前挂载为只读，无法上传图片')
      if (external) return notify('外部文件不支持上传图片')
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
      handoff?.abort()
      restore?.abort()
      editor.dom.removeEventListener('dragover', allowDrop)
      editor.dom.removeEventListener('paste', receive, true)
      editor.dom.removeEventListener('drop', receive, true)
      const tab = store.getState().tabs.find(item => item.id === docId)
      if (tab?.text === syncedValue.current && tab.editorRevision === revision) {
        // The detached view can no longer complete uploads. Clear its pending widgets.
        const state = editor.state.update({ annotations: Transaction.remote.of(true),
          effects: [listener.reconfigure([]), completion.reconfigure([]), selectionToolbarListener.reconfigure([])],
        }).state
        store.documentMemory.saveEditor(docId, { state, value: syncedValue.current, kind, path: relPath,
          ...presentation.current, jumpSequence: appliedJump.current, scrollTop: editor.scrollDOM.scrollTop })
      }
      editor.destroy()
      onView(null)
    }
  }, [store, docId, kind, relPath, revision, onView])

  useLayoutEffect(() => {
    if (!view || view.dom.parentNode !== host.current) return
    view.dispatch({ effects: [theme.reconfigure(cmTheme(dark)), access.reconfigure(permissions(readOnly)),
      inputHint.reconfigure(placeholderFor(kind, readOnly))] })
  }, [view, dark, readOnly, kind])
  useLayoutEffect(() => {
    if (!view || view.dom.parentNode !== host.current || kind === 'markdown' || language.get(view.state) !== emptyLanguage) return
    let active = true
    const filename = relPath.replace(/\.(zsh|bash)$/i, '.sh').replace(/\.(cfg|conf)$/i, '.ini')
    const lang = LanguageDescription.matchFilename(languages, filename)
    void lang?.load().then(extension => {
      if (active) view.dispatch({ effects: language.reconfigure(extension) })
    }).catch(() => { if (active) store.getState().notify('语言包未加载，已切换为纯文本') })
    return () => { active = false }
  }, [view, kind, relPath, store])
  useLayoutEffect(() => {
    if (!view || view.dom.parentNode !== host.current) return
    if (syncedValue.current === value) return
    syncedValue.current = value
    lineEnding.current = value.match(/\r\n?|\n/)?.[0] ?? lineEnding.current
    const text = value.replace(/\r\n?/g, '\n')
    if (view.state.doc.toString() === text) return
    const anchor = Math.min(text.length, view.state.selection.main.head)
    // A replacement from outside this view starts a fresh undo history.
    view.setState(EditorState.create({ doc: text, selection: { anchor },
      extensions: buildExtensions.current(view.state, listenerRef.current) }))
  }, [view, value])
  useLayoutEffect(() => {
    if (!view || !jump || jump.docId !== docId || view.dom.parentNode !== host.current || appliedJump.current === jump.sequence) return
    let active = true
    const anchor = view.state.doc.line(Math.max(1, Math.min(jump.line, view.state.doc.lines))).from
    view.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: 'start', yMargin: 0 }) })
    afterScrollMeasure(view, () => {
      if (!active || view.dom.parentNode !== host.current) return
      const { activeDocId, jump: current } = store.getState()
      if (activeDocId !== docId || current?.docId !== docId || current.sequence !== jump.sequence) return
      appliedJump.current = jump.sequence
      onJumpApplied?.(jump)
    })
    return () => { active = false }
  }, [view, jump, docId, store, onJumpApplied])
  const readyView = view?.dom.parentNode === host.current ? view : null
  return <div className={`canvas-editor editor-${mode}`}>
    {!readOnly && readyView && <EditorToolbar view={readyView} mode={mode} onMode={next => {
      setMode(next)
      onActivity?.('layout')
    }} kind={kind}
      wrap={wrap} onWrap={() => {
        readyView.dispatch({ effects: wrapping.reconfigure(wrap ? [] : EditorView.lineWrapping) })
        setWrap(!wrap)
        onActivity?.('layout')
      }}
      onCopy={() => {
        const { tabs, notify } = store.getState()
        void copyText(tabs.find(tab => tab.id === docId)?.text ?? value, notify)
      }}
      onPickImages={external ? undefined : files => insertImagesRef.current(files)} />}
    {!readOnly && readyView && kind === 'markdown' && <SelectionToolbar view={readyView} />}
    <div className="cm-host" ref={host} />
  </div>
}
