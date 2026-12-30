import type { ResolvedThemeId } from '../theme/catalog'
import type { Draft } from '../store/drafts'
import type { AssetItem, BundleExportItem, DefaultAppState, DocumentResult, Fields, FolderLocation, TrashItem } from './api'

export type RailView = 'files' | 'tags' | 'tasks' | 'assets' | 'trash'
export type InspectorTab = 'outline' | 'backlinks' | 'info'
export type ViewMode = 'read' | 'edit' | 'split'
export type Theme = 'auto' | ResolvedThemeId
export type FontSize = 'sm' | 'md' | 'lg'
export type ContentWidth = 'narrow' | 'comfortable' | 'wide'
export type PreferencesTab = 'appearance' | 'defaultApps'
export type TreeTarget = FolderLocation & { name: string; docId?: string; root?: boolean }
export interface Cursor { line: number; column: number }
export interface ContentTarget { docId: string; line: number; sequence: number }
export interface InlineEdit {
  sessionId: number
  mode: 'edit' | 'append' | 'line' | 'new'
  start: number
  end: number
  source: string
  value: string
  title: string
}
export interface Tab {
  id: string
  pinned?: boolean
  externalFile?: { path: string; name: string | null }
  externalGeneration?: number
  editorRevision?: number
  document: DocumentResult | null
  text: string
  baseVersion: string
  dirty: boolean
  localEdited: boolean
  restoredFrom?: Draft
  orphaned?: boolean
  orphanedDraftRev?: number
  saving: boolean
  externalChanged: boolean
  inline?: InlineEdit
  pendingOrder?: Fields
  error?: string
  cursor: Cursor
}
export interface Preferences {
  theme: Theme
  fontSize: FontSize
  contentWidth: ContentWidth
  sidebarWidth: number
  inspectorWidth: number
  sidebarClosed: boolean
  outlineOpen: boolean
  inspectorTab: InspectorTab
}
export type ModalState =
  | { type: 'mount' }
  | { type: 'bundle-export'; selection?: BundleExportItem }
  | { type: 'bundle-import' }
  | { type: 'prefs'; tab?: PreferencesTab }
  | { type: 'defaultAppsOnboarding'; state: DefaultAppState }
  | { type: 'palette' }
  | { type: 'shortcuts' }
  | { type: 'empty-trash' }
  | { type: 'asset-trash' | 'asset-delete'; item: AssetItem }
  | { type: 'empty-asset-trash'; count: number; bytes: number }
  | { type: 'save-as'; docId: string }
  | { type: 'create' | 'create-folder' | 'rename' | 'move' | 'delete' | 'unmount'; target: TreeTarget; suggestedName?: string }
  | { type: 'restore' | 'trash-delete'; item: TrashItem }
  | { type: 'history'; docId: string }
  | { type: 'disk-version'; docId: string }
  | { type: 'discard' | 'discard-orphan' | 'save-empty' | 'close-tab'; docId: string }
