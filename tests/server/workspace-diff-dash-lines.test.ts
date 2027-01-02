import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  completeWorkspaceRunCheckpointDraft,
  startWorkspaceRunCheckpoint,
} from '../../packages/server/src/modules/studio/services/chat-run/workspace-diff-tracker'
import { getWorkspaceFileGitDiff } from '../../packages/server/src/modules/studio/services/files/workspace-git-status'

vi.mock('../../packages/server/src/modules/studio/repositories/workspace-run-changes-store', () => ({
  saveWorkspaceRunChange: vi.fn(),
}))

let workspace: string
const run = { sessionId: 'session', runId: 'run' }

function git(...args: string[]) {
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: workspace, stdio: 'ignore' })
}

beforeEach(() => {
  workspace = realpathSync(mkdtempSync(join(tmpdir(), 'studio-diff-')))
  git('init')
  writeFileSync(join(workspace, 'query.sql'), '-- first\nSELECT 1;\n-- last\n')
  writeFileSync(join(workspace, 'post.md'), '---\ntitle: Post\n---\nText\n')
  git('add', '.')
  git('commit', '-m', 'init')
})

afterEach(() => rmSync(workspace, { recursive: true, force: true }))

it('lists a file in the change card when only lines starting with -- or ++ changed', () => {
  startWorkspaceRunCheckpoint({ ...run, workspace })
  writeFileSync(join(workspace, 'query.sql'), 'SELECT 1;\n++ added\n')
  writeFileSync(join(workspace, 'post.md'), 'title: Post\nText\n')

  const draft = completeWorkspaceRunCheckpointDraft({ ...run, workspace })

  expect(draft?.files.map(file => [file.path, file.additions, file.deletions]).sort()).toEqual([
    ['post.md', 0, 2],
    ['query.sql', 1, 2],
  ])
})

it('counts those lines in the diff of a single workspace file', async () => {
  writeFileSync(join(workspace, 'query.sql'), 'SELECT 1;\n++ added\n')

  expect(await getWorkspaceFileGitDiff(workspace, 'query.sql')).toMatchObject({ additions: 1, deletions: 2 })
})
