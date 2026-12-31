import { divider, txtBlocks } from '../outline/outlineParser'
import { escapeHtml } from './markdownPipeline'

const IMAGE_TOKEN = /!\[((?:\\.|[^\]\n])*)\]\((?:<([^>\n]+)>|([^\s)\n]+))\)/g
const STANDALONE_IMAGE = /^!\[((?:\\.|[^\]\n])*)\]\((?:<([^>\n]+)>|([^\s)\n]+))\)$/

function unescapeAlt(raw: string) {
  return raw.replace(/\\([\\[\]])/g, '$1')
}

function renderImageTag(altRaw: string, src: string, className = '') {
  const alt = unescapeAlt(altRaw)
  const cls = className ? ` class="${className}"` : ''
  // Preserve control characters for path validation across HTML attribute parsing.
  const destination = src.replace(/[\x00-\x1f]/g, char => encodeURIComponent(char))
  return `<img${cls} src="${escapeHtml(destination)}" alt="${escapeHtml(alt)}">`
}

function valueHtml(value: string) {
  if (/^https?:\/\/\S+$/i.test(value)) {
    const safe = escapeHtml(value)
    return '<a href="' + safe + '">' + safe + '</a>'
  }
  if (!value.includes('![')) return escapeHtml(value)
  let out = ''
  let last = 0
  for (const match of value.matchAll(IMAGE_TOKEN)) {
    out += escapeHtml(value.slice(last, match.index))
    out += renderImageTag(match[1], match[2] ?? match[3], 'txt-inline-image')
    last = (match.index ?? 0) + match[0].length
  }
  out += escapeHtml(value.slice(last))
  return out
}

function splitComment(raw: string) {
  let quote = ''
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]
    if (c === '\\' && quote !== "'") i++
    else if (quote) { if (c === quote) quote = '' }
    else if (c === '"' || c === "'") quote = c
    else if (c === '#' && i && /\s/.test(raw[i - 1])) return [raw.slice(0, i).trimEnd(), raw.slice(i)]
  }
  return [raw, '']
}

export function txtHtml(text: string, interactive = false) {
  return txtBlocks(text.replace(/^\uFEFF/, '').split(/\r\n?|\n/)).map(block => {
    const { raw, line, title } = block
    const attr = ' data-source-line="' + line + '"' + (interactive && raw.trim() && !title && !divider.test(raw.trim())
      ? ' data-entry-end="' + (line + raw.split('\n').length - 1) + '"' : '')
    if (title) return '<h2' + attr + '>' + escapeHtml(title) + '</h2>'
    if (block.fence) return '<pre' + attr + '><code>' + escapeHtml(raw) + '</code></pre>'
    if (divider.test(raw.trim())) return '<hr' + attr + '>'
    const trimmed = raw.trim()
    const solo = STANDALONE_IMAGE.exec(trimmed)
    if (solo) {
      const alt = unescapeAlt(solo[1])
      const src = solo[2] ?? solo[3]
      const caption = alt && alt !== '截图' ? `<figcaption>${escapeHtml(alt)}</figcaption>` : ''
      return `<figure class="txt-image"${attr}>${renderImageTag(solo[1], src)}${caption}</figure>`
    }
    const [value, comment] = splitComment(trimmed)
    const note = comment ? ' <small>' + escapeHtml(comment) + '</small>' : ''
    if (block.command) return '<pre' + attr + '><code>' + escapeHtml(value.replace(/^\$\s+/, '')) + '</code>' + note + '</pre>'
    const pair = !/^https?:/i.test(value) && (/^([\p{L}_][\p{L}\p{N} _.\-()/（）]{0,47})\s*[:：]\s*(.*)$/u.exec(value)
      || /^(主账号|用户名|登录密码|SecretId|SecretKey|快捷登录|地址|账号|密码|端口|区域)\s+(.+)$/i.exec(value))
    if (pair) return '<div class="txt-field"' + attr + '><b>' + escapeHtml(pair[1]) + '</b><span>' + valueHtml(pair[2]) + note + '</span></div>'
    return '<div class="txt-line"' + attr + '>' + (value ? valueHtml(value) + note : '<br>') + '</div>'
  }).join('')
}

export function entryValue(node: HTMLElement) {
  const content = node.querySelector('code, :scope > span') ?? node
  const copy = content.cloneNode(true) as HTMLElement
  copy.querySelector('small')?.remove()
  return (copy.textContent ?? '').trimEnd()
}
