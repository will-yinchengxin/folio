import DOMPurify from 'dompurify'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { buildExportHtml, downloadHtml, printPdf } from '../utils/export'

function expectWatermark(html: string) {
  const exported = new DOMParser().parseFromString(html, 'text/html')
  const watermark = exported.querySelector('main + .export-watermark')
  expect(watermark?.getAttribute('aria-hidden')).toBe('true')
  expect(watermark?.querySelector('img')?.getAttribute('alt')).toBe('')
  const png = readFileSync('public/signature-will-yin.png', 'base64')
  expect(watermark?.querySelector('img')?.getAttribute('src')).toBe(`data:image/png;base64,${png}`)
  expect(exported.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content')).toBe(
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'")
  expect(html).toMatch(/@media print\s*\{[\s\S]*?\.export-watermark\{position:fixed;right:12mm;bottom:8mm;[^}]*print-color-adjust:exact/)
}

describe('static export', () => {
  it('renders Markdown into a complete standalone HTML document', () => {
    const html = buildExportHtml('Folio & exports', '# A heading\n\n**Bold** and [a link](https://example.org).', 'markdown')
    const exported = new DOMParser().parseFromString(html, 'text/html')
    expect(exported.title).toBe('Folio & exports')
    expect(exported.querySelector('main h1')?.textContent).toBe('A heading')
    expect(exported.querySelector('strong')?.textContent).toBe('Bold')
    expect(exported.querySelector('a')?.getAttribute('href')).toBe('https://example.org')
    expectWatermark(html)
  })

  it('downloads a standalone HTML file with the same offline watermark', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let downloaded: Blob | undefined
    const create = vi.fn((blob: Blob) => { downloaded = blob; return 'blob:folio-export' })
    const revoke = vi.fn()
    const originalURL = globalThis.URL
    globalThis.URL = class extends originalURL {
      static override createObjectURL = create
      static override revokeObjectURL = revoke
    }
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe('Notes.html')
    })
    try {
      await downloadHtml('Notes.md', '# Standalone', 'markdown')
      expect(click).toHaveBeenCalledOnce()
      expect(downloaded?.type).toBe('text/html;charset=utf-8')
      const html = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(reader.error)
        reader.readAsText(downloaded!)
      })
      expectWatermark(html)
      vi.advanceTimersByTime(1000)
      expect(revoke).toHaveBeenCalledWith('blob:folio-export')
    } finally {
      click.mockRestore()
      globalThis.URL = originalURL
      vi.useRealTimers()
    }
  })

  it('escapes the title and code, blocks raw HTML, dangerous links and external images', () => {
    const title = '</title><script>alert(1)</script>'
    const text = '# Hello\n\n<script>alert(1)</script>\n\n[click](javascript:alert%281%29)\n\n![remote](https://example.org/a.png)'
    const exported = new DOMParser().parseFromString(buildExportHtml(title, text, 'markdown'), 'text/html')
    expect(exported.title).toBe(title)
    expect(exported.querySelector('script,main img,a[href^="javascript:"]')).toBeNull()
    expect(exported.querySelector('meta[http-equiv]')?.getAttribute('content')).toContain("default-src 'none'")
    const code = new DOMParser().parseFromString(buildExportHtml('Source', '<img onerror="execute()">', 'code'), 'text/html')
    expect(code.querySelector('code')?.textContent).toBe('<img onerror="execute()">')
    expect(code.querySelector('main img')).toBeNull()
  })

  it('embeds only validated local raster image data in standalone output', () => {
    const png = 'data:image/png;base64,iVBORw0KGgo='
    const html = buildExportHtml('Notes', '![logo](assets/folio.png) ![bad](bad.png)', 'markdown',
      new Map([['assets/folio.png', png], ['bad.png', 'https://example.org/a.png']]))
    const exported = new DOMParser().parseFromString(html, 'text/html')
    expect(exported.querySelectorAll('main img')).toHaveLength(1)
    expect(exported.querySelector('main img')?.getAttribute('src')).toBe(png)
    expect(exported.querySelector('main')?.textContent).toContain('bad')
  })

  it('exports an empty body when the sanitizer cannot parse the document', () => {
    const fragmentSanitizer: {
      sanitize(input: string, config: { RETURN_DOM_FRAGMENT: true }): DocumentFragment | null
    } = DOMPurify
    const sanitize = vi.spyOn(fragmentSanitizer, 'sanitize').mockReturnValueOnce(null)
    try {
      const html = buildExportHtml('Notes', '# A heading\n\n![logo](assets/folio.png)', 'markdown')
      const exported = new DOMParser().parseFromString(html, 'text/html')
      expect(exported.querySelector('main')?.childNodes).toHaveLength(0)
      expect(sanitize).toHaveBeenCalledOnce()
    } finally {
      sanitize.mockRestore()
    }
  })

  it('opens the native browser print dialog', async () => {
    const shell = document.createElement('div')
    shell.className = 'workbench'
    document.body.append(shell)
    const print = vi.spyOn(window, 'print').mockImplementation(() => { window.dispatchEvent(new Event('afterprint')) })
    await printPdf({ docId: 'a', title: 'A', text: 'body', kind: 'markdown', ext: '.md',
      theme: 'native', bootstrapEpoch: 1, assetUrl: () => '' }, () => true)
    shell.remove()
    expect(print).toHaveBeenCalledOnce()
    print.mockRestore()
  })
})
