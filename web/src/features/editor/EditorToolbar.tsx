import { Bold, Code, Heading2, ImagePlus, Italic, Link, ListChecks, Minus, Search, Table } from 'lucide-react'
import { useRef } from 'react'
import type { EditorView } from '@codemirror/view'
import { openSearchPanel } from '@codemirror/search'

const actions = [
  ['标题', Heading2, '## ', '', 'line'],
  ['加粗', Bold, '**', '**', 'wrap'],
  ['斜体', Italic, '*', '*', 'wrap'],
  ['代码', Code, '`', '`', 'wrap'],
  ['任务', ListChecks, '- [ ] ', '', 'line'],
  ['链接', Link, '[', '](https://)', 'wrap'],
  ['表格', Table, '\n| 列一 | 列二 |\n| --- | --- |\n|  |  |\n', '', 'block'],
  ['分隔线', Minus, '\n\n---\n\n', '', 'block'],
] as const

export function EditorToolbar({ view, mode, onMode, markdown, allowImages, onPickImages }: {
  view: EditorView
  mode: 'writing' | 'source'
  onMode(mode: 'writing' | 'source'): void
  markdown: boolean
  allowImages?: boolean
  onPickImages?: (files: File[]) => void
}) {
  const fileInput = useRef<HTMLInputElement>(null)
  return <div className="editor-bar toolbar" role="toolbar" aria-label="格式工具栏">
    {actions.map(([label, Icon, prefix, suffix, kind]) => <button type="button" key={label} title={label}
      className="icon-button" aria-label={label} onMouseDown={e => e.preventDefault()} onClick={() => {
        const { from, to } = view.state.selection.main
        const start = kind === 'line' ? view.state.doc.lineAt(from).from : from
        const selected = view.state.sliceDoc(start, to)
        const anchor = start + prefix.length
        view.dispatch({ changes: { from: start, to, insert: prefix + selected + suffix },
          selection: { anchor, head: anchor + selected.length }, scrollIntoView: true })
        view.focus()
      }}><Icon /></button>)}
    {allowImages && onPickImages && <>
      <input ref={fileInput} type="file" accept="image/*" multiple hidden
        aria-label="选择图片文件"
        onChange={e => {
          const files = Array.from(e.target.files ?? [])
          e.target.value = ''
          if (files.length) onPickImages(files)
          view.focus()
        }} />
      <button type="button" className="icon-button" title="插入图片（支持粘贴或拖入截图）" aria-label="插入图片"
        onMouseDown={e => e.preventDefault()} onClick={() => fileInput.current?.click()}><ImagePlus /></button>
    </>}
    {markdown && <div className="editor-mode segmented" aria-label="编辑器模式"><button type="button" aria-pressed={mode === 'writing'} onClick={() => onMode('writing')}>沉浸写作</button><button type="button" aria-pressed={mode === 'source'} onClick={() => onMode('source')}>源码</button></div>}
    <button type="button" className="icon-button" title="查找替换" aria-label="查找替换" onClick={() => openSearchPanel(view)}><Search /></button>
  </div>
}
