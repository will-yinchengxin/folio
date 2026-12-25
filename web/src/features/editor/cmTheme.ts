import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { EditorView } from '@codemirror/view'
import { tags } from '@lezer/highlight'

function makeTheme(dark: boolean) {
  const focusedSelection = {
    backgroundColor_fallback: dark ? 'rgba(145, 175, 216, 0.34)' : 'rgba(82, 110, 155, 0.28)',
    backgroundColor: 'color-mix(in srgb, var(--accent) 32%, transparent)',
  }
  return [EditorView.theme({
    '&': { height: '100%', color: 'var(--ink)', backgroundColor: 'var(--canvas)', fontSize: 'calc(var(--read-size) - 2px)' },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': { fontFamily: 'var(--font-code)', lineHeight: '1.7', overflow: 'auto' },
    '.cm-content': { padding: '16px 12px 60px', caretColor: 'var(--accent)' },
    '.cm-placeholder': { color: 'var(--secondary)' },
    '.cm-cursor': { borderLeftColor: 'var(--accent)' },
    '.cm-gutters, .cm-panels, .cm-tooltip': { backgroundColor: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--secondary)' },
    '.cm-activeLineGutter': { backgroundColor: 'var(--selected)' },
    // CodeMirror paints its selection layer behind the text and line backgrounds.
    '.cm-activeLine': {
      backgroundColor_fallback: dark ? 'rgba(255, 255, 255, 0.045)' : 'rgba(0, 0, 0, 0.035)',
      backgroundColor: 'color-mix(in srgb, var(--accent) 7%, transparent)',
    },
    '.cm-selectionBackground': {
      backgroundColor_fallback: dark ? 'rgba(145, 175, 216, 0.18)' : 'rgba(82, 110, 155, 0.18)',
      backgroundColor: 'color-mix(in srgb, var(--accent) 18%, transparent)',
    },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': focusedSelection,
    '.cm-content::selection, .cm-content ::selection': focusedSelection,
    '.cm-panel input, .cm-button': { background: 'var(--canvas)', color: 'var(--ink)', border: '1px solid var(--border-strong)' },
    '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--accent)', color: 'var(--ink-on-button)' },
  }, { dark }), syntaxHighlighting(HighlightStyle.define([
    { tag: tags.heading1, class: 'cm-heading-one' },
    { tag: tags.heading2, class: 'cm-heading-two' },
    { tag: [tags.heading, tags.strong], fontWeight: '600' },
    { tag: tags.emphasis, fontStyle: 'italic' },
    { tag: [tags.keyword, tags.link, tags.url, tags.heading, tags.tagName], color: 'var(--accent)' },
    { tag: [tags.comment, tags.meta, tags.processingInstruction], color: 'var(--secondary)', fontStyle: 'italic' },
    { tag: [tags.number, tags.bool, tags.propertyName, tags.typeName], color: dark ? '#b4a9c5' : '#746f87' },
    { tag: [tags.string, tags.monospace, tags.quote, tags.attributeValue], color: dark ? '#9db9a4' : '#647c6a' },
    { tag: tags.invalid, color: 'var(--danger)' },
  ]))]
}

const lightInk = makeTheme(false)
const darkInk = makeTheme(true)
export const cmTheme = (dark: boolean) => dark ? darkInk : lightInk
