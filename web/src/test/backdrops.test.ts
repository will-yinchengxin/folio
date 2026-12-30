import { readFileSync } from 'node:fs'
import { EditorView } from '@codemirror/view'
import { expect, it, onTestFinished } from 'vitest'
import { cmTheme } from '../features/editor/cmTheme'
import { THEME_CATALOG } from '../theme/catalog'
import { buildExportHtml } from '../utils/export'
import { themeContrast, themeVariables } from './themeStyles'

const layout = readFileSync('src/styles/layout.css', 'utf8')
const components = readFileSync('src/styles/components.css', 'utf8')
const ids = THEME_CATALOG.map(theme => theme.id)

it.each(ids)('binds the %s stage and preview to offline artwork', id => {
  const source = readFileSync(`src/styles/backdrops/${id}.svg`, 'utf8')
  const svg = new DOMParser().parseFromString(source, 'image/svg+xml')
  expect(svg.documentElement.localName).toBe('svg')
  expect(svg.documentElement.getAttribute('viewBox')).toBe('0 0 1440 900')
  expect(svg.querySelector('path')).not.toBeNull()
  expect(svg.querySelector('script, foreignObject, image, style, parsererror')).toBeNull()
  expect(source).not.toMatch(/(?:href|\bon\w+)\s*=|url\((?!#)|<!DOCTYPE/i)
  for (const [, ref] of source.matchAll(/url\(#([\w-]+)\)/g)) expect(svg.getElementById(ref)).not.toBeNull()

  const vars = themeVariables(id)
  expect(vars['--shell-backdrop']).toContain('gradient(')
  expect(vars['--stage-backdrop-image']).toContain(`url(./backdrops/${id}.svg)`)
  expect(vars['--stage-backdrop-size']).toBe('cover')
  expect(vars['--stage-backdrop-position']).toBeTruthy()
  expect(vars['--stage-backdrop-repeat']).toBe('no-repeat')
  const preview = components.split(`.theme-preview[data-theme-preview="${id}"]`)[1].split('}')[0]
  expect(preview).toContain('--preview-backdrop:')
  expect(preview).toContain('gradient(')
  expect(components).toMatch(/\.theme-preview-canvas\s*\{[^}]*var\(--preview-backdrop\)/)
})

it.each(ids)('keeps %s text and input borders legible at the backdrop limits', id => {
  const vars = themeVariables(id)
  const { ratio } = themeContrast(id)
  const stage = Number(vars['--stage-backdrop-opacity'])
  const empty = Number(vars['--stage-empty-backdrop-opacity'])
  expect(stage).toBeGreaterThanOrEqual(.42)
  expect(stage).toBeLessThanOrEqual(.75)
  expect(empty / stage).toBeGreaterThanOrEqual(1.25)
  expect(empty / stage).toBeLessThanOrEqual(1.4)

  // The first layer caps each channel even where several strokes coincide.
  const limit = vars['--stage-backdrop-image'].split(')')[0]
  expect(limit).toContain('linear-gradient(')
  expect(vars['--stage-backdrop-blend'] ?? 'lighten').toMatch(id === 'graphite' ? /^darken/ : /^lighten/)
  for (const [gradient, surface] of [[limit, '--bg-app'], [vars['--shell-backdrop'], '--bg-rail']]) {
    const stops = gradient.match(/#[\da-f]{6}(?:[\da-f]{2})?/gi)!
    expect(stops.length).toBeGreaterThan(0)
    for (const stop of stops) {
      const [r, g, b, alpha] = stop.slice(1).match(/../g)!.map(hex => parseInt(hex, 16))
      const opacity = surface === '--bg-app' ? empty : alpha / 255
      for (const tone of ['--ink', '--secondary', '--muted', '--border-input']) {
        expect(ratio(tone, [r, g, b, opacity], surface), `${tone} on ${stop}`)
          .toBeGreaterThanOrEqual(tone === '--border-input' ? 3 : 4.5)
      }
    }
  }
})

it('isolates the non-interactive artwork below the stage contents', () => {
  expect(layout).toMatch(/\.workbench\s*\{[^}]*background-image: var\(--shell-backdrop\)/)
  const [frame, layer] = layout.split('.work-area > :is(.stage, .stage-empty)').slice(1, 3)
  expect(frame).toContain('isolation: isolate')
  expect(layer).toMatch(/^::before/)
  for (const declaration of ['pointer-events: none', 'user-select: none', 'z-index: 0', 'inset: 0',
    'background-image: var(--stage-backdrop-image)', 'background-blend-mode: var(--stage-backdrop-blend, lighten',
    'opacity: var(--stage-backdrop-opacity)']) expect(layer.split('}')[0]).toContain(declaration)
  expect(layout).toMatch(/\.stage-empty::before\s*\{[^}]*var\(--stage-empty-backdrop-opacity\)/)
  expect(layout).toMatch(/:is\(\.stage, \.stage-empty\) > \*\s*\{[^}]*z-index: 1/)
})

it.each([false, true])('keeps both panes transparent through CodeMirror (dark=%s)', dark => {
  const frame = document.createElement('iframe')
  document.body.append(frame)
  const doc = frame.contentDocument!
  const style = doc.createElement('style')
  // JSDOM cannot compute specificity for the compact layout's nested media rules.
  style.textContent = layout.split('@media')[0] + components + readFileSync('src/styles/prose.css', 'utf8')
  doc.head.append(style)
  doc.body.innerHTML = '<div class="stage-canvas view-split"><div class="reader-pane"><div class="canvas-reader"></div></div>' +
    '<div class="canvas-editor editor-writing"><div class="cm-host"></div></div></div>'
  const view = new EditorView({ parent: doc.querySelector('.cm-host')!, extensions: cmTheme(dark) })
  onTestFinished(() => { view.destroy(); frame.remove() })
  for (const node of [doc.querySelector('.canvas-reader')!, view.contentDOM]) {
    for (let el: Element | null = node; el && el !== doc.body; el = el.parentElement) {
      const css = frame.contentWindow!.getComputedStyle(el)
      expect(['transparent', 'rgba(0, 0, 0, 0)'], el.className).toContain(css.backgroundColor)
      expect(['', 'none'], el.className).toContain(css.backgroundImage)
    }
  }
})

it('clears artwork in print and keeps it out of standalone HTML', () => {
  const print = layout.split('@media print')[1]
  expect(print).toMatch(/\.workbench, \.stage, \.stage-empty[^{]*\{[^}]*background-image: none !important/)
  const before = print.split(':is(.stage, .stage-empty)::before')[1].split('}')[0]
  for (const name of ['background-image', 'display', 'content']) expect(before).toContain(name + ': none !important')
  expect(buildExportHtml('Sample', '# Sample', 'markdown')).not.toMatch(/backdrops?\/|--(?:stage|shell)-backdrop|background-image:/)
})
