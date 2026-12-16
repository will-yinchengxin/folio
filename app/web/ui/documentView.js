import { attrs, badge, button, clear, copyButton, el, highlightText, input } from './dom.js'
import { icon, landscape } from './icons.js'
import { sanitizeUrl } from '../parsers/markdownAdapter.js'
import { sourceLines } from '../parsers/textOps.js'

function anchor(url, ...children) {
  const href = sanitizeUrl(url)
  if (!href) return el('span', '', children)
  const link = attrs(el('a', '', children), { href })
  if (!href.startsWith('#')) attrs(link, { target: '_blank', rel: 'noopener noreferrer' })
  return link
}

function imageNode(node, { api, doc }) {
  const url = sanitizeUrl(node.url)
  if (!url) return node.alt
  // Never fetch third-party images. They remain accessible as explicit links.
  const target = new URL(url, document.baseURI)
  if (target.origin !== location.origin || !/\.(?:png|jpe?g|webp|gif|svg)$/i.test(target.pathname))
    return anchor(url, node.alt || url, icon('external', 14))
  const image = attrs(el('img'), { alt: node.alt, loading: 'lazy', title: node.title || '' })
  if (url.startsWith('/') || /^https?:/i.test(url)) return attrs(image, { src: target.href })
  if (api && doc.docId) {
    const fallback = () => image.replaceWith(el('span', 'muted', '图片不可用 · ', node.alt || url))
    image.addEventListener('error', fallback, { once: true })
    queueMicrotask(async () => {
      if (!image.isConnected) return
      try {
        const imagePath = decodeURIComponent(url.split(/[?#]/, 1)[0])
        const data = await api.readDoc({ docId: doc.docId, imagePath })
        if (!/^data:image\/(png|jpeg|webp|gif);base64,/.test(data.image)) return fallback()
        image.src = data.image
      } catch { fallback() }
    })
  }
  return image
}

function inlines(nodes, options) {
  const { text } = options
  return nodes.flatMap(node => {
    switch (node.type) {
      case 'link': return anchor(node.url, ...inlines(node.inlines, options))
      case 'image': return imageNode(node, options)
      case 'code': return el('code', '', text(node.code))
      case 'strong': case 'em': case 'del': return el(node.type, '', inlines(node.inlines, options))
      default: return text(node.text || '')
    }
  })
}

function at(node, range) {
  const start = range.sourceStart ?? range.start
  if (Number.isInteger(start)) attrs(node, { 'data-start': start, 'data-end': range.end })
  return node
}

function codeBlock(block, text, source) {
  const command = block.type === 'command'
  const full = block.raw ?? block.code
  const body = el('code')
  const split = block.comment ? full.lastIndexOf('#', full.lastIndexOf(block.comment) - 1) : -1
  let offset = 0
  const first = source.slice(block.start, block.end).indexOf(full)
  const start = first >= 0 ? block.start + first : source.indexOf('\n', block.start) + 1
  for (const line of full.split('\n')) {
    const pos = split >= offset && split <= offset + line.length ? split - offset : line.length
    const row = el('span', 'source-row', text(line.slice(0, pos)),
      pos < line.length && el('span', 'comment', text(line.slice(pos))))
    const from = start + offset
    if (offset) body.append('\n')
    body.append(at(row, { start: from, end: from + line.length + 1 }))
    offset += line.length + 1
  }
  return el('div', 'code-block' + (command ? ' command' : ''),
    el('div', 'code-head', icon(command ? 'terminal' : 'code', 15),
      el('span', '', command ? 'SHELL' : (block.lang || 'TEXT').toUpperCase()),
      copyButton(block.copyText ?? full, command ? '复制命令' : '复制代码')),
    el('pre', '', body))
}

function codeDocument(block, text) {
  const code = el('div', 'code-lines')
  for (const line of block.lines) {
    const row = attrs(el('div', 'numbered-line', el('span', 'line-no', line.number),
      el('code', '', text(line.raw))), { 'data-line': line.number })
    code.append(at(row, line))
  }
  return el('div', 'code-block code-doc',
    el('div', 'code-head', icon('code'), block.lang.toUpperCase(), ' · ' + block.lines.length + ' 行',
      copyButton(block.code, '复制全文', true)), code)
}

function sectionHeading(section, block, options) {
  const { actions, stars, prefix, text } = options
  const txt = !block
  const heading = el('h' + (txt ? 2 : block.level), '', txt ? text(section.title) : inlines(block.inlines, options))
  const starred = stars.includes(section.key)
  const row = el('div', 'section-heading level-' + section.level,
    txt && el('span', 'ordinal', String(section.index + 1).padStart(2, '0')), heading,
    starred && el('span', 'starred', icon('star', 15)))
  row.id = prefix + section.id
  if (actions) row.append(button('more', '章节操作', (_, node) => {
    node.setAttribute('aria-expanded', row.classList.toggle('expanded'))
  }, 'section-toggle'), el('div', 'section-tools reveal',
    button('star', starred ? '取消章节收藏' : '收藏章节', () => actions.star(section), starred ? 'starred' : ''),
    actions.edit && button('edit', '编辑章节', () => actions.edit('edit', section)),
    actions.edit && button('append', '追加内容', () => actions.edit('append', section)),
    copyButton(section.raw, '复制整章'),
    actions.remove && button('trash', '删除章节', () => actions.remove(section, true), 'danger')))
  return at(row, { start: section.start, end: section.start + section.offset })
}

function textBlock(block, options) {
  const { actions, text } = options
  const comment = item => item.comment && el('span', 'comment', ' # ', text(item.comment))
  switch (block.type) {
    case 'kv-group':
      return el('dl', 'kv', block.items.map(item => at(el('div', 'kv-row',
        el('dt', '', text(item.key)),
        el('dd', '', item.url ? anchor(item.url, text(item.value), icon('external', 13)) : text(item.value),
          comment(item)), el('div', 'reveal', copyButton(item.value, '复制值'))), item)))
    case 'link':
      return el('div', 'link-row', icon('link'), anchor(block.url, text(block.url), icon('external', 14)),
        comment(block), copyButton(block.url, '复制链接'))
    case 'line-group': case 'paragraph':
      return el('div', 'line-group', (block.lines || [block]).map(line => at(el('div', 'plain-line',
        el('span', '', text(line.raw)), el('div', 'line-tools reveal', copyButton(line.raw, '复制此行'),
          actions?.remove && button('trash', '删除此行', () => actions.remove(line, false), 'danger'))), line)))
    case 'divider': return el('hr')
  }
}

function markdownBlock(block, options) {
  const { text, parsed, lines, lineIndex } = options
  const inline = nodes => inlines(nodes, options)
  const children = nodes => nodes.map(b => renderBlock(b, options))
  switch (block.type) {
    case 'heading':
      return block.sectionIndex != null ? sectionHeading(parsed.outline[block.sectionIndex], block, options)
        : el('h' + block.level, '', inline(block.inlines))
    case 'paragraph': return el('p', '', inline(block.inlines))
    case 'hr': return el('hr')
    case 'blockquote': return el('blockquote', '', children(block.blocks))
    case 'callout': {
      const glyph = { note: 'info', tip: 'tip', important: 'star', warning: 'warning', caution: 'lock' }[block.variant]
      return el('aside', 'callout ' + block.variant,
        el('strong', '', icon(glyph), text(block.title)), children(block.blocks))
    }
    case 'list': {
      const list = el(block.ordered ? 'ol' : 'ul')
      if (block.ordered) list.start = block.start
      for (const item of block.items) {
        const li = el('li')
        if (item.checked != null) {
          const check = attrs(el('input'), { type: 'checkbox', disabled: '', 'aria-label': '任务' })
          check.checked = item.checked
          li.className = 'task'
          li.append(check)
        }
        li.append(...inline(item.inlines), ...children(item.children))
        list.append(li)
      }
      return list
    }
    case 'table': {
      const start = lineIndex.get(block.sourceStart)
      const row = (tag, cells, n) => at(el('tr', '', cells.map((cell, i) =>
        el(tag, 'align-' + (block.alignments[i] || 'left'), inline(cell)))), lines[start + n] || {})
      return el('div', 'table-scroll', el('table', '',
        el('thead', '', row('th', block.headers, 0)),
        el('tbody', '', block.rows.map((cells, i) => row('td', cells, i + 2)))))
    }
  }
}

function renderBlock(block, options) {
  let node
  if (block.type === 'code-document') node = codeDocument(block, options.text)
  else if (block.type === 'command' || block.type === 'code')
    node = codeBlock(block, options.text, options.source)
  else node = options.parsed.kind === 'markdown' ? markdownBlock(block, options) : textBlock(block, options)
  return at(node, block)
}

export function renderDocument(doc, parsed, { query = '', actions, api, stars = [], prefix = '' } = {}) {
  const lines = parsed.kind === 'markdown' ? sourceLines(doc.text) : []
  const lineIndex = new Map(lines.map((line, index) => [line.start, index]))
  const text = value => highlightText(value, query)
  const options = { actions, api, doc, stars, prefix, text, source: doc.text, lines, lineIndex, parsed }
  const article = el('article', 'prose ' + parsed.kind)
  if (parsed.frontmatter) article.append(el('div', 'metadata', parsed.frontmatter.map(entry =>
    el('span', '', el('b', '', text(entry.key)), text(entry.value)))))
  if (parsed.kind === 'structured-txt') {
    const sections = parsed.outline.map(section => el('section', 'chapter', sectionHeading(section, null, options)))
    for (const block of parsed.blocks) (sections[block.sectionIndex] || article).append(renderBlock(block, options))
    article.append(...sections)
  } else {
    for (const block of parsed.blocks) article.append(renderBlock(block, options))
  }
  if (!doc.text.trim()) article.append(el('p', 'empty', '这篇文档还是空的。'))
  if (parsed.kind === 'structured-txt') {
    let active
    article.addEventListener('pointerdown', event => {
      if (event.pointerType === 'mouse') return
      active?.classList.remove('touched')
      active = event.target.closest('.kv-row, .plain-line')
      active?.classList.add('touched')
    })
  }
  return article
}

export function focusLine(article, source, number, query) {
  const line = sourceLines(source)[number - 1]
  if (!line) return
  let target
  for (const node of article.querySelectorAll('[data-start]')) {
    if (+node.dataset.start < line.end && +node.dataset.end > line.start) target = node
  }
  const marks = Array.from(target?.querySelectorAll('mark') || [])
  const before = target ? source.slice(+target.dataset.start, line.start) : ''
  const nth = before && query ? Math.floor(highlightText(before, query).length / 2) : 0
  const match = marks[nth]
  if (!target || (!match && query && !target.textContent.includes(line.raw.trim()))) {
    // Definitions and markup-only lines can be invisible in reading mode.
    const snippet = el('pre', 'source-hit', 'L' + number + '  ', highlightText(line.raw, query))
    if (target) target.before(snippet)
    else article.prepend(snippet)
    target = snippet
  }
  const hit = match?.closest('li') || target
  hit.classList.add('line-hit')
  match?.classList.add('current')
  const destination = match || hit
  destination.scrollIntoView({ block: 'center' })
  return match
}

export function reader(ctx, doc, parsed, stars) {
  const { stats, capabilities } = parsed
  const root = el('div', 'reader')
  const words = stats.words.toLocaleString('zh-CN') + ' 字'
  const path = [doc.rootName, ...doc.relPath.split('/').slice(0, -1)].join(' / ')
  const hero = el('header', 'hero', el('div', 'hero-title',
    el('div', 'path', badge(doc), path),
    el('h1', '', doc.name),
    el('div', 'summary',
      el('span', '', icon('outline', 14), stats.sections + ' 个章节'),
      el('span', '', icon('file', 14), words),
      el('span', '', icon('time', 14), stats.readingMinutes + ' 分钟阅读'))), landscape())
  const search = input('在本文中查找', 'search')
  const counter = el('small')
  const prev = button('up', '上一处', () => step(-1))
  const next = button('down', '下一处', () => step(1))
  const find = el('div', 'find', icon('search'), search, counter, prev, next)
  const tools = el('div', 'reading-tools', find)
  const actions = {
    star: section => ctx.actions.toggleStarSection(section.key),
    edit: !doc.readOnly && ctx.quick,
    remove: !doc.readOnly && ctx.remove,
  }
  if (capabilities.supportsSections && !doc.readOnly)
    tools.append(button('plus', '新建章节', () => ctx.quick('new'), 'primary', '新建章节'))
  const content = el('div', 'content')
  root.append(hero, tools, content)
  let hits, index, timer
  function step(delta) {
    if (!hits.length) return
    hits[index]?.classList.remove('current')
    index = (index + delta + hits.length) % hits.length
    hits[index].classList.add('current')
    hits[index].scrollIntoView({ block: 'center' })
    counter.textContent = (index + 1) + '/' + hits.length
  }
  function render(line) {
    const query = search.value.trim()
    const article = renderDocument(doc, parsed, { api: ctx.api, actions, stars, query })
    clear(content, article)
    hits = article.querySelectorAll('mark')
    index = -1
    prev.hidden = next.hidden = !hits.length
    counter.textContent = query ? hits.length + ' 处' : ''
    if (line) {
      const match = focusLine(article, doc.text, line, query)
      index = Array.from(hits).indexOf(match)
      if (index >= 0) counter.textContent = (index + 1) + '/' + hits.length
    }
    else if (hits.length) step(1)
    else if (query) counter.textContent = '无匹配'
    ctx.spy()
  }
  search.addEventListener('input', () => {
    clearTimeout(timer)
    timer = setTimeout(() => render(), 120)
  })
  search.addEventListener('keydown', event => {
    if (event.key === 'Enter') step(event.shiftKey ? -1 : 1)
    if (event.key === 'Escape') {
      event.preventDefault()
      search.value = ''
      render()
    }
  })
  render()
  return { root, find: (query, line) => { clearTimeout(timer); search.value = query; render(line) }, search }
}
