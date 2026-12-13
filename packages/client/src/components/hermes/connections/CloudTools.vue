<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { NAlert, NButton, NCheckbox, NEmpty, NInput, NPopconfirm, NSelect, NSpin, NTag } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import { completeTasks, createTask, listBoards, listTasks, type KanbanTask } from '@/api/hermes/kanban'
import { getNavigationSettings, saveNavigationSettings } from '@/api/studio/navigation'
import { listWorkflows, runWorkflowNow, stopWorkflowRun, approveWorkflowNode, type WorkflowRecord } from '@/api/studio/workflows'
import type { WorkflowRuntimeStatus } from '@/api/studio/workflow-socket'
import { pluginList, pluginRequest, type PluginSnapshot } from '@/api/studio/plugins'
import { BUILTIN_NAVIGATION_IDS } from '../../../../../shared/navigation-settings'
import { subscribe } from '@/api/studio/cloud-service-client'
import type { WorkspaceInfo } from '@/api/studio/cloud-chat'
import CloudGroup from './CloudGroup.vue'

const { info, page } = defineProps<{ info: WorkspaceInfo; page: 'kanban' | 'workflow' | 'settings' | 'groupChat' | 'plugins' }>()
const { t, te } = useI18n()
const busy = ref(false)
const error = ref('')
const boards = shallowRef<{ label: string; value: string }[]>([])
const tasks = shallowRef<KanbanTask[]>([])
const board = ref(localStorage.getItem('route:board') || '')
const title = ref('')
const workflows = shallowRef<WorkflowRecord[]>([])
const statuses = ref<Record<string, WorkflowRuntimeStatus>>({})
const plugins = shallowRef<PluginSnapshot>()
const navigation = ref<string[]>([])
const saved = ref(false)
let channel: ReturnType<typeof subscribe> | undefined
let disposed = false
let timer: ReturnType<typeof setInterval>

function label(key: string) {
  const name = key === 'group' ? 'groupChat' : key
  return te('sidebar.' + name) ? t('sidebar.' + name) : key
}
function state(id: string) { return statuses.value[id] }
function status(data: WorkflowRuntimeStatus) {
  if (!data?.workflowId || !workflows.value.some(w => w.id === data.workflowId)) return
  const old = state(data.workflowId)
  if (!old || old.updatedAt <= data.updatedAt) statuses.value[data.workflowId] = data
}

async function load() {
  if (page === 'kanban') {
    const result = await listBoards()
    if (disposed) return
    boards.value = result.map(item => ({ label: item.name, value: item.slug }))
    if (!result.some(item => item.slug === board.value)) board.value = result.find(item => item.is_current)?.slug || result[0]?.slug || ''
    tasks.value = await listTasks({ board: board.value || undefined })
  } else if (page === 'workflow') {
    workflows.value = (await listWorkflows(info.profile)).filter(w => w.profile === info.profile)
    if (disposed) return
    channel?.close()
    channel = subscribe('workflow', (event, data) => {
      if (event === 'workflow.status.updated') status(data as WorkflowRuntimeStatus)
      if (['disconnect', 'connect_error', 'workflow.status.error'].includes(event)) error.value = 'remoteDevices.failed'
    })
    const reply = await channel.call<{ ok: boolean; data: { statuses: WorkflowRuntimeStatus[] } }>('workflow.status.subscribe', { profile: info.profile })
    if (!reply?.ok) throw new Error('unavailable')
    for (const item of reply.data.statuses) status(item)
  } else if (page === 'plugins') plugins.value = await pluginList()
  else if (page === 'settings') navigation.value = (await getNavigationSettings()).items
}

async function run(action?: () => Promise<unknown>) {
  if (busy.value || disposed) return
  busy.value = true
  error.value = ''
  saved.value = false
  try {
    if (action) await action()
    if (!disposed) await load()
    if (action) saved.value = true
  } catch (cause) {
    error.value = cause instanceof Error && cause.message === 'http_403' ? 'remoteDevices.incompatible' : 'remoteDevices.failed'
  } finally { busy.value = false }
}

function choose(value: string) {
  board.value = value
  tasks.value = []
  localStorage.setItem('route:board', value)
  void run()
}
function add() {
  if (!title.value.trim()) return
  void run(async () => {
    await createTask({ title: title.value.trim() }, { board: board.value || undefined })
    title.value = ''
  })
}
function setItem(key: string, enabled: boolean) {
  navigation.value = enabled ? [...navigation.value, key] : navigation.value.filter(id => id !== key)
  saved.value = false
}

onMounted(() => {
  void run()
  if (page === 'kanban') timer = setInterval(() => { if (!document.hidden && !busy.value) void run() }, 20000)
})
onBeforeUnmount(() => { disposed = true; clearInterval(timer); channel?.close() })
</script>

<template>
  <section class="tools">
    <header>
      <strong>{{ t('sidebar.' + page) }} · {{ info.name }}</strong>
      <NButton v-if="page !== 'groupChat'" size="small" :loading="busy" @click="run()">{{ t('common.refresh') }}</NButton>
    </header>
    <NAlert v-if="error" type="error">{{ t(error) }}</NAlert>
    <NAlert v-if="saved" type="success">{{ t('common.saved') }}</NAlert>
    <CloudGroup v-if="page === 'groupChat'" :info="info" />
    <template v-if="page === 'kanban'">
      <NSelect v-if="boards.length" :value="board" :options="boards" :disabled="busy" @update:value="choose" />
      <form @submit.prevent="add">
        <NInput v-model:value="title" :placeholder="t('kanban.createTask')" :disabled="busy" />
        <NButton attr-type="submit" :disabled="busy || !title.trim()">{{ t('common.create') }}</NButton>
      </form>
      <NEmpty v-if="!tasks.length && !busy" :description="t('kanban.noTasks')" />
      <article v-for="item in tasks" :key="item.id">
        <NTag size="small">{{ t('kanban.columns.' + item.status) }}</NTag>
        <div class="detail"><strong>{{ item.title }}</strong><small>{{ item.assignee }}</small><p>{{ item.body }}</p></div>
        <NPopconfirm v-if="!['done', 'archived'].includes(item.status)" @positive-click="run(() => completeTasks([item.id], undefined, { board }))">
          <template #trigger><NButton :disabled="busy" size="small">{{ t('kanban.action.complete') }}</NButton></template>
          {{ t('kanban.action.complete') }} · {{ item.title }}
        </NPopconfirm>
      </article>
    </template>
    <template v-if="page === 'workflow'">
      <NEmpty v-if="!workflows.length && !busy" :description="t('common.noData')" />
      <article v-for="flow in workflows" :key="flow.id">
        <div class="detail">
          <strong>{{ flow.name }}</strong><small>{{ flow.workspace }}</small>
          <div v-for="pending in state(flow.id)?.pendingApprovals" :key="pending.executionId" class="approval">
            <span>{{ pending.nodeId }}</span>
            <NButton v-for="yes in [false, true]" :key="String(yes)" :disabled="busy" size="small"
              @click="run(() => approveWorkflowNode(flow.id, state(flow.id)!.runId!, pending.nodeId, yes, pending.executionId, info.profile))">
              {{ t(yes ? 'chat.approvalAgree' : 'chat.approvalDeny') }}
            </NButton>
          </div>
        </div>
        <NTag size="small">{{ t('workflow.status.' + (state(flow.id)?.status || 'idle')) }}</NTag>
        <NButton v-if="state(flow.id)?.runId && ['running', 'queued', 'pending_approval'].includes(state(flow.id)!.status)"
          :disabled="busy" @click="run(() => stopWorkflowRun(flow.id, state(flow.id)!.runId!))">{{ t('common.stop') }}</NButton>
        <NPopconfirm v-else @positive-click="run(() => runWorkflowNow(flow.id))">
          <template #trigger><NButton :disabled="busy || !!error">{{ t('common.start') }}</NButton></template>
          {{ t('common.start') }} · {{ info.name }} · {{ flow.name }}
        </NPopconfirm>
      </article>
    </template>
    <template v-if="page === 'settings'">
      <strong>{{ t('navigation.title') }}</strong>
      <span>{{ t('navigation.description') }}</span>
      <NCheckbox v-for="key in BUILTIN_NAVIGATION_IDS" :key="key" :disabled="busy || !!error"
        :checked="navigation.includes(key)" @update:checked="setItem(key, $event)">{{ label(key) }}</NCheckbox>
      <NButton :disabled="busy || !!error" @click="run(() => saveNavigationSettings({ items: navigation }))">{{ t('common.save') }}</NButton>
    </template>
    <template v-if="page === 'plugins'">
      <NEmpty v-if="!plugins?.plugins.length && !busy" :description="t('studioPlugins.empty')" />
      <article v-for="item in plugins?.plugins" :key="item.manifest.id">
        <div class="detail"><strong>{{ item.manifest.name }} · {{ item.manifest.version }}</strong><small>{{ item.manifest.id }}</small></div>
        <NTag size="small">{{ t('studioPlugins.' + item.status) }}</NTag>
        <NPopconfirm @positive-click="run(() => pluginRequest(undefined, '/' + item.manifest.id, { enabled: !item.enabled, revision: plugins!.revision }, 'PATCH'))">
          <template #trigger><NButton :disabled="busy">{{ t(item.enabled ? 'common.disable' : 'common.enable') }}</NButton></template>
          <div class="confirm">{{ info.name }} · {{ item.manifest.name }}<p v-if="!item.enabled">{{ t('studioPlugins.thirdPartyRisk') }}</p></div>
        </NPopconfirm>
      </article>
    </template>
    <NSpin v-if="busy" size="small" />
  </section>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;
.tools { display: flex; flex-direction: column; gap: 16px; overflow: auto; height: 100%; }
header, article, form, .approval { display: flex; align-items: center; gap: 12px; }
header { justify-content: space-between; }
article { padding-block: 12px; border-bottom: 1px solid $border-light; }
.detail { display: grid; gap: 4px; min-width: 0; flex: 1; overflow-wrap: anywhere; }
small { color: $text-secondary; }
.confirm { max-width: 340px; }
p { margin: 0; white-space: pre-wrap; }
</style>
