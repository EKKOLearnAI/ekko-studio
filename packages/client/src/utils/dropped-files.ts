/**
 * Split a drop into attachable files and folder names. Browsers list a dropped
 * folder in `files` as an ordinary File whose bytes can never be read, so only
 * the entry API tells the two apart. Must run synchronously inside the event.
 */
export function readDroppedFiles(dataTransfer: DataTransfer | null): { files: File[]; folders: string[] } {
  const files: File[] = []
  const folders: string[] = []
  const items = Array.from(dataTransfer?.items || []).filter(item => item.kind === 'file')
  if (!items.length) return { files: Array.from(dataTransfer?.files || []), folders }

  for (const item of items) {
    const entry = item.webkitGetAsEntry?.()
    if (entry?.isDirectory) {
      folders.push(entry.name)
      continue
    }
    const file = item.getAsFile()
    if (file) files.push(file)
  }
  return { files, folders }
}
