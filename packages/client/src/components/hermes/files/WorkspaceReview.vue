<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { NButton, NCheckbox, NInput, NSelect, NSpin, NVirtualList, useMessage, type InputInst } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import { fetchWorkspaceRunChangeFile, type WorkspaceRunChangeSummary } from '@/api/studio/sessions'
import { useToolPanelStore, type WorkspaceDiffPanelState } from '@/stores/hermes/tool-panel'
import { copyToClipboard } from '@/utils/clipboard'
import { formatReview, prepareReviewRequest, reviewLines, type ReviewComment, type ReviewLine } from '@/utils/hermes/workspace-review'

const props = defineProps<{
  state: WorkspaceDiffPanelState
  change: WorkspaceRunChangeSummary
  composeReview: (sessionId: string, text: string) => boolean
}>()
defineEmits<{ edit: [], close: [] }>()
const { t } = useI18n()
const message = useMessage()
const panel = useToolPanelStore()
const draft = computed(() => panel.reviewFor(props.change)!)
const index = computed(() => props.change.files.findIndex(f => f.id === props.state.file.id))
const file = computed(() => props.change.files[index.value]!)
const options = computed(() => props.change.files.map(f => ({
  label: draft.value.viewed.has(f.id) ? t('codeReview.viewed') + ' · ' + f.path : f.path,
  value: f.id,
})))
const rows = computed(() => {
  const lines = reviewLines(props.state.patch)
  const start = lines.findIndex(line => line.text.startsWith('@@ '))
  return start > 0 ? lines.slice(start) : lines
})
const preparing = ref(false)
let disposed = false
onBeforeUnmount(() => { disposed = true })
const list = ref<InstanceType<typeof NVirtualList> | null>(null)
const input = ref<InputInst | null>(null)
const selection = ref<{ line?: ReviewLine } | null>(null)
const showComments = ref(false)
const comments = computed(() => draft.value.comments.filter(note => note.body.trim()))
const byLine = computed(() => new Map(draft.value.comments
  .filter(note => note.fileId === file.value.id).map(note => [note.line?.key, note])))
const selectedNote = computed(() => byLine.value.get(selection.value?.line?.key))

watch(() => props.state, () => {
  selection.value = null
  showComments.value = false
}, { flush: 'sync' })

function location(line: ReviewLine) {
  return line.newLine == null
    ? t('codeReview.oldLine', { line: line.oldLine })
    : t('codeReview.newLine', { line: line.newLine })
}

function selectFile(id: number) {
  const target = props.change.files.find(f => f.id === id)
  if (target) return panel.openWorkspaceDiff(target, props.change)
}

function toggleViewed(checked: boolean) {
  if (checked) draft.value.viewed.add(file.value.id)
  else draft.value.viewed.delete(file.value.id)
}

async function annotate(line?: ReviewLine) {
  showComments.value = false
  selection.value = { line }
  await nextTick()
  if (line) {
    const index = rows.value.findIndex(row => row.key === line.key)
    if (index !== -1) list.value?.scrollTo({ index })
  }
  input.value?.focus()
}

async function jumpTo(note: ReviewComment) {
  if (note.fileId !== file.value.id) {
    const change = props.change
    await selectFile(note.fileId)
    if (disposed || panel.workspaceDiff?.change !== change || panel.workspaceDiff.file.id !== note.fileId) return
  }
  await annotate(note.line)
}

// Keep unsent notes in memory, including when the panel is closed or the user switches files.
function writeNote(body: string) {
  if (!selection.value) return
  const note = selectedNote.value
  if (!body) {
    if (note) draft.value.comments.splice(draft.value.comments.indexOf(note), 1)
  } else if (note) {
    note.body = body
  } else {
    draft.value.comments.push({ fileId: file.value.id, line: selection.value.line, body })
  }
}

async function copyPatch() {
  if (await copyToClipboard(props.state.patch)) message.success(t('common.copied'))
  else message.error(t('chat.copyFailed'))
}

async function compose() {
  if (preparing.value) return
  const { state, change } = props
  const hasNotes = comments.value.length > 0
  let text: string
  if (hasNotes) {
    text = formatReview(change, comments.value, t('codeReview.feedback'), location)
  } else {
    preparing.value = true
    try {
      text = await prepareReviewRequest(change, async target => {
        if (disposed || panel.workspaceDiff !== state) return null
        if (state.file.id === target.id && state.patch) return state.patch
        const detail = await fetchWorkspaceRunChangeFile(change.session_id, change.change_id, target.id)
        return detail?.patch || null
      }, {
        request: t('codeReview.request'), partial: t('codeReview.partial'),
        binary: t('chat.binaryFileDiffUnavailable'), unavailable: t('chat.diffUnavailable'),
      })
    } finally {
      preparing.value = false
    }
    if (disposed || panel.workspaceDiff !== state || comments.value.length) return
  }
  if (!props.composeReview(props.change.session_id, text)) {
    message.warning(t('codeReview.wrongSession'))
    return
  }
  if (hasNotes) draft.value.comments = []
  selection.value = null
  showComments.value = false
  message.success(t('codeReview.inserted'))
}
</script>

<template>
  <section class="workspace-review" :aria-label="t('codeReview.title')">
    <header class="review-heading">
      <div class="review-row">
        <NSelect size="small" filterable :options="options" :value="file.id" :title="file.path" @update:value="selectFile" />
        <NButton size="small" quaternary :aria-label="t('codeReview.previous')" :title="t('codeReview.previous')"
          :disabled="index === 0" @click="selectFile(change.files[index - 1]!.id)">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg>
        </NButton>
        <NButton size="small" quaternary :aria-label="t('codeReview.next')" :title="t('codeReview.next')"
          :disabled="index === change.files.length - 1" @click="selectFile(change.files[index + 1]!.id)">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
        </NButton>
        <NButton size="small" quaternary :aria-label="t('files.closePreview')" :title="t('files.closePreview')" @click="$emit('close')">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M6 18 18 6"/></svg>
        </NButton>
      </div>
      <div class="review-row controls">
        <NCheckbox :checked="draft.viewed.has(file.id)" @update:checked="toggleViewed">
          {{ t('codeReview.viewed') }} {{ draft.viewed.size }}/{{ change.files.length }}
        </NCheckbox>
        <span class="stats" dir="ltr"><span class="added">+{{ file.additions }}</span> <span class="removed">-{{ file.deletions }}</span></span>
        <NButton size="tiny" quaternary :disabled="!state.patch" @click="copyPatch">{{ t('common.copy') }}</NButton>
        <NButton size="tiny" quaternary :disabled="file.binary || file.change_type === 'deleted'" @click="$emit('edit')">{{ t('common.edit') }}</NButton>
        <NButton size="tiny" secondary @click="annotate()">{{ t('codeReview.fileNote') }}</NButton>
      </div>
      <div v-if="file.truncated || change.truncated" class="review-warning" role="status">{{ t('codeReview.partial') }}</div>
    </header>
    <div v-if="state.loading" class="review-empty"><NSpin size="small" /></div>
    <div v-else-if="file.binary || state.unavailable" class="review-empty">
      {{ t(file.binary ? 'chat.binaryFileDiffUnavailable' : 'chat.diffUnavailable') }}
      <NButton v-if="!file.binary" size="small" @click="selectFile(file.id)">{{ t('common.retry') }}</NButton>
    </div>
    <NVirtualList v-else :key="file.id" ref="list" class="review-patch" :items="rows" :item-size="26" item-resizable>
      <template #default="{ item: line }">
        <div v-if="line.oldLine == null && line.newLine == null" :key="line.key" class="patch-meta" dir="ltr">{{ line.text }}</div>
        <div v-else :key="line.key" dir="ltr" class="patch-row"
          :class="{ addition: line.oldLine == null, deletion: line.newLine == null, selected: selection?.line?.key === line.key }">
          <button type="button" class="gutter" :aria-label="t('codeReview.noteAt', { location: location(line) })"
            :title="byLine.get(line.key)?.body || t('codeReview.noteAt', { location: location(line) })"
            :class="{ annotated: byLine.has(line.key) }" @click="annotate(line)">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path v-if="byLine.has(line.key)" d="M4 4h16v13H9l-5 4Z M8 9h8m-8 4h5"/>
              <path v-else d="M5 12h14M12 5v14"/>
            </svg>
            <span>{{ line.oldLine }}</span><span>{{ line.newLine }}</span>
          </button>
          <code>{{ line.text }}</code>
          <button v-if="byLine.get(line.key)?.body.trim() && selection?.line?.key !== line.key"
            type="button" class="line-comment" dir="auto" @click="annotate(line)">{{ byLine.get(line.key)?.body }}</button>
        </div>
      </template>
    </NVirtualList>
    <footer class="review-footer">
      <div v-if="selection" class="annotation">
        <div class="review-row">
          <strong>{{ selection.line ? location(selection.line) : t('codeReview.fileNote') }}</strong>
          <code class="excerpt" dir="ltr">{{ selection.line?.text || file.path }}</code>
          <NButton v-if="selectedNote" quaternary size="tiny" type="error" @click="writeNote(''); selection = null">{{ t('common.delete') }}</NButton>
          <NButton size="tiny" @click="selection = null">{{ t('codeReview.done') }}</NButton>
        </div>
        <NInput ref="input" type="textarea" :value="selectedNote?.body || ''" :autosize="{ minRows: 2, maxRows: 4 }"
          :placeholder="t('codeReview.placeholder')" :aria-label="t('codeReview.placeholder')"
          @update:value="writeNote" @keydown.esc.stop="selection = null"/>
      </div>
      <div v-if="showComments && comments.length" class="comment-list">
        <button v-for="note in comments" :key="note.fileId + ':' + note.line?.key" type="button" @click="jumpTo(note)">
          <strong>{{ change.files.find(f => f.id === note.fileId)?.path }} {{ note.line ? location(note.line) : '' }}</strong>
          <span>{{ note.body }}</span>
        </button>
      </div>
      <div class="review-row controls">
        <NButton v-if="comments.length" quaternary size="small" :aria-expanded="showComments"
          @click="selection = null; showComments = !showComments">{{ t('codeReview.comments', { count: comments.length }) }}</NButton>
        <span v-else class="hint">{{ t('codeReview.hint') }}</span>
        <NButton size="small" :loading="preparing" :type="comments.length ? 'primary' : 'default'" @click="compose">
          {{ t(comments.length ? 'codeReview.insert' : 'codeReview.ask') }}
        </NButton>
      </div>
    </footer>
  </section>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.workspace-review {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
  color: $text-primary;
  font-size: 13px;
  svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
}

.review-heading, .review-footer {
  display: grid;
  gap: 8px;
  padding: 10px 12px;
  min-width: 0;
  grid-template-columns: minmax(0, 1fr);
}
.review-heading { border-bottom: 1px solid $border-color; }
.review-footer { border-top: 1px solid $border-color; max-height: 50%; overflow: auto; }
.review-row {
  display: flex;
  align-items: center;
  gap: 6px;
  .n-select { min-width: 0; flex: 1; }
}
.controls {
  flex-wrap: wrap;
  font-variant-numeric: tabular-nums;
  > :last-child { margin-inline-start: auto; }
}
.stats { font-family: $font-code; font-size: 12px; }
.added { color: $success; }
.removed { color: $error; }
.review-warning { color: $text-secondary; font-size: 12px; }
.review-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-direction: column;
  gap: 12px;
  color: $text-secondary;
}
.review-empty, .review-patch { flex: 1; min-height: 0; }
.patch-row, .patch-meta {
  font: 13px/20px var(--font-code, $font-code);
  min-height: 26px;
  padding: 3px 12px;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  tab-size: 2;
}
.patch-meta { color: $text-secondary; border-bottom: 1px solid $border-light; }
.patch-row {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  padding-left: 0;
  code { font: inherit; padding-left: 10px; }
  &.addition { background: color-mix(in srgb, $success 11%, transparent); }
  &.deletion { background: color-mix(in srgb, $error 11%, transparent); }
  &.addition .gutter:not(.annotated, :hover, :focus-visible) { color: $success; }
  &.deletion .gutter:not(.annotated, :hover, :focus-visible) { color: $error; }
  &:hover, &.selected { box-shadow: inset 0 0 0 1px $accent-primary; }
}
.gutter {
  display: grid;
  grid-template-columns: 16px minmax(3.5ch, max-content) minmax(3.5ch, max-content);
  gap: 4px;
  text-align: right;
  align-items: center;
  align-self: start;
  font: inherit;
  cursor: pointer;
  user-select: none;
  background: transparent;
  margin: -3px 0;
  padding: 3px 8px;
  border: none;
  border-right: 1px solid $border-light;
  color: $text-secondary;
  &:hover, &.annotated, &:focus-visible { background: $accent-primary; color: $bg-card; }
  span { min-width: max-content; }
  @media (hover: hover) {
    &:not(.annotated, :focus-visible) svg { visibility: hidden; }
    .patch-row:hover &:not(.annotated) svg { visibility: visible; }
  }
}
.line-comment {
  grid-column: 1 / -1;
  margin: 4px 0 4px 10px;
  padding: 6px 10px;
  text-align: start;
  color: $text-primary;
  font: 13px/1.5 var(--font-body, sans-serif);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  background: transparent;
  border: 1px solid $border-color;
  border-radius: var(--radius-component, 6px);
  cursor: pointer;
  &:hover { background: var(--bg-hover); }
}
.hint { color: $text-secondary; font-size: 12px; flex: 1 1 120px; }
.annotation { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
.excerpt {
  color: $text-secondary;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
}
.comment-list {
  max-height: 24vh;
  overflow: auto;
  button {
    display: grid;
    gap: 4px;
    width: 100%;
    padding: 8px;
    border: 0;
    border-bottom: 1px solid $border-light;
    background: transparent;
    color: inherit;
    text-align: start;
    overflow-wrap: anywhere;
    cursor: pointer;
    &:hover { background: var(--bg-hover); }
    span { white-space: pre-wrap; }
  }
}
</style>
