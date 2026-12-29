import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { App } from '../App'
import { createWorkbenchStore, WorkbenchContext } from '../store/workbenchStore'
import { fakeBackend } from './fixtures'

vi.mock('../features/bundle/ImportBundleModal', () => {
  let failed = false
  return {
    get ImportBundleModal() {
      if (!failed) { failed = true; throw new Error('chunk unavailable') }
      return () => <p>Import loaded</p>
    },
  }
})
vi.mock('../features/bundle/ExportBundleModal', () => { throw new Error('chunk unavailable') })

it('isolates failed bundle chunks, allows retry and dismissal and preserves the mounted workbench', async () => {
  const store = createWorkbenchStore(fakeBackend().client)
  await store.getState().bootstrap()
  const { container } = render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
  const reader = container.querySelector('.canvas-reader')!
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    act(() => store.getState().setModal({ type: 'bundle-import' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('分享')
    expect(reader).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('Import loaded')).toBeVisible()
    act(() => store.getState().setModal({ type: 'bundle-export' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('分享')
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '关闭' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(container.querySelector('.canvas-reader')).toBe(reader)
    expect(reader).toHaveTextContent('Alpha')
  } finally {
    log.mockRestore()
    store.dispose()
  }
})
