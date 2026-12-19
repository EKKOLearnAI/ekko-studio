import { computed, ref, shallowRef, watch } from 'vue'
import { fetchCodingAgentModels, type CodingAgentId, type CodingAgentModelCatalog } from '@/api/coding-agents'
import { getBaseUrl, getStoredUserId, getActiveProfileName } from '@/api/client'
import { onAuthInvalidated } from '@/api/auth-invalidation'

const CACHE_PREFIX = 'studio_native_models_v1:'
const PLUGIN_CACHE_AGE = 24 * 60 * 60 * 1000
const entries = new Map<string, ReturnType<typeof createEntry>>()
const usable = (catalog?: CodingAgentModelCatalog) => catalog?.status === 'ready' || catalog?.status === 'empty'

function readPluginCatalog(key: string, agent: CodingAgentId): CodingAgentModelCatalog | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || 'null')
    if (saved?.catalog?.agentId === agent && usable(saved.catalog)
      && Array.isArray(saved.catalog.models) && saved.catalog.models.every((model: any) =>
        typeof model?.id === 'string' && typeof model?.name === 'string'
        && ['resolvedModel', 'modelFamily', 'modelFamilyName', 'reasoningEffort'].every(key => model[key] === undefined || typeof model[key] === 'string')
        && (model.reasoningEfforts === undefined || (Array.isArray(model.reasoningEfforts)
          && model.reasoningEfforts.every((value: unknown) => typeof value === 'string'))))
      && typeof saved.savedAt === 'number' && saved.savedAt <= Date.now()
      && Date.now() - saved.savedAt < PLUGIN_CACHE_AGE) {
      return saved.catalog
    }
  } catch { /* Browser storage is optional. */ }
}

function createEntry(key: string, agent: CodingAgentId, profile?: string) {
  const plugin = agent.startsWith('plugin:')
  const catalog = shallowRef<CodingAgentModelCatalog | undefined>(plugin ? readPluginCatalog(key, agent) : undefined)
  const loading = ref(false)
  const refreshFailed = ref(false)
  let pending: Promise<void> | undefined
  let refreshing = false

  function reload(refresh = false): Promise<void> {
    if (pending) return refresh && !refreshing ? pending.then(() => reload(true)) : pending
    refreshing = refresh
    loading.value = true
    refreshFailed.value = false
    pending = (async () => {
      try {
        const result = await fetchCodingAgentModels({ agent, refresh, profile })
        const next = result.agents.find(entry => entry.agentId === agent)
        if (!next || !usable(next) || (!plugin && refresh && !next.models.length && catalog.value?.models.length)) {
          refreshFailed.value = true
          if (!usable(catalog.value)) catalog.value = next
          return
        }
        catalog.value = next
        refreshFailed.value = !!next.refreshStatus
        if (!plugin) return
        try { localStorage.setItem(key, JSON.stringify({ catalog: next, savedAt: Date.now() })) }
        catch { /* Keep the successful in-memory result. */ }
      } catch {
        refreshFailed.value = true
      } finally {
        loading.value = false
        pending = undefined
      }
    })()
    return pending
  }
  return { catalog, loading, refreshFailed, reload, users: 0 }
}

function acquireEntry(agent: CodingAgentId, requestedProfile: string | undefined, onCleanup: (release: () => void) => void) {
  let identity = ['local', 'authenticated'] as Array<string | number | null>
  try { identity = [getBaseUrl(), getStoredUserId()] } catch { /* Non-browser environments. */ }
  const profile = agent.startsWith('plugin:') ? requestedProfile || getActiveProfileName() || 'default' : undefined
  const key = `${CACHE_PREFIX}${JSON.stringify([...identity, agent, ...(profile ? [profile] : [])])}`
  let entry = entries.get(key)
  if (!entry) {
    if (entries.size >= 64) entries.delete(entries.keys().next().value!)
    entry = createEntry(key, agent, profile)
    entries.set(key, entry)
  }
  // Model and effort fields share live state only while mounted.
  if (!profile) {
    const active = entry
    active.users++
    onCleanup(() => {
      if (--active.users === 0 && entries.get(key) === active) entries.delete(key)
    })
  }
  return entry
}
onAuthInvalidated(() => entries.clear())

/** Native CLI catalogs are shared; plugin catalogs also belong to the selected Profile. */
export function useCodingAgentModels(agent: () => CodingAgentId, enabled: () => boolean, profile: () => string | undefined = () => undefined) {
  const entry = shallowRef<ReturnType<typeof createEntry>>()
  watch([agent, enabled, profile], (_, __, onCleanup) => {
    entry.value = enabled() ? acquireEntry(agent(), profile(), onCleanup) : undefined
    void entry.value?.reload()
  }, { immediate: true })
  return {
    catalog: computed(() => entry.value?.catalog.value),
    loading: computed(() => entry.value?.loading.value ?? false),
    refreshFailed: computed(() => entry.value?.refreshFailed.value ?? false),
    reload: (refresh = false) => entry.value?.reload(refresh),
  }
}
