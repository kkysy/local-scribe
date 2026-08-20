const SUPPORTED_MEDIA_EXTENSIONS = new Set([
  'wav', 'mp3', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'webm',
  'mp4', 'mkv', 'mov', 'avi', 'mpeg', 'mpg',
])

export function isSupportedMediaFile(file) {
  const name = typeof file === 'string' ? file : file?.name
  if (!name || typeof name !== 'string') return false
  const extension = name.split('.').pop()?.trim().toLowerCase()
  return Boolean(extension && SUPPORTED_MEDIA_EXTENSIONS.has(extension))
}

export function formatFileSize(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value < 0) return '未知大小'
  if (value < 1024 * 1024) return `${Math.max(1, Math.round(value / 1024))} KB`
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`
}
