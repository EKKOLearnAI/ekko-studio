import { shallowRef, watch, type Ref } from 'vue'
import type { Attachment } from '@/api/studio/cloud-files'
import { maxAppUpload, validRelativePath } from '@/api/studio/cloud-file-types'

// The database lives in the same Electron partition as the text draft. Only
// user-selected bytes are cached, never a device path, URL or login token.
let opened: Promise<IDBDatabase> | undefined
function database() {
  return opened ||= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('cloud-chat-drafts', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('attachments')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export function useCloudDrafts(selected: Ref<string>, error: (key: string) => void) {
  const attachment = shallowRef<Attachment>()
  let version = 0
  watch(selected, async id => {
    const current = ++version
    attachment.value = undefined
    if (!id) return
    try {
      const db = await database()
      const read = db.transaction('attachments').objectStore('attachments').get(id)
      read.onsuccess = () => { if (current === version) attachment.value = read.result }
      read.onerror = () => { if (current === version) error('files.backendError') }
    } catch { if (current === version) error('files.backendError') }
  }, { flush: 'sync' })

  async function set(file?: File, limit = maxAppUpload) {
    const id = selected.value
    const current = ++version
    if (file && file.size > Math.min(limit, maxAppUpload)) return error('download.fileTooLarge')
    if (file && (!validRelativePath(file.name) || file.name.includes('/'))) return error('download.invalidPath')
    try {
      const value = file && { name: file.name, mediaType: file.type || 'application/octet-stream', bytes: await file.arrayBuffer() }
      if (current !== version) return
      attachment.value = value
      const db = await database()
      if (current !== version) return
      const tx = db.transaction('attachments', 'readwrite')
      if (value) tx.objectStore('attachments').put(value, id)
      else tx.objectStore('attachments').delete(id)
      tx.onabort = () => { if (current === version) error('files.saveFailed') }
    } catch { if (current === version) error('files.saveFailed') }
  }
  return { attachment, set }
}
