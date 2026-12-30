import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { openSearchPanel, search } from '@codemirror/search'
import { EditorView } from '@codemirror/view'
import { expect, it, onTestFinished } from 'vitest'
import { cmTheme } from '../features/editor/cmTheme'
import { createWorkbenchStore } from '../store/workbenchStore'
import { getThemeMeta, isDarkTheme, THEME_BOOT_BACKGROUNDS, THEME_CATALOG } from '../theme/catalog'
import { fakeBackend } from './fixtures'
import { themeContrast, themeVariables } from './themeStyles'

const styles = readFileSync('src/styles/themes.css', 'utf8')
const prose = readFileSync('src/styles/prose.css', 'utf8')
const tokens = readFileSync('src/styles/tokens.css', 'utf8')
const components = readFileSync('src/styles/components.css', 'utf8')
const boot = readFileSync('src/theme-init.js', 'utf8')
const ids = ['native', 'paper', 'pro', 'graphite'] as const

function bootTheme(preference: string | null, systemDark: boolean) {
  const documentElement = { dataset: { theme: '' }, style: { backgroundColor: '' } }
  runInNewContext(boot, {
    localStorage: { getItem: (key: string) => key === 'folio.theme' ? preference : null },
    document: { documentElement }, window: { matchMedia: () => ({ matches: systemDark }) },
  })
  return documentElement
}

it('provides one catalog entry with complete preview metadata per resolved theme', () => {
  expect(THEME_CATALOG.map(theme => theme.id)).toEqual(ids)
  expect(Object.keys(THEME_BOOT_BACKGROUNDS)).toEqual(ids)
  for (const theme of THEME_CATALOG) {
    const { id, label, subtitle, preview } = theme
    const color = /^#[\dA-F]{6}$/
    const tokens = themeVariables(id)
    expect(getThemeMeta(id)).toBe(theme)
    expect(isDarkTheme(id)).toBe(id === 'graphite')
    expect(label.trim()).not.toBe('')
    expect(subtitle.trim()).not.toBe('')
    expect(preview).toEqual({
      shell: expect.stringMatching(color), canvas: expect.stringMatching(color), ink: expect.stringMatching(color),
      accent: expect.stringMatching(color), secondaryAccent: expect.stringMatching(color),
      radius: expect.any(Number), font: id === 'paper' ? 'serif' : 'sans', weight: expect.any(Number),
    })
    expect(preview).toMatchObject({
      shell: tokens['--bg-rail'], accent: tokens['--accent'], secondaryAccent: tokens['--accent-secondary'],
      radius: parseInt(tokens['--radius-stage'], 10), weight: Number(tokens['--heading-weight']),
    })
  }
})

it.each(ids)('matches the %s boot script, CSS canvas and catalog exactly', id => {
  const expected = THEME_BOOT_BACKGROUNDS[id]
  expect(getThemeMeta(id)).toMatchObject({ bootBg: expected, preview: { canvas: expected } })
  expect(themeVariables(id)['--bg-app']).toBe(expected)
  for (const systemDark of [false, true]) {
    expect(bootTheme(id, systemDark)).toEqual({
      dataset: { theme: id }, style: { backgroundColor: `var(--bg-app, ${expected})` },
    })
  }
})

it.each([['dark', 'graphite'], ['light', 'native'], ['toString', 'native'], ['unknown', 'native']] as const)(
  'normalizes the legacy or invalid value %s to %s at boot and on workspace load', async (stored, expected) => {
    expect(bootTheme(stored, true).dataset.theme).toBe(expected)
    const store = createWorkbenchStore(fakeBackend({ theme: stored }).client)
    try {
      await store.getState().bootstrap()
      expect(store.getState().prefs.theme).toBe(expected)
    } finally { store.dispose() }
  },
)

it.each(['auto', null])('uses the system palette for a boot preference of %s', preference => {
  expect(bootTheme(preference, true).dataset.theme).toBe('graphite')
  expect(bootTheme(preference, false).dataset.theme).toBe('native')
})

function mountStyles(css: string) {
  const style = document.createElement('style')
  style.textContent = css
  document.head.append(style)
  const workbench = document.createElement('div')
  workbench.className = 'workbench'
  document.body.append(workbench)
  onTestFinished(() => {
    workbench.remove()
    style.remove()
  })
  return { workbench, rules: Array.from(style.sheet!.cssRules) }
}

it.each(ids)('applies stable explicit font metrics over the %s baseline', id => {
  const { workbench } = mountStyles(tokens + styles + prose)
  const root = document.documentElement
  const original = root.dataset.theme
  root.dataset.theme = id
  onTestFinished(() => {
    if (original === undefined) delete root.dataset.theme
    else root.dataset.theme = original
  })

  // JSDOM reports declared custom properties without resolving inherited values.
  const value = (name: string) => getComputedStyle(workbench).getPropertyValue(name) || getComputedStyle(root).getPropertyValue(name)
  for (const [font, family, leading, tracking] of [
    ['sans', 'ui', '1.75', 'normal'],
    ['serif', 'serif', '1.85', '0.01em'],
    ['mono', 'code', '1.68', 'normal'],
  ]) {
    workbench.dataset.font = font
    expect(value('--font-reading')).toBe(`var(--font-${family})`)
    expect(value('--read-leading')).toBe(leading)
    expect(value('--read-tracking')).toBe(tracking)
  }
  workbench.dataset.font = 'auto'
  expect(value('--font-reading')).toBe('var(--font-reading-default)')
  expect(value('--read-leading')).toBe(themeVariables(id)['--read-leading'])
  expect(value('--read-tracking')).toBe(themeVariables(id)['--read-tracking'])
})

it('centers a shrinkable writing column at each preferred width without resizing source mode', () => {
  // Isolate the editor's dynamically inserted base stylesheet from other DOM tests.
  const frame = document.createElement('iframe')
  document.body.append(frame)
  const doc = frame.contentDocument!
  const win = frame.contentWindow!
  const workbench = doc.createElement('div')
  workbench.className = 'workbench editor-writing'
  doc.body.append(workbench)
  const style = doc.createElement('style')
  style.textContent = tokens + prose
  doc.head.append(style)
  const view = new EditorView({ parent: workbench, extensions: [cmTheme(false), EditorView.lineWrapping] })
  onTestFinished(() => {
    view.destroy()
    frame.remove()
  })
  expect(win.getComputedStyle(view.scrollDOM).display).toBe('flex')
  for (const [size, expected] of [['narrow', '590px'], ['comfortable', '780px'], ['wide', '920px']]) {
    workbench.dataset.contentWidth = size
    const width = win.getComputedStyle(workbench).getPropertyValue('--content-width') ||
      win.getComputedStyle(doc.documentElement).getPropertyValue('--content-width')
    const content = win.getComputedStyle(view.contentDOM)
    expect(content.flexGrow).toBe('0')
    expect(content.flexShrink).toBe('1')
    expect(content.width).toBe('100%')
    expect(content.minWidth).toBe('0px')
    expect(content.maxWidth).toBe('var(--content-width)')
    expect(width).toBe(expected)
    expect(content.marginInline).toBe('auto')
    expect(content.overflowWrap).toBe('anywhere')
  }
  workbench.classList.replace('editor-writing', 'editor-source')
  expect(win.getComputedStyle(view.contentDOM).flexGrow).toBe('2')
  expect(win.getComputedStyle(view.contentDOM).maxWidth).not.toBe('var(--content-width)')
})

it('inherits the theme font by default while workbench preferences control reader and writing mode', () => {
  expect(tokens).toContain('--font-reading: var(--font-reading-default);')
  expect(themeVariables('paper')['--font-reading-default']).toBe('var(--font-serif)')
  expect(styles).not.toMatch(/--font-reading\s*:/)
  expect(prose).toMatch(/\.document-body\s*\{[^}]*max-width: var\(--content-width\);[^}]*font: var\(--read-size\)\/var\(--read-leading\) var\(--font-reading\);/)
  expect(prose).toMatch(/\.editor-writing \.cm-editor \.cm-scroller\s*\{\s*font: var\(--read-size\)\/var\(--read-leading\) var\(--font-reading\);/)
  expect(prose).toMatch(/\.editor-writing \.cm-editor \.cm-scroller\s*\{[^}]*letter-spacing: var\(--read-tracking\);/)
  expect(prose).toMatch(/\.document-body\s*\{[^}]*letter-spacing: var\(--read-tracking\);/)
  expect(prose).not.toMatch(/\[data-theme="\w+"\][^{]*\{[^}]*font-family:/)
  for (const [attribute, value, variable, length] of [
    ['font-size', 'sm', 'read-size', '14px'], ['font-size', 'lg', 'read-size', '18px'],
    ['content-width', 'narrow', 'content-width', '590px'], ['content-width', 'wide', 'content-width', '920px'],
  ]) {
    expect(prose).toContain(`.workbench[data-${attribute}="${value}"] { --${variable}: ${length}; }`)
  }
})

it.each(ids)('keeps %s body, syntax text and shell controls legible', id => {
  const { ratio } = themeContrast(id)
  for (const key of ['--bg-app', '--bg-sidebar', '--bg-rail', '--bg-input']) {
    for (const tone of ['--text-primary', '--secondary', '--muted']) {
      expect(ratio(tone, key), `${tone} on ${key}`).toBeGreaterThanOrEqual(4.5)
    }
    for (const tone of ['--accent', '--border-interactive', '--border-input']) {
      expect(ratio(tone, key), `${tone} on ${key}`).toBeGreaterThanOrEqual(3)
    }
  }
  expect(ratio('--accent', '--bg-app')).toBeGreaterThanOrEqual(4.5)
  for (const kind of ['keyword', 'string', 'number', 'comment', 'function', 'type', 'operator', 'meta']) {
    for (const surface of ['--bg-code', '--bg-app']) {
      expect(ratio('--syntax-' + kind, surface), `${kind} on ${surface}`).toBeGreaterThanOrEqual(4.5)
    }
  }
})

it('uses the tested input border on text fields, search wrappers and CodeMirror search', () => {
  const { workbench, rules } = mountStyles(components)
  const selectors = [
    'input:not([type="checkbox"]), select, textarea', '.tree-filter-input', '.palette-input',
    '.search-filters label', '.sidebar-search',
  ]
  for (const selector of selectors) {
    const rule = rules.find(rule => rule instanceof CSSStyleRule && rule.selectorText === selector) as CSSStyleRule
    expect(rule.style.getPropertyValue('border'), selector).toBe('1px solid var(--border-input)')
  }
  const view = new EditorView({ parent: workbench, extensions: [search(), cmTheme(false)] })
  onTestFinished(() => view.destroy())
  openSearchPanel(view)
  const input = view.dom.querySelector('.cm-search .cm-textfield')!
  expect(input).toBeInTheDocument()
  const searchRules = Array.from(document.styleSheets).flatMap(sheet => Array.from(sheet.cssRules))
    .filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule &&
      rule.selectorText.includes('.cm-panel input') && input.matches(rule.selectorText))
  expect(searchRules.some(rule => rule.style.getPropertyValue('border') === '1px solid var(--border-input)')).toBe(true)
})

it('limits heading and quotation ornaments to screen media', () => {
  const { rules } = mountStyles(prose)
  for (const selector of ['.document-body h2:not(.footnote-heading)::after', '.document-body blockquote:not(.callout)::before']) {
    const matches = (rule: CSSRule) => rule instanceof CSSStyleRule && rule.selectorText === selector
    expect(rules.some(matches)).toBe(false)
    expect(rules.some(rule => rule instanceof CSSMediaRule && rule.conditionText === 'screen' &&
      Array.from(rule.cssRules).some(matches))).toBe(true)
  }
})

it('removes the floating frame for compact drawers and print while preserving keyboard focus', () => {
  const layout = readFileSync('src/styles/layout.css', 'utf8')
  expect(layout).toMatch(/@media \(max-width: 760px\)\s*\{\s*\.workbench\s*\{[^}]*--stage-inset:\s*0px;[^}]*--radius-stage:\s*0px;/)
  const compact = layout.split('@media (max-width: 760px)')[1].split('@media')[0]
  expect(compact).toContain('.work-area > :is(.stage, .stage-empty) { box-shadow: none; }')
  const print = layout.split('@media print')[1]
  expect(print).toMatch(/:root, :root\[data-theme\]\s*\{[^}]*--canvas:\s*#FFFFFF;[^}]*--ink:\s*#111318;/)
  expect(print).toContain('.work-area > .stage { box-shadow: none; }')
  expect(print).toMatch(/body :is\(\.rail,[^)]*\.tab-bar,[^)]*\.canvas-editor,[^)]*\)\s*\{\s*display: none;\s*\}/)
  expect(print).toMatch(/body \.print-only\s*\{\s*display: block;\s*\}/)
  expect(layout).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*transition: none !important;/)
  expect(layout).toMatch(/:focus-visible\s*\{\s*outline: var\(--focus-ring\);/)
})
