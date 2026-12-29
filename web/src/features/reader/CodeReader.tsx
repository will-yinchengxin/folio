import { escapeHtml } from './markdownPipeline'

let hljs: typeof import('highlight.js/lib/common').default | undefined
let loading: Promise<void> | undefined

export function loadCodeHighlight(ext?: string) {
  if (hljs || !ext) return
  return loading ??= import('highlight.js/lib/common').then(module => { hljs = module.default })
    .finally(() => { loading = undefined })
}

export function codeHtml(text: string, ext = '') {
  const language = ext.replace(/^\./, '').toLowerCase().replace(/^(conf|cfg|toml)$/, 'ini').replace(/^(sh|zsh)$/, 'bash')
  const html = hljs?.getLanguage(language) ? hljs.highlight(text, { language }).value : escapeHtml(text)
  // Close and reopen highlighter spans across lines to preserve multiline tokens.
  const spans: string[] = []
  const rows = html.split(/\r\n?|\n/).map((line, i) => {
    const prefix = spans.join('')
    for (const [tag] of line.matchAll(/<\/?span\b[^>]*>/g)) {
      if (tag.startsWith('</')) spans.pop()
      else spans.push(tag)
    }
    return '<span class="code-row" data-source-line="' + (i + 1) + '">' + prefix + line + '</span>'.repeat(spans.length + 1)
  })
  return '<pre class="code-document"><code>' + rows.join('\n') + '</code></pre>'
}
