import { createPinia } from 'pinia'
import { describe, expect, it, vi } from 'vitest'
import { formatReview, prepareReviewRequest, reviewLines } from '@/utils/hermes/workspace-review'
import { invalidateAuth } from '@/api/auth-invalidation'
import { useToolPanelStore } from '@/stores/hermes/tool-panel'
import { fetchWorkspaceRunChangeFile, type WorkspaceRunChangeSummary, type WorkspaceRunChangeFileDetail } from '@/api/studio/sessions'

vi.mock('@/api/studio/sessions', () => ({ fetchWorkspaceRunChangeFile: vi.fn() }))

const change = {
  session_id: 'session', change_id: 'run:1',
  files: [1, 2].map(id => ({ id, path: 'src/' + id + '.ts', session_id: 'session', change_id: 'run:1' })),
} as WorkspaceRunChangeSummary

describe('workspace review', () => {
  it('anchors old and new lines within hunks, skipping headers and missing-newline markers', () => {
    const rows = reviewLines([
      '--- a/file', '+++ b/file', '@@ -8,2 +9,2 @@', ' context', '--- removed', '\\ No newline at end of file',
      '+++ added', '@@ -50,0 +51 @@ func', '+new', '@@ -77 +78,0 @@', '-last', '',
    ].join('\r\n'))
    expect(rows.map(r => [r.oldLine ?? null, r.newLine ?? null])).toEqual([
      [null, null], [null, null], [null, null], [8, 9], [9, null], [null, null], [null, 10],
      [null, null], [null, 51], [null, null], [77, null],
    ])
  })

  it('groups by file, quoting snippets and filtering stale file IDs and blank notes', () => {
    expect(formatReview(change, [
      { fileId: 2, body: 'Add tests' }, { fileId: 1, body: '  ' }, { fileId: 99, body: 'stale' },
      { fileId: 1, line: { key: 3, oldLine: 7, text: '-"old"' }, body: 'First\nSecond' },
    ], 'Review', line => 'old ' + line.oldLine)).toBe(
      'Review\n\n"src/1.ts"\n- old 7 ' + JSON.stringify('-"old"') + '\n  First\n  Second\n\n"src/2.ts"\n- Add tests',
    )
  })

  it('bounds the review request, signals truncation and skips binary and over-budget file reads', async () => {
    const load = vi.fn(async () => 'abcdefgh')
    const request = await prepareReviewRequest({
      ...change, files: [{ ...change.files[0]!, binary: true, path: 'image.png' }, ...change.files],
    }, load, { request: 'Review', partial: 'Partial', binary: 'Binary', unavailable: 'Unavailable' }, 4)
    expect(load).toHaveBeenCalledTimes(1)
    expect(request).toContain('Partial')
    expect(request).toContain('Binary')
    expect(request).toContain('src/2.ts')
    expect(request).toContain('Unavailable')
    expect(request).toContain('abcd')
    expect(request).not.toContain('efgh')
  })

  it('ignores stale patches, isolates notes by turn and session and forgets them on logout', async () => {
    const panel = useToolPanelStore(createPinia())
    const fetch = vi.mocked(fetchWorkspaceRunChangeFile)
    let resolveFirst!: (file: WorkspaceRunChangeFileDetail) => void
    fetch.mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve }))
    const first = panel.openWorkspaceDiff(change.files[0]!, change)
    panel.reviewFor(change)!.comments.push({ fileId: 1, body: 'Keep' })
    fetch.mockResolvedValueOnce({ patch: 'current' } as WorkspaceRunChangeFileDetail)
    await panel.openWorkspaceDiff(change.files[1]!, change)
    resolveFirst({ patch: 'stale' } as WorkspaceRunChangeFileDetail)
    await first
    expect(panel.workspaceDiff?.patch).toBe('current')
    panel.closeWorkspaceDiff()
    expect(panel.reviewFor(change)?.comments).toHaveLength(1)
    expect(panel.reviewFor({ ...change, session_id: 'other' })).toBeUndefined()
    expect(panel.reviewFor({ ...change, change_id: 'run:2' })).toBeUndefined()
    invalidateAuth()
    expect(panel.reviewFor(change)).toBeUndefined()
  })
})
