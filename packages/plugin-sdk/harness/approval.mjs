import { createHash } from 'node:crypto'

/** Identify the exact tool input without putting unredacted arguments on an approval card. */
export function approvalScope(name, input) {
  if (input == null) return {}
  const scopeKey = createHash('sha256').update(JSON.stringify([name, input])).digest('hex')
  return { scopeKey }
}
