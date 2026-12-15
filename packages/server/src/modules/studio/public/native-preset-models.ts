/** A prior server catalog may confirm a preset, never authorize execution or reject a new model. */
export interface NativeModelSelection {
  model: string
  reasoningEffort?: string
}
interface Model {
  id: string
  hidden?: boolean
  isDefault?: boolean
  reasoningEffort?: string
  reasoningEfforts?: readonly string[]
}
interface Catalog {
  status: string
  models: readonly Model[]
}

export function nativeModel(catalog: Catalog, selection: NativeModelSelection) {
  return catalog.models.find(m => !m.hidden && (selection.model ? m.id === selection.model : m.isDefault))
}

export function supportsNativeEffort(model: Model, effort?: string) {
  return !effort || (model.reasoningEffort ? model.reasoningEffort === effort : !!model.reasoningEfforts?.includes(effort))
}

export function confirmsPreset(catalog: Catalog, checkedAt: number, selection: NativeModelSelection) {
  const age = Date.now() - checkedAt
  if (catalog.status !== 'ready' || !(age >= 0 && age < 15 * 60_000)) return false
  const model = nativeModel(catalog, selection)
  return !!model && supportsNativeEffort(model, selection.reasoningEffort)
}

// Stop waiting without cancelling the picker or its shared discovery. Always observe late rejections.
export async function waitForCatalog<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), Math.max(0, ms))
    })])
  } finally { clearTimeout(timer) }
}

/** Give live removals, authentication failures and other definitive answers priority. */
export async function catalogForPreset<T extends Catalog>(
  request: { work: Promise<T>; startedAt: number }, recent: T, stillValid: () => boolean | Promise<boolean>,
): Promise<T> {
  const result = await waitForCatalog(request.work, request.startedAt + 1000 - Date.now())
  if (result && result.status !== 'timeout') return result
  return await stillValid() ? recent : request.work
}
