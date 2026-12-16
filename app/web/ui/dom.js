import { icon } from './icons.js'

export function el(tag, className = '', ...children) {
  const node = document.createElement(tag)
  if (className) node.className = className
  node.append(...children.flat(Infinity).filter(child => child != null && child !== false && child !== ''))
  return node
}

export function attrs(node, attributes) {
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value)
  return node
}

export function clear(node, ...children) {
  node.replaceChildren(...children.filter(child => child != null && child !== false))
  return node
}

let toastTimer
export function toast(message) {
  const box = document.getElementById('toast')
  const parent = Array.from(document.querySelectorAll('dialog[open]')).at(-1) || document.body
  parent.append(box)
  box.textContent = message
  box.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { box.hidden = true }, 3200)
}

export const report = error => toast(error.message || String(error))

export function button(glyph, title, action, className = '', label = '') {
  const node = attrs(el('button', 'btn ' + className, glyph && icon(glyph), label && el('span', '', label)),
    { type: 'button', title, 'aria-label': title })
  if (action) node.addEventListener('click', async event => {
    try { await action(event, node) } catch (error) { report(error) }
  })
  return node
}

export function input(placeholder, type = 'text') {
  return attrs(el('input'), { type, placeholder, 'aria-label': placeholder, autocomplete: 'off' })
}

export function badge(doc) {
  return el('span', 'badge ' + doc.kind, doc.ext.slice(1).toUpperCase())
}

export function highlightText(text, query = '') {
  const words = query.trim().split(/\s+/).filter(Boolean)
  if (!words.length) return text
  const escaped = words.map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const chunks = text.split(new RegExp('(' + escaped.join('|') + ')', 'iu'))
  return chunks.map((chunk, i) => i % 2 ? el('mark', '', chunk) : chunk)
}

const resets = new WeakMap()
export async function copyToClipboard(text, node) {
  try { await navigator.clipboard.writeText(text) }
  catch {
    const field = el('textarea', 'clipboard')
    field.value = text
    const container = node?.closest('dialog') || document.body
    container.append(field)
    field.select()
    try { if (!document.execCommand('copy')) throw new Error('请选中内容手动复制') }
    finally { field.remove() }
  }
  if (!node) return toast('已复制')
  const previous = resets.get(node)
  clearTimeout(previous?.timer)
  const original = previous?.original || [...node.childNodes]
  node.classList.add('copied')
  clear(node, icon('check'), original.length > 1 && el('span', '', '已复制'))
  const timer = setTimeout(() => {
    clear(node, ...original)
    node.classList.remove('copied')
    resets.delete(node)
  }, 1300)
  resets.set(node, { original, timer })
}

export function copyButton(text, title = '复制', visible = false) {
  return button('copy', title, (_, node) => copyToClipboard(text, node), 'copy', visible ? title : '')
}

export function formatRelativeTime(ms) {
  const delta = (Date.now() - ms) / 1000
  if (delta < 60) return '刚刚'
  if (delta < 3600) return Math.floor(delta / 60) + ' 分钟前'
  if (delta < 86400) return Math.floor(delta / 3600) + ' 小时前'
  if (delta < 86400 * 7) return Math.floor(delta / 86400) + ' 天前'
  return new Date(ms).toLocaleDateString('zh-CN')
}

export function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B'
  return bytes < 1048576 ? (bytes / 1024).toFixed(1) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB'
}

export function segmented(items, value, change, name) {
  const group = attrs(el('div', 'segments'), { role: 'group', 'aria-label': name })
  for (const [id, label, glyph, hint] of items) {
    const b = button(glyph, hint || label, () => change(id), '', label)
    group.append(attrs(b, { 'aria-pressed': value === id }))
  }
  return group
}
