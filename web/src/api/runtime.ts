import type { Theme } from '../types/ui'
import type { PostRoutes } from '../types/api'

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
      native: {
        showMainWindow?(): Promise<void>
        pickFolder(): Promise<PostRoutes['dialog/pick-folder'][1]>
        revealInFinder(target: RevealTarget): Promise<PostRoutes['system/reveal'][1]>
      }
    }
)

type InvokeArgs = RevealTarget | { defaultName?: string }
type Invoke = <T>(command: string, args?: InvokeArgs) => Promise<T>
interface ServerInfo { port: number; token: string }

export function browserRuntime(baseUrl: string, token: string): Runtime {
  return {
    mode: 'browser', baseUrl, token,
    async pickSaveBundleFile() { return null },
    async pickOpenBundleFile() { return null },
  }
}

export async function resolveRuntime(
  host = globalThis as typeof globalThis & {
    __TAURI_INTERNALS__?: { invoke: Invoke }
    __TAURI__?: { core: { invoke: Invoke } }
  },
): Promise<Runtime> {
  const bridge = host.__TAURI__?.core ?? host.__TAURI_INTERNALS__
  if (bridge) {
    const invoke = async <T>(command: string, ...args: [] | [InvokeArgs]): Promise<T> => {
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
    return {
      mode: 'tauri', baseUrl: `http://127.0.0.1:${port}`, token,
      pickSaveBundleFile: defaultName => invoke('pick_save_bundle_file', { defaultName }),
      pickOpenBundleFile: () => invoke('pick_open_bundle_file'),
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
