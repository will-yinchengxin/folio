import katexCss from 'katex/dist/katex.min.css?raw'
import signatureWatermarkDataUrl from '../../public/signature-will-yin.png?inline'
import { renderMermaidCharts } from '../features/reader/mermaid'
import type { DocKind } from '../types/api'
import { escapeHtml, isEmbeddedImage, renderDocument } from './document'

const exportStyles = `
:root{color-scheme:light;background:#fff;color:#111318;font-family:Inter,-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif;font-variant-numeric:tabular-nums}
main{width:min(100% - 48px,720px);margin:48px auto;font-size:15px;line-height:1.75;overflow-wrap:anywhere}
h1,h2,h3,h4,h5,h6{line-height:1.25;break-after:avoid;letter-spacing:-.025em}
h1{font-size:1.85em}h2{font-size:1.42em;border-bottom:1px solid #E6E8EC;padding-bottom:.25em}
h3{font-size:1.18em}h4{font-size:1.07em}h5{font-size:1em}h6{font-size:.94em}
.frontmatter,.footnotes{color:#4B5563;font-size:.875em}
.frontmatter{background:#F8F9FA;border-block:1px solid #E6E8EC;padding:.65em 1em}
.frontmatter p,.frontmatter dl{margin:.25em 0}.frontmatter dl>div{display:flex;gap:1em}.frontmatter dt{font-weight:600}.frontmatter dd{margin:0}
.footnotes{border-top:1px solid #E6E8EC;margin-top:2em}.footnotes li::marker{font-variant-numeric:tabular-nums}
.mermaid-diagram{margin:1em 0;text-align:center;break-inside:avoid}.mermaid-diagram svg{max-width:100%;height:auto}
a{color:#2563EB}pre,code{font-family:"JetBrains Mono","SF Mono",ui-monospace,Menlo,monospace}
pre{white-space:pre-wrap;background:#F8F9FA;border:1px solid #E6E8EC;border-radius:4px;padding:1em}
blockquote{margin-inline:0;padding-inline:1em;border-left:2px solid #D0D5DD;color:#4B5563}
table{border-collapse:collapse}td,th{padding:.35em .7em;border:1px solid #E6E8EC}img{max-width:100%}
.export-watermark{position:fixed;right:20px;bottom:16px;width:96px;height:30px;opacity:.56;pointer-events:none;user-select:none;z-index:10}
.export-watermark img{display:block;width:100%;height:100%;object-fit:contain}
@page{margin:16mm}
@media print{
  main{margin:0;width:auto}pre,blockquote,table{break-inside:avoid}
  .export-watermark{position:fixed;right:12mm;bottom:8mm;width:25mm;height:auto;opacity:.52;-webkit-print-color-adjust:exact;print-color-adjust:exact}
  .export-watermark img{height:auto}
}
`

// Preserve the existing CSP. Native MathML supplies glyphs when packaged fonts cannot be loaded.
const formulaStyles = katexCss.replace(/@font-face\s*\{[^}]*\}/g, '') + `
.katex{font-family:serif}.katex-display{overflow:auto;padding:.3em 0}
@supports (math-style: normal){
  .katex .katex-mathml{position:static;clip:auto;clip-path:none;width:auto;height:auto;overflow:visible;padding:0;border:0}
  .katex .katex-html{display:none}
}
`

function exportContent(text: string, kind: DocKind, assets: ReadonlyMap<string, string>, ext?: string) {
  return renderDocument(text, kind, { ext, assetUrl: path => {
    const data = assets.get(path)
    return data && isEmbeddedImage(data) ? data : undefined
  } })
}

export function buildExportHtml(title: string, text: string, kind: DocKind, assets: ReadonlyMap<string, string> = new Map()): string {
  return wrapHtml(title, exportContent(text, kind, assets).html)
}

function wrapHtml(title: string, html: string) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<title>${escapeHtml(title)}</title>
<style>${exportStyles}${html.includes('class="katex"') ? formulaStyles : ''}</style>
</head>
<body><main>${html}</main><div class="export-watermark" aria-hidden="true"><img src="${signatureWatermarkDataUrl}" alt="" /></div></body>
</html>`
}

export async function downloadHtml(title: string, text: string, kind: DocKind, loadImage?: (path: string) => Promise<string>, ext?: string) {
  const content = renderDocument(text, kind, { ext })
  const assets = new Map<string, string>()
  if (loadImage) {
    for (const path of content.assetPaths) {
      try { assets.set(path, await loadImage(path)) }
      catch { /* Preserve the image's alternative text when the file is unavailable. */ }
    }
  }
  let body = assets.size ? exportContent(text, kind, assets, ext).html : content.html
  if (body.includes('class="mermaid-block"')) body = await renderMermaidCharts(body)
  const html = wrapHtml(title, body)
  const filename = title.replace(/\.[^.]+$/, '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_') || 'Folio'
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `${filename}.html`
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function printPdf() {
  const article = document.querySelector<HTMLElement>('.print-only')
  article?.dispatchEvent(new Event('folio:prepare-print'))
  if (!article?.hasAttribute('data-charts-pending')) { window.print(); return }
  const source = article.innerHTML
  void renderMermaidCharts(source).then(html => {
    if (!article.isConnected || article.innerHTML !== source) return
    article.innerHTML = html
    delete article.dataset.chartsPending
    window.print()
  })
}
