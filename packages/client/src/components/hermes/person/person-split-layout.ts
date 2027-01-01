import type { Tile } from './person-tiles'

interface SplitLayout {
  ids: string[]
  recent: string[]
  custom: Tile | null
}

// Each leaf must refer to exactly one member. Fall back to automatic tiling
// independently of the selection if a saved divider tree is unusable.
function validTile(tile: Tile | null, remaining: Set<string>): boolean {
  if (typeof tile === 'string') return remaining.delete(tile)
  return !!tile && (tile.axis === 'x' || tile.axis === 'y')
    && Number.isFinite(tile.ratio) && tile.ratio > 0 && tile.ratio < 1
    && validTile(tile.first, remaining) && validTile(tile.second, remaining)
}

export function readSplitLayout(key: string, accepts = (id: string) => id.startsWith('person-main-')): SplitLayout | null {
  try {
    const raw = sessionStorage.getItem(key)
    if (!raw) return null
    const { ids, recent, custom } = JSON.parse(raw) as SplitLayout
    if (!Array.isArray(ids) || ids.length < 2 || !ids.every(id => typeof id === 'string' && accepts(id))) return null
    const members = new Set(ids)
    if (members.size !== ids.length) return null
    const order = Array.isArray(recent) ? recent.filter(id => members.has(id)) : []
    return {
      ids,
      recent: [...new Set([...order, ...ids])],
      custom: validTile(custom, members) && !members.size ? custom : null,
    }
  } catch { return null }
}

export function saveSplitLayout(key: string, layout: SplitLayout | null) {
  try {
    if (!layout || layout.ids.length < 2) sessionStorage.removeItem(key)
    else sessionStorage.setItem(key, JSON.stringify(layout))
  } catch { /* Splitting also works when browser storage is unavailable. */ }
}
