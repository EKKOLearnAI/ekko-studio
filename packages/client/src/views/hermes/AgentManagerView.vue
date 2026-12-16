<script setup lang="ts">
import { deploymentUrl } from '@/utils/deployment-url'
import { agentMetadata } from '@/utils/agent-catalog'
import PageLoading from '@/components/common/PageLoading.vue'
import PageHeader from '@/components/layout/PageHeader.vue'
import PluginAgentsPanel from '@/components/plugins/PluginAgentsPanel.vue'
import AgentManagerCard from '@/components/coding-agents/AgentManagerCard.vue'
import DshManagementStatus from '@/components/coding-agents/dsh/DshManagementStatus.vue'
import { studioAgentAction, type AgentUpdate } from '@/api/studio/agents'
import type { RouteLocationRaw } from 'vue-router'
import { getAgentUpdatePolicies, setAgentAutoUpdate, type AgentUpdatePolicyState } from '@/api/coding-agents'
import { computed, defineAsyncComponent, h, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { NAlert, NButton, NDrawer, NDrawerContent, NDropdown, NInput, NTag, useDialog, useMessage, type DropdownOption } from 'naive-ui'
import type { AgentAccountSummary, AgentFilterMode, AgentQuotaSummary } from '@/components/coding-agents/agent-manager-types'
import { isStoredSuperAdmin } from '@/api/client'
import {
  deleteCodingAgent,
  fetchCodingAgentsStatus,
  fetchCodingAgentsTelemetry,
  installCodingAgent,
  type CodingAgentId,
  type CodingAgentTelemetryEntry,
  type CodingAgentToolStatus,
  type CodingAgentUpdateResult,
} from '@/api/coding-agents'
import { fetchAgentAvailabilitySnapshot, fetchAgentStatusSnapshot, type AgentAvailabilitySnapshot, type AgentStatusSnapshot } from '@/api/agent-status'
import {
  decideLegacyWindowsDataMigration,
  fetchLegacyWindowsDataMigrationStatus,
} from '@/api/hermes/legacy-data-migration'
import { fetchRuntimeVersionStatus, type RuntimeVersionStatus } from '@/api/hermes/runtime-versions'
import HermesDataDirectoryHint from '@/components/hermes/HermesDataDirectoryHint.vue'
import VersionManagementModal from '@/components/layout/VersionManagementModal.vue'
import { useAppStore } from '@/stores/hermes/app'
import { useChatStore } from '@/stores/hermes/chat'
import { desktopBridge } from '@/utils/desktop-bridge'

const DshVersions = defineAsyncComponent(() => import('@/components/coding-agents/dsh/DshVersions.vue'))
const AiHelpChatPanel = defineAsyncComponent(async () => (await import('@/components/hermes/chat/ChatPanel.vue')).default)
const CodingAgentLoginModal = defineAsyncComponent(() => import('@/components/coding-agents/CodingAgentLoginModal.vue'))
const CodingAgentQuotaModal = defineAsyncComponent(() => import('@/components/coding-agents/CodingAgentQuotaModal.vue'))
const TerminalPanel = defineAsyncComponent(() => import('@/components/hermes/chat/TerminalPanel.vue'))

interface CodingAgentCard {
  id: CodingAgentId
  name: string
  provider: string
  logo: string
  command: string
  packageName: string
}

const codingAgents: CodingAgentCard[] = [
  {
    id: 'claude-code',
    name: 'Claude',
    provider: 'Anthropic',
    logo: '/coding-agents/claude-code.svg',
    command: 'claude',
    packageName: '@anthropic-ai/claude-code',
  },
  {
    id: 'codex',
    name: 'Codex',
    provider: 'OpenAI',
    logo: '/coding-agents/codex-openai.png',
    command: 'codex',
    packageName: '@openai/codex',
  },
  {
    id: 'pi',
    name: 'Pi',
    provider: 'Pi',
    logo: '/coding-agents/pi.svg',
    command: 'pi',
    packageName: '@earendil-works/pi-coding-agent',
  },
  {
    id: 'grok',
    name: 'Grok',
    provider: 'xAI',
    logo: '/coding-agents/grok.svg',
    command: 'grok',
    packageName: '@xai-official/grok',
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    provider: 'OpenCode',
    logo: '/coding-agents/opencode.png',
    command: 'opencode',
    packageName: 'opencode-ai',
  },
  { id: 'dsh', name: 'DeepSeek Harness', provider: 'DeepSeek', logo: '/coding-agents/deepseek.svg', command: 'dsh', packageName: '@deepseek-ai/dsh' },
  {
    id: 'cursor',
    name: 'Cursor',
    provider: 'Cursor',
    logo: '/coding-agents/cursor-logo.png',
    command: 'agent',
    packageName: 'cursor-agent',
  },
  { id: 'antigravity', name: 'Antigravity', provider: 'Google', logo: '/coding-agents/antigravity.png', command: 'agy', packageName: '' },
  { id: 'qwen', name: 'Qwen Code', provider: 'Alibaba', logo: '/coding-agents/qwen-logo.svg', command: 'qwen', packageName: '@qwen-code/qwen-code' },
  { id: 'kimi', name: 'Kimi Code', provider: 'Moonshot AI', logo: '/coding-agents/kimi-logo.png', command: 'kimi', packageName: '@moonshot-ai/kimi-code' },
  { id: 'codebuddy', name: 'CodeBuddy', provider: 'Tencent', logo: '/coding-agents/codebuddy-logo.svg', command: 'codebuddy', packageName: '@tencent-ai/codebuddy-code' },
  { id: 'qoder', name: 'Qoder', provider: 'Qoder', logo: '/coding-agents/qoder-logo.svg', command: 'qoder', packageName: '@qoder-ai/qodercli' },
  { id: 'copilot', name: 'GitHub Copilot', provider: 'GitHub', logo: '/coding-agents/copilot-logo.svg', command: 'copilot', packageName: '@github/copilot' },
  { id: 'zcode', name: 'ZCode', provider: 'Z.ai', logo: '/coding-agents/zcode-logo.png', command: 'zcode', packageName: '' },
]

const canManageInstallation = isStoredSuperAdmin()
const updatePolicies = ref<Record<string, AgentUpdatePolicyState>>({})
let policyTimer: ReturnType<typeof setInterval> | undefined
async function refreshPolicies() {
  try {
    updatePolicies.value = (await getAgentUpdatePolicies()).agents
    // Background updates can finish while the drawer is closed. Refresh the
    // actual CLI/compatibility snapshot, not just the policy's version string.
    const policy = updatePolicies.value.dsh
    if (policy?.currentVersion && policy.status !== 'updating' && toolStatus('dsh')?.installed
      && policy.currentVersion !== toolStatus('dsh')?.version && !installing.value.dsh && !deleting.value.dsh) {
      const tool = (await fetchCodingAgentsStatus()).tools.find(tool => tool.id === 'dsh')
      if (tool) replaceTool(tool)
    }
  } catch { /* unavailable to non-admin/old server */ }
}
function availableUpdateVersion(id: CodingAgentId): string {
  const policy = updatePolicies.value[id]
  if (policy) return ['available','waiting'].includes(policy.status) ? policy.latestVersion : ''
  return updateInfo.value[id]?.updateAvailable ? updateInfo.value[id]?.latestVersion || '' : ''
}
async function toggleAutoUpdate(id: CodingAgentId, enabled: boolean) {
  if (id === 'dsh') {
    if (dshBusy.value) return
    dshOperation.value = 'policy'
    dshError.value = ''
  }
  try { updatePolicies.value = (await setAgentAutoUpdate(id, enabled)).agents }
  catch (error) {
    if (id === 'dsh') dshError.value = errorMessage(error)
    message.error(errorMessage(error))
  } finally { if (id === 'dsh') dshOperation.value = '' }
}
onMounted(() => {
  if (!canManageInstallation) return
  void refreshPolicies()
  policyTimer = setInterval(() => void refreshPolicies(), 15000)
})
onUnmounted(() => { if(policyTimer) clearInterval(policyTimer) })
const { t } = useI18n()
const message = useMessage()
const dialog = useDialog()
const appStore = useAppStore()
const chatStore = useChatStore()
const route = useRoute()
const router = useRouter()

const tools = ref<CodingAgentToolStatus[]>([])
const agentStatusSnapshot = ref<AgentAvailabilitySnapshot | AgentStatusSnapshot | null>(null)
const loading = ref(true)
const loadError = ref('')
const runtimeManagerVisible = ref(false)
const hermesCliDetailsVisible = ref(false)
const hermesCliDetailsLoading = ref(false)
const hermesRuntimeStatus = ref<RuntimeVersionStatus | null>(null)
const aiHelpDrawerVisible = ref(false)
const aiHelpPrompt = ref('')
const legacyDataMigrationChecked = ref(false)
const dshVersionsVisible = ref(false)
const dshVersionDraft = ref('')
const dshOperation = ref<'' | 'install' | 'rollback' | 'delete' | 'check' | 'policy'>('')
const dshError = ref('')
const dshBusy = computed(() => Boolean(dshOperation.value) || ['checking', 'updating'].includes(updatePolicies.value.dsh?.status || ''))
const dshPinLabel = computed(() => {
  const status = toolStatus('dsh')
  const pinned = status?.compatibility?.pinnedVersion
  return !pinned ? t('dshVersions.notPinned') : pinned === status?.version
    ? t('dshVersions.fixed') : t('dshVersions.pinned', { version: pinned })
})
const dshVerified = computed(() => {
  const status = toolStatus('dsh')
  return status?.installed && Boolean(status.compatibility?.verifiedVersion)
    && status.compatibility?.verifiedVersion === status.version
})
const installing = ref<Record<CodingAgentId, boolean>>({ 'claude-code': false, codex: false, pi: false, grok: false, opencode: false, dsh: false, cursor: false, antigravity: false, qwen: false, kimi: false, codebuddy: false, qoder: false, copilot: false, zcode: false })
const deleting = ref<Record<CodingAgentId, boolean>>({ 'claude-code': false, codex: false, pi: false, grok: false, opencode: false, dsh: false, cursor: false, antigravity: false, qwen: false, kimi: false, codebuddy: false, qoder: false, copilot: false, zcode: false })
const checkingUpdate = ref<Record<CodingAgentId, boolean>>({ 'claude-code': false, codex: false, pi: false, grok: false, opencode: false, dsh: false, cursor: false, antigravity: false, qwen: false, kimi: false, codebuddy: false, qoder: false, copilot: false, zcode: false })
const updateInfo = ref<Record<CodingAgentId, CodingAgentUpdateResult | null>>({
  'claude-code': null,
  codex: null,
  pi: null,
  grok: null,
  opencode: null,
  dsh: null,
  cursor: null,
  antigravity: null,
  qwen: null,
  kimi: null,
  codebuddy: null,
  qoder: null,
  copilot: null,
  zcode: null,

})

const hermesStatus = computed(() => agentStatusSnapshot.value?.agents.find(agent => agent.id === 'hermes'))
const hermesDetected = computed(() => Boolean(hermesStatus.value?.installed))
const hermesVersion = computed(() => formatHermesVersion(hermesStatus.value && 'version' in hermesStatus.value ? hermesStatus.value.version : ''))
const hermesType = computed<'CLI' | 'Runtime' | ''>(() => {
  if (hermesStatus.value?.source === 'user-cli') return 'CLI'
  if (hermesStatus.value?.source === 'managed-runtime') return 'Runtime'
  return ''
})

watch(runtimeManagerVisible, (visible, previous) => {
  if (!visible && previous) {
    void syncAgentStatus().catch((error) => {
      loadError.value = errorMessage(error)
    })
  }
})

function toolStatus(id: CodingAgentId): CodingAgentToolStatus | undefined {
  return tools.value.find(tool => tool.id === id)
}

function formatVersion(value?: string): string {
  const version = value?.trim()
  if (!version) return t('agentManager.unknownVersion')
  return /^v(?=\d)/i.test(version) ? version : `v${version}`
}

function formatHermesVersion(value?: string): string {
  return formatVersion(value?.split('·')[0])
}

function installedVersion(id: CodingAgentId): string {
  const status = toolStatus(id)
  const version = status?.version?.trim()
  if (version) return formatVersion(version)
  return status?.rawVersion?.trim() || t('agentManager.unknownVersion')
}

function replaceTool(next: CodingAgentToolStatus) {
  tools.value = tools.value.some(tool => tool.id === next.id)
    ? tools.value.map(tool => tool.id === next.id ? next : tool)
    : [...tools.value, next]
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

type AgentManagementOperation = 'install' | 'delete'

function operationLabel(operation: AgentManagementOperation): string {
  return t(operation === 'install' ? 'agentManager.installOperation' : 'agentManager.deleteOperation')
}

function buildAiHelpPrompt(agent: CodingAgentCard, operation: AgentManagementOperation, error: string): string {
  return t('agentManager.aiHelpPrompt', {
    name: agent.name,
    id: agent.id,
    operation: operationLabel(operation),
    command: agent.command,
    package: agent.packageName,
    error,
  })
}

function startAiHelpChat(prompt: string) {
  chatStore.newChat({
    source: 'builtin_agent',
    agent: 'ekko-agent',
    codingAgentId: 'ekko-agent',
    codingAgentMode: 'scoped',
  })
  aiHelpPrompt.value = prompt
  aiHelpDrawerVisible.value = true
}

function openAiHelpDrawer(agent: CodingAgentCard, operation: AgentManagementOperation, error: string) {
  startAiHelpChat(buildAiHelpPrompt(agent, operation, error))
}

function openGeneralAiHelpDrawer() {
  startAiHelpChat(t('agentManager.aiHelpGeneralPrompt'))
}

function offerAiHelp(id: CodingAgentId, operation: AgentManagementOperation, error: string) {
  const agent = codingAgents.find(item => item.id === id)
  if (!agent) return
  dialog.warning({
    title: t('agentManager.aiHelpDialogTitle', { name: agent.name }),
    content: () => h('div', { class: 'agent-ai-help-dialog' }, [
      h('p', t('agentManager.aiHelpDialogQuestion', {
        name: agent.name,
        operation: operationLabel(operation),
      })),
      h('pre', { class: 'agent-ai-help-error' }, error),
    ]),
    positiveText: t('agentManager.aiHelpDialogPositive'),
    negativeText: t('common.cancel'),
    onPositiveClick: () => openAiHelpDrawer(agent, operation, error),
  })
}

function handleMutationError(id: CodingAgentId, operation: AgentManagementOperation, error: unknown) {
  const detail = errorMessage(error)
  if (id === 'dsh') dshError.value = detail
  message.error(detail)
  offerAiHelp(id, operation, detail)
}

function applyAgentStatusSnapshot(snapshot: AgentStatusSnapshot | AgentAvailabilitySnapshot) {
  agentStatusSnapshot.value = snapshot
  const statuses = new Map(snapshot.agents.map(status => [status.id, status] as const))
  tools.value = codingAgents.map((agent) => {
    const status = statuses.get(agent.id)
    const details = status && 'version' in status ? status : undefined
    return {
      ...agent,
      installed: Boolean(status?.installed),
      version: details?.version || '',
      rawVersion: details?.version || '',
      source: status?.source === 'user-cli' ? 'user-cli' : 'not-installed',
      path: details?.path || '',
      error: details?.error || '',
      compatibility: details?.compatibility,
    }
  })
}

async function syncAgentStatus() {
  applyAgentStatusSnapshot(canManageInstallation ? await fetchAgentStatusSnapshot() : await fetchAgentAvailabilitySnapshot())
}

async function loadCachedStatus() {
  loading.value = true
  loadError.value = ''
  try {
    await syncAgentStatus()
  } catch (error) {
    loadError.value = errorMessage(error)
  } finally {
    loading.value = false
    void checkExternalCliInstallation()
  }
}

let checkingExternalInstallation = false
let managerMounted = false
let externalInstallationRefreshPending = false

async function checkExternalCliInstallation(event?: Event) {
  // Native CLIs are installed outside Studio. Returning from a guide or terminal
  // must probe the CLI again instead of reusing the startup inventory.
  if (!canManageInstallation || !managerMounted || document.visibilityState === 'hidden') return
  if (loading.value || installing.value.cursor || installing.value.antigravity || checkingExternalInstallation) {
    externalInstallationRefreshPending = true
    return
  }
  externalInstallationRefreshPending = false
  const nativeTools = (['cursor', 'antigravity', 'zcode'] as const).filter(id => id === 'cursor' || id === 'antigravity' || agentStatusSnapshot.value?.agents.some(agent => agent.id === id))
  const knownTools = nativeTools.filter(id => toolStatus(id))
  // On entry only probe missing tools; on return also refresh installed versions.
  if (!knownTools.length || (!event && knownTools.every(id => toolStatus(id)?.installed))) return
  checkingExternalInstallation = true
  try {
    const result = await fetchCodingAgentsStatus()
    if (managerMounted) {
      // An older server or partial inventory may omit an Agent. Preserve its
      // cached status instead of turning an installed tool into Not installed.
      const detected = new Map(result.tools.map(tool => [tool.id, tool]))
      tools.value = tools.value.map(tool => detected.get(tool.id) || tool)
      for (const tool of result.tools) if (!tools.value.some(existing => existing.id === tool.id)) tools.value.push(tool)
      loadError.value = ''
    }
  } catch (error) {
    if (managerMounted) loadError.value = errorMessage(error)
  } finally {
    checkingExternalInstallation = false
    if (externalInstallationRefreshPending) void checkExternalCliInstallation()
  }
}

async function refreshAll() {
  if (!canManageInstallation) {
    await Promise.all([loadCachedStatus(), refreshTelemetry({ refresh: true })])
    return
  }
  loading.value = true
  loadError.value = ''
  const results = await Promise.allSettled([
    fetchCodingAgentsStatus(),
    fetchRuntimeVersionStatus({ includeRemote: false }),
  ])
  const errors = results
    .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    .map(result => errorMessage(result.reason))
  const runtimeResult = results[1]
  if (runtimeResult?.status === 'fulfilled') hermesRuntimeStatus.value = runtimeResult.value
  try {
    await syncAgentStatus()
  } catch (error) {
    errors.push(errorMessage(error))
  }
  if (errors.length) loadError.value = errors.join('\n')
  loading.value = false
  void refreshTelemetry({ refresh: true })
  if (externalInstallationRefreshPending) void checkExternalCliInstallation()
}

async function openHermesCliDetails() {
  hermesCliDetailsLoading.value = true
  try {
    hermesRuntimeStatus.value = await fetchRuntimeVersionStatus({ includeRemote: false })
    hermesCliDetailsVisible.value = true
  } catch (error) {
    message.error(errorMessage(error))
  } finally {
    hermesCliDetailsLoading.value = false
  }
}

async function submitLegacyDataMigrationDecision(action: 'migrate' | 'decline'): Promise<boolean> {
  try {
    await decideLegacyWindowsDataMigration(action)
    if (action === 'migrate') {
      const bridge = desktopBridge()
      if (!bridge?.restartApp) throw new Error('Desktop restart is unavailable')
      message.success(t('agentManager.legacyDataMigrationSuccess'))
      await bridge.restartApp()
    }
    return true
  } catch (error) {
    message.error(t('agentManager.legacyDataMigrationFailed', { error: errorMessage(error) }))
    return false
  }
}

async function maybePromptLegacyWindowsDataMigration() {
  const bridge = desktopBridge()
  if (legacyDataMigrationChecked.value || bridge?.isDesktop !== true || bridge.remoteMode === true || bridge.platform !== 'win32') return
  legacyDataMigrationChecked.value = true

  try {
    const status = await fetchLegacyWindowsDataMigrationStatus()
    if (!status.shouldPrompt) return

    dialog.warning({
      title: t('agentManager.legacyDataMigrationTitle'),
      content: () => h('div', { class: 'legacy-data-migration-dialog' }, [
        h('p', t('agentManager.legacyDataMigrationDescription')),
        h('dl', [
          h('dt', t('agentManager.legacyDataMigrationSource')),
          h('dd', [h('code', status.sourceDirectory)]),
          h('dt', t('agentManager.legacyDataMigrationTarget')),
          h('dd', [h('code', status.targetDirectory)]),
        ]),
        h('p', { class: 'legacy-data-migration-warning' }, t('agentManager.legacyDataMigrationWarning')),
      ]),
      positiveText: t('agentManager.legacyDataMigrationPositive'),
      negativeText: t('agentManager.legacyDataMigrationNegative'),
      closable: false,
      maskClosable: false,
      closeOnEsc: false,
      onPositiveClick: () => submitLegacyDataMigrationDecision('migrate'),
      onNegativeClick: () => submitLegacyDataMigrationDecision('decline'),
    })
  } catch (error) {
    console.warn('[agent-manager] failed to check legacy Windows Hermes data migration', error)
  }
}

async function handleInstall(id: CodingAgentId, options: { version?: string; rollback?: boolean } = {}) {
  if (id === 'dsh') {
    if (dshBusy.value) return
    dshOperation.value = options.rollback ? 'rollback' : 'install'
    dshError.value = ''
  }
  installing.value[id] = true
  try {
    if ((id === 'cursor' || id === 'antigravity' || agentMetadata(id)?.installation.method === 'manual') && typeof window !== 'undefined') {
      window.open(agentMetadata(id)?.installation.docsUrl || (id === 'antigravity' ? 'https://antigravity.google/docs/cli/install' : 'https://cursor.com/install'), '_blank', 'noopener,noreferrer')
    }
    const installed = toolStatus(id)
    const target = options.version || availableUpdateVersion(id)
    if (installed?.installed && target && !options.rollback) {
      await studioAgentAction(id, 'upgrade', { version: target, expectedVersion: installed.version })
      tools.value = (await fetchCodingAgentsStatus()).tools
      updateInfo.value[id] = null
      await refreshPolicies()
      message.success(t('codingAgents.installSuccess'))
      return
    }
    const result = await installCodingAgent(id, options)
    tools.value = result.tools
    if (result.updateState) updatePolicies.value[id] = result.updateState
    if ((id === 'cursor' || id === 'antigravity' || agentMetadata(id)?.installation.method === 'manual') && !result.success) {
      message.info(result.message || t('agentManager.codingAgentDescription'))
      return
    }
    if (!result.success) throw new Error(result.message || t('codingAgents.installFailed'))
    updateInfo.value[id] = null
    if (id === 'dsh' && !result.updateState) await refreshPolicies()
    message.success(t('codingAgents.installSuccess'))
  } catch (error) {
    handleMutationError(id, 'install', error)
  } finally {
    installing.value[id] = false
    if (id === 'dsh') dshOperation.value = ''
    if (externalInstallationRefreshPending) void checkExternalCliInstallation()
  }
}

async function handleDelete(id: CodingAgentId) {
  if (id === 'dsh') {
    if (dshBusy.value) return
    dshOperation.value = 'delete'
    dshError.value = ''
  }
  deleting.value[id] = true
  try {
    const result = await deleteCodingAgent(id)
    tools.value = result.tools
    if (!result.success) throw new Error(result.message || t('codingAgents.deleteFailed'))
    updateInfo.value[id] = null
    message.success(t('codingAgents.deleteSuccess'))
  } catch (error) {
    handleMutationError(id, 'delete', error)
  } finally {
    deleting.value[id] = false
    if (id === 'dsh') dshOperation.value = ''
  }
}

function confirmAgentDelete(agent: CodingAgentCard) {
  if (agent.id === 'dsh' && dshBusy.value) return
  if (deleting.value[agent.id] || installing.value[agent.id]) return
  dialog.warning({
    title: t('codingAgents.deleteNow'),
    content: t('agentManager.deleteConfirm', { name: agent.name }),
    positiveText: t('common.confirm'),
    negativeText: t('common.cancel'),
    onPositiveClick: () => handleDelete(agent.id),
  })
}

function agentHasSettings(id: CodingAgentId): boolean {
  const meta = agentMetadata(id)
  return Boolean(meta?.config.mcp || meta?.config.settings)
}

function agentMoreOptions(agent: CodingAgentCard): DropdownOption[] {
  const options: DropdownOption[] = []
  const meta = agentMetadata(agent.id)
  const hasUpdates = Boolean(canManageInstallation && meta?.installation.updates)
  const hasAvailableUpdate = Boolean(hasUpdates && availableUpdateVersion(agent.id))
  const busy = Boolean(installing.value[agent.id] || deleting.value[agent.id] || checkingUpdate.value[agent.id] || (agent.id === 'dsh' && dshBusy.value))

  if (hasAvailableUpdate && agentHasSettings(agent.id)) {
    options.push({ key: 'settings', label: t('sidebar.settings') })
  }
  if (hasUpdates) {
    options.push({
      key: 'check-update',
      label: t('codingAgents.checkUpdate'),
      disabled: busy,
    })
  }
  const policy = updatePolicies.value[agent.id]
  if (policy) {
    options.push({
      key: 'toggle-auto-update',
      label: policy.autoUpdate ? t('agentManager.autoUpdateOn') : t('agentManager.autoUpdateOff'),
      disabled: !policy.autoUpdateSupported || busy,
    })
  }
  const account = agentAccountSummary(agent.id)
  if (account?.signedIn && account.canSignIn) {
    options.push({
      key: 're-sign-in',
      label: t('agentManager.accountReSignIn'),
    })
  }
  if (hasUpdates) {
    if (options.length) options.push({ type: 'divider', key: 'div-delete' })
    options.push({
      key: 'delete',
      label: t('codingAgents.deleteNow'),
      disabled: busy,
      props: { class: 'agent-more-danger' },
    })
  }
  return options
}

function handleAgentMoreSelect(agent: CodingAgentCard, key: string | number) {
  if (key === 'settings') {
    void openAgentSettings(agent.id)
  } else if (key === 'check-update') {
    void handleCheckUpdate(agent.id)
  } else if (key === 'toggle-auto-update') {
    const policy = updatePolicies.value[agent.id]
    if (policy) void toggleAutoUpdate(agent.id, !policy.autoUpdate)
  } else if (key === 're-sign-in') {
    openLoginModal(agent)
  } else if (key === 'delete') {
    confirmAgentDelete(agent)
  }
}

async function openAgentSettings(id: CodingAgentId) {
  try { await router.push(await studioAgentAction<RouteLocationRaw>(id, 'settings')) }
  catch (error) { message.error(errorMessage(error)) }
}

async function handleCheckUpdate(id: CodingAgentId) {
  if (id === 'dsh') {
    if (dshBusy.value) return
    dshOperation.value = 'check'
    dshError.value = ''
  }
  checkingUpdate.value[id] = true
  try {
    const checked = await studioAgentAction<AgentUpdate>(id, 'check-update')
    const currentTool = id === 'dsh'
      ? (await fetchCodingAgentsStatus()).tools.find(tool => tool.id === id) || toolStatus(id)!
      : toolStatus(id)!
    const result: CodingAgentUpdateResult = { success: true, tool: currentTool, ...checked }
    if (!result.success) throw new Error(result.message || t('codingAgents.checkUpdateFailed'))
    replaceTool(result.tool)
    updateInfo.value[id] = result
    const previous = updatePolicies.value[id]
    if (previous) updatePolicies.value[id] = {
      ...previous, currentVersion: result.tool.version, latestVersion: result.latestVersion,
      checkedAt: new Date().toISOString(),
      status: result.tool.installed && result.updateAvailable ? 'available' : 'current', error: undefined,
    }
  } catch (error) {
    if (id === 'dsh') dshError.value = errorMessage(error)
    message.error(errorMessage(error))
  } finally {
    checkingUpdate.value[id] = false
    if (id === 'dsh') dshOperation.value = ''
  }
}

const statusFilter = ref<AgentFilterMode>('all')
const searchQuery = ref('')
const availableCollapsed = ref(false)
const pluginCounts = ref({ total: 0, installed: 0, uninstalled: 0, visible: 0 })

function matchesQuery(parts: Array<string | undefined>): boolean {
  const needle = searchQuery.value.trim().toLowerCase()
  if (!needle) return true
  return parts.some(part => Boolean(part) && part!.toLowerCase().includes(needle))
}

const ekkoMatches = computed(() => matchesQuery(['Ekko', 'ekko-agent', 'Studio', t('agentManager.builtIn')]))
const hermesMatches = computed(() => matchesQuery(['Hermes', 'hermes', hermesType.value]))

const installedCodingAgents = computed(() =>
  codingAgents.filter(agent => toolStatus(agent.id)?.installed && matchesQuery([agent.name, agent.provider, agent.id, agent.command])),
)

const uninstalledCodingAgents = computed(() =>
  codingAgents.filter(agent => !toolStatus(agent.id)?.installed && matchesQuery([agent.name, agent.provider, agent.id, agent.command])),
)

const totalInstalledCount = computed(() =>
  1 + (hermesDetected.value ? 1 : 0) + codingAgents.filter(agent => toolStatus(agent.id)?.installed).length + pluginCounts.value.installed,
)

const totalUninstalledCount = computed(() =>
  (hermesDetected.value ? 0 : 1) + codingAgents.filter(agent => !toolStatus(agent.id)?.installed).length + pluginCounts.value.uninstalled,
)

const totalAgentCount = computed(() => totalInstalledCount.value + totalUninstalledCount.value)

const installedBuiltinVisibleCount = computed(() =>
  (ekkoMatches.value ? 1 : 0) + (hermesDetected.value && hermesMatches.value ? 1 : 0) + installedCodingAgents.value.length,
)

const uninstalledBuiltinVisibleCount = computed(() =>
  (!hermesDetected.value && hermesMatches.value ? 1 : 0) + uninstalledCodingAgents.value.length,
)

const showInstalledSection = computed(() =>
  (statusFilter.value === 'all' || statusFilter.value === 'installed') && installedBuiltinVisibleCount.value > 0,
)

const showUninstalledSection = computed(() =>
  (statusFilter.value === 'all' || statusFilter.value === 'uninstalled') && uninstalledBuiltinVisibleCount.value > 0,
)

const isEmptyFilterResult = computed(() =>
  !showInstalledSection.value && !showUninstalledSection.value && pluginCounts.value.visible === 0,
)

const filterTabs = computed(() => [
  { id: 'all' as const, label: t('agentManager.filterAll'), count: totalAgentCount.value },
  { id: 'installed' as const, label: t('agentManager.filterInstalled'), count: totalInstalledCount.value },
  { id: 'uninstalled' as const, label: t('agentManager.filterAvailable'), count: totalUninstalledCount.value },
])

const telemetryMap = ref<Record<string, CodingAgentTelemetryEntry>>({})
const loginModalAgent = ref<CodingAgentCard | null>(null)
const terminalLoginAgent = ref<CodingAgentCard | null>(null)
const terminalLoginVisible = ref(false)
const quotaModalAgent = ref<CodingAgentCard | null>(null)
const refreshingQuotaAgent = ref<CodingAgentId | null>(null)

let telemetryRequest = 0
const appliedTelemetryRequest = new Map<string, number>()

async function refreshTelemetry(options: Parameters<typeof fetchCodingAgentsTelemetry>[0] = {}) {
  const request = ++telemetryRequest
  try {
    const result = await fetchCodingAgentsTelemetry(options)
    for (const [id, entry] of Object.entries(result.agents)) {
      if (request < (appliedTelemetryRequest.get(id) || 0)) continue
      appliedTelemetryRequest.set(id, request)
      telemetryMap.value[id] = entry
    }
  } catch { /* unavailable to non-admin or older server */ }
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

function agentAccountSummary(id: CodingAgentId): AgentAccountSummary | undefined {
  const entry = telemetryMap.value[id]
  if (!entry?.account?.supported) return undefined
  const canSignIn = Boolean(entry.account.canLogin && (entry.account.loginMode !== 'terminal' || canManageInstallation))
  if (!entry.account.signedIn && !canSignIn && id !== 'antigravity') return undefined
  return {
    signedIn: entry.account.signedIn,
    label: entry.account.label,
    plan: entry.account.plan || entry.quota?.plan,
    expired: entry.account.expired,
    canSignIn,
    loginMode: entry.account.loginMode,
  }
}

function agentQuotaSummary(id: CodingAgentId): AgentQuotaSummary | undefined {
  const entry = telemetryMap.value[id]
  if (!entry?.quota?.supported || (!entry.account?.signedIn && !entry.quota.errorCode)) return undefined
  const windows = (entry.quota.windows || []).map(win => ({
    id: win.id,
    label: win.label,
    usedPercent: win.usedPercent,
    displayText: win.displayText,
    resetText: formatResetText(win.resetsAt),
  }))
  // Older Studio servers put Claude’s spent/limit pair in the balance field.
  const legacySpend = id === 'claude-code' && !entry.quota.extraUsageText ? entry.quota.balanceText : undefined
  const asOfText = formatAsOfText(entry.quota.asOf)
  const reauth = entry.quota.errorCode === 'reauth_required'
  const statusText = entry.quota.errorCode
    ? t(reauth ? 'agentManager.quotaReauth' : 'agentManager.quotaQueryFailed')
    : undefined
  return {
    windows,
    balanceText: legacySpend ? undefined : entry.quota.balanceText,
    extraUsageText: entry.quota.extraUsageText || legacySpend,
    asOfText,
    statusText: statusText && (asOfText || statusText),
    error: reauth && id === 'antigravity' ? t('agentManager.quotaReauthHint') : statusText || entry.quota.error,
  }
}

function terminalLoginCommand(agent: CodingAgentCard): string {
  const cmd = toolStatus(agent.id)?.path?.trim() || agent.command
  const quoted = /\s/.test(cmd) ? `"${cmd}"` : cmd
  switch (agent.id) {
    case 'opencode':
      return `${quoted} auth login`
    case 'kimi':
    case 'qoder':
    case 'grok':
    case 'cursor':
      return `${quoted} login`
    case 'claude-code':
      return `${quoted} auth login`
    default:
      return quoted
  }
}

function terminalLoginHint(agent: CodingAgentCard): string {
  if (agent.id === 'codebuddy') return t('agentManager.terminalLoginSlashHint', { cmd: '/login' })
  if (agent.id === 'qwen') return t('agentManager.terminalLoginSlashHint', { cmd: '/auth' })
  return t('agentManager.terminalLoginHint')
}

function openLoginModal(agent: CodingAgentCard) {
  const mode = telemetryMap.value[agent.id]?.account?.loginMode
  if (mode === 'terminal') {
    terminalLoginAgent.value = agent
    terminalLoginVisible.value = true
    return
  }
  loginModalAgent.value = agent
}

function handleTerminalLoginClosed() {
  const agent = terminalLoginAgent.value
  terminalLoginAgent.value = null
  if (agent) void refreshTelemetry({ afterLogin: true, agent: agent.id })
}

function openQuotaModal(agent: CodingAgentCard) {
  quotaModalAgent.value = agent
}

async function handleRefreshQuotaModal() {
  const agent = quotaModalAgent.value
  if (!agent || refreshingQuotaAgent.value) return
  refreshingQuotaAgent.value = agent.id
  try {
    await refreshTelemetry({ refresh: true, agent: agent.id })
  } finally {
    if (refreshingQuotaAgent.value === agent.id) refreshingQuotaAgent.value = null
  }
}

function handleQuotaModalSignIn() {
  const agent = quotaModalAgent.value
  quotaModalAgent.value = null
  if (agent) openLoginModal(agent)
}

function handleLoginSuccess() {
  const agent = loginModalAgent.value
  loginModalAgent.value = null
  if (agent) void refreshTelemetry({ refresh: true, agent: agent.id })
  else void refreshTelemetry({ refresh: true })
}

function codingAgentDescription(agent: CodingAgentCard): string {
  if (agent.id === 'antigravity') return t('agentManager.antigravityDescription')
  if (agent.id === 'cursor') return t('agentManager.cursorDescription')
  return t('agentManager.codingAgentDescription')
}

onMounted(() => {
  managerMounted = true
  window.addEventListener('focus', checkExternalCliInstallation)
  document.addEventListener('visibilitychange', checkExternalCliInstallation)
  if (canManageInstallation && route.query.runtime === 'install') {
    runtimeManagerVisible.value = true
    const query = { ...route.query }
    delete query.runtime
    void router.replace({ query })
  }
  void loadCachedStatus()
  void refreshTelemetry()
  if (canManageInstallation) void maybePromptLegacyWindowsDataMigration()
})

onUnmounted(() => {
  managerMounted = false
  externalInstallationRefreshPending = false
  window.removeEventListener('focus', checkExternalCliInstallation)
  document.removeEventListener('visibilitychange', checkExternalCliInstallation)
})
</script>

<template>
  <PageLoading :show="loading" class="agent-manager-panel">
      <PageHeader>
      <header class="page-header">
        <div class="agent-manager-header-left">
          <h2 class="header-title">{{ t('agentManager.title') }}</h2>
        </div>
        <div class="agent-manager-header-actions">
          <NButton size="small" secondary :loading="loading" @click="refreshAll()">
            {{ t('agentManager.refresh') }}
          </NButton>
          <NButton v-if="canManageInstallation" size="small" secondary @click="openGeneralAiHelpDrawer">
            {{ t('agentManager.aiHelpDialogPositive') }}
          </NButton>
        </div>
      </header>
      </PageHeader>

      <div class="agent-manager-spin">
        <div class="agent-manager-content">
          <NAlert v-if="loadError" type="error" :bordered="false">
            {{ loadError }}
          </NAlert>

          <div class="agent-toolbar">
            <div
              class="agent-filter-group"
              data-theme-surface="input"
              role="tablist"
              :aria-label="t('agentManager.title')"
            >
              <button
                v-for="tab in filterTabs"
                :key="tab.id"
                type="button"
                role="tab"
                class="agent-filter-btn"
                :class="{ 'agent-filter-btn--active': statusFilter === tab.id }"
                :aria-selected="statusFilter === tab.id"
                :data-testid="`agent-filter-${tab.id}`"
                @click="statusFilter = tab.id"
              >
                <span>{{ tab.label }}</span>
                <span class="agent-filter-count">{{ tab.count }}</span>
              </button>
            </div>

            <NInput
              v-model:value="searchQuery"
              size="small"
              clearable
              class="agent-search-input"
              data-testid="agent-search-input"
              :placeholder="t('agentManager.searchPlaceholder')"
            />
          </div>

          <section v-if="showInstalledSection" class="agent-section" data-testid="agent-section-installed">
            <div class="agent-section-head">
              <h3 class="agent-section-title">{{ t('agentManager.sectionInstalled') }}</h3>
              <span class="agent-section-count">{{ installedBuiltinVisibleCount }}</span>
            </div>

            <div class="agent-list-surface" data-theme-surface="card">
              <div class="agent-list-header" aria-hidden="true">
                <span>{{ t('agentManager.colAgent') }}</span>
                <div class="agent-list-header-telemetry">
                  <span>{{ t('agentManager.colAccount') }}</span>
                  <span>{{ t('agentManager.colQuota') }}</span>
                </div>
                <span class="agent-list-header-actions">{{ t('agentManager.colActions') }}</span>
              </div>

              <AgentManagerCard
                v-if="ekkoMatches"
                name="Ekko"
                built-in
                aligned
                :logo="deploymentUrl('/coding-agents/ekko-agent.png')"
                :version="`Studio ${formatVersion(appStore.serverVersion)}`"
                data-testid="agent-card-ekko"
              >
                <template #badges>
                  <NTag type="success" size="small" :bordered="false">{{ t('agentManager.builtIn') }}</NTag>
                </template>
                <template v-if="canManageInstallation" #actions>
                  <NButton
                    secondary
                    size="small"
                    @click="router.push({ name: 'ekko.settings' })"
                  >
                    {{ t('sidebar.settings') }}
                  </NButton>
                </template>
              </AgentManagerCard>

              <AgentManagerCard
                v-if="hermesDetected && hermesMatches"
                name="Hermes"
                installed
                aligned
                :logo="deploymentUrl('/coding-agents/hermes.png')"
                :version="hermesVersion"
                data-testid="agent-card-hermes"
              >
                <template v-if="hermesType" #badges>
                  <NTag
                    data-testid="hermes-source-type"
                    type="info"
                    size="small"
                    :bordered="false"
                  >
                    {{ hermesType }}
                  </NTag>
                </template>

                <template v-if="canManageInstallation" #actions>
                  <NButton
                    secondary
                    size="small"
                    @click="router.push({ name: 'hermes.configSettings' })"
                  >
                    {{ t('sidebar.settings') }}
                  </NButton>
                  <NButton
                    v-if="hermesType === 'CLI'"
                    data-testid="view-hermes-cli-details"
                    secondary
                    size="small"
                    :loading="hermesCliDetailsLoading"
                    @click="openHermesCliDetails"
                  >
                    {{ t('runtimeVersions.viewCliDetails') }}
                  </NButton>
                  <NButton
                    v-if="hermesType === 'Runtime'"
                    type="primary"
                    secondary
                    size="small"
                    @click="runtimeManagerVisible = true"
                  >
                    {{ t('agentManager.manageRuntime') }}
                  </NButton>
                </template>
              </AgentManagerCard>

              <AgentManagerCard
                v-for="agent in installedCodingAgents"
                :key="agent.id"
                :name="agent.name"
                :vendor="agent.provider"
                :logo="agent.logo"
                installed
                aligned
                :version="installedVersion(agent.id)"
                :account="agentAccountSummary(agent.id)"
                :quota="agentQuotaSummary(agent.id)"
                :data-testid="`agent-card-${agent.id}`"
                @sign-in="openLoginModal(agent)"
                @open-quota="openQuotaModal(agent)"
              >
                <template v-if="canManageInstallation && agent.id === 'dsh'" #summary>
                  <div class="dsh-version-summary" data-testid="dsh-version-summary">
                    <span :title="t('dshVersions.pinned', { version: toolStatus('dsh')?.compatibility?.pinnedVersion || t('dshVersions.notPinned') })">{{ dshPinLabel }}</span>
                    <span :title="t('dshVersions.verified', { version: toolStatus('dsh')?.compatibility?.verifiedVersion || '—' })">{{ t(dshVerified ? 'dshVersions.verifiedSummary' : 'dshVersions.unverified') }}</span>
                  </div>
                </template>

                <template #actions>
                  <NButton
                    v-if="canManageInstallation && (agentMetadata(agent.id)?.installation.updates) && availableUpdateVersion(agent.id)"
                    type="primary"
                    secondary
                    size="small"
                    :loading="installing[agent.id]"
                    :disabled="agent.id === 'dsh' && dshBusy"
                    @click="handleInstall(agent.id)"
                  >
                    {{ t('agentManager.updateToVersion', { version: formatVersion(availableUpdateVersion(agent.id)) }) }}
                  </NButton>
                  <NButton
                    v-else-if="canManageInstallation && agentHasSettings(agent.id)"
                    secondary
                    size="small"
                    :data-testid="`agent-settings-${agent.id}`"
                    @click="openAgentSettings(agent.id)"
                  >
                    {{ t('sidebar.settings') }}
                  </NButton>

                  <NButton
                    v-if="canManageInstallation && agent.id === 'dsh'"
                    secondary
                    size="small"
                    data-testid="dsh-version-manager-open"
                    @click="dshVersionsVisible = true"
                  >
                    {{ t('dshVersions.manage') }}
                  </NButton>

                  <NDropdown
                    v-if="agentMoreOptions(agent).length"
                    trigger="click"
                    placement="bottom-end"
                    :disabled="agent.id === 'dsh' && dshBusy"
                    :menu-props="() => ({ role: 'menu' })"
                    :node-props="(option: DropdownOption) => ({ role: 'menuitem', ...(option.disabled ? { 'aria-disabled': 'true' } : {}) })"
                    :options="agentMoreOptions(agent)"
                    @select="handleAgentMoreSelect(agent, $event)"
                  >
                    <NButton
                      quaternary
                      size="small"
                      class="agent-more-btn"
                      :data-testid="`agent-more-${agent.id}`"
                      :aria-label="t('dshVersions.more')"
                      :loading="checkingUpdate[agent.id] || deleting[agent.id]"
                      :disabled="agent.id === 'dsh' && dshBusy"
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

                <DshManagementStatus
                  v-if="canManageInstallation && agent.id === 'dsh'"
                  compact
                  :operation="dshOperation"
                  :error="dshError"
                  :state="updatePolicies.dsh"
                />
              </AgentManagerCard>
            </div>
          </section>

          <PluginAgentsPanel
            :filter="statusFilter"
            :query="searchQuery"
            show-section-header
            @counts="pluginCounts = $event"
          />

          <section v-if="showUninstalledSection" class="agent-section" data-testid="agent-section-available">
            <div class="agent-section-head">
              <button
                v-if="statusFilter === 'all'"
                type="button"
                class="agent-section-toggle"
                :aria-expanded="!availableCollapsed"
                data-testid="agent-available-toggle"
                @click="availableCollapsed = !availableCollapsed"
              >
                <svg
                  class="agent-section-chevron"
                  :class="{ 'agent-section-chevron--collapsed': availableCollapsed }"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <polyline points="6 9 12 15 18 9" />
                </svg>
                <span class="agent-section-title">{{ t('agentManager.sectionAvailable') }}</span>
                <span class="agent-section-count">{{ uninstalledBuiltinVisibleCount }}</span>
              </button>
              <template v-else>
                <h3 class="agent-section-title">{{ t('agentManager.sectionAvailable') }}</h3>
                <span class="agent-section-count">{{ uninstalledBuiltinVisibleCount }}</span>
              </template>
            </div>

            <div
              v-show="!availableCollapsed || statusFilter === 'uninstalled'"
              class="agent-list-surface"
              data-theme-surface="card"
            >
              <AgentManagerCard
                v-if="!hermesDetected && hermesMatches"
                name="Hermes"
                :logo="deploymentUrl('/coding-agents/hermes.png')"
                :description="t('agentManager.hermesDescription')"
                data-testid="agent-card-hermes"
              >
                <template #badges>
                  <NTag type="warning" size="small" :bordered="false">
                    {{ t('codingAgents.notInstalled') }}
                  </NTag>
                </template>
                <template v-if="canManageInstallation" #actions>
                  <NButton
                    type="primary"
                    secondary
                    size="small"
                    @click="runtimeManagerVisible = true"
                  >
                    {{ t('codingAgents.installNow') }}
                  </NButton>
                </template>
              </AgentManagerCard>

              <AgentManagerCard
                v-for="agent in uninstalledCodingAgents"
                :key="agent.id"
                :name="agent.name"
                :vendor="agent.provider"
                :logo="agent.logo"
                :description="codingAgentDescription(agent)"
                :data-testid="`agent-card-${agent.id}`"
              >
                <template #badges>
                  <NTag type="warning" size="small" :bordered="false">
                    {{ t('codingAgents.notInstalled') }}
                  </NTag>
                </template>

                <template v-if="canManageInstallation && agent.id === 'dsh'" #summary>
                  <div class="dsh-version-summary" data-testid="dsh-version-summary">
                    <span :title="t('dshVersions.pinned', { version: toolStatus('dsh')?.compatibility?.pinnedVersion || t('dshVersions.notPinned') })">{{ dshPinLabel }}</span>
                    <span :title="t('dshVersions.verified', { version: toolStatus('dsh')?.compatibility?.verifiedVersion || '—' })">{{ t(dshVerified ? 'dshVersions.verifiedSummary' : 'dshVersions.unverified') }}</span>
                  </div>
                </template>

                <template v-if="canManageInstallation" #actions>
                  <NButton
                    v-if="agentMetadata(agent.id)?.config.mcp || agentMetadata(agent.id)?.config.settings"
                    secondary
                    size="small"
                    :data-testid="`agent-settings-${agent.id}`"
                    @click="openAgentSettings(agent.id)"
                  >
                    {{ t('sidebar.settings') }}
                  </NButton>
                  <NButton
                    type="primary"
                    secondary
                    size="small"
                    :loading="installing[agent.id]"
                    :disabled="agent.id === 'dsh' && dshBusy"
                    @click="handleInstall(agent.id)"
                  >
                    {{ (agentMetadata(agent.id)?.installation.method === 'manual') ? t('codingAgents.cursorInstallGuide') : t('codingAgents.installNow') }}
                  </NButton>
                  <NButton
                    v-if="canManageInstallation && agent.id === 'dsh'"
                    secondary
                    size="small"
                    data-testid="dsh-version-manager-open"
                    @click="dshVersionsVisible = true"
                  >
                    {{ t('dshVersions.manage') }}
                  </NButton>
                </template>

                <DshManagementStatus
                  v-if="canManageInstallation && agent.id === 'dsh'"
                  compact
                  :operation="dshOperation"
                  :error="dshError"
                />
              </AgentManagerCard>
            </div>
          </section>

          <div v-if="isEmptyFilterResult" class="agent-empty-state" data-theme-surface="card">
            <p>{{ t('agentManager.emptyFilter') }}</p>
          </div>
        </div>
      </div>

    <VersionManagementModal v-model:show="runtimeManagerVisible" />

    <CodingAgentLoginModal
      v-if="loginModalAgent"
      :agent-id="loginModalAgent.id"
      :agent-name="loginModalAgent.name"
      :agent-logo="loginModalAgent.logo"
      @close="loginModalAgent = null"
      @success="handleLoginSuccess"
    />

    <CodingAgentQuotaModal
      v-if="quotaModalAgent"
      :agent-name="quotaModalAgent.name"
      :agent-logo="quotaModalAgent.logo"
      :vendor="quotaModalAgent.provider"
      :account="agentAccountSummary(quotaModalAgent.id)"
      :quota="agentQuotaSummary(quotaModalAgent.id)"
      :loading="refreshingQuotaAgent === quotaModalAgent.id"
      @close="quotaModalAgent = null"
      @refresh="handleRefreshQuotaModal"
      @sign-in="handleQuotaModalSignIn"
    />

    <NDrawer
      v-model:show="terminalLoginVisible"
      class="agent-terminal-login-drawer"
      placement="right"
      width="min(760px, 100vw)"
      data-testid="agent-terminal-login-drawer"
      @after-leave="handleTerminalLoginClosed"
    >
      <NDrawerContent
        v-if="terminalLoginAgent"
        :title="t('agentManager.loginModalTitle', { name: terminalLoginAgent.name })"
        closable
        body-content-style="padding: 0; overflow: hidden; display: flex; flex-direction: column;"
      >
        <div class="agent-terminal-login-banner" data-theme-surface="input">
          <span>{{ terminalLoginHint(terminalLoginAgent) }}</span>
        </div>
        <div class="agent-terminal-login-stage">
          <TerminalPanel
            v-if="terminalLoginVisible"
            :visible="terminalLoginVisible"
            :initial-command="terminalLoginCommand(terminalLoginAgent)"
          />
        </div>
      </NDrawerContent>
    </NDrawer>

    <NDrawer v-model:show="dshVersionsVisible" class="dsh-version-drawer" placement="right" width="var(--studio-drawer-width)">
      <NDrawerContent :title="`DeepSeek Harness · ${t('dshVersions.manage')}`" closable>
        <div class="dsh-version-manager" data-testid="dsh-version-manager">
          <DshManagementStatus :operation="dshOperation" :error="dshError" :state="toolStatus('dsh')?.installed ? updatePolicies.dsh : undefined" />
          <DshVersions v-model:version="dshVersionDraft" :info="toolStatus('dsh')?.compatibility" :current-version="toolStatus('dsh')?.installed ? installedVersion('dsh') : t('codingAgents.notInstalled')"
            :busy="dshBusy" @install="handleInstall('dsh', $event)" />
        </div>
      </NDrawerContent>
    </NDrawer>

    <NDrawer
      v-model:show="hermesCliDetailsVisible"
      placement="right"
      width="var(--studio-drawer-width)"
    >
      <NDrawerContent :title="t('runtimeVersions.cliDetailsTitle')" closable>
        <div data-testid="hermes-cli-details" class="hermes-cli-details">
          <div class="hermes-cli-detail-row">
            <strong>{{ t('runtimeVersions.activePythonPath') }}</strong>
            <code>{{ hermesRuntimeStatus?.hermes.pythonPath || '-' }}</code>
          </div>
          <div class="hermes-cli-detail-row">
            <strong>{{ t('runtimeVersions.activeAgentRoot') }}</strong>
            <code>{{ hermesRuntimeStatus?.hermes.agentRoot || '-' }}</code>
          </div>
          <div class="hermes-cli-detail-row">
            <strong>{{ t('runtimeVersions.activeDataDirectory') }}</strong>
            <code>{{ hermesRuntimeStatus?.hermes.dataDirectory || '-' }}</code>
          </div>
          <HermesDataDirectoryHint />
        </div>
      </NDrawerContent>
    </NDrawer>

    <NDrawer
      v-model:show="aiHelpDrawerVisible"
      class="agent-ai-help-drawer"
      placement="right"
      width="var(--studio-drawer-width)"
    >
      <NDrawerContent :title="t('agentManager.aiHelpDrawerTitle')" closable body-content-style="padding: 0; overflow: hidden;">
        <AiHelpChatPanel
          v-if="aiHelpDrawerVisible"
          standalone
          :initial-composer-text="aiHelpPrompt"
          :composer-persist-draft="false"
        />
      </NDrawerContent>
    </NDrawer>
  </PageLoading>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;
@use '@/styles/agent-list-layout' as agent-list;

.agent-manager-panel {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--theme-content-bg, $bg-main-surface);
}

.hermes-cli-details {
  display: flex;
  flex-direction: column;
  gap: calc(12px * var(--spacing-scale, 1));
}

.hermes-cli-detail-row {
  display: flex;
  flex-direction: column;
  gap: calc(6px * var(--spacing-scale, 1));
  padding: calc(12px * var(--spacing-scale, 1));
  border: var(--border-width, 1px) solid var(--border-color);
  border-radius: var(--radius-component, 6px);

  strong {
    color: var(--text-color-2);
    font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  }

  code {
    overflow-wrap: anywhere;
    color: var(--text-color-1);
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  }
}

:global(.agent-ai-help-dialog p) {
  margin: 0 0 12px;
}

:global(.legacy-data-migration-dialog p) {
  margin: 0 0 12px;
}

:global(.legacy-data-migration-dialog dl) {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: calc(8px * var(--spacing-scale, 1)) calc(12px * var(--spacing-scale, 1));
  margin: 0 0 12px;
}

:global(.legacy-data-migration-dialog dt) {
  color: var(--text-color-2);
}

:global(.legacy-data-migration-dialog dd) {
  min-width: 0;
  margin: 0;
}

:global(.legacy-data-migration-dialog code) {
  overflow-wrap: anywhere;
}

:global(.legacy-data-migration-dialog .legacy-data-migration-warning) {
  margin-bottom: 0;
  color: var(--warning-color);
}

:global(.agent-ai-help-error) {
  max-height: 180px;
  margin: 0;
  padding: calc(10px * var(--spacing-scale, 1)) calc(12px * var(--spacing-scale, 1));
  overflow: auto;
  border-radius: var(--radius-component, 8px);
  background: rgba(127, 127, 127, 0.1);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  white-space: pre-wrap;
  word-break: break-word;
}

:global(.agent-ai-help-drawer .n-drawer-body-content-wrapper),
:global(.agent-terminal-login-drawer .n-drawer-body-content-wrapper) {
  height: 100%;
}

.agent-terminal-login-banner {
  flex: 0 0 auto;
  padding: calc(10px * var(--spacing-scale, 1)) calc(16px * var(--spacing-scale, 1));
  border-bottom: var(--border-width, 1px) solid $border-light;
  background: $bg-input;
  font-size: calc(var(--font-size-base, 14px) * 12.5 / 14);
  color: $text-secondary;
  line-height: 1.45;
}

.agent-terminal-login-stage {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.agent-manager-header-left,
.agent-manager-header-actions {
  display: flex;
  align-items: center;
}

.agent-manager-header-left {
  min-width: 0;
  gap: calc(8px * var(--spacing-scale, 1));
}

.agent-manager-header-actions {
  flex: 0 0 auto;
  gap: calc(8px * var(--spacing-scale, 1));
}

.header-title {
  margin: 0;
}

.agent-manager-spin {
  min-height: 0;
  flex: 1 1 auto;
  overflow-y: auto;

}

.agent-manager-content {
  container: agent-manager / inline-size;
  box-sizing: border-box;
  width: 100%;
  max-width: 1080px;
  min-height: 100%;
  display: flex;
  flex-direction: column;
  gap: calc(20px * var(--spacing-scale, 1));
  margin: 0 auto;
  padding: calc(20px * var(--spacing-scale, 1)) calc(24px * var(--spacing-scale, 1)) calc(32px * var(--spacing-scale, 1));
}

.agent-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: calc(10px * var(--spacing-scale, 1)) calc(12px * var(--spacing-scale, 1));
}

.agent-filter-group {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px;
  padding: 3px;
  border: var(--border-width, 1px) solid $border-light;
  border-radius: var(--radius-component, 10px);
  background: $bg-input;
}

.agent-filter-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: $text-secondary;
  display: inline-flex;
  align-items: center;
  gap: calc(6px * var(--spacing-scale, 1));
  padding: calc(5px * var(--spacing-scale, 1)) calc(10px * var(--spacing-scale, 1));
  border-radius: calc(var(--radius-component, 10px) - 3px);
  font-family: inherit;
  font-size: calc(var(--font-size-base, 14px) * 12.5 / 14);
  font-weight: 500;
  line-height: 1.3;
  cursor: pointer;
  transition: background-color 150ms ease, color 150ms ease;

  &:hover {
    color: $text-primary;
    background: rgba(var(--text-primary-rgb), 0.04);
  }

  &:focus-visible {
    outline: 2px solid $accent-primary;
    outline-offset: 1px;
  }
}

.agent-filter-btn--active {
  color: $text-primary;
  font-weight: 600;
  background: rgba(var(--accent-primary-rgb), 0.12);

  .agent-filter-count {
    color: $text-primary;
  }
}

.agent-filter-count {
  font-size: calc(var(--font-size-base, 14px) * 11.5 / 14);
  font-variant-numeric: tabular-nums;
  color: $text-muted;
}

.agent-search-input {
  width: 240px;
  max-width: 100%;
}

.agent-section {
  display: flex;
  flex-direction: column;
  gap: calc(8px * var(--spacing-scale, 1));
  min-width: 0;
}

.agent-section-head {
  display: flex;
  align-items: baseline;
  gap: calc(8px * var(--spacing-scale, 1));
  padding: 0 calc(2px * var(--spacing-scale, 1));
}

.agent-section-title {
  margin: 0;
  font-size: calc(var(--font-size-base, 14px) * 13 / 14);
  font-weight: 600;
  color: $text-secondary;
  letter-spacing: -0.01em;
}

.agent-section-count {
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  font-variant-numeric: tabular-nums;
  color: $text-muted;
}

.agent-section-toggle {
  appearance: none;
  border: 0;
  background: transparent;
  padding: calc(2px * var(--spacing-scale, 1)) 0;
  display: inline-flex;
  align-items: center;
  gap: calc(6px * var(--spacing-scale, 1));
  color: $text-secondary;
  font-family: inherit;
  cursor: pointer;
  border-radius: calc(var(--radius-component, 6px) * 0.6);

  &:hover {
    color: $text-primary;

    .agent-section-title {
      color: $text-primary;
    }
  }

  &:focus-visible {
    outline: 2px solid $accent-primary;
    outline-offset: 2px;
  }
}

.agent-section-chevron {
  transition: transform 180ms ease;
}

.agent-section-chevron--collapsed {
  transform: rotate(-90deg);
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

@container (max-width: #{agent-list.$stack-at}) {
  .agent-list-header {
    display: none;
  }
}

.agent-empty-state {
  padding: calc(32px * var(--spacing-scale, 1)) calc(20px * var(--spacing-scale, 1));
  text-align: center;
  border: var(--border-width, 1px) solid $border-light;
  border-radius: var(--radius-component, 14px);
  background: $bg-card;
  color: $text-secondary;

  p {
    margin: 0;
    font-size: calc(var(--font-size-base, 14px) * 13 / 14);
  }
}

.dsh-version-summary {
  display: inline-flex;
  flex-wrap: wrap;
  column-gap: calc(8px * var(--spacing-scale, 1));
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  color: $text-muted;
  overflow-wrap: anywhere;
}

.dsh-version-manager {
  display: flex;
  flex-direction: column;
  gap: calc(16px * var(--spacing-scale, 1));
  min-width: 0;
  padding-bottom: env(safe-area-inset-bottom, 0px);
}

.dsh-version-drawer {
  max-height: 100dvh;
}

@container agent-manager (max-width: 600px) {
  .agent-toolbar {
    flex-direction: column;
    align-items: stretch;
  }

  .agent-filter-group {
    width: 100%;
  }

  .agent-filter-btn {
    flex: 1 1 auto;
    justify-content: center;
  }

  .agent-search-input {
    width: 100%;
  }
}

@media (max-width: $breakpoint-mobile) {
  .agent-manager-content {
    padding: calc(14px * var(--spacing-scale, 1)) calc(14px * var(--spacing-scale, 1)) calc(24px * var(--spacing-scale, 1));
  }
}
</style>
