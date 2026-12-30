import { vi } from 'vitest'
import type { DesktopFiles, Runtime, WindowCloseRequest } from '../api/runtime'
import type { DefaultAppState, ExtensionHandlerStatus, ExternalOpenPayload, FileAssociationItem, PendingExternalFiles } from '../types/api'

const app = (appName: string, isFolio = false) => ({
  appName, appPath: '/Applications/' + appName + '.app', bundleId: 'test.' + appName, uti: null, isFolio,
})
const textEdit = app('TextEdit')
const folio = app('Folio', true)

function association(id: string, category: string, categoryLabel: string, label: string, extensions: string[], recommended = false): FileAssociationItem {
  return {
    id, category, categoryLabel, label, extensions, recommended, isFolio: false, isPartialFolio: false,
    primaryHandler: textEdit, previousHandler: null,
    details: extensions.map(ext => ({ ext, uti: null, current: textEdit, isFolio: false, previous: null })),
  }
}

export function defaultAppState(canManageDefaults = true): DefaultAppState {
  return {
    runtime: {
      platform: 'macos', supported: true, isAppBundle: canManageDefaults, canManageDefaults,
      appBundlePath: canManageDefaults ? folio.appPath : null, appBundleId: folio.bundleId,
      unsupportedReason: canManageDefaults ? null : '开发态未从 .app 运行，无法更改系统默认应用。',
    },
    onboardingCompleted: false, shouldShowOnboarding: canManageDefaults, customItems: [],
    items: [
      association('md', 'docs', '文档与笔记', 'Markdown 文档', ['md', 'markdown', 'mdx'], true),
      association('txt', 'docs', '文档与笔记', '纯文本', ['txt'], true),
      association('log', 'data', '日志与数据', '日志文件', ['log'], true),
      association('json', 'data', '日志与数据', 'JSON 数据', ['json']),
      association('yaml', 'data', '日志与数据', 'YAML 配置', ['yaml', 'yml']),
      association('toml', 'data', '日志与数据', 'TOML 配置', ['toml']),
      association('xml', 'data', '日志与数据', 'XML 文档', ['xml']),
      association('csv', 'data', '日志与数据', 'CSV 表格', ['csv']),
      association('sql', 'scripts', '配置与脚本', 'SQL 脚本', ['sql']),
      association('ini', 'scripts', '配置与脚本', '配置文件', ['ini', 'conf', 'cfg']),
      association('shell', 'scripts', '配置与脚本', 'Shell 脚本', ['sh', 'zsh', 'bash']),
    ],
  }
}

type FileDelivery = Omit<ExternalOpenPayload, 'seq'>

export function desktopFixture(state = defaultAppState(), pending: {
  openedOnLaunch: boolean
  files: FileDelivery[]
} = { openedOnLaunch: false, files: [] }) {
  const order: string[] = []
  const unlisten = vi.fn()
  const unlistenClose = vi.fn()
  const availableListeners = new Set<() => void>()
  const closeListeners = new Set<(request: WindowCloseRequest) => void>()
  let sequence = 0
  const sequenceFiles = (files: FileDelivery[]) => files.map(file => ({ ...file, seq: ++sequence }))
  let queue = sequenceFiles(pending.files)
  const snapshot = (): PendingExternalFiles => ({ openedOnLaunch: pending.openedOnLaunch, files: [...queue] })
  const wake = () => availableListeners.forEach(listener => listener())
  const failed = new Map<string, string>()
  const customHandlers = new Map(state.customItems.map(item => [item.ext, item]))
  function mutate(extensions: string[], restore: boolean) {
    const change = (item: ExtensionHandlerStatus): ExtensionHandlerStatus => {
      if (!extensions.includes(item.ext) || failed.has(item.ext)) return item
      if (restore) return { ...item, current: item.previous ? { ...item.previous, isFolio: false } : null, isFolio: false }
      return {
        ...item, current: folio, isFolio: true,
        previous: item.previous ?? (item.current && !item.isFolio ? { ...item.current, existsOnDisk: true, savedAtMs: 1 } : null),
      }
    }
    for (const [ext, item] of customHandlers) customHandlers.set(ext, change(item))
    state = { ...state, customItems: state.customItems.map(item => customHandlers.get(item.ext)!), items: state.items.map(item => {
      const details = item.details.map(change)
      const isFolio = details.every(detail => detail.isFolio)
      return { ...item, details, isFolio, isPartialFolio: !isFolio && details.some(detail => detail.isFolio),
        primaryHandler: details[0].current, previousHandler: details.find(detail => detail.previous)?.previous ?? null }
    }) }
    return {
      ok: extensions.every(ext => !failed.has(ext)),
      failed: extensions.filter(ext => failed.has(ext)).map(ext => ({ ext, error: failed.get(ext)! })),
      updated: extensions.filter(ext => !failed.has(ext)),
      state,
    }
  }
  const desktop = {
    listenExternalFilesAvailable: vi.fn(async (listener: () => void) => {
      order.push('listen')
      availableListeners.add(listener)
      return () => { availableListeners.delete(listener); unlisten() }
    }),
    getPendingExternalFiles: vi.fn(async () => { order.push('pending'); return snapshot() }),
    ackExternalFiles: vi.fn(async (upToSeq: number) => {
      order.push('ack')
      queue = queue.filter(file => file.seq > upToSeq)
    }),
    setUnsavedExternalState: vi.fn(async (_dirty: boolean) => {}),
    confirmCloseWindow: vi.fn(async (_exitApp: boolean) => {}),
    listenWindowCloseRequested: vi.fn(async (listener: (request: WindowCloseRequest) => void) => {
      closeListeners.add(listener)
      return () => { closeListeners.delete(listener); unlistenClose() }
    }),
    getDefaultAppState: vi.fn(async () => { order.push('default-apps'); return state }),
    setDefaultAppExtensions: vi.fn(async (exts: string[]) => mutate(exts, false)),
    restoreDefaultAppExtensions: vi.fn(async (exts: string[]) => mutate(exts, true)),
    queryCustomExtension: vi.fn(async (extension: string, remember: boolean) => {
      const ext = extension.replace(/^\.+/, '').toLowerCase()
      const builtin = state.items.flatMap(item => item.details).find(detail => detail.ext === ext)
      if (builtin) return builtin
      const item = customHandlers.get(ext) ?? { ext, current: app('Safari'), isFolio: false, previous: null, uti: null }
      customHandlers.set(ext, item)
      if (remember && !state.customItems.some(detail => detail.ext === ext)) {
        state = { ...state, customItems: [...state.customItems, item] }
      }
      return item
    }),
    removeCustomExtension: vi.fn(async (extension: string) => {
      state = { ...state, customItems: state.customItems.filter(item => item.ext !== extension) }
      return state
    }),
    completeDefaultAppOnboarding: vi.fn(async () => {
      state = { ...state, shouldShowOnboarding: false, onboardingCompleted: true }
      return state
    }),
  } satisfies DesktopFiles
  const runtime = {
    mode: 'tauri', baseUrl: '', token: 'test', desktopFiles: desktop,
    pickOpenBundleFile: async () => null, pickSaveBundleFile: async () => null,
    native: { pickFolder: async () => ({ path: null }), revealInFinder: async () => ({ ok: true }) },
  } satisfies Runtime
  return {
    desktop, runtime, order, failed, unlisten, unlistenClose, availableListeners, closeListeners, snapshot, wake,
    emit(files: FileDelivery[]) { queue.push(...sequenceFiles(files)); wake() },
    requestClose(exitApp: boolean) { closeListeners.forEach(listener => listener({ exitApp })) },
  }
}
