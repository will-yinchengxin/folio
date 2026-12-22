import DOMPurify from 'dompurify'
import type { Root } from 'hast'
import type { Root as MarkdownTree } from 'mdast'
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
      node.children.forEach(visit)
    }
    tree.children.forEach(visit)
  }
}
const pipeline = markdownParser().use(remarkRehype).use(annotate)
  .use(rehypeKatex, { trust: false, maxExpand: 500, maxSize: 20 })
  .use(rehypeHighlight, { plainText: ['mermaid'] }).use(rehypeStringify).freeze()

export function markdownHtml(tree: MarkdownTree) {
  const yaml = tree.children[0]
  let front = ''
  if (yaml?.type === 'yaml') {
    try {
      const fields = load(yaml.value, { schema: JSON_SCHEMA })
      if (fields && typeof fields === 'object' && !Array.isArray(fields)) {
        const chips = Object.entries(fields).map(([key, value]) => {
          const display = Array.isArray(value) ? value.map(v => typeof v === 'object' ? '…' : v).join(', ') :
            value && typeof value === 'object' ? Object.keys(value).join(', ') : String(value ?? '')
          return '<span><b>' + escapeHtml(key) + '</b> ' + escapeHtml(display) + '</span>'
        })
        front = '<div class="frontmatter" data-source-line="1">' + chips.join('') + '</div>'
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

export function toggleTask(text: string, line: number) {
  const lines = text.split(/(\r\n?|\n)/)
  const index = (line - 1) * 2
  if (!lines[index]) return text
  lines[index] = lines[index].replace(/^((?:\s*>)*\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])\]/,
    (_, prefix, flag) => prefix + (flag === ' ' ? 'x' : ' ') + ']')
  return lines.join('')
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
  if (options.interactive && markdown) {
    wikiLinks(fragment)
    for (const input of fragment.querySelectorAll<HTMLInputElement>('li.task-list-item input[type=checkbox]')) {
      const line = input.closest('li')?.dataset.sourceLine
      if (!line) continue
      input.dataset.taskLine = line
      input.setAttribute('aria-label', '第 ' + line + ' 行任务')
      input.disabled = !!options.readOnly
    }
    for (const pre of fragment.querySelectorAll('pre')) {
      const code = pre.querySelector('code')
      if (!code) continue
      const lang = code.className.match(/(?:^|\s)language-(\S+)/)?.[1] ?? 'text'
      pre.dataset.codeLang = lang
      if (lang.toLowerCase() === 'mermaid') {
        pre.className = 'mermaid-block'
        continue
      }
      const bar = document.createElement('span')
      bar.className = 'code-bar'
      bar.textContent = lang
      const copy = document.createElement('button')
      copy.type = 'button'
      copy.textContent = '复制'
      copy.className = 'copy-code'
      bar.append(copy)
      pre.prepend(bar)
    }
  }
  const container = document.createElement('div')
  container.append(fragment)
  return { html: container.innerHTML, assetPaths: [...assetPaths] }
}
