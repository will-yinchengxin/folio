import DOMPurify from 'dompurify'
import { describe, expect, it, vi } from 'vitest'
import { buildExportHtml, printPdf } from '../utils/export'

describe('static export', () => {
  it('renders Markdown into a complete standalone HTML document', () => {
    const html = buildExportHtml('Folio & exports', '# A heading\n\n**Bold** and [a link](https://example.org).', 'markdown')
    const exported = new DOMParser().parseFromString(html, 'text/html')
    expect(exported.title).toBe('Folio & exports')
    expect(exported.querySelector('main h1')?.textContent).toBe('A heading')
    expect(exported.querySelector('strong')?.textContent).toBe('Bold')
    expect(exported.querySelector('a')?.getAttribute('href')).toBe('https://example.org')
    expect(html).toContain('@media print')
  })

  it('escapes the title and code, blocks raw HTML, dangerous links and external images', () => {
    const title = '</title><script>alert(1)</script>'
    const text = '# Hello\n\n<script>alert(1)</script>\n\n[click](javascript:alert%281%29)\n\n![remote](https://example.org/a.png)'
    const exported = new DOMParser().parseFromString(buildExportHtml(title, text, 'markdown'), 'text/html')
    expect(exported.title).toBe(title)
    expect(exported.querySelector('script,img,a[href^="javascript:"]')).toBeNull()
    expect(exported.querySelector('meta[http-equiv]')?.getAttribute('content')).toContain("default-src 'none'")
    const code = new DOMParser().parseFromString(buildExportHtml('Source', '<img onerror="execute()">', 'code'), 'text/html')
    expect(code.querySelector('code')?.textContent).toBe('<img onerror="execute()">')
    expect(code.querySelector('img')).toBeNull()
  })

  it('embeds only validated local raster image data in standalone output', () => {
    const png = 'data:image/png;base64,iVBORw0KGgo='
    const html = buildExportHtml('Notes', '![logo](assets/folio.png) ![bad](bad.png)', 'markdown',
      new Map([['assets/folio.png', png], ['bad.png', 'https://example.org/a.png']]))
    const exported = new DOMParser().parseFromString(html, 'text/html')
    expect(exported.querySelectorAll('img')).toHaveLength(1)
    expect(exported.querySelector('img')?.getAttribute('src')).toBe(png)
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

  it('opens the native browser print dialog', () => {
    const print = vi.spyOn(window, 'print').mockImplementation(() => {})
    printPdf()
    expect(print).toHaveBeenCalledOnce()
    print.mockRestore()
  })
})
