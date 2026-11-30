<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { NAlert, NButton, NPopconfirm, NTag, useMessage } from 'naive-ui'
import type { RouteLocationRaw } from 'vue-router'
import { isStoredSuperAdmin } from '@/api/client'
import {
  getStudioAgentUpdatePolicy,
  listStudioAgents,
  setStudioAgentUpdatePolicy,
  studioAgentAction,
  type AgentUpdate,
  type AgentUpdatePolicyState,
  type StudioAgent,
} from '@/api/studio/agents'
import { syncPluginAgentOptions } from '@/utils/agent-options'
import { chatSessionAgentAvatar } from '@/utils/chat-agent-avatar'
import AgentManagerCard from '@/components/coding-agents/AgentManagerCard.vue'
import AgentAutoUpdateControl from '@/components/coding-agents/AgentAutoUpdateControl.vue'
import type { AgentFilterMode } from '@/components/coding-agents/agent-manager-types'

const props = withDefaults(defineProps<{
  filter?: AgentFilterMode
  query?: string
  showSectionHeader?: boolean
}>(), {
  filter: 'all',
  query: '',
  showSectionHeader: false,
})

const emit = defineEmits<{
  counts: [payload: { total: number; installed: number; uninstalled: number; visible: number }]
}>()

const router = useRouter()
const { t } = useI18n()
const message = useMessage()

const agents = ref<StudioAgent[]>([])
const error = ref('')
const busy = ref('')
const busyAction = ref('')
const updates = ref<Record<string, AgentUpdate>>({})
const policies = ref<Record<string, AgentUpdatePolicyState>>({})
const rechecking = ref(false)
const policyChanging = ref(false)
let policySequence = 0

function formatVersion(version: string) {
  const value = version.trim()
  return value ? (/^v(?=\d)/i.test(value) ? value : `v${value}`) : t('agentManager.unknownVersion')
}

const filteredAgents = computed(() => {
  const needle = props.query.trim().toLowerCase()
  return agents.value.filter((agent) => {
    if (props.filter === 'installed' && !agent.status.installed) return false
    if (props.filter === 'uninstalled' && agent.status.installed) return false
    if (!needle) return true
    return [agent.name, agent.vendor, agent.id].some(part => part.toLowerCase().includes(needle))
  })
})

watch([agents, filteredAgents], () => {
  const installed = agents.value.filter(agent => agent.status.installed).length
  emit('counts', {
    total: agents.value.length,
    installed,
    uninstalled: agents.value.length - installed,
    visible: filteredAgents.value.length,
  })
}, { immediate: true })

let alive = true
let sequence = 0

async function refresh() {
  const current = ++sequence
  try {
    const result = await listStudioAgents()
    if (!alive || current !== sequence) return
    agents.value = (result.agents || []).filter(agent => agent.origin === 'plugin')
    syncPluginAgentOptions(agents.value)
    if (isStoredSuperAdmin()) await refreshPolicies()
    error.value = ''
  } catch (cause) {
    if (alive && current === sequence) error.value = String(cause)
  }
}

async function refreshPolicies() {
  if (policyChanging.value) return
  const current = ++policySequence
  const result = await Promise.all(agents.value.filter(agent => agent.status.installed).map(async (agent) => {
    try {
      const policy = await getStudioAgentUpdatePolicy(agent.id)
      if (typeof policy.autoUpdate !== 'boolean' || typeof policy.autoUpdateSupported !== 'boolean') throw new Error('Invalid update policy')
      return [agent.id, policy] as const
    } catch {
      return [agent.id, { autoUpdate: false, autoUpdateSupported: false, status: 'unknown', currentVersion: agent.status.version, latestVersion: '', checkedAt: '' }] as const
    }
  }))
  if (alive && current === policySequence) policies.value = Object.fromEntries(result)
}

function needsInstallGuide(agent: StudioAgent) {
  return !agent.status.installed && agent.status.source === 'not-installed' && Boolean(agent.installGuideUrl)
}

async function recheckInstallation() {
  if (document.hidden || rechecking.value || busy.value || !agents.value.some(needsInstallGuide)) return
  rechecking.value = true
  try { await refresh() }
  finally { rechecking.value = false }
}

async function toggleAutoUpdate(agent: StudioAgent, enabled: boolean) {
  if (policyChanging.value) return
  policyChanging.value = true
  policySequence++
  error.value = ''
  try {
    policies.value[agent.id] = await setStudioAgentUpdatePolicy(agent.id, enabled)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    policyChanging.value = false
    await refreshPolicies()
  }
}

async function action(agent: StudioAgent, kind: 'settings' | 'check-update' | 'upgrade' | 'install' | 'remove') {
  if (busy.value) return
  busy.value = agent.id
  busyAction.value = kind
  error.value = ''
  try {
    if (kind === 'settings') {
      await router.push(await studioAgentAction<RouteLocationRaw>(agent.id, kind))
    } else if (kind === 'check-update') {
      try { updates.value[agent.id] = await studioAgentAction<AgentUpdate>(agent.id, kind) }
      finally { await refreshPolicies() }
    } else if (kind === 'remove') {
      await studioAgentAction(agent.id, 'remove', { expectedVersion: agent.status.version })
      delete updates.value[agent.id]
      await refresh()
      message.success(t('codingAgents.deleteSuccess'))
    } else {
      const update = kind === 'install' ? await studioAgentAction<AgentUpdate>(agent.id, 'check-update') : updates.value[agent.id]
      if (!update?.updateAvailable || !update.latestVersion) {
        if (kind === 'install') throw new Error(update?.message || t('codingAgents.installFailed'))
        return
      }
      await studioAgentAction(agent.id, 'upgrade', { version: update.latestVersion, expectedVersion: update.currentVersion })
      delete updates.value[agent.id]
      await refresh()
      message.success(t('codingAgents.installSuccess'))
    }
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    if (['remove', 'upgrade', 'install'].includes(kind)) {
      delete updates.value[agent.id]
      await refresh()
    }
    error.value = detail
  } finally {
    busy.value = ''
    busyAction.value = ''
  }
}

let policyTimer: ReturnType<typeof setInterval> | undefined

onMounted(() => {
  void refresh()
  window.addEventListener('studio.plugins.changed', refresh)
  window.addEventListener('focus', recheckInstallation)
  document.addEventListener('visibilitychange', recheckInstallation)
  policyTimer = setInterval(() => { if (isStoredSuperAdmin()) void refreshPolicies() }, 15000)
})

onBeforeUnmount(() => {
  alive = false
  sequence++
  if (policyTimer) clearInterval(policyTimer)
  window.removeEventListener('studio.plugins.changed', refresh)
  window.removeEventListener('focus', recheckInstallation)
  document.removeEventListener('visibilitychange', recheckInstallation)
})
</script>

<template>
  <section v-if="error || filteredAgents.length" class="plugin-agents-section" data-testid="agent-section-plugins">
    <div v-if="showSectionHeader && filteredAgents.length" class="plugin-section-head">
      <h3 class="plugin-section-title">{{ t('agentManager.sectionPlugins') }}</h3>
      <span class="plugin-section-count">{{ filteredAgents.length }}</span>
    </div>

    <NAlert v-if="error" class="plugin-agent-error" type="error" :bordered="false" closable @close="error = ''">
      {{ error }}
    </NAlert>

    <div v-if="filteredAgents.length" class="agent-list-surface" data-theme-surface="card">
      <AgentManagerCard
        v-for="agent in filteredAgents"
        :key="agent.id"
        :name="agent.name"
        :vendor="agent.vendor"
        :logo="chatSessionAgentAvatar({ agent: agent.id }).src"
        :installed="agent.status.installed"
        :version="agent.status.installed ? formatVersion(agent.status.version) : undefined"
        :data-testid="`agent-card-${agent.id}`"
      >
        <template #badges>
          <NTag :type="agent.status.installed ? 'success' : 'warning'" size="small" :bordered="false">
            {{ t(agent.status.installed ? 'codingAgents.installed' : 'codingAgents.notInstalled') }}
          </NTag>
        </template>

        <template v-if="agent.status.installed && policies[agent.id]" #controls>
          <AgentAutoUpdateControl
            inline
            :state="policies[agent.id]!"
            :disabled="Boolean(busy) || policyChanging"
            @change="toggleAutoUpdate(agent, $event)"
          />
        </template>

        <template #actions>
          <NButton
            v-if="agent.actions.settings"
            size="small"
            secondary
            :loading="busy === agent.id && busyAction === 'settings'"
            :disabled="Boolean(busy)"
            @click="action(agent, 'settings')"
          >
            {{ t('sidebar.settings') }}
          </NButton>
          <template v-if="needsInstallGuide(agent)">
            <NButton
              tag="a"
              :href="agent.installGuideUrl"
              target="_blank"
              rel="noopener noreferrer"
              size="small"
              type="primary"
              secondary
            >
              {{ t('codingAgents.cursorInstallGuide') }}
            </NButton>
            <NButton
              size="small"
              secondary
              :loading="rechecking"
              :disabled="Boolean(busy)"
              @click="recheckInstallation"
            >
              {{ t('codingAgents.refresh') }}
            </NButton>
          </template>
          <NButton
            v-else-if="!agent.status.installed && agent.actions.upgrade && agent.actions.checkUpdate && isStoredSuperAdmin()"
            size="small"
            type="primary"
            secondary
            :loading="busy === agent.id && busyAction === 'install'"
            :disabled="Boolean(busy)"
            @click="action(agent, 'install')"
          >
            {{ t('codingAgents.installNow') }}
          </NButton>
          <NButton
            v-if="agent.actions.checkUpdate && (agent.status.installed || !agent.actions.upgrade) && !(agent.actions.upgrade && updates[agent.id]?.updateAvailable) && isStoredSuperAdmin()"
            size="small"
            secondary
            :loading="busy === agent.id && busyAction === 'check-update'"
            :disabled="Boolean(busy)"
            @click="action(agent, 'check-update')"
          >
            {{ t('codingAgents.checkUpdate') }}
          </NButton>
          <NButton
            v-if="agent.status.installed && agent.actions.upgrade && updates[agent.id]?.updateAvailable && isStoredSuperAdmin()"
            size="small"
            type="primary"
            secondary
            :loading="busy === agent.id && busyAction === 'upgrade'"
            :disabled="Boolean(busy)"
            @click="action(agent, 'upgrade')"
          >
            {{ t('agentManager.updateToVersion', { version: formatVersion(updates[agent.id]!.latestVersion) }) }}
          </NButton>
          <NPopconfirm
            v-if="agent.status.installed && agent.actions.remove && isStoredSuperAdmin()"
            :positive-text="t('common.confirm')"
            :negative-text="t('common.cancel')"
            @positive-click="action(agent, 'remove')"
          >
            <template #trigger>
              <NButton
                type="error"
                quaternary
                size="small"
                :loading="busy === agent.id && busyAction === 'remove'"
                :disabled="Boolean(busy)"
              >
                {{ t('codingAgents.deleteNow') }}
              </NButton>
            </template>
            {{ t('agentManager.deleteConfirm', { name: agent.name }) }}
          </NPopconfirm>
        </template>

        <NAlert v-if="agent.status.error" type="error" :bordered="false">
          {{ agent.status.error }}
        </NAlert>
      </AgentManagerCard>
    </div>
  </section>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.plugin-agents-section {
  display: flex;
  flex-direction: column;
  gap: calc(8px * var(--spacing-scale, 1));
  min-width: 0;
}

.plugin-section-head {
  display: flex;
  align-items: baseline;
  gap: calc(8px * var(--spacing-scale, 1));
  padding: 0 calc(2px * var(--spacing-scale, 1));
}

.plugin-section-title {
  margin: 0;
  font-size: calc(var(--font-size-base, 14px) * 13 / 14);
  font-weight: 600;
  color: $text-secondary;
  letter-spacing: -0.01em;
}

.plugin-section-count {
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  font-variant-numeric: tabular-nums;
  color: $text-muted;
}

.agent-list-surface {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: var(--border-width, 1px) solid $border-light;
  border-radius: var(--radius-component, 14px);
  background: $bg-card;

  > :deep(.agent-card + .agent-card) {
    border-top: var(--border-width, 1px) solid $border-light;
  }
}

.plugin-agent-error {
  border-radius: var(--radius-component, 10px);
}
</style>
