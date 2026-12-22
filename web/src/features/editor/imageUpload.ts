import type { ApiClient } from '../../api/client'
import type { DocKind, UploadAssetResult } from '../../types/api'

export const IMAGE_LIMIT = 10 * 1024 * 1024
export const MAX_IMAGE_EDGE = 2560
export const ASSET_URI_PATTERN = /folio-asset:\/\/([0-9a-f]{16}\.(?:png|jpe?g|gif|webp))/g

const SUPPORTED_MIME = /^image\/(png|jpeg|gif|webp)$/i
const CONVERTIBLE_MIME = /^image\/(bmp|tiff|x-tiff|heic|heif|avif)$/i
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|tiff?|heic|heif|avif)$/i

export function supportsImages(kind: DocKind | undefined): boolean {
  return kind === 'markdown' || kind === 'structured-txt'
}

export function extractAssetIds(text: string): string[] {
  const ids = new Set<string>()
  for (const match of text.matchAll(ASSET_URI_PATTERN)) ids.add(match[1])
  return [...ids]
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function isImageFile(file: File): boolean {
  return file.type.startsWith('image/') || IMAGE_EXT.test(file.name)
}

export function imageFiles(transfer: DataTransfer | null): File[] {
  if (!transfer) return []
  const picked: File[] = []
  const seen = new Set<string>()
  const push = (file: File | null | false) => {
    if (!file || !isImageFile(file)) return
    const key = `${file.name}:${file.size}:${file.type}:${file.lastModified}`
    if (seen.has(key)) return
    seen.add(key)
    picked.push(file)
  }
  for (const file of Array.from(transfer.files ?? [])) push(file)
  if (!picked.length) {
    for (const item of Array.from(transfer.items ?? [])) {
      if (item.kind === 'file') push(item.getAsFile())
    }
  }
  return picked
}

function replaceExtension(name: string, ext: string): string {
  const clean = name.trim() || '截图'
  return /\.[a-z0-9]+$/i.test(clean) ? clean.replace(/\.[a-z0-9]+$/i, '.' + ext) : `${clean}.${ext}`
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality?: number): Promise<Blob | null> {
  return new Promise(resolve => {
    try {
      canvas.toBlob(blob => resolve(blob), mime, quality)
    } catch {
      resolve(null)
    }
  })
}

function hasTransparency(ctx: CanvasRenderingContext2D, width: number, height: number): boolean {
  try {
    const data = ctx.getImageData(0, 0, width, height).data
    const pixels = width * height
    const step = Math.max(1, Math.floor(pixels / 4000))
    for (let p = 0; p < pixels; p += step) {
      if (data[p * 4 + 3] < 255) return true
    }
    return false
  } catch {
    return true
  }
}

async function decodeImage(file: File): Promise<{ source: CanvasImageSource; width: number; height: number; close(): void } | null> {
  if (typeof document === 'undefined' || typeof createImageBitmap !== 'function') return null
  try {
    const bitmap = await createImageBitmap(file)
    return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() }
  } catch {
    return null
  }
}

async function optimizeImage(file: File): Promise<{ blob: Blob; filename: string; originalSize: number }> {
  const originalSize = file.size
  const supported = SUPPORTED_MIME.exec(file.type)?.[1]?.toLowerCase()
  const convertible = CONVERTIBLE_MIME.test(file.type)
  const baseName = file.name.trim() || '截图'

  if (file.type && !supported && !convertible) {
    throw new Error('仅支持 PNG、JPEG、GIF 和 WebP 图片')
  }
  if (!file.type && !IMAGE_EXT.test(baseName)) {
    throw new Error('仅支持 PNG、JPEG、GIF 和 WebP 图片')
  }
  if (originalSize > IMAGE_LIMIT) {
    throw new Error('图片不能超过 10 MiB')
  }

  // Keep animated/static GIFs untouched so animation frames are preserved.
  if (supported === 'gif' || /\.gif$/i.test(baseName)) {
    return { blob: file, filename: replaceExtension(baseName, 'gif'), originalSize }
  }

  // Try client-side resize + WebP/JPEG compression to save disk space and convert TIFF/BMP/HEIC.
  const decoded = await decodeImage(file)
  if (decoded && decoded.width > 0 && decoded.height > 0) {
    try {
      const longest = Math.max(decoded.width, decoded.height)
      const scale = longest > MAX_IMAGE_EDGE ? MAX_IMAGE_EDGE / longest : 1
      const width = Math.max(1, Math.round(decoded.width * scale))
      const height = Math.max(1, Math.round(decoded.height * scale))
      const resized = scale < 1
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d')
      if (ctx) {
        ctx.imageSmoothingEnabled = true
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(decoded.source, 0, 0, width, height)

        const candidates: { blob: Blob; ext: string }[] = []
        const webp = await canvasToBlob(canvas, 'image/webp', 0.86)
        if (webp && webp.type === 'image/webp') candidates.push({ blob: webp, ext: 'webp' })

        if (!candidates.length || !supported) {
          const opaque = !hasTransparency(ctx, width, height)
          if (opaque) {
            const jpeg = await canvasToBlob(canvas, 'image/jpeg', 0.88)
            if (jpeg && jpeg.type === 'image/jpeg') candidates.push({ blob: jpeg, ext: 'jpg' })
          }
          if (resized || !supported || !opaque) {
            const png = await canvasToBlob(canvas, 'image/png')
            if (png && png.type === 'image/png') candidates.push({ blob: png, ext: 'png' })
          }
        }

        candidates.sort((a, b) => a.blob.size - b.blob.size)
        const best = candidates[0]
        if (best && (!supported || resized || best.blob.size < originalSize * 0.96)) {
          return { blob: best.blob, filename: replaceExtension(baseName, best.ext), originalSize }
        }
      }
    } finally {
      decoded.close()
    }
  }

  if (!supported) {
    const ext = /\.(png|jpe?g|gif|webp)$/i.exec(baseName)?.[1]?.toLowerCase()
    if (!ext) throw new Error('仅支持 PNG、JPEG、GIF 和 WebP 图片')
    return { blob: file, filename: baseName, originalSize }
  }
  const filename = /\.(png|jpe?g|gif|webp)$/i.test(baseName)
    ? baseName
    : `${baseName}.${supported === 'jpeg' ? 'jpg' : supported}`
  return { blob: file, filename, originalSize }
}

function readBase64(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
    reader.onerror = () => reject(new Error('无法读取图片'))
    reader.readAsDataURL(blob)
  })
}

export interface UploadedImage {
  markdown: string
  result: UploadAssetResult
  savedPercent: number
}

export async function uploadImageDetailed(
  file: File,
  docId: string,
  readOnly: boolean,
  upload: ApiClient['uploadAsset'],
): Promise<UploadedImage> {
  if (readOnly) throw new Error('当前挂载为只读，无法上传图片')
  const { blob, filename, originalSize } = await optimizeImage(file)
  if (blob.size > IMAGE_LIMIT) throw new Error('图片不能超过 10 MiB')
  const contentBase64 = await readBase64(blob)
  const result = await upload(
    docId,
    filename,
    contentBase64,
    originalSize !== blob.size ? originalSize : undefined,
  )
  const alt = (file.name.trim() || '截图').replace(/[\r\n]/g, '').replace(/[\\[\]]/g, '\\$&')
  const dest = result.markdownPath.startsWith('folio-asset://') && !/[\s()<>]/.test(result.markdownPath)
    ? result.markdownPath
    : `<${result.markdownPath}>`
  const savedPercent = originalSize > 0 && blob.size < originalSize
    ? Math.round(((originalSize - blob.size) / originalSize) * 100)
    : 0
  return { markdown: `![${alt}](${dest})`, result, savedPercent }
}

export async function uploadImage(
  file: File,
  docId: string,
  readOnly: boolean,
  upload: ApiClient['uploadAsset'],
): Promise<string> {
  return (await uploadImageDetailed(file, docId, readOnly, upload)).markdown
}

export function uploadNotice(uploaded: UploadedImage): string | null {
  if (uploaded.result.restored) return '已贴图（从图片回收站恢复复用）'
  if (uploaded.result.deduplicated) return '已贴图（复用已有相同图片）'
  if (uploaded.savedPercent >= 15) return `已贴图（已压缩节省 ${uploaded.savedPercent}% 空间）`
  return null
}
