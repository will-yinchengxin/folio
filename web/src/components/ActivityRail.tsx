import { FolderOpen, FolderPlus, Image, Keyboard, ListTodo, Search, Settings2, SunMoon, Tags, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useWorkbench } from '../store/workbenchStore'
import type { RailView } from '../types/ui'
import { TabPopup, type TabPopupAnchor } from './TabPopup'

const views = [
  { id: 'files', label: '文件', Icon: FolderOpen },
  { id: 'tags', label: '标签', Icon: Tags },
  { id: 'tasks', label: '待办', Icon: ListTodo },
  { id: 'assets', label: '图片', Icon: Image },
  { id: 'trash', label: '回收站', Icon: Trash2 },
] satisfies { id: RailView; label: string; Icon: typeof FolderOpen }[]

export function ActivityRail({ sidebarVisible }: { sidebarVisible: boolean }) {
  const zenMode = useWorkbench(state => state.zenMode)
  const [appearance, setAppearance] = useState<TabPopupAnchor | null>(null)
  const rail = useWorkbench(state => state.rail)
  const theme = useWorkbench(state => state.prefs.theme)
  const setPrefs = useWorkbench(state => state.setPrefs)
  const setRail = useWorkbench(state => state.setRail)
  const setModal = useWorkbench(state => state.setModal)
  const trashCount = useWorkbench(state => state.trashCount)
  const assetBadge = useWorkbench(state => state.assetSummary.unreferencedCount + state.assetSummary.trashedCount)

  useEffect(() => {
    if (zenMode) setAppearance(null)
  }, [zenMode])

  const closeAppearance = (restoreFocus = false) => {
    setAppearance(null)
    if (restoreFocus && appearance?.trigger.isConnected) appearance.trigger.focus()
  }

  const selectTheme = (id: typeof theme) => {
    closeAppearance(true)
    setPrefs({ theme: id })
  }

  return (
    <nav className="rail" inert={zenMode} aria-hidden={zenMode || undefined} aria-label="工作台导航">
      <div className="rail-brand" title="Folio"><img src="/logo.png" alt="Folio" width="26" height="26" /></div>
      <div className="rail-actions rail-main">
        {views.slice(0, 1).map(({ id, label, Icon }) => (
          <button key={id} type="button" className="rail-button" data-drawer-trigger="sidebar" data-tooltip={label} data-tooltip-pos="right" aria-label={label} aria-pressed={rail === id && sidebarVisible} aria-expanded={rail === id && sidebarVisible} aria-controls="folio-sidebar" onClick={() => setRail(id)}><Icon /></button>
        ))}
        <button type="button" className="rail-button" data-tooltip="搜索" data-tooltip-shortcut="⌘K" data-tooltip-pos="right" aria-label="搜索" onClick={() => setModal({ type: 'palette' })}><Search /></button>
        {views.slice(1).map(({ id, label, Icon }) => (
          <button key={id} type="button" className="rail-button" data-drawer-trigger="sidebar"
            data-tooltip={id === 'assets' ? '图片库' : label} data-tooltip-pos="right"
            aria-label={label} aria-pressed={rail === id && sidebarVisible} aria-expanded={rail === id && sidebarVisible} aria-controls="folio-sidebar" onClick={() => setRail(id)}>
            <Icon />{id === 'trash' && trashCount > 0 && <span className="rail-indicator" />}
            {id === 'assets' && assetBadge > 0 && <span className="rail-indicator" />}
          </button>
        ))}
      </div>
      <div className="rail-actions rail-bottom">
        <button type="button" className="rail-button" data-tooltip="挂载目录" data-tooltip-pos="right" aria-label="挂载目录" onClick={() => setModal({ type: 'mount' })}><FolderPlus /></button>
        <button type="button" className="rail-button" data-tooltip="外观主题" data-tooltip-pos="right" aria-label="外观主题"
          aria-haspopup="menu" aria-expanded={!!appearance && !zenMode}
          onClick={event => setAppearance(appearance ? null : { trigger: event.currentTarget, placement: 'right-end' })}><SunMoon /></button>
        {!zenMode && appearance?.trigger.isConnected && (
          <TabPopup anchor={appearance} label="外观主题" className="tab-popup appearance-menu" close={closeAppearance}>
            {([
              ['native', '现代原生', '冷静自然', '#F5F6F7', '#FFFFFF', '#526E9B'],
              ['paper', '暖白纸张', '温润书卷', '#F0EEE9', '#FCFBF8', '#65785E'],
              ['pro', '专业效率', '紧凑专注', '#F5F5F7', '#FFFFFF', '#716799'],
              ['graphite', '石墨深色', '柔和夜间', '#25272B', '#1D1F22', '#91AFD8'],
            ] as const).map(([id, name, description, side, canvas, accent]) => <button type="button" role="menuitemradio" aria-checked={theme === id} key={id} onClick={() => selectTheme(id)}>
              <span className="theme-swatch"><i style={{ background: side }} /><i style={{ background: canvas }} /><i style={{ background: accent }} /></span><span><strong>{name}</strong><small>{description}</small></span>
            </button>)}
            <button type="button" role="menuitemradio" aria-checked={theme === 'auto'} onClick={() => selectTheme('auto')}>跟随系统</button>
          </TabPopup>
        )}
        <button type="button" className="rail-button" data-tooltip="快捷键速查" data-tooltip-shortcut="⌘/" data-tooltip-pos="right" aria-label="快捷键速查" onClick={() => setModal({ type: 'shortcuts' })}><Keyboard /></button>
        <button type="button" className="rail-button" data-tooltip="偏好设置" data-tooltip-pos="right" aria-label="偏好设置" onClick={() => setModal({ type: 'prefs' })}><Settings2 /></button>
      </div>
    </nav>
  )
}
