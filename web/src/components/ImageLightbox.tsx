import { ChevronLeft, ChevronRight, Copy, Minus, Plus, X } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { copyText } from '../utils/clipboard'
import { useModalFocus } from '../utils/useModalFocus'

export interface LightboxImage {
  src: string
  alt: string
  markdownRef?: string
  meta?: string
}

type ImageSelection = { image: LightboxImage; images?: never; initialIndex?: never } |
  { image?: never; images: LightboxImage[]; initialIndex: number }

export function ImageLightbox({ image, images, initialIndex, close, notify, footer }: ImageSelection & {
  close: () => void
  notify?: (msg: string) => void
  footer?: ReactNode
}) {
  const [index, setIndex] = useState(initialIndex ?? 0)
  const [zoom, setZoom] = useState<number | null>(null)
  const [naturalWidth, setNaturalWidth] = useState(0)
  const panel = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const picture = useRef<HTMLImageElement>(null)
  const count = images?.length ?? 1
  const current = images?.[index] ?? image
  useModalFocus(panel, close)

  function step(offset: number) {
    if (count < 2) return
    setIndex(previous => (previous + count + offset) % count)
    setZoom(null)
    setNaturalWidth(0)
    if (stage.current) stage.current.scrollTop = stage.current.scrollLeft = 0
  }

  useEffect(() => {
    const element = stage.current
    function wheel(event: WheelEvent) {
      if (!event.deltaY) return
      event.preventDefault()
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1)
      scale(Math.exp(-delta * .002))
    }
    element?.addEventListener('wheel', wheel, { passive: false })
    return () => element?.removeEventListener('wheel', wheel)
  }, [])

  function scale(factor: number) {
    const img = picture.current
    const baseline = img?.naturalWidth ? img.getBoundingClientRect().width / img.naturalWidth : 1
    setZoom(previous => Math.max(.25, Math.min(4, (previous ?? (baseline || 1)) * factor)))
  }

  return createPortal(<div className="lightbox-backdrop" onClick={event => { if (event.target === event.currentTarget) close() }}>
    <div className="lightbox-shell" role="dialog" aria-modal="true" aria-label={current?.alt || '图片预览'} ref={panel} tabIndex={-1}
      onKeyDown={event => {
        switch (event.key) {
          case 'ArrowLeft': step(-1); break
          case 'ArrowRight': step(1); break
          case '+':
          case '=': scale(1.25); break
          case '-': scale(.8); break
          case '0': setZoom(null); break
          default: return
        }
        event.preventDefault()
      }}>
      <header className="lightbox-bar">
        <div className="lightbox-title">
          <strong className="truncate">{current?.alt || '图片预览'}</strong>
          {current?.meta && <small className="truncate">{current.meta}</small>}
        </div>
        <div className="toolbar">
          {current?.markdownRef && notify && <button type="button" className="icon-button" data-tooltip="复制 Markdown 引用"
            aria-label="复制图片引用" onClick={() => void copyText(current.markdownRef!, notify)}><Copy /></button>}
          <button type="button" className="icon-button" data-tooltip="关闭预览" data-tooltip-shortcut="Esc" aria-label="关闭预览" data-initial-focus onClick={close}><X /></button>
        </div>
      </header>
      <div className="lightbox-stage" ref={stage} data-fit={zoom === null}
        onClick={event => { if (event.target === event.currentTarget) close() }}>
        {current && <img key={index} ref={picture} src={current.src} alt={current.alt}
          style={zoom === null ? undefined : { width: naturalWidth ? naturalWidth * zoom : `${zoom * 100}%` }}
          onLoad={event => setNaturalWidth(event.currentTarget.naturalWidth)} />}
      </div>
      <div className="lightbox-controls toolbar">
        {count > 1 && <>
          <button type="button" className="icon-button" data-tooltip="上一张" data-tooltip-shortcut="←" aria-label="上一张" onClick={() => step(-1)}><ChevronLeft /></button>
          <button type="button" className="icon-button" data-tooltip="下一张" data-tooltip-shortcut="→" aria-label="下一张" onClick={() => step(1)}><ChevronRight /></button>
        </>}
        <span className="lightbox-count" aria-live="polite">第 {index + 1} / {count} 张</span>
        <button type="button" className="icon-button" data-tooltip="缩小" data-tooltip-shortcut="−" aria-label="缩小" disabled={zoom === .25} onClick={() => scale(.8)}><Minus /></button>
        <output aria-label="缩放比例">{zoom === null ? '适应窗口' : `${Math.round(zoom * 100)}%`}</output>
        <button type="button" className="icon-button" data-tooltip="放大" data-tooltip-shortcut="+" aria-label="放大" disabled={zoom === 4} onClick={() => scale(1.25)}><Plus /></button>
        <button type="button" className="text-button" aria-label="适应" data-tooltip="适应窗口" data-tooltip-shortcut="0" onClick={() => setZoom(null)}>适应</button>
        <button type="button" className="text-button" aria-label="100%" data-tooltip="原始尺寸" onClick={() => setZoom(1)}>100%</button>
      </div>
      {footer && <footer className="lightbox-footer">{footer}</footer>}
    </div>
  </div>, document.body)
}
