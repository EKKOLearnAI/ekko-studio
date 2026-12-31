export type Axis = 'x' | 'y'
export type DropZone = 'center' | 'left' | 'right' | 'top' | 'bottom'
export type Tile = string | Branch
interface Branch {
  axis: Axis
  ratio: number
  first: Tile
  second: Tile
}
export interface Rect { x: number; y: number; width: number; height: number }
export interface Divider { branch: Branch; rect: Rect; position: number }

function group(items: Tile[], axis: Axis): Tile {
  if (items.length === 1) return items[0]!
  const half = Math.ceil(items.length / 2)
  return { axis, ratio: half / items.length, first: group(items.slice(0, half), axis), second: group(items.slice(half), axis) }
}

export function tileBots(ids: string[], width: number, height: number): Tile | null {
  if (!ids.length) return null
  // Aim for readable landscape transcripts, distributing incomplete rows evenly.
  const ideal = Math.round(Math.sqrt(ids.length * width / Math.max(1, height * 1.55)))
  const columns = Math.max(1, Math.min(ids.length, Math.floor(width / 240), ideal))
  const rows = Math.ceil(ids.length / columns)
  const groups: Tile[] = []
  let offset = 0
  for (let i = 0; i < rows; i++) {
    const count = Math.ceil((ids.length - offset) / (rows - i))
    groups.push(group(ids.slice(offset, offset + count), 'x'))
    offset += count
  }
  return group(groups, 'y')
}

function replace(tile: Tile, visit: (id: string) => Tile | null): Tile | null {
  if (typeof tile === 'string') return visit(tile)
  const first = replace(tile.first, visit)
  const second = replace(tile.second, visit)
  if (first === null) return second
  if (second === null) return first
  return { ...tile, first, second }
}

export function moveTile(root: Tile, source: string, target: string, zone: DropZone): Tile {
  if (source === target) return root
  if (zone === 'center') return replace(root, id => id === source ? target : id === target ? source : id)!
  const rest = replace(root, id => id === source ? null : id)!
  const before = zone === 'left' || zone === 'top'
  return replace(rest, id => id !== target ? id : {
    axis: zone === 'left' || zone === 'right' ? 'x' : 'y', ratio: .5,
    first: before ? source : target, second: before ? target : source,
  })!
}

export function fitTiles(root: Tile, ids: string[], bounds: Rect): Tile | null {
  let next = replace(root, id => ids.includes(id) ? id : null)
  if (!next) return null
  for (const id of ids) {
    const { rects } = measureTiles(next, bounds)
    if (rects.has(id)) continue
    const [target, rect] = [...rects].sort((a, b) => b[1].width * b[1].height - a[1].width * a[1].height)[0]!
    next = moveTile(next, id, target, rect.width > 1.5 * rect.height ? 'right' : 'bottom')
  }
  return next
}

export function measureTiles(root: Tile | null, bounds: Rect) {
  const rects = new Map<string, Rect>()
  const dividers: Divider[] = []
  function place(tile: Tile, rect: Rect) {
    if (typeof tile === 'string') { rects.set(tile, rect); return }
    const axis = tile.axis
    const dimension = axis === 'x' ? 'width' : 'height'
    const size = rect[dimension]
    const min = Math.min(size * .3, axis === 'x' ? 180 : 100)
    const position = Math.round(Math.max(min, Math.min(size - min, size * tile.ratio)))
    dividers.push({ branch: tile, rect, position })
    place(tile.first, { ...rect, [dimension]: position })
    place(tile.second, { ...rect, [axis]: rect[axis] + position, [dimension]: size - position })
  }
  if (root !== null) place(root, bounds)
  return { rects, dividers }
}
