import { Copy, ImagePlus, Search, WrapText } from 'lucide-react'
import { useRef } from 'react'
import type { EditorView } from '@codemirror/view'
import { openSearchPanel } from '@codemirror/search'
import type { DocKind } from '../../types/api'
import { supportsImages } from './imageUpload'
import { applyFormat, markdownFormats } from './markdownFormatting'

export function EditorToolbar({ view, mode, onMode, kind, onPickImages, wrap, onWrap, onCopy }: {
  view: EditorView
  mode: 'writing' | 'source'
  onMode(mode: 'writing' | 'source'): void
  kind: DocKind
  onPickImages?(files: File[]): void
  wrap: boolean
  onWrap(): void
  onCopy(): void
}) {
  const fileInput = useRef<HTMLInputElement>(null)
  return <div className="editor-bar toolbar" role="toolbar" aria-label="格式工具栏">
    {kind === 'markdown' && markdownFormats.map(format => <button type="button" key={format.label} data-tooltip={format.label === '任务' ? '任务列表' : format.label}
      className="icon-button" aria-label={format.label} onMouseDown={e => e.preventDefault()}
      onClick={() => applyFormat(view, format)}><format.icon /></button>)}
    {onPickImages && supportsImages(kind) && <>
      <input ref={fileInput} type="file" accept="image/*" multiple hidden
        aria-label="选择图片文件"
        onChange={e => {
          const files = Array.from(e.target.files ?? [])
          e.target.value = ''
          if (files.length) onPickImages(files)
          view.focus()
        }} />
      <button type="button" className="icon-button" data-tooltip="插入图片（支持粘贴或拖入截图）" aria-label="插入图片"
        onMouseDown={e => e.preventDefault()} onClick={() => fileInput.current?.click()}><ImagePlus /></button>
    </>}
    {kind === 'markdown' && <div className="editor-mode segmented" aria-label="编辑器模式">
      <button type="button" aria-pressed={mode === 'writing'} onClick={() => onMode('writing')}>沉浸写作</button>
      <button type="button" aria-pressed={mode === 'source'} onClick={() => onMode('source')}>源码</button>
    </div>}
    <button type="button" className="icon-button" data-tooltip="查找替换" data-tooltip-shortcut="⌘F" aria-label="查找替换" onClick={() => openSearchPanel(view)}><Search /></button>
    <button type="button" className="icon-button" data-tooltip="自动换行" aria-label="自动换行" aria-pressed={wrap} onClick={onWrap}><WrapText /></button>
    <button type="button" className="icon-button" data-tooltip="复制全文" aria-label="复制全文" onClick={onCopy}><Copy /></button>
  </div>
}
