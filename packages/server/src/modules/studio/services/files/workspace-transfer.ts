import { constants } from 'node:fs'
import { copyFile, rm } from 'node:fs/promises'
import { resolveWorkspacePath } from '../workspace/manager'
import { completeAppUpload } from './app-upload'
import { isSensitivePath } from './file-policy'

type Workspace = { workspace?: string | null; profile?: string | null }

// The controller has already checked access to the session. A view may be
// stale, so the root sent by the controller is only a precondition, never a
// directory supplied to the filesystem.
export async function resolveTransferPath(session: Workspace, profile: string, root: unknown, path: unknown, directory = false) {
  const workspace = session.workspace?.trim()
  if (!workspace || workspace !== root || (session.profile || 'default') !== profile) {
    throw Object.assign(new Error('Workspace changed'), { code: 'workspace_changed', status: 409 })
  }
  if (typeof path !== 'string' || (path !== '' && path.split('/').some(part =>
    !part || part === '.' || part === '..' || part !== part.trim() || /[\\:\0]/.test(part)))) {
    throw Object.assign(new Error('Invalid file path'), { code: 'invalid_path', status: 400 })
  }
  return resolveWorkspacePath(workspace, path, { access: 'contained', allowEmpty: directory })
}

export async function publishWorkspaceUpload(
  target: { fullPath: string; relativePath: string },
  upload: { id: string; owner: string; profile: string },
) {
  if (isSensitivePath(target.relativePath.toLowerCase())) {
    throw Object.assign(new Error('Cannot modify sensitive file'), { code: 'permission_denied', status: 403 })
  }
  // The upload ID is checked against the authenticated owner and Profile.
  // Its staging directory can be on a different volume from the workspace.
  const file = await completeAppUpload(upload)
  try {
    await copyFile(file.path, target.fullPath, constants.COPYFILE_EXCL)
  } finally {
    await rm(file.path, { force: true }).catch(() => {})
  }
}
