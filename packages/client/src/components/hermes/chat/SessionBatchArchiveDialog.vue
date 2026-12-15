<script setup lang="ts">
import { computed, ref } from 'vue'
import { NButton, NModal, useMessage } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import { batchArchiveSessions } from '@/api/studio/sessions'
import { archiveTargetKey, type ArchiveStatus, type ArchiveTarget } from '../../../../../shared/session-archive'

export type ArchiveItem = ArchiveTarget & {
  title: string
  blocked?: 'global_agent' | 'not_found'
}

const props = defineProps<{ items: ArchiveItem[] }>()
const emit = defineEmits<{ close: []; archived: [targets: ArchiveTarget[]] }>()
const { t } = useI18n()
const message = useMessage()
const pending = ref(false)
const completed = ref<number | null>(null)
const eligible = computed(() => props.items.filter(item => !item.blocked))
const problems = ref(props.items.filter(item => item.blocked).map(item => ({
  item, reason: reasonFor(item.blocked),
})))

function reasonFor(status?: ArchiveStatus) {
  switch (status) {
    case 'global_agent': return t('chat.archiveGlobalAgent')
    case 'not_found': return t('chat.archiveUnavailable')
    case 'forbidden': return t('chat.archiveForbidden')
    case 'failed': return t('chat.archiveWriteFailed')
    default: return t('chat.archiveUnconfirmed')
  }
}

function close() {
  if (!pending.value) emit('close')
}

async function confirm() {
  if (pending.value || completed.value !== null || !eligible.value.length) return
  pending.value = true
  const successes: ArchiveTarget[] = []
  const targets = eligible.value.map(({ id, profile }) => ({ id, profile }))
  try {
    const results = await batchArchiveSessions(targets)
    const statuses = new Map(results.map(result => [archiveTargetKey(result), result.status]))
    for (const item of eligible.value) {
      const status = statuses.get(archiveTargetKey(item))
      if (status === 'archived' || status === 'already_archived') successes.push(item)
      else problems.value.push({ item, reason: reasonFor(status) })
    }
  } catch (error) {
    const reason = error instanceof Error ? `${reasonFor()} (${error.message})` : reasonFor()
    for (const item of eligible.value) problems.value.push({ item, reason })
  } finally {
    pending.value = false
  }
  completed.value = successes.length
  if (successes.length) emit('archived', successes)
  if (!problems.value.length) {
    message.success(t('chat.batchArchiveSuccess', { count: successes.length }))
    close()
  }
}
</script>

<template>
  <NModal
    :show="true" preset="dialog" :title="t('chat.archiveSession')" :show-icon="false"
    :mask-closable="!pending" :close-on-esc="!pending" :closable="!pending"
    @update:show="show => { if (!show) close() }"
  >
    <div v-if="!eligible.length">{{ t('chat.selectedSessions', { count: items.length }) }}</div>
    <div v-else-if="completed === null">
      {{ t('chat.confirmBatchArchive', { selected: items.length, count: eligible.length }) }}
    </div>
    <div v-else role="status">{{ t('chat.batchArchiveResult', { count: completed, failed: problems.length }) }}</div>
    <ul v-if="problems.length" class="archive-problems">
      <li v-for="{ item, reason } in problems" :key="archiveTargetKey(item)">
        <strong dir="auto">{{ item.title || item.id }}</strong>
        <span class="archive-identity">{{ item.profile }}{{ item.title ? ' · ' + item.id : '' }}</span>
        <div>{{ reason }}</div>
      </li>
    </ul>
    <template #action>
      <template v-if="completed === null && eligible.length">
        <NButton :disabled="pending" @click="close">{{ t('common.cancel') }}</NButton>
        <NButton type="primary" :aria-label="t('chat.archiveSession')" :aria-busy="pending" :loading="pending" :disabled="pending" @click="confirm">
          {{ t('chat.archiveSession') }}
        </NButton>
      </template>
      <NButton v-else @click="close">{{ t('common.close') }}</NButton>
    </template>
  </NModal>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;
.archive-problems {
  max-height: 40vh;
  overflow: auto;
  padding-inline-start: 1.25em;
  overflow-wrap: anywhere;
  li + li { margin-top: 0.75em; }
}
.archive-identity {
  display: block;
  font-size: 0.9em;
  color: $text-secondary;
}
</style>
