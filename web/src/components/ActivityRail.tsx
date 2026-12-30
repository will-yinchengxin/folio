import { Check, FolderOpen, FolderPlus, Image, Keyboard, ListTodo, Search, Settings2, SunMoon, Tags, Trash2 } from 'lucide-react'
import { useEffect, useState, type CSSProperties } from 'react'
import { useWorkbench } from '../store/workbenchStore'
import { THEME_CATALOG } from '../theme/catalog'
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
            {THEME_CATALOG.map(({ id, label, subtitle, preview }) =>
              <button type="button" role="menuitemradio" aria-label={label + ' ' + subtitle} aria-checked={theme === id} key={id} onClick={() => selectTheme(id)}>
                <span className="theme-preview" aria-hidden="true" data-theme-preview={id} data-font={preview.font} style={{
                  '--preview-shell': preview.shell, '--preview-canvas': preview.canvas, '--preview-ink': preview.ink,
                  '--preview-accent': preview.accent, '--preview-secondary': preview.secondaryAccent,
                  '--preview-radius': `${preview.radius / 2}px`, fontWeight: preview.weight,
                } as CSSProperties}><span className="theme-preview-canvas">Aa</span></span>
                <span><strong>{label}</strong><small>{subtitle}</small></span>
                {theme === id && <Check className="theme-check" aria-hidden="true" />}
              </button>)}
            <span role="separator" />
            <button type="button" className="theme-auto" role="menuitemradio" aria-checked={theme === 'auto'} onClick={() => selectTheme('auto')}>
              <SunMoon aria-hidden="true" /> 跟随系统
              {theme === 'auto' && <Check className="theme-check" aria-hidden="true" />}
            </button>
          </TabPopup>
        )}
        <button type="button" className="rail-button" data-tooltip="快捷键速查" data-tooltip-shortcut="⌘/" data-tooltip-pos="right" aria-label="快捷键速查" onClick={() => setModal({ type: 'shortcuts' })}><Keyboard /></button>
        <button type="button" className="rail-button" data-tooltip="偏好设置" data-tooltip-pos="right" aria-label="偏好设置" onClick={() => setModal({ type: 'prefs' })}><Settings2 /></button>
      </div>
    </nav>
  )
}
