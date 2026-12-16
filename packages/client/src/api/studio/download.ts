import { getActiveProfileName, getApiKey, getBaseUrlValue } from '../client'
import { saveBlob } from './binary-content'

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function normalizeProfile(profile?: string | null): string | null {
  const value = typeof profile === 'string' ? profile.trim() : ''
  return value || null
}

function hasConventionalExtension(value: string): boolean {
  return /\.[A-Za-z0-9]{1,12}$/.test(value.trim())
}

function extractDownloadPath(filePath: string): string {
  if (filePath.startsWith('/api/studio/files/download?')) {
    try {
      const parsed = new URL(filePath, 'http://localhost')
      return parsed.searchParams.get('path') || filePath
    } catch {
      return filePath
    }
  }

  return filePath.split('?')[0].split('#')[0]
}

function getPathBasename(filePath: string): string {
  const decodedPath = safeDecodeURIComponent(extractDownloadPath(filePath))
  return decodedPath.split(/[\\/]/).pop()?.trim() || ''
}

export function inferDownloadFileName(filePath: string, fileName?: string): string {
  const decodedName = fileName ? safeDecodeURIComponent(fileName).trim() : ''
  if (decodedName && hasConventionalExtension(decodedName)) return decodedName

  const basename = getPathBasename(filePath)
  if (basename && hasConventionalExtension(basename)) return basename

  return decodedName || basename || 'download'
}

/**
 * Construct a download URL with auth token as query parameter.
 * Token is passed via query param because <a> tags cannot set headers.
 */
export function getDownloadUrl(filePath: string, fileName?: string, profile?: string | null): string {
  const base = getBaseUrlValue()

  // Guard: if filePath is already a full download URL, extract the real path
  // to prevent double-wrapping (/api/studio/files/download?path=/api/studio/files/download?path=...)
  if (filePath.startsWith('/api/studio/files/download?')) {
    try {
      const parsed = new URL(filePath, 'http://localhost')
      const realPath = parsed.searchParams.get('path')
      if (realPath) filePath = realPath
    } catch {
      // fall through with original filePath
    }
  }

  // Decode the path first in case it's already encoded (e.g., from AI responses)
  // URLSearchParams will encode it again, so we need to start with decoded text
  const decodedPath = safeDecodeURIComponent(filePath)
  const params = new URLSearchParams({ path: decodedPath })
  if (fileName) {
    const decodedName = inferDownloadFileName(decodedPath, fileName)
    params.set('name', decodedName)
  }
  const explicitProfile = normalizeProfile(profile)
  const profileName = profile === undefined ? getActiveProfileName() : explicitProfile
  if (profileName) params.set('profile', profileName)
  const token = getApiKey()
  if (token) params.set('token', token)
  return `${base}/api/studio/files/download?${params.toString()}`
}

/**
 * Download a file. Uses fetch to detect errors, then creates a blob URL
 * for the browser download. Throws with error message on failure.
 */
export async function downloadFile(filePath: string, fileName?: string, profile?: string | null): Promise<void> {
  const url = getDownloadUrl(filePath, fileName, profile)
  const res = await fetch(url)
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }))
    throw new Error(body.error || `Download failed: ${res.status}`)
  }
  saveBlob(await res.blob(), inferDownloadFileName(filePath, fileName))
}

export async function downloadPreviewImage(src: string, fileName?: string): Promise<void> {
  // Reuse the exact preview URL, including its profile or share scope. Never
  // attach Studio credentials to an external Markdown image.
  const url = new URL(src, document.baseURI)
  const response = await fetch(url)
  if (!response.ok) throw new Error('Image download failed')
  const blob = await response.blob()
  if (blob.type && !blob.type.startsWith('image/') && blob.type !== 'application/octet-stream') {
    throw new Error('Expected an image')
  }

  const names = [fileName]
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    names.push(url.searchParams.get('name') || url.searchParams.get('path') || '', safeDecodeURIComponent(url.pathname))
  }
  const name = names.map(value => value?.split(/[\\/]/).pop()?.trim())
    .find(value => value && /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|ico|tiff?|heic|heif)$/i.test(value))
  // For unnamed data/blob images the browser supplies the extension from the MIME type.
  saveBlob(blob, name || 'image')
}

/**
 * Get preview file content.
 * Throws with error message on failure.
 */
export async function fetchFileText(filePath: string, fileName?: string, profile?: string | null): Promise<string> {
  const url = getDownloadUrl(filePath, fileName, profile)
  const res = await fetch(url)
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }))
    throw new Error(body.error || `Preview failed: ${res.status}`)
  }
  return res.text()
}
