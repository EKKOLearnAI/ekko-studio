import type { WorkspaceRunChangeSummary } from '@/api/studio/sessions'

export interface ReviewLine {
  key: number
  text: string
  oldLine?: number
  newLine?: number
}

export interface ReviewComment {
  fileId: number
  line?: ReviewLine
  body: string
}

export interface ReviewDraft {
  viewed: Set<number>
  comments: ReviewComment[]
}

export function reviewKey(change: Pick<WorkspaceRunChangeSummary, 'session_id' | 'change_id'>): string {
  return JSON.stringify([change.session_id, change.change_id])
}

// Only number lines inside a hunk. A source line can itself look like a +++ or --- header.
export function reviewLines(patch: string): ReviewLine[] {
  const lines = patch.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  let oldLine = 0, newLine = 0, oldLeft = 0, newLeft = 0
  return lines.map((text, key) => {
    const row: ReviewLine = { key, text }
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text)
    if (header) {
      oldLine = Number(header[1])
      oldLeft = Number(header[2] ?? 1)
      newLine = Number(header[3])
      newLeft = Number(header[4] ?? 1)
    } else if (text.startsWith('-') && oldLeft > 0) {
      row.oldLine = oldLine++
      oldLeft--
    } else if (text.startsWith('+') && newLeft > 0) {
      row.newLine = newLine++
      newLeft--
    } else if (text.startsWith(' ') && oldLeft > 0 && newLeft > 0) {
      row.oldLine = oldLine++
      row.newLine = newLine++
      oldLeft--
      newLeft--
    } else if (!text.startsWith('\\')) {
      oldLeft = newLeft = 0
    }
    return row
  })
}

export function formatReview(
  change: Pick<WorkspaceRunChangeSummary, 'files'>,
  comments: ReviewComment[],
  instruction: string,
  location: (line: ReviewLine) => string,
): string {
  const notes: string[] = []
  for (const file of change.files) {
    const fileNotes = comments.filter(note => note.fileId === file.id && note.body.trim())
    if (!fileNotes.length) continue
    const lines = fileNotes.map(({ line, body }) => {
      const excerpt = line && (line.text.length > 180 ? line.text.slice(0, 180) + '…' : line.text)
      const anchor = line ? location(line) + ' ' + JSON.stringify(excerpt) + '\n  ' : ''
      return '- ' + anchor + body.trim().replace(/\n/g, '\n  ')
    })
    notes.push([JSON.stringify(file.path), ...lines].join('\n'))
  }
  return notes.length ? [instruction, ...notes].join('\n\n') : ''
}

// Avoid silently turning a large review into an unbounded prompt. Keep every file
// in the manifest even if its patch is unavailable or only an excerpt will fit.
export async function prepareReviewRequest(
  change: WorkspaceRunChangeSummary,
  load: (file: WorkspaceRunChangeSummary['files'][number]) => Promise<string | null>,
  labels: { request: string; partial: string; binary: string; unavailable: string },
  budget = 24_000,
) {
  const manifest: string[] = []
  const patches: string[] = []
  let partial = change.truncated
  for (const file of change.files) {
    const path = JSON.stringify(file.path)
    const patch = !file.binary && budget > 0 ? await load(file) : null
    const incomplete = file.truncated || (patch && patch.length > budget)
    const warning = file.binary ? labels.binary : !patch ? labels.unavailable : incomplete ? labels.partial : ''
    manifest.push(['- ' + path, '(+' + file.additions + ' -' + file.deletions + ')', warning].filter(Boolean).join(' '))
    if (warning) partial = true
    if (!patch) continue
    const excerpt = patch.slice(0, budget)
    patches.push(path + '\n' + excerpt)
    budget -= excerpt.length
  }
  return [labels.request, partial ? labels.partial : '', manifest.join('\n'), ...patches].filter(Boolean).join('\n\n')
}
