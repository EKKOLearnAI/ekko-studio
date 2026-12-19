import { chmod, mkdir, stat } from 'fs/promises'

/**
 * Creates `directory` and removes group and other access from it, so other
 * local accounts cannot reach anything stored below it (database, uploads,
 * logs, backups) whatever mode those files were created with under the
 * process umask. Owner permissions are left as they are. A no-op on Windows.
 */
export async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') return
  const { mode } = await stat(directory)
  if (mode & 0o077) await chmod(directory, mode & 0o700)
}
