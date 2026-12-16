import type { ApiClient } from '../../api/client'

export function imageFiles(transfer: DataTransfer | null) {
  if (!transfer) return []
  const files = Array.from(transfer.files ?? [])
  if (!files.length) {
    for (const item of Array.from(transfer.items ?? [])) {
      const file = item.kind === 'file' && item.getAsFile()
      if (file) files.push(file)
    }
  }
  return files.filter(file => file.type.startsWith('image/'))
}

export async function uploadImage(file: File, docId: string, readOnly: boolean, upload: ApiClient['uploadAsset']) {
  if (readOnly) throw new Error('当前挂载为只读，无法上传图片')
  const type = /^image\/(png|jpeg|gif|webp)$/.exec(file.type)?.[1]
  if (!type) throw new Error('仅支持 PNG、JPEG、GIF 和 WebP 图片')
  if (file.size > 10 * 1024 * 1024) throw new Error('图片不能超过 10 MiB')
  const filename = /\.(png|jpe?g|gif|webp)$/i.test(file.name) ? file.name : (file.name || 'image') + '.' + type
  const contentBase64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.onerror = () => reject(new Error('无法读取图片'))
    reader.readAsDataURL(file)
  })
  const { markdownPath } = await upload(docId, filename, contentBase64)
  const alt = filename.replace(/[\r\n]/g, '').replace(/[\\[\]]/g, '\\$&')
  return '![' + alt + '](<' + markdownPath + '>)'
}
