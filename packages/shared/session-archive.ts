export interface ArchiveTarget {
  id: string
  profile: string
}

export type ArchiveStatus = 'archived' | 'already_archived' | 'not_found' | 'forbidden' | 'global_agent' | 'failed'

export interface ArchiveResult extends ArchiveTarget {
  status: ArchiveStatus
}

export function archiveTargetKey({ id, profile }: ArchiveTarget): string {
  return JSON.stringify([profile, id])
}
