import type { FileListResult } from './workspace-files'

export const maxAppUpload = 50 * 1024 * 1024
export const maxPreview = 10 * 1024 * 1024

export type FileAction =
  | { op: 'list'; path: string }
  | { op: 'preview' | 'download'; path: string; size: number }
  | { op: 'upload'; path: string; bytes: ArrayBuffer }

export type FileCommand = {
  type: 'files'
  requestId: string
  sessionId: string
  workspace: string
  action: FileAction | { op: 'cancel' }
}

export type FileResult =
  | { op: 'list'; listing: FileListResult }
  | { op: 'preview' | 'download'; bytes: ArrayBuffer }
  | { op: 'upload' }
  | { op: 'progress'; received: number; total: number }
  | { op: 'error'; message: string }

export function validRelativePath(path: string) {
  return typeof path === 'string' && path.split('/').every(part => !!part && part === part.trim()
    && part !== '.' && part !== '..' && !/[\\:\0]/.test(part))
}
