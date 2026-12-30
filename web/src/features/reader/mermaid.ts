import DOMPurify from 'dompurify'
import type { FontStyle } from '../../store/uiPreferences'
import { getThemeMeta, type ResolvedThemeId } from '../../theme/catalog'

let sequence = 0
let queue = Promise.resolve()
const cacheLimit = 64
const cache = new Map<string, string>()
const pending = new Map<string, Promise<string>>()
const printTheme = {
  darkMode: false, fontFamily: 'Inter, PingFang SC, sans-serif',
  background: '#FFFFFF', primaryColor: '#E7EBEF', primaryBorderColor: '#526E9B',
  primaryTextColor: '#282B31', secondaryTextColor: '#282B31', tertiaryTextColor: '#282B31',
  textColor: '#282B31', lineColor: '#5F6672', clusterBorder: '#A1ABBA',
  secondaryColor: '#F5F6F7', tertiaryColor: '#FFFFFF',
}
const readingFonts = {
  auto: '--font-reading-default', sans: '--font-ui', serif: '--font-serif', mono: '--font-code',
} as const

export function readMermaidTheme(theme: ResolvedThemeId, font: FontStyle = 'auto') {
  const { preview, isDark } = getThemeMeta(theme)
  const css = getComputedStyle(document.documentElement)
  const read = (token: string, fallback: string) => css.getPropertyValue(token).trim() || fallback
  const ink = read('--ink', preview.ink)
  const background = read('--canvas', preview.canvas)
  const fontHint = font === 'auto' ? preview.font : font
  return {
    darkMode: isDark,
    fontFamily: read(readingFonts[font], fontHint === 'serif' ? 'serif' :
      fontHint === 'mono' ? 'monospace' : printTheme.fontFamily),
    background,
    primaryColor: read('--selected', preview.shell),
    primaryBorderColor: read('--accent', preview.accent),
    primaryTextColor: ink,
    secondaryTextColor: ink,
    tertiaryTextColor: ink,
    textColor: ink,
    lineColor: read('--secondary', ink),
    clusterBorder: read('--border', preview.accent),
    secondaryColor: read('--panel', preview.shell),
    tertiaryColor: background,
  }
}

// Include the captured CSS values so cached SVGs stay in sync with font overrides.
type Appearance = ReturnType<typeof readMermaidTheme> | 'print'
const keyFor = (code: string, appearance: Appearance) => JSON.stringify([code, appearance])

function cachedSvg(key: string) {
  const svg = cache.get(key)
  if (svg !== undefined) {
    cache.delete(key)
    cache.set(key, svg)
  }
  return svg
}

// Cached diagrams may appear more than once on the same page. Keep local SVG references unique.
export function mermaidInstance(svg: string) {
  const namespace = 'folioSvg' + ++sequence + '-'
  const template = document.createElement('template')
  template.innerHTML = svg
  const root = template.content.querySelector('svg')
  if (!root) return ''
  const ids = new Map<string, string>()
  for (const node of [root, ...root.querySelectorAll('[id]')]) {
    if (node.id) ids.set(node.id, namespace + node.id)
  }
  const urls = (value: string) => value.replace(/(url\(\s*['"]?#)([\w.:-]+)(?=['"]?\s*\))/gi,
    (_, prefix: string, id: string) => prefix + (ids.get(id) ?? id))
  for (const node of [root, ...root.querySelectorAll('*')]) {
    if (node.id) node.id = ids.get(node.id)!
    for (const attr of node.attributes) {
      const { name, value } = attr
      if (name === 'href' || name === 'xlink:href') {
        if (value.startsWith('#') && ids.has(value.slice(1))) attr.value = '#' + ids.get(value.slice(1))
      } else if (name === 'aria-labelledby' || name === 'aria-describedby') {
        attr.value = value.replace(/\S+/g, id => ids.get(id) ?? id)
      } else if (/url\(/i.test(value)) attr.value = urls(value)
    }
    if (node.localName === 'style') {
      // Rewrite selectors separately from declarations (which may contain hex colors).
      node.textContent = urls(node.textContent ?? '').replace(/(?:^|})[^{}]*\{/g, selector =>
        selector.replace(/#([\w-]+)/g, (_, id: string) => '#' + (ids.get(id) ?? id)))
    }
  }
  return root.outerHTML
}

export function getMermaidSvg(code: string, appearance: Appearance) {
  return cachedSvg(keyFor(code, appearance))
}

function safeCss(css: string) {
  const value = css.replace(/\/\*[\s\S]*?\*\//g, '')
  return !/[<\\]|@(?:import|font-face|namespace)\b|(?:https?:|\/\/|image-set\s*\()/i.test(value) &&
    !/url\s*\(/i.test(value.replace(/url\(\s*['"]?#[\w.:-]+['"]?\s*\)/gi, ''))
}

function cleanSvg(markup: string) {
  const fragment = DOMPurify.sanitize(markup, {
    RETURN_DOM_FRAGMENT: true,
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: ['foreignobject', 'a', 'image', 'feimage', 'animate', 'animatemotion', 'animatetransform', 'set'],
    FORBID_ATTR: ['src', 'srcset', 'xml:base'],
  })
  const svg = fragment?.querySelector('svg')
  if (!svg) throw new Error('Mermaid did not return SVG')
  for (const style of svg.querySelectorAll('style')) {
    if (!safeCss(style.textContent ?? '')) style.remove()
  }
  for (const element of [svg, ...svg.querySelectorAll('*')]) {
    for (const { name, value } of Array.from(element.attributes)) {
      if (name === 'href' || name === 'xlink:href') {
        if (!/^#[\w.:-]+$/.test(value)) element.removeAttribute(name)
      } else if ((name === 'style' || /url\s*\(/i.test(value)) && !safeCss(value)) {
        element.removeAttribute(name)
      }
    }
  }
  return svg.outerHTML
}

export function renderMermaidSvg(code: string, appearance: Appearance, signal?: AbortSignal) {
  if (signal?.aborted) return Promise.reject(signal.reason)
  const key = keyFor(code, appearance)
  const cached = cachedSvg(key)
  if (cached !== undefined) return Promise.resolve(cached)
  const existing = pending.get(key)
  if (existing) return existing
  // Mermaid configuration is global, so render one diagram at a time.
  const svg = queue.then(async () => {
    const { default: mermaid } = await import('mermaid')
    const themeVariables = appearance === 'print' ? printTheme : appearance
    mermaid.initialize({ securityLevel: 'strict', startOnLoad: false, suppressErrorRendering: true,
      theme: 'base', htmlLabels: false, flowchart: { htmlLabels: false },
      fontFamily: themeVariables.fontFamily, themeVariables })
    await mermaid.parse(code)
    const result = await mermaid.render('folioDiagram' + ++sequence, code)
    const clean = cleanSvg(result.svg)
    cache.set(key, clean)
    if (cache.size > cacheLimit) cache.delete(cache.keys().next().value!)
    return clean
  }).finally(() => pending.delete(key))
  pending.set(key, svg)
  queue = svg.then(() => {}, () => {})
  return svg
}

export async function renderMermaidCharts(html: string, signal?: AbortSignal) {
  const container = document.createElement('div')
  container.innerHTML = html
  await Promise.all(Array.from(container.querySelectorAll<HTMLPreElement>('.mermaid-block'), async pre => {
    try {
      const svg = await renderMermaidSvg(pre.textContent ?? '', 'print', signal)
      const figure = document.createElement('figure')
      figure.className = 'mermaid-diagram'
      if (signal?.aborted) return
      figure.innerHTML = mermaidInstance(svg)
      pre.replaceWith(figure)
    } catch { /* Keep the original source when Mermaid cannot render it. */ }
  }))
  return container.innerHTML
}
