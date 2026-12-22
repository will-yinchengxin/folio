import { Copy, Maximize2, Minimize2, X } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { copyText } from '../utils/clipboard'

export interface LightboxImage {
  src: string
  alt: string
  markdownRef?: string
  meta?: string
}

export function ImageLightbox({ image, close, notify, footer }: {
  image: LightboxImage
  close: () => void
  notify?: (msg: string) => void
  footer?: ReactNode
}) {
  const [actual, setActual] = useState(false)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        close()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [close])

  return <div className="lightbox-backdrop" role="dialog" aria-modal="true" aria-label={image.alt || '图片预览'}
    onClick={e => { if (e.target === e.currentTarget) close() }}>
    <div className="lightbox-shell">
      <header className="lightbox-bar">
        <div className="lightbox-title">
          <strong className="truncate">{image.alt || '图片预览'}</strong>
          {image.meta && <small className="truncate">{image.meta}</small>}
        </div>
        <div className="toolbar">
          <button type="button" className="icon-button" title={actual ? '适应窗口' : '原始尺寸'}
            aria-label={actual ? '适应窗口' : '原始尺寸'} onClick={() => setActual(!actual)}>
            {actual ? <Minimize2 /> : <Maximize2 />}
          </button>
          {image.markdownRef && notify && (
            <button type="button" className="icon-button" title="复制 Markdown 引用" aria-label="复制图片引用"
              onClick={() => void copyText(image.markdownRef!, notify)}>
              <Copy />
            </button>
          )}
          <button type="button" className="icon-button" title="关闭 · Esc" aria-label="关闭预览" onClick={close}>
            <X />
          </button>
        </div>
      </header>
      <div className={actual ? 'lightbox-stage actual' : 'lightbox-stage'} onClick={e => { if (e.target === e.currentTarget) close() }}>
        <img src={image.src} alt={image.alt} onClick={() => setActual(!actual)} />
      </div>
      {footer && <footer className="lightbox-footer">{footer}</footer>}
    </div>
  </div>
}
