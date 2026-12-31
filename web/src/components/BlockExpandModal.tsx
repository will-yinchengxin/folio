import { Check, Code, Copy, FileCode, Table2, WrapText, X } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useWorkbench } from '../store/workbenchStore'
import { useModalFocus } from '../utils/useModalFocus'

export type ExpandedBlock =
  | { kind: 'code'; readerId?: string; lang: string; source: string; lines: number; className: string; html: string }
  | { kind: 'table'; original: HTMLTableElement; table: HTMLTableElement; markdown: string; rows: number; cols: number }

export type CopyBlock = (source: string | HTMLTableElement, feedback: (error?: string) => void) => void

function ModalCopyButton({ label, icon: Icon = Copy, copied, onClick }: {
  label: string
  icon?: typeof Copy
  copied: boolean
  onClick: () => void
}) {
  return <button type="button" className="text-button block-modal-copy" data-tooltip={label} data-copied={copied || undefined}
    onClick={onClick}>
    {copied ? <Check aria-hidden="true" /> : <Icon aria-hidden="true" />}
    <span className="block-modal-copy-label" aria-live="polite">
      <span data-inactive={copied || undefined} aria-hidden={copied}>{label}</span>
      <span data-inactive={!copied || undefined} aria-hidden={!copied}>已复制</span>
    </span>
  </button>
}

export function BlockExpandModal({ block, close, copy }: { block: ExpandedBlock; close: () => void; copy: CopyBlock }) {
  const font = useWorkbench(state => state.uiPrefs.font)
  const fontSize = useWorkbench(state => state.prefs.fontSize)
  const [wrap, setWrap] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState<'code' | 'table' | 'markdown' | null>(null)
  const timer = useRef<number>(undefined)
  useLayoutEffect(() => () => window.clearTimeout(timer.current), [])
  const panel = useRef<HTMLDivElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  useModalFocus(panel, close)

  function copyContent(kind: 'code' | 'table' | 'markdown', source: string | HTMLTableElement) {
    copy(source, failure => {
      window.clearTimeout(timer.current)
      setError(failure ?? '')
      setCopied(failure ? null : kind)
      if (!failure) timer.current = window.setTimeout(() => setCopied(null), 1800)
    })
  }

  const isCode = block.kind === 'code'
  return createPortal(<div className="block-modal-backdrop" data-font={font} data-font-size={fontSize}
    onClick={event => { if (event.target === event.currentTarget) close() }}>
    <div className="block-modal-panel" ref={panel} role="dialog" aria-modal="true"
      aria-label={isCode ? '展开代码' : '展开表格'} tabIndex={-1}>
      <header className="block-modal-bar">
        <div className="block-modal-meta">
          {isCode ? <Code aria-hidden="true" /> : <Table2 aria-hidden="true" />}
          <strong className="truncate">{isCode ? block.lang : '表格'}</strong>
          <small>{isCode ? `${block.lines} 行` : `${block.rows} 行 × ${block.cols} 列`}</small>
        </div>
        <div className="block-modal-actions">
          {isCode ? <>
            <button type="button" className="text-button block-modal-wrap" data-tooltip={wrap ? '恢复原始列宽' : '自动换行'}
              aria-pressed={wrap} onClick={() => {
                if (scroll.current) scroll.current.scrollLeft = 0
                setWrap(!wrap)
              }}>
              <WrapText aria-hidden="true" /><span>自动换行</span>
            </button>
            <ModalCopyButton label="复制代码" copied={copied === 'code'} onClick={() => copyContent('code', block.source)} />
          </> : <>
            <ModalCopyButton label="复制表格" copied={copied === 'table'} onClick={() => copyContent('table', block.original)} />
            <ModalCopyButton label="复制 Markdown" icon={FileCode} copied={copied === 'markdown'}
              onClick={() => copyContent('markdown', block.markdown)} />
          </>}
          <button type="button" className="icon-button" aria-label="关闭" data-tooltip="关闭"
            data-tooltip-shortcut="Esc" data-initial-focus onClick={close}><X aria-hidden="true" /></button>
        </div>
      </header>
      <div className="block-modal-error" role="status">{error}</div>
      <div className="block-modal-body document-body" role="region" tabIndex={0} ref={scroll}
        aria-label="展开内容，可滚动查看" data-wrap={isCode ? wrap : undefined}>
        {isCode
          ? <pre className="block-modal-code"><code className={block.className} dangerouslySetInnerHTML={{ __html: block.html }} /></pre>
          : <div className="block-modal-table" dangerouslySetInnerHTML={{ __html: block.table.outerHTML }} />}
      </div>
    </div>
  </div>, document.body)
}
