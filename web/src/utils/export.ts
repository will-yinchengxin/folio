import type { DocKind } from '../types/api'
import { escapeHtml, isEmbeddedImage, renderDocument } from './document'

const exportStyles = `
:root{color-scheme:light;background:#fff;color:#111318;font-family:Inter,-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif;font-variant-numeric:tabular-nums}
main{width:min(100% - 48px,720px);margin:48px auto;font-size:15px;line-height:1.75;overflow-wrap:anywhere}
h1,h2,h3,h4,h5,h6{line-height:1.25;break-after:avoid;letter-spacing:-.025em}
h1{font-size:2em}h2{font-size:1.5em;border-bottom:1px solid #E6E8EC;padding-bottom:.25em}
a{color:#2563EB}pre,code{font-family:"JetBrains Mono","SF Mono",ui-monospace,Menlo,monospace}
pre{white-space:pre-wrap;background:#F8F9FA;border:1px solid #E6E8EC;border-radius:4px;padding:1em}
blockquote{margin-inline:0;padding-inline:1em;border-left:2px solid #D0D5DD;color:#4B5563}
table{border-collapse:collapse}td,th{padding:.35em .7em;border:1px solid #E6E8EC}img{max-width:100%}
@page{margin:16mm}@media print{main{margin:0;width:auto}pre,blockquote,table{break-inside:avoid}}
`

export function buildExportHtml(title: string, text: string, kind: DocKind, assets: ReadonlyMap<string, string> = new Map()): string {
  const { html } = renderDocument(text, kind, { assetUrl: path => {
    const data = assets.get(path)
    return data && isEmbeddedImage(data) ? data : undefined
  } })
  return wrapHtml(title, html)
}

function wrapHtml(title: string, html: string) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<title>${escapeHtml(title)}</title>
<style>${exportStyles}</style>
</head>
<body><main>${html}</main></body>
</html>`
}

export async function downloadHtml(title: string, text: string, kind: DocKind, loadImage?: (path: string) => Promise<string>) {
  const content = renderDocument(text, kind)
  const assets = new Map<string, string>()
  if (loadImage) {
    for (const path of content.assetPaths) {
      try { assets.set(path, await loadImage(path)) }
      catch { /* Preserve the image's alternative text when the file is unavailable. */ }
    }
  }
  const html = assets.size ? buildExportHtml(title, text, kind, assets) : wrapHtml(title, content.html)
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
  window.print()
}
