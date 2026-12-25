import DOMPurify from 'dompurify'
import type { Root } from 'hast'
import type { Root as MarkdownTree, Nodes } from 'mdast'
import type { TaskItem } from '../../types/api'
import { JSON_SCHEMA, load } from 'js-yaml'
import remarkRehype from 'remark-rehype'
import rehypeKatex from 'rehype-katex'
import rehypeHighlight from 'rehype-highlight'
import rehypeStringify from 'rehype-stringify'
import { markdownParser } from '../outline/outlineParser'

function annotate() {
  return (tree: Root) => {
    tree.children.forEach((node, i) => {
      if (node.type !== 'element' || !node.position) return
      const line = node.position.start.line
      node.properties.dataSourceLine = line
      // KaTeX replaces the pre element, so keep the source anchor outside it.
      if (node.tagName !== 'pre') return
      const code = node.children[0]
      if (code?.type !== 'element' || !Array.isArray(code.properties.className)) return
      if (code.properties.className.includes('math-display')) {
        tree.children[i] = { type: 'element', tagName: 'div', properties: { dataSourceLine: line }, children: [node] }
      }
    })
    function visit(node: Root['children'][number]) {
      if (node.type !== 'element') return
      // Only remark-math nodes may opt into KaTeX, even inside lists and quotes.
      const classes = node.properties.className
      if (node.tagName === 'code' && Array.isArray(classes) && classes.includes('language-math')
        && !classes.includes('math-display') && !classes.includes('math-inline')) {
        node.properties.className = ['language-plaintext']
      }
      if (node.tagName === 'li' && node.position) node.properties.dataSourceLine = node.position.start.line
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
      if (node.tagName === 'code' ||
        (Array.isArray(classes) && classes.includes('math-inline'))) return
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
const pipeline = markdownParser().use(remarkRehype, {
  footnoteLabel: '脚注', footnoteLabelProperties: { className: ['footnote-heading'] },
  footnoteBackLabel: '返回正文',
}).use(annotate)
  .use(rehypeKatex, { trust: false, maxExpand: 500, maxSize: 20 })
  .use(rehypeHighlight, { plainText: ['mermaid'] }).use(rehypeStringify).freeze()

export function markdownHtml(tree: MarkdownTree) {
  const yaml = tree.children[0]
  let front = ''
  if (yaml?.type === 'yaml') {
    try {
      const fields = load(yaml.value, { schema: JSON_SCHEMA })
      if (fields && typeof fields === 'object' && !Array.isArray(fields)) {
        const properties = Object.entries(fields).map(([key, value]) => {
          const display = Array.isArray(value) ? value.map(v => typeof v === 'object' ? '…' : v).join(', ') :
            value && typeof value === 'object' ? Object.keys(value).join(', ') : String(value ?? '')
          return '<div><dt>' + escapeHtml(key) + '</dt> <dd>' + escapeHtml(display) + '</dd></div>'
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
const ALLOWED_URI = /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|folio-asset):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i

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
  interactive?: boolean
  readOnly?: boolean
  ext?: string
}

export function cleanHtml(raw: string, markdown: boolean, options: RenderOptions) {
  const fragment = DOMPurify.sanitize(raw, {
    RETURN_DOM_FRAGMENT: true, FORBID_TAGS: ['style', 'form', 'iframe', 'object', 'embed', 'foreignObject'],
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
    if (isEmbeddedImage(src)) continue
    if (options.interactive && /^https?:\/\//i.test(src)) {
      image.setAttribute('referrerpolicy', 'no-referrer')
      image.setAttribute('loading', 'lazy')
      continue
    }
    let url: string | undefined
    if (isCentralizedAsset(src)) {
      assetPaths.add(src)
      url = options.assetUrl?.(src)
      if (url) image.dataset.assetSrc = src
    } else {
      try {
        const relative = decodeURIComponent(src)
        if (relative && !/^(?:[a-z][a-z\d+.-]*:|\/)|[\\\x00-\x1f]/i.test(relative) && !relative.split('/').includes('..')) {
          assetPaths.add(relative)
          url = options.assetUrl?.(relative)
          if (url) image.dataset.assetSrc = relative
        }
      } catch { /* unavailable image */ }
    }
    if (url) {
      image.src = url
      if (options.interactive) image.setAttribute('loading', 'lazy')
    } else image.replaceWith(image.alt)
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
  for (const pre of fragment.querySelectorAll('pre')) {
    const code = pre.querySelector('code')
    if (!code) continue
    const standalone = pre.classList.contains('code-document')
    const lang = standalone ? options.ext?.replace(/^\./, '').toLowerCase() || 'text' :
      code.className.match(/(?:^|\s)language-(\S+)/)?.[1] ?? 'text'
    if (markdown && lang.toLowerCase() === 'mermaid') {
      pre.className = 'mermaid-block'
      continue
    }
    if (!options.interactive || (!markdown && !standalone)) continue
    pre.dataset.codeLang = lang
    pre.classList.add('reader-code')
    const bar = document.createElement('div')
    bar.className = 'code-bar'
    const language = document.createElement('span')
    language.textContent = lang
    const copy = document.createElement('button')
    copy.type = 'button'
    copy.textContent = '复制'
    copy.title = '复制完整代码'
    copy.className = 'text-button copy-code'
    bar.append(language, copy)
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
