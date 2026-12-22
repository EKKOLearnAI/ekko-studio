import { defineStore } from 'pinia'
import { onScopeDispose, ref } from 'vue'
import { onAuthInvalidated } from '@/api/auth-invalidation'
import { reviewKey, type ReviewDraft } from '@/utils/hermes/workspace-review'
import {
  fetchWorkspaceRunChangeFile,
  type WorkspaceRunChangeFileSummary,
  type WorkspaceRunChangeSummary,
} from '@/api/studio/sessions'

export interface WorkspaceDiffPanelState {
  file: WorkspaceRunChangeFileSummary | {
    id: string | number
    path: string
    additions: number
    deletions: number
    binary: boolean
    session_id?: string
    change_id?: string
  }
  change?: WorkspaceRunChangeSummary
  workspace: string
  patch: string
  loading: boolean
  unavailable: boolean
  editable: boolean
}

export const useToolPanelStore = defineStore('hermes-tool-panel', () => {
  const workspaceDiff = ref<WorkspaceDiffPanelState | null>(null)
  const reviews = ref(new Map<string, ReviewDraft>())
  let requestGeneration = 0

  onScopeDispose(onAuthInvalidated(() => {
    reviews.value.clear()
    closeWorkspaceDiff()
  }))

  function reviewFor(change: WorkspaceRunChangeSummary): ReviewDraft | undefined {
    return reviews.value.get(reviewKey(change))
  }

  async function openWorkspaceDiff(file: WorkspaceRunChangeFileSummary, change: WorkspaceRunChangeSummary): Promise<void> {
    if (file.session_id !== change.session_id || file.change_id !== change.change_id) return
    if (!reviewFor(change)) reviews.value.set(reviewKey(change), { viewed: new Set(), comments: [] })
    const generation = ++requestGeneration
    workspaceDiff.value = {
      file,
      change,
      workspace: change.workspace || '',
      patch: '',
      loading: !file.binary,
      unavailable: false,
      editable: true,
    }
    if (file.binary) return

    try {
      const detail = await fetchWorkspaceRunChangeFile(file.session_id, file.change_id, file.id)
      if (generation !== requestGeneration || workspaceDiff.value?.file.id !== file.id) return
      workspaceDiff.value.patch = detail?.patch || ''
      workspaceDiff.value.unavailable = !detail?.patch
      workspaceDiff.value.loading = false
    } catch {
      if (generation !== requestGeneration || workspaceDiff.value?.file.id !== file.id) return
      workspaceDiff.value.patch = ''
      workspaceDiff.value.unavailable = true
      workspaceDiff.value.loading = false
    }
  }

  function openInlineWorkspaceDiff(
    file: WorkspaceDiffPanelState['file'],
    patch: string | null | undefined,
    workspace = '',
  ): void {
    requestGeneration += 1
    workspaceDiff.value = {
      file,
      workspace,
      patch: patch || '',
      loading: false,
      unavailable: !file.binary && !patch,
      editable: false,
    }
  }

  function closeWorkspaceDiff(): void {
    requestGeneration += 1
    workspaceDiff.value = null
  }

  return {
    workspaceDiff,
    reviews,
    reviewFor,
    openWorkspaceDiff,
    openInlineWorkspaceDiff,
    closeWorkspaceDiff,
  }
})
