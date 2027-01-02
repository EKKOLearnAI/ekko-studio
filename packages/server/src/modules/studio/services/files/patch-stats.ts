/** Count the changed lines of a patch that Git wrote. */
export function countPatchLines(patch: string): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  let inHunk = false
  for (const line of patch.split('\n')) {
    // The "---" and "+++" file headers only occur between these two. Inside a
    // hunk the same text is a changed line, for example a removed "-- comment".
    if (line.startsWith('diff --git ')) inHunk = false
    else if (line.startsWith('@@')) inHunk = true
    else if (inHunk && line.startsWith('+')) additions += 1
    else if (inHunk && line.startsWith('-')) deletions += 1
  }
  return { additions, deletions }
}
