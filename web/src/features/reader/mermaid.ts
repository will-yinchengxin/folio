import DOMPurify from 'dompurify'

let sequence = 0
let queue = Promise.resolve()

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

export function renderMermaidSvg(code: string, appearance: { dark: boolean } | 'print', signal?: AbortSignal) {
  // Mermaid configuration is global, so render one diagram at a time.
  const svg = queue.then(async () => {
    signal?.throwIfAborted()
    const { default: mermaid } = await import('mermaid')
    signal?.throwIfAborted()
    const dark = appearance !== 'print' && appearance.dark
    const styles = appearance === 'print' ? undefined : getComputedStyle(document.documentElement)
    const color = (token: string, fallback: string) => styles?.getPropertyValue(token).trim() || fallback
    mermaid.initialize({ securityLevel: 'strict', startOnLoad: false, suppressErrorRendering: true,
      theme: 'base', htmlLabels: false, flowchart: { htmlLabels: false },
      themeVariables: { darkMode: dark, fontFamily: 'Inter, PingFang SC, sans-serif',
        primaryColor: color('--bg-selected', dark ? '#2E323A' : '#E7EBEF'), primaryTextColor: color('--text-primary', dark ? '#E0E3E8' : '#282B31'),
        primaryBorderColor: color('--accent', dark ? '#91AFD8' : '#526E9B'),
        lineColor: color('--text-secondary', dark ? '#A4AAB5' : '#5F6672'),
        secondaryColor: color('--bg-sidebar', dark ? '#25272B' : '#F5F6F7'),
        tertiaryColor: color('--bg-app', dark ? '#1D1F22' : '#FFFFFF') } })
    await mermaid.parse(code)
    signal?.throwIfAborted()
    const result = await mermaid.render('folioDiagram' + ++sequence, code)
    return cleanSvg(result.svg)
  })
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
      figure.innerHTML = svg
      pre.replaceWith(figure)
    } catch { /* Keep the original source when Mermaid cannot render it. */ }
  }))
  return container.innerHTML
}
