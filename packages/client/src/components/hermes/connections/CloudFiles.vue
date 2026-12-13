<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { NAlert, NButton, NDrawer, NDrawerContent, NEmpty, NProgress, NSpin } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import FolderIcon from '@/components/common/FolderIcon.vue'
import type { WorkspaceInfo } from '@/api/studio/cloud-chat'
import { maxAppUpload, maxPreview, validRelativePath, type FileAction, type FileCommand, type FileResult } from '@/api/studio/cloud-file-types'
import type { SessionSummary } from '@/api/studio/sessions'
import type { FileEntry, FileListResult } from '@/api/studio/workspace-files'
import { saveBlob } from '@/utils/save-blob'

const { info, session } = defineProps<{ info: WorkspaceInfo; session: SessionSummary }>()
const emit = defineEmits<{ request: [command: FileCommand]; close: [] }>()
const { t } = useI18n()
const workspace = session.workspace?.trim() || ''
const lastFolder = 'route:folder:' + JSON.stringify([session.id, workspace])
const picker = ref<HTMLInputElement>()
const listing = shallowRef<FileListResult>()
const pending = shallowRef<{ id: string; op: FileAction['op']; name: string }>()
const error = ref('')
const success = ref(false)
const progress = ref(0)
const preview = shallowRef<{ name: string; text?: string; image?: string }>()
const directory = computed(() => listing.value?.path || '')
const crumbs = computed(() => directory.value ? directory.value.split('/') : [])
const blocked = !info.files ? 'remoteDevices.incompatible' : !workspace ? 'remoteDevices.noWorkspace' : ''

function sizeLabel(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  return (bytes / 1024 / 1024).toFixed(1) + ' MB'
}

function start(op: FileAction['op'], name = '') {
  const id = crypto.randomUUID()
  pending.value = { id, op, name }
  progress.value = 0
  error.value = ''
  success.value = false
  preview.value = undefined
  return id
}

function request(requestId: string, action: FileCommand['action']) {
  emit('request', { type: 'files', sessionId: session.id, workspace, requestId, action })
}

function list(path: string) {
  if (!blocked && !pending.value) request(start('list'), { op: 'list', path })
}

function read(entry: FileEntry, op: 'preview' | 'download') {
  if (pending.value) return
  request(start(op, entry.name), { op, path: entry.path, size: entry.size })
}

async function upload() {
  const file = picker.value?.files?.[0]
  if (!file || !picker.value || pending.value) return
  picker.value.value = ''
  const id = start('upload', file.name)
  const active = () => pending.value?.id === id
  if (!validRelativePath(file.name) || file.name.includes('/')) error.value = 'download.invalidPath'
  if (file.size > Math.min(info.mediaLimit, maxAppUpload)) error.value = 'download.fileTooLarge'
  if (error.value) {
    pending.value = undefined
    return
  }
  const path = directory.value ? directory.value + '/' + file.name : file.name
  try {
    const bytes = await file.arrayBuffer()
    if (active()) request(id, { op: 'upload', path, bytes })
  } catch {
    if (active()) receive(id, { op: 'error', message: 'files.uploadFailed' })
  }
}

function display(name: string, bytes: ArrayBuffer) {
  const raster = /\.(png|jpe?g|webp|gif)$/i.exec(name)
  if (raster) {
    const type = 'image/' + raster[1]!.toLowerCase().replace('jpg', 'jpeg')
    const reader = new FileReader()
    const item = { name }
    preview.value = item
    reader.onload = () => {
      if (preview.value === item) preview.value = { name, image: String(reader.result) }
    }
    reader.onerror = () => { if (preview.value === item) previewError() }
    reader.readAsDataURL(new Blob([bytes], { type }))
  } else {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (text.includes('\0')) throw new Error('binary')
    preview.value = { name, text }
  }
}

function previewError() {
  preview.value = undefined
  error.value = 'files.previewFailed'
}

function receive(id: string, result: FileResult) {
  const item = pending.value
  if (item?.id !== id) return
  if (result.op === 'progress') {
    progress.value = result.total ? Math.floor(100 * result.received / result.total) : 0
    return
  }
  pending.value = undefined
  if (result.op === 'error' && !listing.value && localStorage.getItem(lastFolder)) {
    localStorage.removeItem(lastFolder)
    list('')
  } else if (result.op === 'error') error.value = result.message
  else if (result.op !== item.op) error.value = 'files.backendError'
  else if (result.op === 'list') {
    listing.value = result.listing
    localStorage.setItem(lastFolder, result.listing.path)
  }
  else if (result.op === 'upload') {
    list(directory.value)
    success.value = true
  } else if (result.op === 'download') {
    saveBlob(new Blob([result.bytes], { type: 'application/octet-stream' }), item.name)
  } else {
    try { display(item.name, result.bytes) } catch { previewError() }
  }
}

defineExpose({ receive })
onMounted(() => {
  const saved = localStorage.getItem(lastFolder)
  list(saved && validRelativePath(saved) ? saved : '')
})
onBeforeUnmount(() => {
  if (pending.value) request(pending.value.id, { op: 'cancel' })
  pending.value = preview.value = undefined
})
</script>

<template>
  <NDrawer show width="min(640px, 94vw)" @update:show="emit('close')">
    <NDrawerContent :title="t('files.title')" closable>
      <section class="files">
        <div class="location">
          <strong><bdi>{{ info.name }} · {{ info.machineId.slice(-6) }}</bdi></strong>
          <bdi>{{ info.username }} · {{ info.profile }}</bdi>
          <code>{{ workspace }}</code>
        </div>
        <NAlert v-if="blocked" type="info">{{ t(blocked) }}</NAlert>
        <template v-else>
          <div class="toolbar">
            <nav :aria-label="t('files.tree')">
              <NButton text :disabled="!!pending" @click="list('')">{{ t('files.breadcrumbRoot') }}</NButton>
              <template v-for="(part, index) in crumbs" :key="index">
                <span>/</span>
                <NButton text :disabled="!!pending" @click="list(crumbs.slice(0, index + 1).join('/'))">{{ part }}</NButton>
              </template>
            </nav>
            <NButton size="small" :disabled="!!pending" @click="list(directory)">{{ t('files.refresh') }}</NButton>
            <NButton type="primary" size="small" :disabled="!!pending || !listing" @click="picker?.click()">
              {{ t('files.upload') }}
            </NButton>
            <input ref="picker" type="file" hidden @change="upload" />
          </div>
          <NAlert v-if="success" type="success">{{ t('files.uploadSuccess', { count: 1 }) }}</NAlert>
          <NAlert v-if="error" type="error" role="alert">{{ t(error) }}</NAlert>
          <div v-if="pending" role="status" class="transfer">
            <NSpin size="small" />
            <bdi>{{ pending.name || t('files.loading') }}</bdi>
            <NProgress v-if="pending.name" type="line" :percentage="progress" />
          </div>
          <section v-if="preview" class="preview">
            <div class="toolbar">
              <strong>{{ preview.name }}</strong>
              <NButton text @click="preview = undefined">{{ t('files.closePreview') }}</NButton>
            </div>
            <img v-if="preview.image" :src="preview.image" :alt="preview.name" @error="previewError" />
            <pre v-else>{{ preview.text }}</pre>
          </section>
          <ul v-if="listing?.entries.length" :aria-label="t('files.list')">
            <li v-for="entry in listing.entries" :key="entry.path">
              <button v-if="entry.isDir" class="folder" :disabled="!!pending" @click="list(entry.path)">
                <FolderIcon class="icon" /><bdi>{{ entry.name }}</bdi>
              </button>
              <template v-else>
                <bdi :title="entry.name">{{ entry.name }}</bdi>
                <small>{{ sizeLabel(entry.size) }}</small>
                <NButton text size="small" :disabled="!!pending || entry.size > Math.min(maxPreview, info.mediaLimit)"
                  :title="entry.size > maxPreview ? t('files.downloadInstead') : ''" @click="read(entry, 'preview')">
                  {{ t('files.preview') }}
                </NButton>
                <NButton text size="small" :disabled="!!pending" @click="read(entry, 'download')">
                  {{ t('files.download') }}
                </NButton>
              </template>
            </li>
          </ul>
          <NEmpty v-else-if="listing && !pending" :description="t('files.emptyDir')" />
        </template>
      </section>
    </NDrawerContent>
  </NDrawer>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;
.files, .location { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; overflow-wrap: anywhere; }
.location { gap: 2px; }
.location bdi, small, code { color: $text-secondary; }
.location strong bdi { color: $text-primary; }
.toolbar, nav, li, .folder, .transfer { display: flex; align-items: center; gap: 12px; }
.toolbar { flex-wrap: wrap; justify-content: space-between; }
nav { flex: 1; min-width: 120px; overflow-x: auto; gap: 8px; }
ul { list-style: none; padding: 0; margin: 0; }
li { border-bottom: 1px solid $border-light; min-height: 46px; }
li bdi, .transfer bdi { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.transfer :deep(.n-progress) { width: 40%; }
.folder { width: 100%; padding: 8px 0; border: 0; font: inherit; color: inherit; background: transparent; text-align: start; cursor: pointer; }
.folder:hover { background: var(--bg-hover); }
.icon { width: 18px; height: 18px; }
.preview { border-block: 1px solid $border-light; padding-block: 12px; }
.preview pre, .preview img { max-height: 42vh; max-width: 100%; overflow: auto; margin: 12px auto 0; display: block; }
</style>
