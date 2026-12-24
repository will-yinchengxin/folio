import type { ApiProblem, DocumentResult, Health, Json, PostRoutes } from '../types/api'
import type { Runtime } from './runtime'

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

export function createClient(runtime: Runtime, request: typeof fetch = globalThis.fetch.bind(globalThis)) {
  const endpoint = (route: string) => `${runtime.baseUrl}/api/v1/${route}`
  function queryUrl(route: 'events' | 'assets/raw', query: Record<string, string> = {}) {
    const params = Object.entries({ ...query, token: runtime.token })
      .map(([key, value]) => key + '=' + encodeURIComponent(value)).join('&')
    return `${endpoint(route)}?${params}`
  }
  async function send(url: string, init: RequestInit, binary = false) {
    let response: Response
    try {
      response = await request(url, init)
    } catch (error) {
      if (init.signal?.aborted) throw error
      throw new ApiError(0, '无法连接 Folio 服务', 'NETWORK_ERROR')
    }
    if (response.ok && binary) return response.blob()
    const data: unknown = await response.json().catch(() => undefined)
    if (!response.ok) {
      const problem = data as Partial<ApiProblem> | undefined
      throw new ApiError(
        response.status,
        typeof problem?.error === 'string' ? problem.error : `请求失败（HTTP ${response.status}）`,
        problem?.code ?? 'HTTP_ERROR',
        problem?.details ?? {},
      )
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new ApiError(response.status, '服务返回了无效的 JSON', 'INVALID_RESPONSE')
    }
    return data
  }
  async function post<K extends keyof PostRoutes>(route: K, body: PostRoutes[K][0], signal?: AbortSignal): Promise<PostRoutes[K][1]> {
    if (runtime.mode === 'tauri' && (route === 'dialog/pick-folder' || route === 'system/reveal')) {
      signal?.throwIfAborted()
      const result = route === 'dialog/pick-folder'
        ? await runtime.native.pickFolder()
        : await runtime.native.revealInFinder(body as PostRoutes['system/reveal'][0])
      signal?.throwIfAborted()
      return result as PostRoutes[K][1]
    }
    return await send(endpoint(route), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workspace-Token': runtime.token },
      body: JSON.stringify(body),
      signal,
    }) as PostRoutes[K][1]
  }
  return {
    post,
    updateRoot: (body: PostRoutes['roots/update'][0]) => post('roots/update', body),
    uploadAsset: (docId: string, filename: string, contentBase64: string, originalSize?: number) =>
      post('assets/upload', originalSize !== undefined ? { docId, filename, contentBase64, originalSize } : { docId, filename, contentBase64 }),
    diffText: (docId: string, draftText: string, signal?: AbortSignal) => post('doc/diff', { docId, draftText }, signal),
    read: (docId: string, signal?: AbortSignal) => post('doc/read', { docId }, signal) as Promise<DocumentResult>,
    readImage: (docId: string, imagePath: string, signal?: AbortSignal) =>
      post('doc/read', { docId, imagePath }, signal) as Promise<{ image: string }>,
    health: (signal?: AbortSignal) => send(endpoint('health'), { signal }) as Promise<Health>,
    assetUrl: (docId: string, path: string) => queryUrl('assets/raw', { docId, path }),
    assetRawUrl: (assetId: string, trashed = false) =>
      queryUrl('assets/raw', trashed ? { assetId, trashed: 'true' } : { assetId }),
    rawAsset: (docId: string, path: string, signal?: AbortSignal) =>
      send(queryUrl('assets/raw', { docId, path }), { signal }, true) as Promise<Blob>,
    eventsUrl: () => queryUrl('events'),
  }
}

export type ApiClient = ReturnType<typeof createClient>
