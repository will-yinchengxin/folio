import type { Theme } from '../types/ui'
import type { DefaultAppMutationResult, DefaultAppState, ExtensionHandlerStatus, PendingExternalFiles, PostRoutes } from '../types/api'

interface RuntimeConnection {
  baseUrl: string
  token: string
  pickSaveBundleFile(defaultName?: string): Promise<string | null>
  pickOpenBundleFile(): Promise<string | null>
}

type RevealTarget = PostRoutes['system/reveal'][0]
export type Runtime = RuntimeConnection & (
  | { mode: 'browser' }
  | {
      mode: 'tauri'
      desktopFiles?: DesktopFiles
      native: {
        showMainWindow?(): Promise<void>
        pickFolder(): Promise<PostRoutes['dialog/pick-folder'][1]>
        revealInFinder(target: RevealTarget): Promise<PostRoutes['system/reveal'][1]>
      }
    }
)

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>
interface ServerInfo { port: number; token: string }
type EventHandler<T = unknown> = (event: { payload: T }) => void
type Unlisten = () => void | Promise<void>
export interface WindowCloseRequest { exitApp: boolean }

export interface DesktopFiles {
  listenExternalFilesAvailable(receive: () => void): Promise<Unlisten>
  getPendingExternalFiles(): Promise<PendingExternalFiles>
  ackExternalFiles(upToSeq: number): Promise<void>
  setUnsavedExternalState(dirty: boolean): Promise<void>
  confirmCloseWindow(exitApp: boolean): Promise<void>
  listenWindowCloseRequested(receive: (request: WindowCloseRequest) => void): Promise<Unlisten>
  getDefaultAppState(): Promise<DefaultAppState>
  setDefaultAppExtensions(extensions: string[]): Promise<DefaultAppMutationResult>
  restoreDefaultAppExtensions(extensions: string[]): Promise<DefaultAppMutationResult>
  queryCustomExtension(extension: string, remember: boolean): Promise<ExtensionHandlerStatus>
  removeCustomExtension(extension: string): Promise<DefaultAppState>
  completeDefaultAppOnboarding(): Promise<DefaultAppState>
}

export const isDesktop = (runtime?: Runtime): runtime is Extract<Runtime, { mode: 'tauri' }> => runtime?.mode === 'tauri'

export function browserRuntime(baseUrl: string, token: string): Runtime {
  return {
    mode: 'browser', baseUrl, token,
    async pickSaveBundleFile() { return null },
    async pickOpenBundleFile() { return null },
  }
}

export async function resolveRuntime(
  host = globalThis as typeof globalThis & {
    __TAURI_INTERNALS__?: { invoke: Invoke; transformCallback?: (callback: EventHandler) => number; unregisterCallback?: (id: number) => void }
    __TAURI_EVENT_PLUGIN_INTERNALS__?: { unregisterListener(event: string, id: number): void }
    __TAURI__?: { core: { invoke: Invoke }; event?: { listen(event: string, callback: EventHandler): Promise<Unlisten> } }
  },
): Promise<Runtime> {
  const bridge = host.__TAURI__?.core ?? host.__TAURI_INTERNALS__
  if (bridge) {
    const invoke = async <T>(command: string, ...args: [] | [Record<string, unknown>]): Promise<T> => {
      try {
        return await bridge.invoke<T>(command, ...args)
      } catch (error) {
        throw typeof error === 'string' ? new Error(error) : error
      }
    }
    const { port, token } = await invoke<ServerInfo>('get_server_info')
    if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || !token) {
      throw new Error('桌面宿主返回了无效的服务信息')
    }
    async function listen<T>(event: string, receive: (payload: T) => void): Promise<Unlisten> {
      const callback: EventHandler = message => receive(message.payload as T)
      if (host.__TAURI__?.event) return host.__TAURI__.event.listen(event, callback)
      const internals = host.__TAURI_INTERNALS__
      if (!internals?.transformCallback) throw new Error('桌面宿主不支持原生事件')
      const handler = internals.transformCallback(callback)
      let eventId: number
      try {
        eventId = await invoke('plugin:event|listen', { event, target: { kind: 'Any' }, handler })
      } catch (error) {
        internals.unregisterCallback?.(handler)
        throw error
      }
      return async () => {
        host.__TAURI_EVENT_PLUGIN_INTERNALS__?.unregisterListener(event, eventId)
        try { await invoke('plugin:event|unlisten', { event, eventId }) }
        finally { internals.unregisterCallback?.(handler) }
      }
    }
    return {
      mode: 'tauri', baseUrl: `http://127.0.0.1:${port}`, token,
      pickSaveBundleFile: defaultName => invoke('pick_save_bundle_file', { defaultName }),
      pickOpenBundleFile: () => invoke('pick_open_bundle_file'),
      desktopFiles: host.__TAURI__?.event || host.__TAURI_INTERNALS__?.transformCallback ? {
        listenExternalFilesAvailable: receive => listen('folio://external-files-available', () => receive()),
        getPendingExternalFiles: () => invoke('get_pending_external_files'),
        ackExternalFiles: upToSeq => invoke('ack_external_files', { upToSeq }),
        setUnsavedExternalState: dirty => invoke('set_unsaved_external_state', { dirty }),
        confirmCloseWindow: exitApp => invoke('confirm_close_window', { exitApp }),
        listenWindowCloseRequested: receive => listen('folio://window-close-requested', receive),
        getDefaultAppState: () => invoke('get_default_app_state'),
        setDefaultAppExtensions: extensions => invoke('set_default_app_extensions', { extensions }),
        restoreDefaultAppExtensions: extensions => invoke('restore_default_app_extensions', { extensions }),
        queryCustomExtension: (extension, remember) => invoke('query_custom_extension', { extension, remember }),
        removeCustomExtension: extension => invoke('remove_custom_extension', { extension }),
        completeDefaultAppOnboarding: () => invoke('complete_default_app_onboarding'),
      } : undefined,
      native: {
        showMainWindow: () => invoke('show_main_window'),
        async pickFolder() { return { path: await invoke<string | null>('pick_folder') } },
        async revealInFinder({ docId, rootId, folderPath }) {
          await invoke<void>('reveal_in_finder', { docId, rootId, folderPath })
          return { ok: true }
        },
      },
    }
  }
  const meta = host.document.querySelector<HTMLMetaElement>('meta[name="workspace-token"]')
  const token = meta?.content
  if (token && token !== '__TOKEN__') meta.remove()
  if (host.location.search.includes('code=')) {
    host.history.replaceState(host.history.state, '', host.location.pathname + host.location.hash)
  }
  if (!token || token === '__TOKEN__') throw new Error('请使用启动时提供的一次性链接。链接已使用时，请重启 Folio 服务获取新链接。')
  return browserRuntime('', token)
}

export function applyTheme(preference: Theme | undefined, dark = false) {
  const root = document.documentElement
  if (!preference && root.dataset.theme) return
  const theme = !preference || preference === 'auto' ? (dark ? 'graphite' : 'native') : preference
  root.dataset.theme = theme
  if (preference) {
    try { localStorage.setItem('folio.theme', preference) } catch { /* Storage may be disabled. */ }
    root.style.removeProperty('background-color')
  }
}

export function showMainWindow(runtime: Runtime) {
  if (runtime.mode !== 'tauri' || !runtime.native.showMainWindow) return
  // This runs after the first themed React commit. A hidden WebView can throttle animation frames.
  const show = () => {
    cancelAnimationFrame(frame)
    clearTimeout(timer)
    void Promise.resolve().then(() => runtime.native.showMainWindow?.()).catch(() => {})
  }
  const frame = requestAnimationFrame(show)
  const timer = setTimeout(show, 250)
  return () => { cancelAnimationFrame(frame); clearTimeout(timer) }
}
