import DOMPurify from 'dompurify'
import type { Root } from 'hast'
import type { Root as MarkdownTree, Image, ImageReference, Nodes } from 'mdast'
import type { TaskItem } from '../../types/api'
import { JSON_SCHEMA, load } from 'js-yaml'
import remarkRehype, { defaultHandlers } from 'remark-rehype'
import rehypeStringify from 'rehype-stringify'
import { markdownParser } from '../outline/outlineParser'

function annotate() {
  return (tree: Root) => {
    let slot = 0
    function visit(node: Root['children'][number], index: number, siblings: Root['children']) {
      if (node.type !== 'element') return
      const line = node.position?.start.line
      if (line && (siblings === tree.children || node.tagName === 'li')) node.properties.dataSourceLine = line
      const block = node.tagName === 'pre'
      const code = block ? node.children[0] : node
      if (code?.type === 'element' && code.tagName === 'code') {
        const classes = code.properties.className
        if (Array.isArray(classes) && classes.includes(block ? 'math-display' : 'math-inline')) {
          // The wrapper survives KaTeX replacing the original pre or inline code.
          siblings[index] = { type: 'element', tagName: block ? 'div' : 'span',
            properties: { dataMathSource: true, dataReaderId: 'math-' + slot++, dataSourceLine: line }, children: [node] }
          return
        }
        if (block) code.properties.dataReaderId = 'code-' + slot++
      }
      // Only remark-math nodes may opt into KaTeX, even inside lists and quotes.
      const classes = node.properties.className
      if (node.tagName === 'code' && Array.isArray(classes) && classes.includes('language-math')
        && !classes.includes('math-display') && !classes.includes('math-inline')) {
        node.properties.className = ['language-plaintext']
      }
      if (node.tagName === 'blockquote') {
        const p = node.children.find(c => c.type === 'element')
        const head = p?.children[0]
        if (head?.type === 'text') {
          const match = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+|$)/i.exec(head.value)
          if (match) {
            node.properties.className = ['callout', 'callout-' + match[1].toLowerCase()]
            head.value = head.value.slice(match[0].length)
            p!.children.unshift({ type: 'element', tagName: 'strong', properties: { className: ['callout-title'] },
              children: [{ type: 'text', value: match[1].toUpperCase() }] })
          }
        }
      }
      if (node.tagName === 'pre') {
        node.children.forEach(visit)
        return
      }
      if (node.tagName === 'code') return
      node.children = node.children.flatMap((child): typeof node.children => {
        if (child.type !== 'text' || !child.value.includes('==')) return [child]
        const parts = child.value.split(/==([^=\n]+)==/)
        if (parts.length === 1) return [child]
        return parts.flatMap((value, index): typeof node.children => {
          if (!value) return []
          if (!(index % 2) || !value.trim()) return [{ type: 'text', value: index % 2 ? '==' + value + '==' : value }]
          return [{ type: 'element', tagName: 'mark', properties: {}, children: [{ type: 'text', value }] }]
        })
      })
      node.children.forEach(visit)
    }
    tree.children.forEach(visit)
  }
}
const remoteImage = /^https?:\/\//i
// A literal percent may follow filename text (100%.png). Leave escapes and
// incomplete escape sequences intact for validation before remark normalizes them.
function escapeFilenamePercents(path: string) {
  return path.replace(/%(?![a-z\d])/gi, (percent, index) => index > 0 && path[index - 1] !== '/' ? '%25' : percent)
}
const malformedLocalDestination = (url: string) =>
  !remoteImage.test(url) && /%(?![0-9a-f]{2})/i.test(escapeFilenamePercents(url))
const basePipeline = markdownParser().use(remarkRehype, {
  footnoteLabel: '脚注', footnoteLabelProperties: { className: ['footnote-heading'] },
  footnoteBackLabel: '返回正文',
  handlers: {
    image(state, node: Image) {
      const image = defaultHandlers.image(state, node)
      if (malformedLocalDestination(node.url)) delete image.properties.src
      return image
    },
    imageReference(state, node: ImageReference) {
      const image = defaultHandlers.imageReference(state, node)
      const definition = state.definitionById.get(node.identifier.toUpperCase())
      if (!Array.isArray(image) && image.type === 'element' && definition && malformedLocalDestination(definition.url)) {
        delete image.properties.src
      }
      return image
    },
  },
}).use(annotate)

let math: typeof import('rehype-katex').default | undefined
let highlight: typeof import('rehype-highlight').default | undefined
let mathLoading: Promise<void> | undefined
let highlightLoading: Promise<void> | undefined
const pipelines = new Map<number, ReturnType<typeof makePipeline>>()

function makePipeline(useMath: boolean, useHighlight: boolean) {
  const pipeline = basePipeline()
  if (useMath && math) pipeline.use(math, { trust: false, maxExpand: 500, maxSize: 20 })
  if (useHighlight && highlight) pipeline.use(highlight, { plainText: ['mermaid'] })
  return pipeline.use(rehypeStringify).freeze()
}

export function markdownFeatures(tree: MarkdownTree) {
  let useMath = false, useHighlight = false
  function visit(node: Nodes) {
    if (useMath && useHighlight) return
    if (node.type === 'math' || node.type === 'inlineMath') useMath = true
    if (node.type === 'code' && node.lang && !/^(mermaid|math|text|plaintext)$/i.test(node.lang)) useHighlight = true
    if ('children' in node) node.children.forEach(visit)
  }
  visit(tree)
  const pending: Promise<void>[] = []
  if (useMath && !math) {
    pending.push(mathLoading ??= import('./katexPlugin').then(module => { math = module.default })
      .finally(() => { mathLoading = undefined }))
  }
  if (useHighlight && !highlight) {
    pending.push(highlightLoading ??= import('rehype-highlight').then(module => { highlight = module.default })
      .finally(() => { highlightLoading = undefined }))
  }
  return { useMath, useHighlight, pending: pending.length ? Promise.all(pending) : undefined }
}

export function markdownHtml(tree: MarkdownTree, features = markdownFeatures(tree)) {
  // Direct synchronous callers can use the readable fallback while the plugins load.
  void features.pending?.catch(() => {})
  const { useMath, useHighlight } = features
  const key = Number(useMath && !!math) + 2 * Number(useHighlight && !!highlight)
  let pipeline = pipelines.get(key)
  if (!pipeline) {
    pipeline = makePipeline(useMath, useHighlight)
    pipelines.set(key, pipeline)
  }
  const yaml = tree.children[0]
  let front = ''
  if (yaml?.type === 'yaml') {
    try {
      const fields = load(yaml.value, { schema: JSON_SCHEMA })
      if (fields && typeof fields === 'object' && !Array.isArray(fields)) {
        const properties = Object.entries(fields).map(([key, value]) => {
          const display = Array.isArray(value) ? value.map(v => typeof v === 'object' ? '…' : String(v)) :
            [value && typeof value === 'object' ? Object.keys(value).join(', ') : String(value ?? '')]
          const markup = display.map(item => key === 'tags' && item
            ? '<span class="document-tag">' + escapeHtml(item) + '</span>'
            : escapeHtml(item)).join(', ')
          return '<div><dt>' + escapeHtml(key) + '</dt> <dd>' + markup + '</dd></div>'
        })
        if (properties.length) front = '<section class="frontmatter" data-source-line="1" aria-label="文档属性">' +
          '<p>文档属性</p><dl>' + properties.join('') + '</dl></section>'
      }
    } catch { front = '<pre data-source-line="1">' + escapeHtml(yaml.value) + '</pre>' }
  }
  return front + pipeline.stringify(pipeline.runSync(tree))
}

export function escapeHtml(text: string) {
  return text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!)
}
export const isEmbeddedImage = (url: string) => /^data:image\/(png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(url)
export const isCentralizedAsset = (url: string) => /^folio-asset:\/\/[0-9a-f]{16}\.(?:png|jpe?g|gif|webp)$/i.test(url)
const ALLOWED_URI = /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|folio-asset|file):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i
const URI_ATTRIBUTES = ['href', 'src', 'xlink:href', 'poster', 'action', 'formaction', 'data', 'background', 'cite', 'usemap',
  'xmlns', 'xmlns:xlink', 'xml:base']
const URL_LIST_ATTRIBUTES = ['srcset', 'style', 'fill', 'stroke', 'filter', 'clip-path', 'mask', 'cursor',
  'marker-start', 'marker-mid', 'marker-end']
const URI_SELECTOR = [...URI_ATTRIBUTES, ...URL_LIST_ATTRIBUTES].map(name => '[' + name.replace(':', '\\:') + ']').join(',')
const stripUriControls = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, '')
const fileUri = (value: string) => /^\s*file:/i.test(stripUriControls(value))

export function resolveLocalImagePath(rawSrc: string, documentDir?: string): string | undefined {
  let path: string
  try { path = decodeURIComponent(escapeFilenamePercents(rawSrc)) }
  catch { return undefined }
  if (!path || /[\\\x00-\x1f]/.test(path) || path.split('/').includes('..')) return undefined

  if (/^file:\/\//i.test(path)) {
    const local = /^file:\/\/(?:localhost)?(?=\/)/i.exec(path)
    if (!local) return undefined
    path = path.slice(local[0].length)
  }
  if (/^(?:\/\/|[a-z][a-z\d+.-]*:)/i.test(path)) return undefined

  const validSegments = (relative: string) => relative.split('/').every(part => part && part !== '.' && !part.includes(':'))
  if (!path.startsWith('/')) return validSegments(path.replace(/^\.\//, '')) ? path : undefined
  if (!documentDir || path.slice(1).split('/').some(part => !part || part === '.')) return undefined

  const directory = documentDir.replace(/\/+$/, '')
  const prefix = directory + '/'
  const alias = directory.startsWith('/private/') ? directory.slice('/private'.length) + '/' : undefined
  const match = path.startsWith(prefix) ? prefix : alias && path.startsWith(alias) ? alias : undefined
  const relative = match && path.slice(match.length)
  return relative && validSegments(relative) ? relative : undefined
}

// Validate against the same GFM list items as the reader. Parse only through
// the target line and splice one character so CRLF and surrounding text survive.
export function toggleTask(text: string, line: number, expected?: TaskItem) {
  if (!Number.isSafeInteger(line) || line < 1) return text
  let start = 0
  let current = 1
  for (const eol of text.matchAll(/\r\n?|\n/g)) {
    if (current === line) break
    start = eol.index + eol[0].length
    current++
  }
  if (current !== line) return text
  const raw = /^[^\r\n]*/.exec(text.slice(start))![0]
  const marker = /^(.*?\[)([ xX])\][ \t]+(\S.*)$/.exec(raw)
  if (!marker || (expected && (marker[3].trim() !== expected.text || (marker[2] !== ' ') !== expected.checked))) return text
  const checked = marker[2] !== ' '
  const flag = start + marker[1].length
  const tree = markdownParser.parse(text.slice(0, start + raw.length))
  let section = ''
  function matches(node: Nodes): boolean {
    const pos = node.position?.start
    if (expected && node.type === 'heading' && pos?.offset !== undefined) {
      // Match heading_title on the physical line, including any quote/list prefix.
      const source = text.slice(pos.offset - pos.column + 1, node.position?.end.offset).trimStart()
      if (/^#{1,6}\s/.test(source)) {
        const title = source.replace(/^[# \t=-]+|[# \t=-]+$/g, '')
        section = Array.from(title.slice(0, 512)).slice(0, 256).join('')
      }
    }
    if (node.type === 'listItem' && pos?.line === line && pos.offset !== undefined &&
      node.checked === checked && /^(?:[-*+]|\d+[.)])[ \t]+\[$/.test(text.slice(pos.offset, flag))) {
      return !expected || section === expected.sectionTitle
    }
    return 'children' in node && node.children.some(matches)
  }
  if (!matches(tree)) return text
  return text.slice(0, flag) + (checked ? ' ' : 'x') + text.slice(flag + 1)
}

function wikiLinks(fragment: DocumentFragment) {
  const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT)
  const nodes: Text[] = []
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text
    if (text.data.includes('[[') && !text.parentElement?.closest('a,code,pre,.katex,.frontmatter')) nodes.push(text)
  }
  for (const node of nodes) {
    const replacement = document.createDocumentFragment()
    let start = 0
    for (const match of node.data.matchAll(/\[\[([^\[\]\n]+)\]\]/g)) {
      const [target, alias] = match[1].split('|', 2)
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'wiki-link'
      button.dataset.wikilink = target.trim()
      button.textContent = alias?.trim() || target.trim()
      replacement.append(node.data.slice(start, match.index), button)
      start = match.index + match[0].length
    }
    replacement.append(node.data.slice(start))
    node.replaceWith(replacement)
  }
}

export interface RenderOptions {
  assetUrl?: (path: string) => string | undefined
  documentDir?: string
  allowCentralizedAssets?: boolean
  interactive?: boolean
  readOnly?: boolean
  ext?: string
}

const blockIcons = {
  copy: '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M4 16a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2"/>',
  check: '<path d="m20 6-11 11-5-5"/>',
  expand: '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>',
}

function blockIcon(icon: keyof typeof blockIcons) {
  return '<svg class="block-icon-' + icon + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + blockIcons[icon] + '</svg>'
}

export function cleanHtml(raw: string, markdown: boolean, options: RenderOptions) {
  const fragment = DOMPurify.sanitize(raw, {
    RETURN_DOM_FRAGMENT: true, FORBID_TAGS: ['style', 'form', 'iframe', 'object', 'embed', 'foreignObject', 'template'],
    ADD_TAGS: ['annotation', 'semantics'], ALLOW_DATA_ATTR: true,
    ALLOWED_URI_REGEXP: ALLOWED_URI,
  })
  if (!fragment) return { html: '', assetPaths: [] }
  for (const anchor of fragment.querySelectorAll('a')) {
    const href = anchor.getAttribute('href') ?? ''
    if (!/^(https?:\/\/|mailto:|#)/i.test(href)) anchor.removeAttribute('href')
    else if (!href.startsWith('#')) {
      anchor.target = '_blank'
      anchor.rel = 'noopener noreferrer'
    }
  }
  const assetPaths = new Set<string>()
  for (const image of fragment.querySelectorAll('img')) {
    const src = image.getAttribute('src') ?? ''
    image.removeAttribute('srcset')
    delete image.dataset.assetSrc
    if (isEmbeddedImage(src)) continue
    if (options.interactive && remoteImage.test(src)) {
      image.setAttribute('referrerpolicy', 'no-referrer')
      image.setAttribute('loading', 'lazy')
      continue
    }
    const path = isCentralizedAsset(src)
      ? (options.allowCentralizedAssets !== false ? src : undefined)
      : resolveLocalImagePath(src, options.documentDir)
    if (path) assetPaths.add(path)
    const url = path && options.assetUrl?.(path)
    if (path && url && !fileUri(url)) {
      image.dataset.assetSrc = path
      image.src = url
      if (options.interactive) image.setAttribute('loading', 'lazy')
    } else image.replaceWith(image.alt)
  }
  // file: is admitted by the sanitizer only for local image resolution.
  for (const element of fragment.querySelectorAll(URI_SELECTOR)) {
    for (const attribute of Array.from(element.attributes)) {
      const { name, value } = attribute
      if (URI_ATTRIBUTES.includes(name) && fileUri(value) ||
          URL_LIST_ATTRIBUTES.includes(name) && /file:/i.test(stripUriControls(value))) {
        element.removeAttributeNode(attribute)
      }
    }
  }
  if (options.interactive) {
    for (const image of fragment.querySelectorAll<HTMLImageElement>('img[src]')) {
      image.tabIndex = 0
      image.setAttribute('role', 'button')
      image.setAttribute('aria-label', '预览图片：' + (image.alt || '图片'))
      image.setAttribute('aria-haspopup', 'dialog')
      image.dataset.tooltip = '预览图片'
    }
  }
  if (options.interactive && markdown) {
    wikiLinks(fragment)
    for (const input of fragment.querySelectorAll<HTMLInputElement>('li.task-list-item input[type=checkbox]')) {
      const line = input.closest('li')?.dataset.sourceLine
      if (!line) continue
      input.dataset.taskLine = line
      input.setAttribute('aria-label', '第 ' + line + ' 行任务')
      input.disabled = !!options.readOnly
      if (options.readOnly) {
        const feedback = document.createElement('span')
        feedback.className = 'readonly-task'
        feedback.dataset.taskFeedback = line
        feedback.tabIndex = 0
        feedback.setAttribute('role', 'button')
        feedback.setAttribute('aria-label', '第 ' + line + ' 行任务（只读）')
        input.replaceWith(feedback)
        feedback.append(input)
      }
    }
  }
  if (options.interactive) {
    for (const table of fragment.querySelectorAll('table')) {
      const block = document.createElement('div')
      block.className = 'table-block'
      block.innerHTML = '<div class="table-actions reader-controls" role="toolbar" aria-label="表格操作">' +
        '<button type="button" class="icon-button copy-table" aria-label="复制表格" data-tooltip="复制表格">' +
        blockIcon('copy') + blockIcon('check') + '</button><span class="table-actions-sep" aria-hidden="true"></span>' +
        '<button type="button" class="icon-button expand-table" aria-label="展开查看表格" aria-haspopup="dialog" data-tooltip="展开查看">' +
        blockIcon('expand') + '</button></div>'
      const frame = document.createElement('div')
      frame.className = 'table-scroll'
      if (table.dataset.sourceLine) {
        frame.dataset.sourceLine = table.dataset.sourceLine
        delete table.dataset.sourceLine
      }
      table.replaceWith(block)
      block.append(frame)
      frame.append(table)
    }
  }
  for (const pre of fragment.querySelectorAll('pre')) {
    const code = pre.querySelector('code')
    if (!code || code.classList.contains('math-display') || pre.closest('[data-math-source]')) continue
    const standalone = pre.classList.contains('code-document')
    if (standalone && options.interactive) code.dataset.readerId = 'document'
    const lang = standalone ? options.ext?.replace(/^\./, '').toLowerCase() || 'text' :
      code.className.match(/(?:^|\s)language-(\S+)/)?.[1] ?? 'text'
    if (markdown && lang.toLowerCase() === 'mermaid') {
      if (options.interactive) {
        const diagram = document.createElement('figure')
        diagram.className = 'mermaid-block'
        if (pre.dataset.sourceLine) diagram.dataset.sourceLine = pre.dataset.sourceLine
        diagram.textContent = code.textContent
        pre.replaceWith(diagram)
      } else pre.className = 'mermaid-block'
      continue
    }
    if (!options.interactive || (!markdown && !standalone)) continue
    pre.dataset.codeLang = lang
    pre.classList.add('reader-code')
    const bar = document.createElement('div')
    bar.className = 'code-bar'
    const language = document.createElement('span')
    language.className = 'code-language truncate'
    language.textContent = lang
    bar.innerHTML = '<div class="code-actions">' +
      '<button type="button" class="text-button copy-code" data-tooltip="复制完整代码">' +
      blockIcon('copy') + blockIcon('check') + '<span class="code-copy-label" aria-live="polite">复制</span></button>' +
      '<button type="button" class="text-button expand-code" aria-label="宽屏查看代码" aria-haspopup="dialog" data-tooltip="宽屏展开查看">' +
      blockIcon('expand') + '<span>宽屏</span></button></div>'
    bar.prepend(language)
    pre.prepend(bar)

    const lines = (code.textContent ?? '').replace(/\n$/, '').split('\n').length
    if (markdown && lines > 24) {
      pre.dataset.collapsed = 'true'
      const fold = document.createElement('button')
      fold.type = 'button'
      fold.className = 'text-button code-fold'
      fold.dataset.lineCount = String(lines)
      fold.setAttribute('aria-expanded', 'false')
      fold.textContent = `展开全部 (${lines} 行)`
      pre.append(fold)
    }
  }
  const container = document.createElement('div')
  container.append(fragment)
  return { html: container.innerHTML, assetPaths: [...assetPaths] }
}
