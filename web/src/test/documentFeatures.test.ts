import { CompletionContext } from '@codemirror/autocomplete'
import { EditorState } from '@codemirror/state'
import { markdown } from '@codemirror/lang-markdown'
import { describe, expect, it, vi } from 'vitest'
import { createClient } from '../api/client'
import { browserRuntime } from '../api/runtime'
import { extractAssetIds, imageFiles, uploadImage } from '../features/editor/imageUpload'
import { wikilinkCompletion } from '../features/editor/wikilinkCompletion'
import { parseOutline } from '../features/outline/outlineParser'
import { moveSection, restoreOrder } from '../features/outline/sectionReorder'
import { cleanHtml, resolveLocalImagePath, toggleTask } from '../features/reader/markdownPipeline'
import { interpolate } from '../features/reader/scrollSync'
import { documentDirectory, renderDocument } from '../utils/document'
import { alpha, beta, docResponse, rootNode } from './fixtures'

function read(text: string) {
  const client = createClient(browserRuntime('http://localhost:18761', 'a b&'))
  const result = renderDocument(text, 'markdown', { interactive: true, assetUrl: path => client.assetUrl(alpha, path) })
  const withRoot = (value: typeof result) => {
    const root = document.createElement('article')
    root.innerHTML = value.html
    return { root, ...value }
  }
  return { ...withRoot(result), ready: result.enhanced?.then(withRoot) }
}
describe('rich document pipeline', () => {
  it('retains physical line numbers across YAML, GFM, math, callouts and code', async () => {
    const initial = read([
      '---', 'project: Folio', 'tags: [one, two]', '---', '# Title', '',
      '~~old~~ [[Alpha|Open]] $a^2$', '', '|A|B|', '|---|---|', '|1|2|', '',
      '> [!TIP]', '> Try it', '', '- [x] one', '- [ ] two', '', '1. [ ] three', '',
      '$$', 'x=1', '$$', '', '```js', 'const x = 1', '```', '', '```mermaid', 'graph TD; A-->B', '```',
    ].join('\n'))
    expect(initial.root).toHaveTextContent('a^2')
    expect(initial.root.querySelector('.katex,.hljs-keyword')).toBeNull()
    const { root, headings } = await initial.ready!
    expect(renderDocument('Plain paragraph', 'markdown').enhanced).toBeUndefined()
    const cached = renderDocument('$a^2$\n\n```js\nconst x = 1\n```', 'markdown')
    expect(cached.enhanced).toBeUndefined()
    expect(cached.html).toContain('class="katex"')
    expect(cached.html).toContain('hljs-keyword')
    expect(headings.map(h => h.line)).toEqual([5])
    expect(root.querySelector('.frontmatter')).toHaveTextContent('project Folio')
    expect(root.textContent).not.toContain('---')
    expect(root.querySelector('del')).toHaveTextContent('old')
    expect(root.querySelector('[data-wikilink=Alpha]')).toHaveTextContent('Open')
    expect(root.querySelector('.table-scroll > table')?.parentElement).toHaveAttribute('data-source-line', '9')
    expect(root.querySelector('.callout-tip')).toHaveTextContent('Try it')
    expect(root.querySelectorAll('.katex')).toHaveLength(2)
    expect(root.querySelector('.katex-display')?.parentElement).toHaveAttribute('data-source-line', '21')
    expect(root.querySelector('[data-code-lang=js] .hljs-keyword')).toHaveTextContent('const')
    expect(root.querySelector('.copy-code')).toHaveTextContent('复制')
    expect(root.querySelector('.mermaid-block')).toHaveTextContent('graph TD; A-->B')
    expect([...root.querySelectorAll('input')].map(n => n.dataset.taskLine)).toEqual(['16', '17', '19'])
  })
  it('sends credentials only to authenticated relative and centralized raster paths', () => {
    const { root, assetPaths } = read('![one](assets/a%20b.png) ![two](./b.jpg) ![central](folio-asset://0123456789abcdef.webp) ![three](https://cdn.test/img.jpg) ![no](%2e%2e/private.png) ![bad](//evil.org/a) ![badasset](folio-asset://../evil.png)')
    expect(assetPaths).toEqual(['assets/a b.png', './b.jpg', 'folio-asset://0123456789abcdef.webp'])
    expect([...root.querySelectorAll('img')].map(i => i.getAttribute('src'))).toEqual([
      'http://localhost:18761/api/v1/assets/raw?docId=default%3Afolder%2FAlpha.md&path=assets%2Fa%20b.png&token=a%20b%26',
      'http://localhost:18761/api/v1/assets/raw?docId=default%3Afolder%2FAlpha.md&path=.%2Fb.jpg&token=a%20b%26',
      'http://localhost:18761/api/v1/assets/raw?docId=default%3Afolder%2FAlpha.md&path=folio-asset%3A%2F%2F0123456789abcdef.webp&token=a%20b%26',
      'https://cdn.test/img.jpg',
    ])
  })
  it('renders centralized and relative images in structured TXT documents', () => {
    const client = createClient(browserRuntime('http://localhost:18761', 'tok'))
    const txt = renderDocument('# 关键记录\n![关键截图](folio-asset://0123456789abcdef.webp)\n附图: ![报错](folio-asset://fedcba9876543210.png)', 'structured-txt', {
      interactive: true,
      assetUrl: path => client.assetUrl(alpha, path),
    })
    expect(txt.assetPaths).toEqual(['folio-asset://0123456789abcdef.webp', 'folio-asset://fedcba9876543210.png'])
    expect(txt.html).toContain('<figure class="txt-image"')
    expect(txt.html).toContain('folio-asset%3A%2F%2F0123456789abcdef.webp')
    expect(txt.html).toContain('class="txt-inline-image"')
    expect(extractAssetIds('a folio-asset://0123456789abcdef.webp b folio-asset://0123456789abcdef.webp')).toEqual(['0123456789abcdef.webp'])
  })
  it('removes scripts, event attributes, iframes and executable URLs', () => {
    const { html } = read('<script>alert(1)</script>\n\n<img onerror="x">\n\n<iframe src="evil"></iframe>\n\n[go](javascript:alert%281%29) ![x](javascript:danger)')
    expect(html).not.toMatch(/<script|onerror|javascript:|iframe/i)
  })
  it('isolates inline and block code from all rich syntax', () => {
    const { root, headings } = read('`[[Inline]] $x$ - [ ]`\n\n~~~md\n# Fake\n- [ ] task\n[[Test]] $x$\n~~~\n\n    # Also fake')
    expect(root.querySelector('input, .wiki-link, .katex, h1')).toBeNull()
    expect(headings).toEqual([])
    expect(root.textContent).toContain('[[Test]]')
  })
  it('flips a single marker without normalizing line endings', () => {
    const text = '* [X] a\r\n1. [ ] b [x]\n> - [x] c'
    expect(toggleTask(text, 2)).toBe('* [X] a\r\n1. [x] b [x]\n> - [x] c')
    expect(toggleTask(text, 1)).toContain('* [ ] a')
    expect(toggleTask(text, 3)).toContain('> - [ ] c')
  })
  it('renders legacy fields and shell continuations and preserves multiline syntax', async () => {
    const txt = renderDocument('# Start\n网址：https://folio.test\n账号 demo\n$ git status # note\n#######Next', 'structured-txt', { interactive: true })
    expect(txt.html).toContain('href="https://folio.test"')
    expect(txt.html).toContain('<b>账号</b>')
    expect(txt.html).toContain('<code>git status</code>')
    const source = '{\n "key": 1,\n "key": 2\n}'
    const initial = renderDocument(source, 'code', { ext: '.json' })
    expect(initial.html).toContain('code-row')
    expect(initial.html).not.toContain('hljs-attr')
    const code = await initial.enhanced!
    expect(renderDocument(source, 'code', { ext: '.json' }).enhanced).toBeUndefined()
    expect(renderDocument(source, 'code', { ext: '.json' }).html).toBe(code.html)
    expect(code.html).toContain('hljs-attr')
    expect(code.html.match(/class="code-row"/g)).toHaveLength(4)
    expect(code.headings.map(h => h.key)).toEqual(['key|1', 'key|2'])
  })
})

describe('document-local images', () => {
  const documentDir = '/private/var/notes'
  const centralized = 'folio-asset://0123456789abcdef.png'
  const invalidPaths = [
    '/etc/passwd', '/private/var/notes_2/other.png', '/private/var/notes/assets/../../secret.png',
    '/private/var/notes/./pic.png', '/private/var/notes//pic.png', '/private/var/notes/', '/private/var/notes/a:b.png',
    'file:///etc/passwd', 'file://evil.com/private/var/notes/pic.png', 'file://localhost', 'file:relative.png',
    'file:////private/var/notes/pic.png', '//evil.org/a', '../secret.png', '%2e%2e/secret.png',
    'assets/%5csecret.png', 'assets/%0asecret.png', 'assets/%.png', 'assets/%FF.png', 'assets//pic.png',
    'assets/.', 'assets/./pic.png', 'assets/', 'assets/pic.png\t', 'data:text/html,pic.png',
  ]
  const assetUrl = (path: string) => '/image?path=' + encodeURIComponent(path)

  it('derives POSIX directories for workspace and external documents, including the filesystem root', () => {
    const workspace = docResponse(alpha).doc
    const direct = docResponse(beta).doc
    const root = { id: 'default', path: '/tmp/notes///' }
    expect(documentDirectory(workspace, [root])).toBe('/tmp/notes/folder')
    expect(documentDirectory(direct, [root])).toBe('/tmp/notes')
    expect(documentDirectory(direct, [{ ...root, path: '/' }])).toBe('/')
    expect(documentDirectory(workspace, [])).toBeUndefined()
    expect(documentDirectory(workspace, [{ ...root, path: '' }])).toBeUndefined()
    expect(documentDirectory({ ...workspace, source: 'external', externalPath: '/outside/Note.md' }, [root])).toBe('/outside')
    expect(documentDirectory({ ...workspace, docId: 'ext:direct', externalPath: '/Note.md' }, [root])).toBe('/')
    expect(documentDirectory({ ...workspace, docId: 'ext:missing' }, [root])).toBeUndefined()
  })

  it('requires document context for absolute paths and decodes at most once', () => {
    expect(resolveLocalImagePath('/private/var/notes/a.png')).toBeUndefined()
    expect(resolveLocalImagePath('file:///private/var/notes/a.png')).toBeUndefined()
    expect(resolveLocalImagePath('assets/a%2520b.png')).toBe('assets/a%20b.png')
    expect(resolveLocalImagePath('file:///assets/pic.png', '/')).toBe('assets/pic.png')
    for (const path of ['', '.', './', ...invalidPaths]) {
      expect(resolveLocalImagePath(path, documentDir), path).toBeUndefined()
    }
    expect(renderDocument('![absolute](/private/var/notes/a.png)', 'markdown', { assetUrl })).toEqual(
      expect.objectContaining({ html: '<p data-source-line="1">absolute</p>', assetPaths: [] }))
  })

  it.each(['markdown', 'structured-txt'] as const)('resolves relative, absolute and local file images in %s', kind => {
    const paths = ['./assets/pic.png', 'assets/中文 截图.png', 'assets/a%20b.png', '/private/var/notes/assets/absolute.png',
      'file:///private/var/notes/assets/file.png', 'FiLe://LOCALHOST/var/notes/assets/别名 图.png', '/var/notes/assets/alias.png']
    const expected = ['./assets/pic.png', 'assets/中文 截图.png', 'assets/a b.png', 'assets/absolute.png',
      'assets/file.png', 'assets/别名 图.png', 'assets/alias.png']
    const source = paths.map((path, i) => `![图 ${i}](<${path}>)`).join('\n\n')
    const result = renderDocument(source, kind, { documentDir: documentDir + '/', assetUrl })
    const images = new DOMParser().parseFromString(result.html, 'text/html').images
    expect(result.assetPaths).toEqual(expected)
    expect(Array.from(images, image => [image.dataset.assetSrc, image.getAttribute('src')])).toEqual(
      expected.map(path => [path, assetUrl(path)]))
    expect(result.html).not.toMatch(/file:/i)
  })

  it.each(['markdown', 'structured-txt'] as const)('falls back to alt without resolving forbidden paths in %s', kind => {
    const resolve = vi.fn(assetUrl)
    const source = [...invalidPaths, centralized].map((path, i) => `![fallback-${i}-alt](<${path}>)`).join('\n\n')
    const result = renderDocument(source, kind, { documentDir, assetUrl: resolve, allowCentralizedAssets: false })
    const body = new DOMParser().parseFromString(result.html, 'text/html').body
    expect(result.assetPaths).toEqual([])
    expect(body.querySelector('img')).toBeNull()
    for (let i = 0; i <= invalidPaths.length; i++) expect(body.textContent).toContain(`fallback-${i}-alt`)
    expect(result.html).not.toMatch(/file:|folio-asset:/i)
    expect(resolve).not.toHaveBeenCalled()
  })

  it('preserves literal filename percents in direct and reference-style images and decodes escapes once', () => {
    const result = renderDocument([
      '![示例](assets/100%.png) ![引用][x] ![编码](assets/100%25.png) ![空格](assets/a%20b.png)',
      '[x]: assets/100%.png',
    ].join('\n\n'), 'markdown', { assetUrl })
    const expected = ['assets/100%.png', 'assets/100%.png', 'assets/100%.png', 'assets/a b.png']
    expect(result.assetPaths).toEqual(['assets/100%.png', 'assets/a b.png'])
    const images = new DOMParser().parseFromString(result.html, 'text/html').images
    expect(Array.from(images, image => image.getAttribute('src'))).toEqual(expected.map(assetUrl))
    expect(resolveLocalImagePath('assets/100%.png')).toBe('assets/100%.png')
    for (const path of ['assets/100%/%2e%2e/private.png', 'assets/100%/%5c.png', 'assets/100%/%00.png',
      'file://evil.com/assets/100%.png', '../assets/100%.png', 'assets/bad%2.png', 'assets/bad%ZZ.png']) {
      expect(resolveLocalImagePath(path, documentDir), path).toBeUndefined()
    }
  })

  it('rejects template contents and file URLs obscured by controls in inline styles', () => {
    const result = cleanHtml([
      '<p>before</p><template><img src="file:///etc/passwd"></template>',
      '<p style="background:url(\x01file:///etc/passwd)">unsafe</p>',
      '<p style="background:url(f\x0bi\tle:///etc/passwd)">unsafe</p>',
      '<p style="color:green">safe</p>',
    ].join(''), true, { documentDir, assetUrl })
    expect(result.html).not.toMatch(/template|<img|file:|passwd|background/i)
    expect(result.html).toContain('color:green')
    expect(result.assetPaths).toEqual([])
  })

  it('keeps workspace and reference-style images while rejecting malformed destinations and native HTML', () => {
    const result = renderDocument([
      '![absolute][valid] ![relative](./relative.png) ![central](' + centralized + ') ![invalid][broken]',
      '[valid]: file:///private/var/notes/assets/pic.png',
      '[broken]: assets/bad%2.png',
      '<img src="file:///private/var/notes/ignored.png">',
    ].join('\n\n'), 'markdown', { documentDir, assetUrl })
    expect(result.assetPaths).toEqual(['assets/pic.png', './relative.png', centralized])
    expect(result.html).toContain('invalid')
    expect(result.html).not.toMatch(/file:|ignored\.png/)
  })

  it('removes file URLs from links, media, SVG and image fallbacks before mounting the result', () => {
    const result = renderDocument('[file](file:///etc/passwd) [web](https://example.org/file:guide) [mail](mailto:user@example.org) [jump](#jump)',
      'markdown', { documentDir, assetUrl })
    const links = Array.from(new DOMParser().parseFromString(result.html, 'text/html').links)
    expect(result.html).toContain('<a>file</a>')
    expect(links.map(link => [link.getAttribute('href'), link.target, link.rel])).toEqual([
      ['https://example.org/file:guide', '_blank', 'noopener noreferrer'],
      ['mailto:user@example.org', '_blank', 'noopener noreferrer'], ['#jump', '', ''],
    ])
    const raw = cleanHtml([
      '<video src="file:///private/video.mp4" poster="file:///private/poster.png"></video>',
      '<source srcset="/safe.png 1x, file:///private/src.png 2x">',
      '<button formaction="file:///private/action">action</button>',
      '<svg><image xlink:href="file:///private/svg.png"></image></svg>',
      '<p style="background-image:url(file:///private/bg.png)">style</p>',
      '<img src="file:///private/var/notes/pic.png" alt="fallback">',
    ].join(''), false, { documentDir, assetUrl: () => 'file:///etc/passwd' })
    expect(raw.assetPaths).toEqual(['pic.png'])
    expect(raw.html).not.toMatch(/file:|<img/i)
    expect(raw.html).toContain('fallback')
  })
})

describe('lossless sections', () => {
  it('moves a whole Markdown subtree and projects duplicate keys and stars both ways', () => {
    const prefix = '\uFEFF---\r\nx: 1\r\n---\r\n序言\r\n# Root\r\n'
    const a = '## Same\r\na\r\n### Child\r\nchild\r\n\r\n'
    const b = '## Same\r\nb'
    const text = prefix + a + b
    const list = parseOutline(text, 'markdown')
    expect(list[1]).toMatchObject({ parent: 0, line: 6, endLine: 10 })
    expect(text.slice(list[1].start, list[1].end)).toBe(a)
    const moved = moveSection(text, 'markdown', 1, 3, { stars: ['Same|1'] })!
    expect(moved.text).toBe(prefix + b + '\r\n\r\n' + a.trimEnd())
    expect(moved.prefs.stars).toEqual(['Same|2'])
    const restored = restoreOrder(moved.text, 'markdown', moved.prefs)!
    expect(restored.text).toBe(text)
    expect(restored.prefs.stars).toEqual(['Same|1'])
  })
  it('rejects crossing parents, levels, code documents or unclosed fences', () => {
    const text = '# A\n## a\n# B\n## b'
    expect(moveSection(text, 'markdown', 1, 3)).toBeNull()
    expect(moveSection(text, 'markdown', 0, 1)).toBeNull()
    expect(moveSection(text, 'code', 0, 1)).toBeNull()
    expect(moveSection('# A\n# B\n~~~\n', 'markdown', 1, 0)).toBeNull()
  })
  it('moves independent TXT chapters while keeping the prologue and fenced hashes intact', () => {
    const text = 'intro\n# C#\n~~~\n# Fake\n~~~\n#######Demo\nbody'
    const moved = moveSection(text, 'structured-txt', 1, 0)!
    expect(moved.text).toBe('intro\n#######Demo\nbody\n# C#\n~~~\n# Fake\n~~~')
    expect(restoreOrder(moved.text, 'structured-txt', moved.prefs)?.text).toBe(text)
  })
  it('restores multiple independent moves without overwriting edited bodies', () => {
    const text = '# A\n## X\none\n## Y\ntwo\n# B\nend'
    const a = moveSection(text, 'markdown', 2, 1)!
    const b = moveSection(a.text, 'markdown', 0, 3, a.prefs)!
    expect(restoreOrder(b.text.replace('one', 'edited'), 'markdown', b.prefs)?.text).toBe(text.replace('one', 'edited'))
  })
})
describe('editor and scroll primitives', () => {
  it('interpolates both ways and clamps outside the anchor range', () => {
    const points = [{ line: 1, top: 0 }, { line: 9, top: 120 }, { line: 13, top: 480 }]
    expect(interpolate(points, 5, 'line')).toBe(60)
    expect(interpolate(points, 300, 'top')).toBe(11)
    expect(interpolate(points, -1, 'top')).toBe(1)
    expect(interpolate(points, 20, 'line')).toBe(480)
    expect(interpolate([], 10, 'line')).toBe(0)
  })
  it('matches paths case-insensitively and consumes auto-closed brackets', () => {
    const complete = wikilinkCompletion([rootNode()])
    const run = (doc: string, pos = doc.length) => complete(new CompletionContext(EditorState.create({ doc, extensions: markdown() }), pos, false))
    expect(run('[[')?.options).toHaveLength(2)
    expect(run('[[alp]]', 5)).toMatchObject({ from: 2, to: 7, options: [{ apply: 'folder/Alpha.md]]' }] })
    expect(run('~~~\n[[a')).toBeNull()
    expect(run('[a')).toBeNull()
  })
  it('encodes only the base64 payload and escapes the image label', async () => {
    const upload = vi.fn(async () => ({ relPath: '2026-12/0123456789abcdef.webp', markdownPath: 'folio-asset://0123456789abcdef.webp' }))
    await expect(uploadImage(new File(['abc'], 'a].png', { type: 'image/png' }), alpha, false, upload))
      .resolves.toBe('![a\\].png](folio-asset://0123456789abcdef.webp)')
    expect(upload).toHaveBeenCalledWith(alpha, 'a].png', 'YWJj', undefined)
    const spaced = vi.fn(async () => ({ relPath: 'assets/a b.png', markdownPath: 'assets/a b.png' }))
    await expect(uploadImage(new File(['abc'], 'pic.png', { type: 'image/png' }), alpha, false, spaced))
      .resolves.toBe('![pic.png](<assets/a b.png>)')
    const transfer = {
      files: [new File(['x'], 'note.txt', { type: 'text/plain' })],
      items: [{ kind: 'file', getAsFile: () => new File(['img'], 'shot.png', { type: '' }) }],
    } as unknown as DataTransfer
    expect(imageFiles(transfer).map(f => f.name)).toEqual(['shot.png'])
  })
  it('blocks read-only, oversized and unsupported uploads before reading', async () => {
    const upload = vi.fn()
    const png = new File([''], 'a.png', { type: 'image/png' })
    await expect(uploadImage(png, alpha, true, upload)).rejects.toThrow('当前挂载为只读')
    Object.defineProperty(png, 'size', { value: 10485761 })
    await expect(uploadImage(png, alpha, false, upload)).rejects.toThrow('10 MiB')
    await expect(uploadImage(new File([''], 'a.svg', { type: 'image/svg+xml' }), alpha, false, upload)).rejects.toThrow('PNG')
    expect(upload).not.toHaveBeenCalled()
  })
})

it('restores unequal newline runs after changing the final chapter twice', () => {
  const source = '# A\na\n\n# B\nb\n# C\nc'
  const a = moveSection(source, 'markdown', 2, 0)!
  const b = moveSection(a.text, 'markdown', 2, 1, a.prefs)!
  expect(restoreOrder(b.text, 'markdown', b.prefs)?.text).toBe(source)
})
