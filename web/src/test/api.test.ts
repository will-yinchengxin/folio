import { describe, expect, it, vi } from 'vitest'
import { ApiError, createClient } from '../api/client'
import { parseWorkspaceEvent, subscribeWorkspace } from '../api/events'
import { browserRuntime, resolveRuntime } from '../api/runtime'

const runtime = browserRuntime('', 'secret & + 汉字')

describe('Rust transport', () => {
  it('sends JSON POST with the token only in its auth header', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ tags: [] }))
    const api = createClient(runtime, fetcher)
    await expect(api.post('tags', { rootId: 'root_12345678' })).resolves.toEqual({ tags: [] })
    expect(fetcher).toHaveBeenCalledWith('/api/v1/tags', expect.objectContaining({
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workspace-Token': runtime.token },
      body: '{"rootId":"root_12345678"}',
    }))
  })

  it('preserves read-only errors, distinguishes token failure, and retains conflict details', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: '目录只读', code: 'FORBIDDEN', details: {} }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ error: '访问令牌无效', code: 'FORBIDDEN', details: {} }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ error: '文件已变化，请刷新。', code: 'CONFLICT', details: { currentVersion: 'v2' } }, { status: 409 }))
    const api = createClient(runtime, fetcher)
    await expect(api.post('doc/save', { docId: 'default:a.md', version: 'v1', text: 'a' }))
      .rejects.toMatchObject({ status: 403, message: '目录只读', isInvalidToken: false })
    await expect(api.post('tree', {})).rejects.toMatchObject({ status: 403, isInvalidToken: true })
    await expect(api.post('doc/save', { docId: 'default:a.md', version: 'v1', text: 'a' }))
      .rejects.toMatchObject({ isConflict: true, details: { currentVersion: 'v2' } })
  })

  it('handles non-JSON failures and aborted requests', async () => {
    const abort = new AbortController()
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('<html></html>', { status: 502 }))
      .mockResolvedValueOnce(new Response('<html></html>'))
      .mockRejectedValueOnce(new DOMException('aborted', 'AbortError'))
    const api = createClient(runtime, fetcher)
    await expect(api.post('tree', {})).rejects.toBeInstanceOf(ApiError)
    await expect(api.post('tree', {})).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    abort.abort()
    await expect(api.read('default:a.md', abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('authenticates GET assets and SSE with encoded query values and leaves health public', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('png', { headers: { 'Content-Type': 'image/png' } }))
      .mockResolvedValueOnce(Response.json({ ok: true, version: '0.1.0' }))
    const api = createClient(runtime, fetcher)
    const eventUrl = new URL(api.eventsUrl(), 'http://localhost')
    const assetUrl = new URL(api.assetUrl('default:a.txt', 'assets/photo #1.png'), 'http://localhost')
    const preview = new URL(api.assetRawUrl('1234567890abcdef.png', true), 'http://localhost')
    expect(preview.searchParams.get('trashed')).toBe('true')
    expect(preview.searchParams.get('token')).toBe(runtime.token)
    expect(api.assetRawUrl('1234567890abcdef.png')).not.toContain('trashed')
    expect(eventUrl.searchParams.get('token')).toBe(runtime.token)
    expect(assetUrl.searchParams.get('path')).toBe('assets/photo #1.png')
    expect(assetUrl.searchParams.get('docId')).toBe('default:a.txt')
    await expect(api.rawAsset('default:a.txt', 'a.png')).resolves.toMatchObject({ type: 'image/png' })
    await expect(api.health()).resolves.toMatchObject({ ok: true })
    expect(fetcher.mock.calls[1][0]).toBe('/api/v1/health')
  })

  it('requires browser bootstrap, scrubs the code and uses IPC on desktop', async () => {
    const meta = document.createElement('meta')
    meta.name = 'workspace-token'
    meta.content = '__TOKEN__'
    document.head.append(meta)
    await expect(resolveRuntime(globalThis)).rejects.toThrow('一次性链接')
    window.history.replaceState(null, '', '/?code=once')
    meta.content = 'injected'
    await expect(resolveRuntime(globalThis)).resolves.toMatchObject({ token: 'injected' })
    expect(window.location.search).toBe('')
    expect(meta.isConnected).toBe(false)
    const invoke = vi.fn().mockResolvedValue({ port: 19000, token: 'desktop' })
    const host = Object.create(globalThis, { __TAURI_INTERNALS__: { value: { invoke } } })
    await expect(resolveRuntime(host)).resolves.toEqual({
      mode: 'tauri', baseUrl: 'http://127.0.0.1:19000', token: 'desktop',
      pickSaveBundleFile: expect.any(Function), pickOpenBundleFile: expect.any(Function),
      native: { showMainWindow: expect.any(Function), pickFolder: expect.any(Function), revealInFinder: expect.any(Function) },
    })
    expect(invoke).toHaveBeenCalledWith('get_server_info')
  })

  it('routes desktop folder selection and Finder reveal through IPC', async () => {
    const invoke = vi.fn()
      .mockResolvedValueOnce({ port: 19000, token: 'desktop' })
      .mockResolvedValueOnce('/Users/test/笔记')
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce('找不到挂载目录')
    const host = Object.create(globalThis, { __TAURI_INTERNALS__: { value: { invoke } } })
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ tags: [] }))
    const api = createClient(await resolveRuntime(host), fetcher)
    await expect(api.post('dialog/pick-folder', {})).resolves.toEqual({ path: '/Users/test/笔记' })
    await expect(api.post('dialog/pick-folder', {})).resolves.toEqual({ path: null })
    expect(invoke).toHaveBeenNthCalledWith(2, 'pick_folder')
    expect(invoke).toHaveBeenNthCalledWith(3, 'pick_folder')
    await expect(api.post('system/reveal', { rootId: 'default', folderPath: '笔记' })).resolves.toEqual({ ok: true })
    expect(invoke).toHaveBeenNthCalledWith(4, 'reveal_in_finder', { rootId: 'default', folderPath: '笔记' })
    await expect(api.post('system/reveal', { docId: 'root_removed:a.md' })).rejects.toThrow('找不到挂载目录')
    expect(invoke).toHaveBeenNthCalledWith(5, 'reveal_in_finder', { docId: 'root_removed:a.md' })
    expect(fetcher).not.toHaveBeenCalled()
    await expect(api.post('tags', {})).resolves.toEqual({ tags: [] })
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:19000/api/v1/tags', expect.objectContaining({ method: 'POST' }))
  })

  it('retains the authenticated HTTP folder and Finder routes for browsers', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ path: null }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
    const api = createClient(runtime, fetcher)
    const target = { docId: 'default:a.md' }
    await expect(api.post('dialog/pick-folder', {})).resolves.toEqual({ path: null })
    await expect(api.post('system/reveal', target)).resolves.toEqual({ ok: true })
    const headers = { 'Content-Type': 'application/json', 'X-Workspace-Token': runtime.token }
    expect(fetcher).toHaveBeenNthCalledWith(1, '/api/v1/dialog/pick-folder', expect.objectContaining({ method: 'POST', headers, body: '{}' }))
    expect(fetcher).toHaveBeenNthCalledWith(2, '/api/v1/system/reveal', expect.objectContaining({ method: 'POST', headers, body: JSON.stringify(target) }))
  })

  it('opens native bundle dialogs through IPC and returns null on browsers', async () => {
    const invoke = vi.fn()
      .mockResolvedValueOnce({ port: 19000, token: 'desktop' })
      .mockResolvedValueOnce('/tmp/笔记.folio.zip')
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('/tmp/分享.folio.zip')
    const host = Object.create(globalThis, { __TAURI_INTERNALS__: { value: { invoke } } })
    const desktop = await resolveRuntime(host)
    await expect(desktop.pickSaveBundleFile('笔记.folio.zip')).resolves.toBe('/tmp/笔记.folio.zip')
    await expect(desktop.pickSaveBundleFile()).resolves.toBeNull()
    await expect(desktop.pickOpenBundleFile()).resolves.toBe('/tmp/分享.folio.zip')
    expect(invoke.mock.calls.slice(1)).toEqual([
      ['pick_save_bundle_file', { defaultName: '笔记.folio.zip' }],
      ['pick_save_bundle_file', { defaultName: undefined }],
      ['pick_open_bundle_file'],
    ])
    await expect(runtime.pickSaveBundleFile()).resolves.toBeNull()
    await expect(runtime.pickOpenBundleFile()).resolves.toBeNull()
  })

  it('falls back to the plain bundle filename and preserves binary endpoint errors', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('zip', {
        headers: { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="plain.folio.zip"; filename*=UTF-8\'\'%ZZ' },
      }))
      .mockResolvedValueOnce(Response.json({ error: '分享包超过 512 MiB', code: 'VALIDATION_ERROR' }, { status: 413 }))
    const api = createClient(runtime, fetcher)
    const payload = { items: [{ rootId: 'default', kind: 'root' as const }], includeAttachments: false }
    await expect(api.downloadBundle(payload)).resolves.toMatchObject({ fileName: 'plain.folio.zip', blob: { size: 3, type: 'application/zip' } })
    expect(fetcher).toHaveBeenNthCalledWith(1, '/api/v1/bundle/export-download', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workspace-Token': runtime.token }, body: JSON.stringify(payload),
    })
    await expect(api.uploadBundle(new File(['zip'], '笔记.folio.zip'))).rejects.toMatchObject({ status: 413, message: '分享包超过 512 MiB' })
  })

  it('receives named SSE events and backs off after a failure', () => {
    vi.useFakeTimers()
    class Source extends EventTarget {
      onopen: (() => void) | null = null
      onerror: (() => void) | null = null
      close = vi.fn()
    }
    const first = new Source()
    const second = new Source()
    const connect = vi.fn()
      .mockReturnValueOnce(first).mockReturnValueOnce(second)
    const onEvent = vi.fn()
    const onState = vi.fn()
    const stop = subscribeWorkspace('/events', onEvent, onState, connect)
    try {
      first.onopen?.()
      first.dispatchEvent(new MessageEvent('workspace', { data: '{"type":"heartbeat"}' }))
      first.dispatchEvent(new MessageEvent('workspace', { data: 'invalid' }))
      expect(onEvent).toHaveBeenCalledExactlyOnceWith({ type: 'heartbeat' })
      expect(parseWorkspaceEvent('{"type":"doc_changed","docId":"a"}')).toBeNull()
      first.onerror?.()
      expect(first.close).toHaveBeenCalledOnce()
      expect(onState).toHaveBeenLastCalledWith('reconnecting')
      vi.advanceTimersByTime(499)
      expect(connect).toHaveBeenCalledOnce()
      vi.advanceTimersByTime(1)
      expect(connect).toHaveBeenCalledTimes(2)
      second.onopen?.()
      expect(onState).toHaveBeenLastCalledWith('online')
    } finally { stop(); vi.useRealTimers() }
    expect(second.close).toHaveBeenCalledOnce()
  })
})
