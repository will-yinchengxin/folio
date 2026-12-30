import { downloadBundleFile } from '../features/bundle/bundleHelpers'
import type { ApiProblem, BundleExportItem, BundleUploadResult, DocumentResult, Health, Json, PostRoutes } from '../types/api'
import type { Runtime } from './runtime'
import { isExternalDocId } from '../types/api'

const workspaceDocumentRoutes = new Set<keyof PostRoutes>([
  'assets/upload', 'doc/rename', 'doc/move', 'doc/delete', 'doc/history', 'doc/preview',
  'doc/restore', 'doc/backlinks', 'doc/diff', 'prefs/update',
])

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: ApiProblem['code'] | 'HTTP_ERROR' | 'INVALID_RESPONSE' | 'NETWORK_ERROR',
    readonly details: Json = {},
  ) {
    super(message)
    this.name = 'ApiError'
  }
  get isConflict() { return this.status === 409 }
  get isInvalidToken() {
    return this.status === 403 && this.code === 'FORBIDDEN' && this.message === '访问令牌无效'
  }
}

function downloadFileName(disposition: string | null, fallback: string) {
  if (!disposition) return fallback
  const encoded = /(?:^|;)\s*filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1]
  if (encoded) {
    try { return decodeURIComponent(encoded.trim()) }
    catch { /* Use the plain filename when the encoded value is malformed. */ }
  }
  return /(?:^|;)\s*filename="([^"]+)"/i.exec(disposition)?.[1] ?? fallback
}

export function createClient(runtime: Runtime, request: typeof fetch = globalThis.fetch.bind(globalThis)) {
  const endpoint = (route: string) => `${runtime.baseUrl}/api/v1/${route}`
  const tokenHeader = { 'X-Workspace-Token': runtime.token }
  const jsonHeaders = { ...tokenHeader, 'Content-Type': 'application/json' }
  function queryUrl(route: 'events' | 'assets/raw', query: Record<string, string> = {}) {
    const params = Object.entries({ ...query, token: runtime.token })
      .map(([key, value]) => key + '=' + encodeURIComponent(value)).join('&')
    return `${endpoint(route)}?${params}`
  }
  async function sendRequest(url: string, init: RequestInit) {
    let response: Response
    try {
      response = await request(url, init)
    } catch (error) {
      if (init.signal?.aborted) throw error
      throw new ApiError(0, '无法连接 Folio 服务', 'NETWORK_ERROR')
    }
    if (!response.ok) {
      const problem = await response.json().catch(() => undefined) as Partial<ApiProblem> | undefined
      throw new ApiError(
        response.status,
        typeof problem?.error === 'string' ? problem.error : `请求失败（HTTP ${response.status}）`,
        problem?.code ?? 'HTTP_ERROR',
        problem?.details ?? {},
      )
    }
    return response
  }
  async function sendJson(url: string, init: RequestInit) {
    const response = await sendRequest(url, init)
    const data: unknown = await response.json().catch(() => undefined)
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new ApiError(response.status, '服务返回了无效的 JSON', 'INVALID_RESPONSE')
    }
    return data
  }
  async function post<K extends keyof PostRoutes>(route: K, body: PostRoutes[K][0], signal?: AbortSignal): Promise<PostRoutes[K][1]> {
    if (workspaceDocumentRoutes.has(route) && 'docId' in body &&
        typeof body.docId === 'string' && isExternalDocId(body.docId)) {
      throw new Error('外部文件不支持此工作区操作')
    }
    if (runtime.mode === 'tauri' && (route === 'dialog/pick-folder' || route === 'system/reveal')) {
      signal?.throwIfAborted()
      const result = route === 'dialog/pick-folder'
        ? await runtime.native.pickFolder()
        : await runtime.native.revealInFinder(body as PostRoutes['system/reveal'][0])
      signal?.throwIfAborted()
      return result as PostRoutes[K][1]
    }
    return await sendJson(endpoint(route), {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(body),
      signal,
    }) as PostRoutes[K][1]
  }
  return {
    post,
    closeExternalDoc: (docId: string, generation?: number) =>
      post('doc/external/close', { docId, ...(generation !== undefined ? { generation } : {}) }),
    pickSaveBundleFile: runtime.pickSaveBundleFile,
    pickOpenBundleFile: runtime.pickOpenBundleFile,
    async exportPortableMarkdown(docId: string, text?: string): Promise<{ fileName: string; assetCount: number; warningCount: number }> {
      const response = await sendRequest(endpoint('doc/export-markdown'), {
        method: 'POST', headers: jsonHeaders, body: JSON.stringify({ docId, text }),
      })
      const fileName = downloadFileName(response.headers.get('Content-Disposition'), 'folio-export.zip')
      const assetCount = Number(response.headers.get('X-Folio-Export-Assets'))
      const warningCount = Number(response.headers.get('X-Folio-Export-Warnings'))
      downloadBundleFile(await response.blob(), fileName)
      return { fileName, assetCount, warningCount }
    },
    async downloadBundle(payload: { items: BundleExportItem[]; includeAttachments?: boolean; fileName?: string }): Promise<{ blob: Blob; fileName: string }> {
      const response = await sendRequest(endpoint('bundle/export-download'), {
        method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload),
      })
      const fileName = downloadFileName(response.headers.get('Content-Disposition'), payload.fileName ?? 'folio-export.folio.zip')
      return { blob: await response.blob(), fileName }
    },
    uploadBundle: (file: File) => sendJson(endpoint('bundle/upload'), {
      method: 'POST', headers: { ...tokenHeader, 'X-File-Name': encodeURIComponent(file.name) }, body: file,
    }) as Promise<BundleUploadResult>,
    updateRoot: (body: PostRoutes['roots/update'][0]) => post('roots/update', body),
    uploadAsset: (docId: string, filename: string, contentBase64: string, originalSize?: number) =>
      post('assets/upload', originalSize !== undefined ? { docId, filename, contentBase64, originalSize } : { docId, filename, contentBase64 }),
    previewSnapshot: (docId: string, snapshotId: string, signal?: AbortSignal) =>
      post('doc/preview', { docId, snapshotId, includeUnified: false }, signal),
    diffText: (docId: string, draftText: string, signal?: AbortSignal) => post('doc/diff', { docId, draftText }, signal),
    read: (docId: string, signal?: AbortSignal) => post('doc/read', { docId }, signal) as Promise<DocumentResult>,
    readImage: (docId: string, imagePath: string, signal?: AbortSignal) =>
      post('doc/read', { docId, imagePath }, signal) as Promise<{ image: string }>,
    health: (signal?: AbortSignal) => sendJson(endpoint('health'), { signal }) as Promise<Health>,
    assetUrl: (docId: string, path: string) => queryUrl('assets/raw', { docId, path }),
    assetRawUrl: (assetId: string, trashed = false) =>
      queryUrl('assets/raw', trashed ? { assetId, trashed: 'true' } : { assetId }),
    rawAsset: async (docId: string, path: string, signal?: AbortSignal) =>
      (await sendRequest(queryUrl('assets/raw', { docId, path }), { signal })).blob(),
    eventsUrl: () => queryUrl('events'),
  }
}

export type ApiClient = ReturnType<typeof createClient>
