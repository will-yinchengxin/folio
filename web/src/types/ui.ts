import type { AssetItem, DocumentResult, Fields, FolderLocation, TrashItem } from './api'

export type RailView = 'files' | 'tags' | 'assets' | 'trash'
export type InspectorTab = 'outline' | 'backlinks' | 'info'
export type ViewMode = 'read' | 'edit' | 'split'
export type Theme = 'auto' | 'native' | 'paper' | 'pro' | 'graphite'
export type FontSize = 'sm' | 'md' | 'lg'
export type ContentWidth = 'narrow' | 'comfortable' | 'wide'
export type TreeTarget = FolderLocation & { name: string; docId?: string; root?: boolean }
export interface Cursor { line: number; column: number }
export interface ContentTarget { docId: string; line: number; sequence: number }
export interface InlineEdit {
  mode: 'edit' | 'append' | 'line' | 'new'
  start: number
  end: number
  source: string
  value: string
  title: string
}
export interface Tab {
  id: string
  document: DocumentResult | null
  text: string
  baseVersion: string
  dirty: boolean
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
  | { type: 'prefs' }
  | { type: 'palette' }
  | { type: 'empty-trash' }
  | { type: 'asset-trash' | 'asset-delete'; item: AssetItem }
  | { type: 'empty-asset-trash'; count: number; bytes: number }
  | { type: 'create' | 'create-folder' | 'rename' | 'move' | 'delete' | 'unmount'; target: TreeTarget; suggestedName?: string }
  | { type: 'restore' | 'trash-delete'; item: TrashItem }
  | { type: 'history'; docId: string }
  | { type: 'disk-version'; docId: string }
  | { type: 'discard' | 'save-empty'; docId: string }
