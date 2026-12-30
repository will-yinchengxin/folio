import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { EditorView } from '@codemirror/view'
import { tags } from '@lezer/highlight'

const syntax = syntaxHighlighting(HighlightStyle.define([
  { tag: tags.heading1, class: 'cm-heading-one' },
  { tag: tags.heading2, class: 'cm-heading-two' },
  { tag: [tags.heading, tags.strong], fontWeight: '600' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: [tags.link, tags.url, tags.heading], color: 'var(--accent)' },
  { tag: [tags.keyword, tags.tagName], color: 'var(--syntax-keyword)' },
  { tag: [tags.string, tags.monospace, tags.regexp, tags.attributeValue], color: 'var(--syntax-string)' },
  { tag: [tags.number, tags.bool, tags.null], color: 'var(--syntax-number)' },
  { tag: [tags.comment, tags.quote], color: 'var(--syntax-comment)', fontStyle: 'italic' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: 'var(--syntax-function)' },
  { tag: [tags.typeName, tags.className, tags.standard(tags.variableName)], color: 'var(--syntax-type)' },
  { tag: [tags.operator, tags.punctuation], color: 'var(--syntax-operator)' },
  { tag: [tags.meta, tags.propertyName, tags.attributeName, tags.processingInstruction], color: 'var(--syntax-meta)' },
  { tag: tags.invalid, color: 'var(--danger)' },
]))

function makeTheme(dark: boolean) {
  const focusedSelection = { backgroundColor: 'var(--editor-selection-focus)' }
  return [EditorView.theme({
    '&': { height: '100%', color: 'var(--ink)', backgroundColor: 'transparent', fontSize: 'calc(var(--read-size) - 2px)' },
    '&.cm-focused': { outline: 'none' },
    '&:has(.cm-content:focus-visible)': { outline: 'var(--focus-ring)', outlineOffset: '-2px' },
    '.cm-scroller': { fontFamily: 'var(--font-code)', lineHeight: 'var(--read-leading)', overflow: 'auto', backgroundColor: 'transparent' },
    '.cm-content': { padding: '16px 12px 60px', caretColor: 'var(--accent)' },
    '.cm-placeholder': { color: 'var(--secondary)' },
    '.cm-cursor': { borderLeftColor: 'var(--accent)' },
    '.cm-gutters': { backgroundColor: 'var(--editor-gutter)', borderColor: 'var(--border)', color: 'var(--secondary)' },
    '.cm-panels, .cm-tooltip': { backgroundColor: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--secondary)' },
    '.cm-activeLineGutter': { backgroundColor: 'var(--selected)', color: 'var(--text-selected)' },
    '.cm-activeLine': { backgroundColor: 'var(--editor-line)' },
    '.cm-selectionBackground': { backgroundColor: 'var(--editor-selection)' },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': focusedSelection,
    '.cm-content::selection, .cm-content ::selection': focusedSelection,
    '.cm-panel input, .cm-button': { background: 'var(--bg-input)', color: 'var(--ink)', border: '1px solid var(--border-input)' },
    '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--accent)', color: 'var(--ink-on-button)' },
  }, { dark }), syntax]
}

const lightInk = makeTheme(false)
const darkInk = makeTheme(true)
export const cmTheme = (dark: boolean) => dark ? darkInk : lightInk
