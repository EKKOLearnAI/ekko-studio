<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { NAlert, NButton, NDrawer, NDrawerContent, NDropdown, NTag, useDialog, useMessage, type DropdownOption } from 'naive-ui'
import type { RouteLocationRaw } from 'vue-router'
import { isStoredSuperAdmin } from '@/api/client'
import {
  getStudioAgentTelemetry,
  getStudioAgentUpdatePolicy,
  listStudioAgents,
  setStudioAgentUpdatePolicy,
  studioAgentAction,
  type AgentUpdate,
  type AgentUpdatePolicyState,
  type StudioAgent,
  type StudioAgentTelemetryEntry,
} from '@/api/studio/agents'
import { syncPluginAgentOptions } from '@/utils/agent-options'
import { chatSessionAgentAvatar } from '@/utils/chat-agent-avatar'
import AgentManagerCard from '@/components/coding-agents/AgentManagerCard.vue'
import type { AgentAccountSummary, AgentFilterMode, AgentQuotaSummary } from '@/components/coding-agents/agent-manager-types'

const CodingAgentLoginModal = defineAsyncComponent(() => import('@/components/coding-agents/CodingAgentLoginModal.vue'))
const CodingAgentQuotaModal = defineAsyncComponent(() => import('@/components/coding-agents/CodingAgentQuotaModal.vue'))
const TerminalPanel = defineAsyncComponent(() => import('@/components/hermes/chat/TerminalPanel.vue'))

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
const dialog = useDialog()

const agents = ref<StudioAgent[]>([])
const error = ref('')
const busy = ref('')
const busyAction = ref('')
const updates = ref<Record<string, AgentUpdate>>({})
const policies = ref<Record<string, AgentUpdatePolicyState>>({})
const telemetryMap = ref<Record<string, StudioAgentTelemetryEntry>>({})
const loginModalAgent = ref<StudioAgent | null>(null)
const quotaModalAgent = ref<StudioAgent | null>(null)
const refreshingQuotaId = ref('')
const terminalLoginAgent = ref<StudioAgent | null>(null)
const terminalLoginVisible = ref(false)
const terminalPurpose = ref<'login' | 'quota'>('login')
const telemetryRequests = new Map<string, number>()
const rechecking = ref(false)
const policyChanging = ref(false)
let policySequence = 0

function formatVersion(version: string) {
  const value = version.trim()
  return value ? (/^v(?=\d)/i.test(value) ? value : `v${value}`) : t('agentManager.unknownVersion')
}

function formatDurationCompact(ms: number): string {
  const totalMinutes = Math.max(1, Math.round(ms / 60_000))
  const days = Math.floor(totalMinutes / (24 * 60))
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`
  return `${minutes}m`
}

function formatResetText(resetsAt?: string): string | undefined {
  if (!resetsAt) return undefined
  const target = Date.parse(resetsAt)
  if (Number.isNaN(target)) return undefined
  const delta = target - Date.now()
  if (delta <= 0) return undefined
  return t('agentManager.quotaResetsIn', { time: formatDurationCompact(delta) })
}

function formatAsOfText(asOf?: string): string | undefined {
  if (!asOf) return undefined
  const timestamp = Date.parse(asOf)
  if (Number.isNaN(timestamp)) return undefined
  const delta = Math.max(60_000, Date.now() - timestamp)
  return t('agentManager.quotaCached', { time: formatDurationCompact(delta) })
}

function pluginAccountSummary(agent: StudioAgent): AgentAccountSummary | undefined {
  if (!agent.status.installed) return undefined
  const entry = telemetryMap.value[agent.id]
  if (!entry?.account?.supported) return undefined
  const canSignIn = Boolean(entry.account.canLogin && (entry.account.loginMode !== 'terminal' || agent.actions.login || isStoredSuperAdmin()))
  if (!entry.account.signedIn && !canSignIn) return undefined
  return {
    signedIn: entry.account.signedIn,
    label: entry.account.label,
    plan: entry.account.plan || entry.quota?.plan,
    expired: entry.account.expired,
    canSignIn,
    loginMode: entry.account.loginMode,
  }
}

function pluginQuotaSummary(agent: StudioAgent): AgentQuotaSummary | undefined {
  if (!agent.status.installed) return undefined
  const entry = telemetryMap.value[agent.id]
  if (!entry?.quota?.supported) return undefined
  if (entry.account?.supported && !entry.account.signedIn) return undefined
  const windows = (entry.quota.windows || []).map(win => ({
    id: win.id,
    label: win.label,
    usedPercent: win.usedPercent,
    displayText: win.displayText,
    resetText: formatResetText(win.resetsAt),
  }))
  const hasTerminal = Boolean(entry.quota.terminalCommand && isStoredSuperAdmin())
  if (!windows.length && !entry.quota.balanceText && !entry.quota.error && !entry.quota.dashboardUrl && !hasTerminal) return undefined
  return {
    windows,
    dashboardUrl: entry.quota.dashboardUrl,
    hasTerminal,
    balanceText: entry.quota.balanceText,
    asOfText: formatAsOfText(entry.quota.asOf),
    error: entry.quota.error,
  }
}

async function refreshTelemetryFor(agent: StudioAgent, refresh: boolean | 'after-login' = false) {
  if (!agent.status.installed) return
  if (!agent.actions.account && !agent.actions.quota && !agent.actions.login) return
  const request = (telemetryRequests.get(agent.id) || 0) + 1
  telemetryRequests.set(agent.id, request)
  try {
    const entry = await getStudioAgentTelemetry(agent.id, { refresh })
    if (alive && telemetryRequests.get(agent.id) === request) telemetryMap.value = { ...telemetryMap.value, [agent.id]: entry }
  } catch {
    if (alive && telemetryRequests.get(agent.id) === request) {
      const next = { ...telemetryMap.value }
      delete next[agent.id]
      telemetryMap.value = next
    }
  }
}

async function refreshAllTelemetry() {
  await Promise.allSettled(agents.value.map(agent => refreshTelemetryFor(agent, false)))
}

function openPluginLogin(agent: StudioAgent) {
  const entry = telemetryMap.value[agent.id]
  if (entry?.account?.loginMode === 'terminal' && isStoredSuperAdmin()) {
    terminalPurpose.value = 'login'
    terminalLoginAgent.value = agent
    terminalLoginVisible.value = true
    return
  }
  loginModalAgent.value = agent
}

function handleLoginSuccess() {
  const agent = loginModalAgent.value
  loginModalAgent.value = null
  if (agent) void refreshTelemetryFor(agent, true)
}

function handleTerminalLoginClosed() {
  const agent = terminalLoginAgent.value
  terminalLoginAgent.value = null
  if (agent) void refreshTelemetryFor(agent, terminalPurpose.value === 'login' ? 'after-login' : true)
}

function openQuotaModal(agent: StudioAgent) {
  quotaModalAgent.value = agent
}

async function handleRefreshQuotaModal() {
  const agent = quotaModalAgent.value
  if (!agent || refreshingQuotaId.value) return
  refreshingQuotaId.value = agent.id
  try {
    await refreshTelemetryFor(agent, true)
  } finally {
    if (refreshingQuotaId.value === agent.id) refreshingQuotaId.value = ''
  }
}

function handleQuotaModalSignIn() {
  const agent = quotaModalAgent.value
  quotaModalAgent.value = null
  if (agent) openPluginLogin(agent)
}

function openUsageTerminal() {
  const agent = quotaModalAgent.value
  if (!agent || !isStoredSuperAdmin() || !telemetryMap.value[agent.id]?.quota.terminalCommand) return
  terminalPurpose.value = 'quota'
  terminalLoginAgent.value = agent
  quotaModalAgent.value = null
  terminalLoginVisible.value = true
}

function pluginTerminalCommand(agent: StudioAgent): string {
  if (terminalPurpose.value === 'quota') return telemetryMap.value[agent.id]?.quota.terminalCommand || ''
  return telemetryMap.value[agent.id]?.account?.terminalCommand?.trim() || ''
}

function pluginTerminalHint(agent: StudioAgent): string {
  if (terminalPurpose.value === 'quota') return telemetryMap.value[agent.id]?.quota.terminalHint || ''
  return telemetryMap.value[agent.id]?.account?.terminalHint?.trim() || t('agentManager.terminalLoginHint')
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
    void refreshAllTelemetry()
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

function hasAvailableUpdate(agent: StudioAgent): boolean {
  return Boolean(agent.status.installed && agent.actions.upgrade && updates.value[agent.id]?.updateAvailable && isStoredSuperAdmin())
}

function confirmPluginDelete(agent: StudioAgent) {
  if (busy.value) return
  dialog.warning({
    title: t('codingAgents.deleteNow'),
    content: t('agentManager.deleteConfirm', { name: agent.name }),
    positiveText: t('common.confirm'),
    negativeText: t('common.cancel'),
    onPositiveClick: () => action(agent, 'remove'),
  })
}

function pluginMoreOptions(agent: StudioAgent): DropdownOption[] {
  const options: DropdownOption[] = []
  const isBusy = Boolean(busy.value)

  if (agent.status.installed) {
    if (hasAvailableUpdate(agent) && agent.actions.settings) {
      options.push({ key: 'settings', label: t('sidebar.settings'), disabled: isBusy })
    }
    if (agent.actions.checkUpdate && isStoredSuperAdmin()) {
      options.push({ key: 'check-update', label: t('codingAgents.checkUpdate'), disabled: isBusy })
    }
    const policy = policies.value[agent.id]
    if (policy) {
      options.push({
        key: 'toggle-auto-update',
        label: policy.autoUpdate ? t('agentManager.autoUpdateOn') : t('agentManager.autoUpdateOff'),
        disabled: !policy.autoUpdateSupported || isBusy || policyChanging.value,
      })
    }
    const account = pluginAccountSummary(agent)
    if (account?.signedIn && account.canSignIn) {
      options.push({ key: 're-sign-in', label: t('agentManager.accountReSignIn') })
    }
    if (agent.actions.remove && isStoredSuperAdmin()) {
      if (options.length) options.push({ type: 'divider', key: 'div-delete' })
      options.push({
        key: 'delete',
        label: t('codingAgents.deleteNow'),
        disabled: isBusy,
        props: { class: 'agent-more-danger' },
      })
    }
  } else {
    if (needsInstallGuide(agent) && agent.actions.settings) {
      options.push({ key: 'settings', label: t('sidebar.settings'), disabled: isBusy })
    }
    if (agent.actions.checkUpdate && !agent.actions.upgrade && isStoredSuperAdmin()) {
      options.push({ key: 'check-update', label: t('codingAgents.checkUpdate'), disabled: isBusy })
    }
  }

  return options
}

function handlePluginMoreSelect(agent: StudioAgent, key: string | number) {
  if (key === 'settings') {
    void action(agent, 'settings')
  } else if (key === 'check-update') {
    void action(agent, 'check-update')
  } else if (key === 'toggle-auto-update') {
    const policy = policies.value[agent.id]
    if (policy) void toggleAutoUpdate(agent, !policy.autoUpdate)
  } else if (key === 're-sign-in') {
    openPluginLogin(agent)
  } else if (key === 'delete') {
    confirmPluginDelete(agent)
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
      <div class="agent-list-header" aria-hidden="true">
        <span>{{ t('agentManager.colAgent') }}</span>
        <div class="agent-list-header-telemetry">
          <span>{{ t('agentManager.colAccount') }}</span>
          <span>{{ t('agentManager.colQuota') }}</span>
        </div>
        <span class="agent-list-header-actions">{{ t('agentManager.colActions') }}</span>
      </div>

      <AgentManagerCard
        v-for="agent in filteredAgents"
        :key="agent.id"
        :name="agent.name"
        :vendor="agent.vendor"
        :logo="chatSessionAgentAvatar({ agent: agent.id }).src"
        :installed="agent.status.installed"
        aligned
        :version="agent.status.installed ? formatVersion(agent.status.version) : undefined"
        :account="pluginAccountSummary(agent)"
        :quota="pluginQuotaSummary(agent)"
        :data-testid="`agent-card-${agent.id}`"
        @sign-in="openPluginLogin(agent)"
        @open-quota="openQuotaModal(agent)"
      >
        <template v-if="!agent.status.installed" #badges>
          <NTag type="warning" size="small" :bordered="false">
            {{ t('codingAgents.notInstalled') }}
          </NTag>
        </template>

        <template v-if="agent.status.installed && policies[agent.id]?.autoUpdateSupported && policies[agent.id]?.error" #summary>
          <span class="plugin-update-error" :title="policies[agent.id]?.error">
            {{ t('codingAgents.checkUpdateFailed') }}
          </span>
        </template>

        <template #actions>
          <template v-if="agent.status.installed">
            <NButton
              v-if="hasAvailableUpdate(agent)"
              size="small"
              type="primary"
              secondary
              :loading="busy === agent.id && busyAction === 'upgrade'"
              :disabled="Boolean(busy)"
              @click="action(agent, 'upgrade')"
            >
              {{ t('agentManager.updateToVersion', { version: formatVersion(updates[agent.id]!.latestVersion) }) }}
            </NButton>
            <NButton
              v-else-if="agent.actions.settings"
              size="small"
              secondary
              :loading="busy === agent.id && busyAction === 'settings'"
              :disabled="Boolean(busy)"
              @click="action(agent, 'settings')"
            >
              {{ t('sidebar.settings') }}
            </NButton>
          </template>

          <template v-else-if="needsInstallGuide(agent)">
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

          <template v-else>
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
            <NButton
              v-if="agent.actions.upgrade && agent.actions.checkUpdate && isStoredSuperAdmin()"
              size="small"
              type="primary"
              secondary
              :loading="busy === agent.id && busyAction === 'install'"
              :disabled="Boolean(busy)"
              @click="action(agent, 'install')"
            >
              {{ t('codingAgents.installNow') }}
            </NButton>
          </template>

          <NDropdown
            v-if="pluginMoreOptions(agent).length"
            trigger="click"
            placement="bottom-end"
            :menu-props="() => ({ role: 'menu' })"
            :node-props="(option: DropdownOption) => ({ role: 'menuitem', ...(option.disabled ? { 'aria-disabled': 'true' } : {}) })"
            :options="pluginMoreOptions(agent)"
            @select="handlePluginMoreSelect(agent, $event)"
          >
            <NButton
              quaternary
              size="small"
              class="agent-more-btn"
              :data-testid="`agent-more-${agent.id}`"
              :aria-label="t('dshVersions.more')"
              :loading="busy === agent.id && (busyAction === 'check-update' || busyAction === 'remove')"
              :disabled="Boolean(busy)"
              aria-haspopup="menu"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <circle cx="5" cy="12" r="1.75" />
                <circle cx="12" cy="12" r="1.75" />
                <circle cx="19" cy="12" r="1.75" />
              </svg>
            </NButton>
          </NDropdown>
        </template>

        <NAlert v-if="agent.status.error" type="error" :bordered="false">
          {{ agent.status.error }}
        </NAlert>
      </AgentManagerCard>
    </div>

    <CodingAgentLoginModal
      v-if="loginModalAgent"
      api-scope="studio"
      :agent-id="loginModalAgent.id"
      :agent-name="loginModalAgent.name"
      :agent-logo="chatSessionAgentAvatar({ agent: loginModalAgent.id }).src"
      @close="loginModalAgent = null"
      @success="handleLoginSuccess"
    />

    <CodingAgentQuotaModal
      v-if="quotaModalAgent"
      :agent-name="quotaModalAgent.name"
      :agent-logo="chatSessionAgentAvatar({ agent: quotaModalAgent.id }).src"
      :vendor="quotaModalAgent.vendor"
      :account="pluginAccountSummary(quotaModalAgent)"
      :quota="pluginQuotaSummary(quotaModalAgent)"
      :loading="refreshingQuotaId === quotaModalAgent.id"
      @close="quotaModalAgent = null"
      @refresh="handleRefreshQuotaModal"
      @open-terminal="openUsageTerminal"
      @sign-in="handleQuotaModalSignIn"
    />

    <NDrawer
      v-model:show="terminalLoginVisible"
      class="plugin-terminal-login-drawer"
      placement="right"
      width="min(760px, 100vw)"
      data-testid="plugin-terminal-login-drawer"
      @after-leave="handleTerminalLoginClosed"
    >
      <NDrawerContent
        v-if="terminalLoginAgent"
        :title="t(terminalPurpose === 'quota' ? 'agentManager.quotaModalTitle' : 'agentManager.loginModalTitle', { name: terminalLoginAgent.name })"
        closable
        body-content-style="padding: 0; overflow: hidden; display: flex; flex-direction: column;"
      >
        <div v-if="pluginTerminalHint(terminalLoginAgent)" class="plugin-terminal-login-banner" data-theme-surface="input">
          <span>{{ pluginTerminalHint(terminalLoginAgent) }}</span>
        </div>
        <div class="plugin-terminal-login-stage">
          <TerminalPanel
            v-if="terminalLoginVisible"
            :visible="terminalLoginVisible"
            :initial-command="pluginTerminalCommand(terminalLoginAgent)"
          />
        </div>
      </NDrawerContent>
    </NDrawer>
  </section>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;
@use '@/styles/agent-list-layout' as agent-list;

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
  container-type: inline-size;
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

.agent-list-header {
  display: grid;
  grid-template-columns: agent-list.$columns;
  align-items: center;
  gap: calc(16px * var(--spacing-scale, 1));
  padding: calc(8px * var(--spacing-scale, 1)) calc(18px * var(--spacing-scale, 1));
  border-bottom: var(--border-width, 1px) solid $border-light;
  background: rgba(var(--text-primary-rgb), 0.02);
  font-size: calc(var(--font-size-base, 14px) * 11.5 / 14);
  font-weight: 500;
  color: $text-muted;
}

.agent-list-header-telemetry {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: calc(10px * var(--spacing-scale, 1));
}

.agent-list-header-actions {
  text-align: right;
}

.agent-more-btn {
  padding-inline: 6px;
  color: $text-secondary;
}

:global(.agent-more-danger) {
  color: $error !important;
}

.plugin-update-error {
  font-size: calc(var(--font-size-base, 14px) * 11.5 / 14);
  color: $error;
}

@container (max-width: #{agent-list.$stack-at}) {
  .agent-list-header {
    display: none;
  }
}

.plugin-agent-error {
  border-radius: var(--radius-component, 10px);
}

:global(.plugin-terminal-login-drawer .n-drawer-body-content-wrapper) {
  height: 100%;
}

.plugin-terminal-login-banner {
  flex: 0 0 auto;
  padding: calc(10px * var(--spacing-scale, 1)) calc(16px * var(--spacing-scale, 1));
  border-bottom: var(--border-width, 1px) solid $border-light;
  background: $bg-input;
  font-size: calc(var(--font-size-base, 14px) * 12.5 / 14);
  color: $text-secondary;
  line-height: 1.45;
}

.plugin-terminal-login-stage {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
</style>
