import { act, fireEvent, render } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { MarkdownReader } from '../features/reader/MarkdownReader'
import { createWorkbenchStore, WorkbenchContext } from '../store/workbenchStore'
import { renderDocument } from '../utils/document'
import { alpha, fakeBackend } from './fixtures'

it('enhances nested math in place without shifting code or its copy target on cold load', async () => {
  const text = [
    '> [!NOTE]', '>', '> $$', '> a+b', '> $$', '',
    '- $x$ and $y$', '',
    '```js', 'const xyz = 123', '```', '',
    '```js', 'const foo = abc', '```',
  ].join('\n')
  const store = createWorkbenchStore(fakeBackend().client)
  await store.getState().bootstrap()
  const content = renderDocument(text, 'markdown', { interactive: true })
  expect(content.enhanced).toBeDefined()
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  const writeText = vi.fn()
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  try {
    const { container } = render(<WorkbenchContext.Provider value={store}>
      <MarkdownReader content={content} text={text} docId={alpha} jump={null} onReader={() => {}} />
    </WorkbenchContext.Provider>)
    const copy = container.querySelector('pre.reader-code .copy-code')!
    expect(container.querySelector('.katex')).toBeNull()
    await act(async () => { await content.enhanced })
    expect(container.querySelector('blockquote.callout .katex-display .katex')).toBeInTheDocument()
    expect(container.querySelectorAll('li .katex')).toHaveLength(2)
    const blocks = container.querySelectorAll('pre.reader-code > code')
    expect(blocks).toHaveLength(2)
    expect(blocks[0]).toHaveTextContent(/^const xyz = 123$/)
    expect(blocks[1]).toHaveTextContent(/^const foo = abc$/)
    expect(blocks[0].querySelector('.hljs-keyword')).toHaveTextContent('const')
    expect(copy).toBe(blocks[0].parentElement!.querySelector('.copy-code'))
    fireEvent.click(copy)
    expect(writeText).toHaveBeenCalledWith('const xyz = 123')
  } finally {
    store.dispose()
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
    else Reflect.deleteProperty(navigator, 'clipboard')
  }
})
