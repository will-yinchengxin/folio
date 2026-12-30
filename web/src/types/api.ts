export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type Fields = { [key: string]: Json }
export type Empty = Record<string, never>
export type ErrorCode = 'VALIDATION_ERROR' | 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT' | 'IO_ERROR'

export interface ApiProblem {
  error: string
  code: ErrorCode
  details: Json
}

export type DocKind = 'markdown' | 'structured-txt' | 'code'
export interface DocType {
  kind: DocKind
  label: string
  extensions: string[]
  editable: boolean
  supportsSections: boolean
  supportsReorder: boolean
  defaultTemplate: string
}

export interface Root {
  [key: string]: unknown
  id: string
  name: string
  path: string
  builtin: boolean
  readOnly: boolean
}
export interface IndexedRoot extends Root { exists: boolean }

export interface FileNode {
  readOnly?: boolean
  type: 'file'
  rootId: string
  relPath: string
  name: string
  docId: string
  kind: DocKind
  ext: string
}
export interface FolderNode {
  readOnly?: boolean
  type: 'folder'
  rootId: string
  relPath: string
  name: string
  children: TreeNode[]
}
export type TreeNode = FileNode | FolderNode
export interface RootNode extends IndexedRoot {
  type: 'root'
  rootId: string
  children: TreeNode[]
  fileCount: number
  folderCount: number
  truncated: boolean
}

export type WorkspaceTheme = 'native' | 'paper' | 'pro' | 'graphite' | 'auto'
export type WorkspacePreferences = Fields & {
  theme?: WorkspaceTheme
  sidebarWidth?: number
  inspectorWidth?: number
  outlineOpen?: boolean
}

export interface Workspace<R extends Root = Root> {
  [key: string]: unknown
  workspaceId?: string
  schemaVersion: number
  separateNotes: boolean
  roots: R[]
  preferences: WorkspacePreferences
  starredDocs: string[]
  recentDocs: string[]
  docPrefs: Record<string, Fields>
}

export interface Tag { tag: string; count: number; docIds: string[] }
export interface Capabilities { nativePicker: boolean; revealInFinder: boolean }
export interface AssetRef {
  docId: string
  name: string
  rootName: string
  relPath: string
}
export type AssetStatus = 'referenced' | 'unreferenced' | 'trash_referenced' | 'trashed'
export interface AssetItem {
  id: string
  relPath: string
  markdownPath: string
  originalName: string
  mime: string
  size: number
  originalSize: number
  width?: number | null
  height?: number | null
  createdAtMs: number
  trashedAtMs?: number | null
  status: AssetStatus
  references: AssetRef[]
  snapshotReferenced?: boolean
  trashRefCount: number
}
export interface AssetSummary {
  totalCount: number
  totalBytes: number
  savedBytes: number
  referencedCount: number
  unreferencedCount: number
  unreferencedBytes: number
  trashedCount: number
  trashedBytes: number
  offlineRoots: boolean
}
export interface AssetsListResult {
  items: AssetItem[]
  summary: AssetSummary
}
export interface UploadAssetResult {
  assetId?: string
  relPath: string
  markdownPath: string
  mime?: string
  size?: number
  originalSize?: number
  width?: number | null
  height?: number | null
  deduplicated?: boolean
  restored?: boolean
}
export interface AssetMutationResult {
  affectedCount: number
  affectedBytes?: number
  freedBytes?: number
  summary: AssetSummary
}
export interface Bootstrap {
  workspaceId?: string
  workspace: Workspace<IndexedRoot>
  tree: RootNode[]
  docTypes: DocType[]
  defaultDocId: string | null
  tags: Tag[]
  trashCount: number
  assetSummary?: AssetSummary
  capabilities: Capabilities
}
export interface TreeResult { roots: IndexedRoot[]; tree: RootNode[] }
export interface SearchQuery {
  query: string
  rootId?: string | null
  kind?: string | null
  ext?: string | null
  tag?: string | null
}
export interface SearchMatch { lineNumber: number; line: string; sectionTitle: string }
export interface SearchHit extends FileNode {
  rootName: string
  filenameMatch: boolean
  matchCount: number
  matches: SearchMatch[]
}
export interface SearchResult {
  query: string
  totalDocs: number
  totalMatches: number
  truncated: boolean
  results: SearchHit[]
}
export interface DocId { docId: string }
export type DocumentSource = 'workspace' | 'external'
export const isExternalDocId = (id?: string | null) => id?.startsWith('ext:') === true
export const isExternalDoc = (doc?: Pick<DocumentDto, 'docId' | 'source'> | null) =>
  doc?.source === 'external' || isExternalDocId(doc?.docId)

export interface DocumentDto extends DocId {
  source?: DocumentSource
  externalPath?: string | null
  externalGeneration?: number
  rootId: string
  rootName: string
  relPath: string
  name: string | null
  ext: string
  kind: DocKind
  readOnly: boolean
  version: string
  text: string
  size: number
  mtimeMs: number
}
export interface Link { target: string; alias: string | null; section: string | null; lineNumber: number }
export interface TaskItem {
  lineNumber: number
  checked: boolean
  text: string
  sectionTitle: string
}
export interface IndexedTask extends TaskItem {
  docId: string
  name: string
  rootId: string
  rootName: string
  relPath: string
  readOnly: boolean
}
export type TaskStatus = 'all' | 'open' | 'done'
export interface TaskQuery { rootId?: string; status?: TaskStatus; tag?: string; query?: string }
export interface TaskResult {
  total: number
  openCount: number
  doneCount: number
  truncated: boolean
  items: IndexedTask[]
}
export interface Metadata { frontmatter: Fields; tags: string[]; links: Link[]; tasks: TaskItem[] }
export interface LinkCandidate extends DocId { name: string; rootName: string; relPath: string }
export interface Backlink extends LinkCandidate { lineNumber: number; line: string }
export interface DocumentResult { doc: DocumentDto; docPrefs: Fields; metadata: Metadata; backlinks: Backlink[] }
export type DocCheck = DocId & { readOnly?: boolean } & (
  | { exists: true; version: string; mtimeMs: number }
  | { exists: false; version: null; mtimeMs: null }
)
export interface ExternalOpenPayload {
  seq: number
  generation: number | null
  path: string
  docId: string | null
  name: string | null
  error: string | null
}
export interface PendingExternalFiles {
  files: ExternalOpenPayload[]
  openedOnLaunch: boolean
}
export interface DefaultAppRuntimeStatus {
  platform: string
  supported: boolean
  isAppBundle: boolean
  canManageDefaults: boolean
  appBundlePath: string | null
  appBundleId: string | null
  unsupportedReason: string | null
}
interface AppHandler {
  appName: string
  appPath: string
  bundleId: string | null
  uti: string | null
}
export interface AppHandlerInfo extends AppHandler { isFolio: boolean }
export interface PreviousAppHandler extends AppHandler { existsOnDisk: boolean; savedAtMs: number }
export interface ExtensionHandlerStatus {
  ext: string
  uti: string | null
  current: AppHandlerInfo | null
  isFolio: boolean
  previous: PreviousAppHandler | null
}
export interface FileAssociationItem {
  id: string
  category: string
  categoryLabel: string
  label: string
  extensions: string[]
  recommended: boolean
  isFolio: boolean
  isPartialFolio: boolean
  primaryHandler: AppHandlerInfo | null
  previousHandler: PreviousAppHandler | null
  details: ExtensionHandlerStatus[]
}
export interface DefaultAppState {
  runtime: DefaultAppRuntimeStatus
  onboardingCompleted: boolean
  shouldShowOnboarding: boolean
  items: FileAssociationItem[]
  customItems: ExtensionHandlerStatus[]
}
export interface DefaultAppMutationResult {
  ok: boolean
  updated: string[]
  failed: { ext: string; error: string }[]
  state: DefaultAppState
}
export interface Snapshot { snapshotId: string; name: string; original: boolean; size: number; mtimeMs: number }
export interface DiffLine { type: 'context' | 'del' | 'add'; oldLine: number | null; newLine: number | null; text: string }
export interface Diff { raw?: string; hasChanges: boolean; added: number; removed: number; hunks: { header: string; lines: DiffLine[] }[] }
export interface TrashItem {
  id: string
  kind: 'file' | 'folder'
  name: string
  originalRootId: string | null
  originalRelPath: string | null
  deletedAtMs: number
  size: number
  fileCount: number
}
export interface FolderLocation { rootId: string; folderPath: string }
export interface RemovedCount { files: number; folders: number }
export interface PrefsPatch {
  preferences?: Fields & { theme?: WorkspaceTheme | 'light' | 'dark' }
  starredDocs?: string[]
  recentDocs?: string[]
  docId?: string
  docPrefs?: Fields
}
export interface WithTree { tree: RootNode[] }
export interface DocRelocation extends WithTree { doc: DocumentDto; oldDocId: string; moved: boolean }
export interface FolderRelocation extends WithTree {
  oldFolderPath: string
  folderPath: string
  moved: boolean
  movedDocs: { oldDocId: string; newDocId: string | null }[]
}
export interface TrashRestore { id: string; targetRootId?: string | null; targetFolder?: string | null }
export interface Health { ok: true; version: string }
export type WorkspaceEvent =
  | { type: 'heartbeat' }
  | { type: 'resync'; reason: 'lagged'; skipped: number }
  | { type: 'tree_changed'; rootId?: string }
  | { type: 'doc_changed'; rootId: string; docId: string; version: string; mtimeMs: number }
  | { type: 'doc_deleted'; rootId: string; docId: string }

export type BundleKind = 'root' | 'folder' | 'file'
export type BundleFileKind = 'document' | 'relative_asset' | 'attachment'
export type ConflictPolicy = 'skip' | 'overwrite' | 'rename'
export type BundleTargetMode = 'original' | 'existingRoot' | 'customPath'

export interface BundleExportItem { rootId: string; relPath?: string; kind: BundleKind }
export type BundleSource = { kind: 'path'; path: string } | { kind: 'staged'; stagedId: string }
export interface BundleEntryTargetRequest {
  entryId: string
  mode: BundleTargetMode
  existingRootId?: string
  subPath?: string
  customPath?: string
  rootName?: string
  mountAsRoot?: boolean
}

export interface BundleExportResult {
  outputPath: string
  entryCount: number
  docCount: number
  fileCount: number
  assetCount: number
  totalBytes: number
  archiveBytes: number
  warnings: string[]
}
export interface BundleUploadResult { stagedId: string; fileName: string; sizeBytes: number }
export interface BundleStats { docCount: number; fileCount: number; totalBytes: number }
export interface BundleRoot {
  originalId: string
  name: string
  builtin: boolean
  readOnly: boolean
  portablePath: string | null
  originalPath: string | null
}
export interface BundleFile { relPath: string; archivePath: string; size: number; kind: BundleFileKind }
export interface BundleEntry {
  entryId: string
  kind: BundleKind
  archivePrefix: string
  root: BundleRoot
  relPath: string
  files: BundleFile[]
  stats: BundleStats
}
export interface BundleAsset {
  assetId: string
  archivePath: string
  sha256: string
  mime: string
  originalName: string
  width: number | null
  height: number | null
  size: number
}
export interface BundleManifestSummary extends BundleStats {
  schemaVersion: number
  format: string
  createdAt: string
  appVersion: string
  includeAttachments: boolean
  entries: BundleEntry[]
  assets: BundleAsset[]
  entryCount: number
  assetCount: number
}
export interface BundleImportItemPlan extends BundleStats {
  entryId: string
  kind: BundleKind
  sourceName: string
  sourceRootName: string
  sourceBuiltin: boolean
  sourcePortablePath: string | null
  sourceOriginalPath: string | null
  sourceRelPath: string
  mode: BundleTargetMode
  resolvedTargetDir: string
  resolvedMountDir: string
  resolvedRootName: string
  alreadyMountedRootId: string | null
  willMountNewRoot: boolean
  targetExists: boolean
  needsCreateDir: boolean
  homeMapped: boolean
  conflictCount: number
  conflictSamples: string[]
  error: string | null
}
export interface BundleImportPlan {
  planDigest: string
  homeDir: string
  conflictPolicy: ConflictPolicy
  missingDirectories: string[]
  hasConflicts: boolean
  canImport: boolean
  items: BundleImportItemPlan[]
}
export interface BundlePlanRequest {
  source: BundleSource
  conflictPolicy: ConflictPolicy
  targets: BundleEntryTargetRequest[]
}
export interface BundleImportResult {
  backupDir?: string | null
  importedFiles: number
  skippedFiles: number
  overwrittenFiles: number
  renamedFiles: number
  importedAssets: number
  reusedAssets: number
  createdDirs: string[]
  mountedRoots: { id: string; name: string; path: string; newlyMounted: boolean }[]
  firstImportedDocId: string | null
  warnings: string[]
}

export interface PostRoutes {
  bootstrap: [Empty, Bootstrap]
  tree: [Empty, TreeResult]
  'bundle/export': [{ items: BundleExportItem[]; outputPath: string; includeAttachments?: boolean }, BundleExportResult]
  'bundle/inspect': [{ source: BundleSource }, { manifest: BundleManifestSummary; defaultPlan: BundleImportPlan }]
  'bundle/plan': [BundlePlanRequest, BundleImportPlan]
  'bundle/import': [BundlePlanRequest & { createMissingDirs: boolean; planDigest: string }, BundleImportResult]
  'roots/add': [{ path: string; name?: string | null; readOnly?: boolean }, TreeResult & { root: Root }]
  'roots/update': [{ rootId: string; name?: string; readOnly?: boolean }, TreeResult & { root: Root }]
  'roots/remove': [{ rootId: string }, TreeResult]
  'prefs/update': [PrefsPatch, { workspace: Workspace }]
  search: [SearchQuery, SearchResult]
  tags: [{ rootId?: string | null }, { tags: Tag[] }]
  tasks: [TaskQuery, TaskResult]
  'doc/read': [DocId & { imagePath?: string | null }, DocumentResult | { image: string }]
  'assets/upload': [DocId & { filename: string; contentBase64: string; originalSize?: number }, UploadAssetResult]
  'assets/list': [Empty, AssetsListResult]
  'assets/trash': [{ ids: string[]; force?: boolean }, AssetMutationResult]
  'assets/restore': [{ ids: string[] }, AssetMutationResult]
  'assets/delete': [{ ids: string[] }, AssetMutationResult]
  'assets/cleanup': [{ mode: 'trash_unreferenced' | 'empty_trash'; excludeIds?: string[] }, AssetMutationResult]
  'doc/check': [DocId, DocCheck]
  'doc/save': [DocId & { version: string; text: string; confirmEmpty?: boolean }, DocumentResult]
  'doc/external/close': [DocId & { generation?: number }, { ok: true; closed: boolean }]
  'doc/create': [{ rootId: string; name: string; folderPath?: string; content?: string }, WithTree & { doc: DocumentDto }]
  'doc/folder': [{ rootId: string; name: string; parentPath?: string }, WithTree & { folderPath: string }]
  'doc/rename': [DocId & { newName: string }, DocRelocation]
  'doc/move': [DocId & { targetFolder: string }, DocRelocation]
  'doc/delete': [DocId & { version: string }, WithTree & { deletedDocId: string; trashItem: TrashItem }]
  'folder/inspect': [FolderLocation, RemovedCount & { documents: number }]
  'folder/rename': [FolderLocation & { newName: string }, FolderRelocation]
  'folder/move': [FolderLocation & { targetFolder: string }, FolderRelocation]
  'folder/delete': [FolderLocation, WithTree & { deletedFolderPath: string; deletedDocIds: string[]; trashItem: TrashItem; removedCount: RemovedCount }]
  'doc/history': [DocId, DocId & { snapshots: Snapshot[] }]
  'doc/preview': [DocId & { snapshotId: string; includeUnified?: boolean },
    { snapshotId: string; version: string; currentVersion: string; readonly: boolean; text: string; diff: Diff }]
  'doc/diff': [DocId & { draftText: string }, DocId & { version: string; diff: Diff }]
  'doc/restore': [DocId & { version: string; snapshotId: string; confirmEmpty?: boolean }, DocumentResult]
  'doc/backlinks': [DocId, DocId & { backlinks: Backlink[] }]
  'doc/resolve-link': [{ target: string; fromDocId?: string | null }, { resolvedDocId: string | null; candidates: LinkCandidate[] }]
  'trash/list': [Empty, { items: TrashItem[] }]
  'trash/restore': [TrashRestore, WithTree & { restoredPath: string; restoredDocId: string | null; trashCount: number }]
  'trash/delete': [{ id: string }, { deletedId: string; trashCount: number; recycledAssets?: number; recycleWarning?: string }]
  'trash/empty': [Empty, { removedCount: number; trashCount: number; recycledAssets?: number; recycleWarning?: string }]
  'dialog/pick-folder': [Empty, { path: string | null }]
  'system/reveal': [{ docId?: string | null; rootId?: string | null; folderPath?: string | null }, { ok: true }]
}
