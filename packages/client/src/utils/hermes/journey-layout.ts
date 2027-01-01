import type { JourneyEdge, JourneyNode } from '@/api/hermes/journey'

export type JourneyNodeColumn = 'memory' | 'skill'

export interface JourneyLayoutNode {
  id: string
  column: JourneyNodeColumn
  degree: number
  position: {
    x: number
    y: number
  }
}

export interface JourneyLayoutOptions {
  memoryX?: number
  skillX?: number
  verticalGap?: number
  columnGap?: number
  groupGap?: number
  maxRows?: number
}

const DEFAULT_MEMORY_X = 80
const DEFAULT_VERTICAL_GAP = 112
const DEFAULT_COLUMN_GAP = 290
const DEFAULT_GROUP_GAP = 200
const DEFAULT_MAX_ROWS = 8

function baseNodeCompare(a: JourneyNode, b: JourneyNode): number {
  const aTime = a.timestamp
  const bTime = b.timestamp
  if (aTime && bTime && aTime !== bTime) return aTime - bTime
  if (aTime && !bTime) return -1
  if (!aTime && bTime) return 1

  const categoryOrder = (a.category || '').localeCompare(b.category || '')
  if (categoryOrder !== 0) return categoryOrder

  const labelOrder = (a.label || '').localeCompare(b.label || '')
  if (labelOrder !== 0) return labelOrder
  return a.id.localeCompare(b.id)
}

function neighborMap(edges: JourneyEdge[]): Map<string, Set<string>> {
  const neighbors = new Map<string, Set<string>>()
  const connect = (source: string, target: string) => {
    const current = neighbors.get(source) || new Set<string>()
    current.add(target)
    neighbors.set(source, current)
  }

  for (const edge of edges) {
    connect(edge.source, edge.target)
    connect(edge.target, edge.source)
  }
  return neighbors
}

function normalizedIndexMap(nodes: JourneyNode[]): Map<string, number> {
  const denominator = Math.max(1, nodes.length - 1)
  return new Map(nodes.map((node, index) => [node.id, index / denominator]))
}

function barycenter(
  node: JourneyNode,
  oppositeIndex: Map<string, number>,
  neighbors: Map<string, Set<string>>,
): number | null {
  const positions = [...(neighbors.get(node.id) || [])]
    .map(id => oppositeIndex.get(id))
    .filter((value): value is number => value !== undefined)
  if (!positions.length) return null
  return positions.reduce((sum, value) => sum + value, 0) / positions.length
}

function reorderByNeighbors(
  nodes: JourneyNode[],
  oppositeNodes: JourneyNode[],
  neighbors: Map<string, Set<string>>,
): JourneyNode[] {
  const oppositeIndex = normalizedIndexMap(oppositeNodes)
  return [...nodes].sort((a, b) => {
    const aCenter = barycenter(a, oppositeIndex, neighbors)
    const bCenter = barycenter(b, oppositeIndex, neighbors)
    if (aCenter !== null && bCenter !== null && aCenter !== bCenter) return aCenter - bCenter
    if (aCenter !== null && bCenter === null) return -1
    if (aCenter === null && bCenter !== null) return 1
    return baseNodeCompare(a, b)
  })
}

function gridPosition(
  index: number,
  count: number,
  rowCount: number,
  startX: number,
  columnGap: number,
  verticalGap: number,
): { x: number; y: number } {
  const column = Math.floor(index / rowCount)
  const row = index % rowCount
  const columnStart = column * rowCount
  const nodesInColumn = Math.min(rowCount, count - columnStart)
  const verticalOffset = ((rowCount - nodesInColumn) * verticalGap) / 2
  return {
    x: startX + column * columnGap,
    y: verticalOffset + row * verticalGap,
  }
}

/**
 * Produces a deterministic two-column layout for Journey's bipartite
 * memory-to-skill graph. A few barycentric passes keep related nodes close
 * together and substantially reduce crossings without a runtime layout engine.
 */
export function layoutJourneyGraph(
  nodes: JourneyNode[],
  edges: JourneyEdge[],
  options: JourneyLayoutOptions = {},
): JourneyLayoutNode[] {
  const nodeIds = new Set(nodes.map(node => node.id))
  const validEdges = edges.filter(edge => nodeIds.has(edge.source) && nodeIds.has(edge.target))
  const neighbors = neighborMap(validEdges)

  let memories = nodes.filter(node => node.kind === 'memory').sort(baseNodeCompare)
  let skills = nodes.filter(node => node.kind !== 'memory').sort(baseNodeCompare)

  for (let pass = 0; pass < 3; pass += 1) {
    skills = reorderByNeighbors(skills, memories, neighbors)
    memories = reorderByNeighbors(memories, skills, neighbors)
  }

  const memoryX = options.memoryX ?? DEFAULT_MEMORY_X
  const verticalGap = options.verticalGap ?? DEFAULT_VERTICAL_GAP
  const columnGap = options.columnGap ?? DEFAULT_COLUMN_GAP
  const groupGap = options.groupGap ?? DEFAULT_GROUP_GAP
  const maxCount = Math.max(1, memories.length, skills.length)
  const rowCount = Math.max(1, Math.min(options.maxRows ?? DEFAULT_MAX_ROWS, maxCount))
  const memoryColumnCount = Math.max(1, Math.ceil(memories.length / rowCount))
  const skillX = memories.length
    ? options.skillX ?? memoryX + memoryColumnCount * columnGap + groupGap
    : memoryX

  const toLayoutNode = (
    node: JourneyNode,
    index: number,
    column: JourneyNodeColumn,
    count: number,
    startX: number,
  ): JourneyLayoutNode => ({
    id: node.id,
    column,
    degree: neighbors.get(node.id)?.size || 0,
    position: gridPosition(index, count, rowCount, startX, columnGap, verticalGap),
  })

  return [
    ...memories.map((node, index) => toLayoutNode(node, index, 'memory', memories.length, memoryX)),
    ...skills.map((node, index) => toLayoutNode(node, index, 'skill', skills.length, skillX)),
  ]
}

export function journeyNeighborIds(nodeId: string, edges: JourneyEdge[]): Set<string> {
  const neighbors = new Set<string>()
  for (const edge of edges) {
    if (edge.source === nodeId) neighbors.add(edge.target)
    if (edge.target === nodeId) neighbors.add(edge.source)
  }
  return neighbors
}

/* ------------------------------------------------------------------ *
 * 分层布局
 *
 * 层序（与「学习轨迹」的语义一致）：
 *   L0  孤立记忆：一条关系都没有的记忆
 *   L1  关联记忆：至少连了一个技能的记忆
 *   L2+ 技能：层号 = 所有“输入方向”路径里最深的那条（最长路径）
 *   末尾  孤立技能：完全没有任何关系的技能
 *
 * 关键约束：绘制出来的每条边都必须“从上一层往下走”。所以定向要覆盖整张图，
 * 而不只是记忆能走到的部分——没有记忆入口的技能孤岛，把它的根技能放在
 * 技能第一层（L2）：根只有输出没有输入，正是“有输出没输入”的那一类。
 *
 * 连线本身没有方向（related_skills 是无向的），所以先用 BFS 跳数给每条边
 * 定向（只从浅指向深，同深度按 id 字典序），得到一个无环图，再做最长路径 DP，
 * 从而保证 layer(target) >= layer(source) + 1，边永远朝下。
 * ------------------------------------------------------------------ */

export type JourneyLayoutMode = 'columns' | 'layers-vertical'

export type JourneyBandKey =
  | 'memory-isolated'
  | 'memory-linked'
  | 'skill-layer'
  | 'skill-isolated'

export interface JourneyBand {
  key: JourneyBandKey
  layer: number
  depth: number | null
  count: number
  /** false = 这条带上的技能全部来自“没有记忆入口”的技能孤岛 */
  memoryLinked: boolean
  x: number
  y: number
  width: number
  height: number
}

export interface JourneyLayeredLayout {
  nodes: JourneyLayoutNode[]
  bands: JourneyBand[]
  layerOf: Map<string, number>
}

const LAYER_NODE_GAP = 22
const LAYER_ROW_HEIGHT = 96
const LAYER_ROW_GAP = 24
const LAYER_BAND_GAP = 96
const LAYER_PER_LINE = 7
const LAYER_BAND_LABEL_SPACE = 30

const layerNodeSort = (a: JourneyNode, b: JourneyNode): number => {
  const aTime = a.timestamp || 0
  const bTime = b.timestamp || 0
  if (aTime !== bTime) return aTime - bTime
  return (a.label || '').localeCompare(b.label || '') || a.id.localeCompare(b.id)
}

function layerBlocks<T>(list: T[]): T[][] {
  const blockCount = Math.max(1, Math.ceil(list.length / LAYER_PER_LINE))
  const perBlock = Math.ceil(list.length / blockCount)
  const blocks: T[][] = []
  for (let i = 0; i < list.length; i += perBlock) blocks.push(list.slice(i, i + perBlock))
  return blocks
}

export function layoutJourneyLayers(
  nodes: JourneyNode[],
  edges: JourneyEdge[],
  options: { direction: 'vertical' | 'horizontal' },
): JourneyLayeredLayout {
  const nodeIds = new Set(nodes.map(node => node.id))
  const validEdges = edges.filter(edge => nodeIds.has(edge.source) && nodeIds.has(edge.target))
  const neighbors = neighborMap(validEdges)
  const degree = (id: string) => neighbors.get(id)?.size || 0

  const memories = nodes.filter(node => node.kind === 'memory')
  const skills = nodes.filter(node => node.kind !== 'memory')
  const isolatedMemories = memories.filter(node => degree(node.id) === 0)
  const linkedMemories = memories.filter(node => degree(node.id) > 0)

  const layer = new Map<string, number>()
  const mark = new Map<string, JourneyBandKey>()
  isolatedMemories.forEach(node => { layer.set(node.id, 0); mark.set(node.id, 'memory-isolated') })
  linkedMemories.forEach(node => { layer.set(node.id, 1); mark.set(node.id, 'memory-linked') })

  // 1) 先切连通分量：边是无向的，必须逐个分量定方向，否则没有记忆入口的技能孤岛
  //    会全部落到“最后一层”，层内连线也就没法全部朝下。
  const active = nodes.filter(node => degree(node.id) > 0)
  const kindOf = new Map(nodes.map(node => [node.id, node.kind]))
  const timestampOf = new Map(nodes.map(node => [node.id, node.timestamp || 0]))
  const isMemoryNode = (id: string) => kindOf.get(id) === 'memory'
  const components: string[][] = []
  const seen = new Set<string>()
  for (const node of active) {
    if (seen.has(node.id)) continue
    const comp: string[] = []
    const queue: string[] = [node.id]
    seen.add(node.id)
    for (let i = 0; i < queue.length; i += 1) {
      const current = queue[i]
      comp.push(current)
      for (const next of neighbors.get(current) || []) {
        if (seen.has(next)) continue
        seen.add(next)
        queue.push(next)
      }
    }
    components.push(comp)
  }

  let maxLayer = 1
  const skillOnlyNodes = new Set<string>()
  for (const comp of components) {
    const memoriesInComp = comp.filter(isMemoryNode).sort()
    // 分量里有记忆：记忆就是第 1 层的根。
    // 分量里只有技能：把“最早出现”的技能当作根（时间相同再按 id），放到
    // 「技能第一层」（L2）——它对内只有输出、没有输入，正是“有输出没输入”的那一类。
    const byAge = (a: string, b: string) => {
      const at = timestampOf.get(a) || 0
      const bt = timestampOf.get(b) || 0
      return at - bt || a.localeCompare(b)
    }
    const roots = memoriesInComp.length ? memoriesInComp : [comp.slice().sort(byAge)[0]]
    const rootLayer = memoriesInComp.length ? 1 : 2

    // 2) BFS 跳数：只用来给分量内的边定方向
    const hops = new Map<string, number>(roots.map(id => [id, 0]))
    const queue = [...roots]
    for (let i = 0; i < queue.length; i += 1) {
      const current = queue[i]
      for (const next of neighbors.get(current) || []) {
        if (hops.has(next)) continue
        hops.set(next, (hops.get(current) || 0) + 1)
        queue.push(next)
      }
    }
    const ordered = comp.slice().sort((a, b) => (hops.get(a)! - hops.get(b)!) || a.localeCompare(b))

    // 3) 定向：只从浅指向深；同深度按 id 字典序，保证无环
    const outgoing = new Map<string, string[]>(ordered.map(id => [id, []]))
    for (const source of ordered) {
      for (const target of neighbors.get(source) || []) {
        const ds = hops.get(source) ?? 0
        const dt = hops.get(target) ?? 0
        if (dt > ds || (dt === ds && target > source)) outgoing.get(source)!.push(target)
      }
    }

    // 4) 最长路径 DP：层号 = max(所有上游层号 + 1)，即“取最深的那条输入路径”
    const depth = new Map<string, number>(roots.map(id => [id, rootLayer]))
    for (const source of ordered) {
      const current = depth.get(source)
      if (current === undefined) continue
      for (const target of outgoing.get(source) || []) {
        const candidate = current + 1
        if ((depth.get(target) ?? -1) < candidate) depth.set(target, candidate)
      }
    }

    for (const id of comp) {
      const value = depth.get(id) ?? rootLayer
      layer.set(id, value)
      mark.set(id, isMemoryNode(id) ? 'memory-linked' : 'skill-layer')
      if (!memoriesInComp.length) skillOnlyNodes.add(id)
      maxLayer = Math.max(maxLayer, value)
    }
  }

  // 5) 完全孤立的技能（没有任何关系）放在最后一层
  for (const node of skills) {
    if (layer.has(node.id)) continue
    layer.set(node.id, maxLayer + 1)
    mark.set(node.id, 'skill-isolated')
  }

  // 4) 层内排序：跟随上一层邻居的重心，减少交叉
  const rows = new Map<number, JourneyNode[]>()
  for (const node of nodes) {
    const value = layer.get(node.id)!
    const list = rows.get(value) || []
    list.push(node)
    rows.set(value, list)
  }
  const layerKeys = [...rows.keys()].sort((a, b) => a - b)
  let previousIndex = new Map<string, number>()
  for (const key of layerKeys) {
    const list = rows.get(key)!
    const centerOf = (node: JourneyNode): number | null => {
      const values = [...(neighbors.get(node.id) || [])]
        .map(id => previousIndex.get(id))
        .filter((value): value is number => value !== undefined)
      if (!values.length) return null
      return values.reduce((sum, value) => sum + value, 0) / values.length
    }
    list.sort((a, b) => {
      const aCenter = centerOf(a)
      const bCenter = centerOf(b)
      if (aCenter !== null && bCenter !== null && aCenter !== bCenter) return aCenter - bCenter
      if (aCenter !== null && bCenter === null) return -1
      if (aCenter === null && bCenter !== null) return 1
      return layerNodeSort(a, b)
    })
    rows.set(key, list)
    previousIndex = new Map(list.map((node, index) => [node.id, index / Math.max(1, list.length - 1)]))
  }

  // 5) 每层内部换行，整层居中；层与层之间留出标签空间
  const blocksByLayer = new Map<number, JourneyNode[][]>()
  let widest = 0
  for (const key of layerKeys) {
    const blocks = layerBlocks(rows.get(key)!)
    blocksByLayer.set(key, blocks)
    for (const block of blocks) {
      widest = Math.max(widest, block.length * 240 + (block.length - 1) * LAYER_NODE_GAP)
    }
  }

  const vertical = options.direction === 'vertical'
  const positions = new Map<string, { x: number; y: number }>()
  const bands: JourneyBand[] = []
  let cursor = 0

  for (const key of layerKeys) {
    const blocks = blocksByLayer.get(key)!
    const list = rows.get(key)!
    const marks = new Set(list.map(node => mark.get(node.id)))
    const bandKey: JourneyBandKey = marks.size === 1
      ? [...marks][0]!
      : (marks.has('skill-layer') ? 'skill-layer' : [...marks][0]!)
    const memoryLinked = !list.every(node => skillOnlyNodes.has(node.id))

    if (vertical) {
      const bandTop = cursor
      let tallestBlock = 0
      blocks.forEach((block, blockIndex) => {
        const blockWidth = block.length * 240 + (block.length - 1) * LAYER_NODE_GAP
        const offset = (widest - blockWidth) / 2
        block.forEach((node, index) => {
          positions.set(node.id, {
            x: offset + index * (240 + LAYER_NODE_GAP),
            y: bandTop + blockIndex * (LAYER_ROW_HEIGHT + LAYER_ROW_GAP),
          })
        })
        tallestBlock = Math.max(tallestBlock, block.length)
      })
      const bandHeight = blocks.length * (LAYER_ROW_HEIGHT + LAYER_ROW_GAP) - LAYER_ROW_GAP
      bands.push({
        key: bandKey,
        layer: key,
        depth: bandKey === 'skill-layer' ? key - 1 : null,
        count: list.length,
        memoryLinked,
        x: -LAYER_NODE_GAP / 2,
        y: bandTop - LAYER_BAND_LABEL_SPACE,
        width: widest + LAYER_NODE_GAP,
        height: bandHeight + LAYER_BAND_LABEL_SPACE,
      })
      cursor = bandTop + bandHeight + LAYER_BAND_GAP
      void tallestBlock
    } else {
      const bandLeft = cursor
      let tallest = 0
      for (const block of blocks) tallest = Math.max(tallest, block.length)
      const bandHeight = tallest * (LAYER_ROW_HEIGHT + LAYER_ROW_GAP) - LAYER_ROW_GAP
      blocks.forEach((block, blockIndex) => {
        const blockHeight = block.length * (LAYER_ROW_HEIGHT + LAYER_ROW_GAP) - LAYER_ROW_GAP
        const offset = (bandHeight - blockHeight) / 2
        block.forEach((node, index) => {
          positions.set(node.id, {
            x: bandLeft + blockIndex * (240 + LAYER_NODE_GAP),
            y: offset + index * (LAYER_ROW_HEIGHT + LAYER_ROW_GAP),
          })
        })
      })
      const bandWidth = blocks.length * (240 + LAYER_NODE_GAP) - LAYER_NODE_GAP
      bands.push({
        key: bandKey,
        layer: key,
        depth: bandKey === 'skill-layer' ? key - 1 : null,
        count: list.length,
        memoryLinked,
        x: bandLeft - LAYER_NODE_GAP / 2,
        y: -LAYER_BAND_LABEL_SPACE,
        width: bandWidth + LAYER_NODE_GAP,
        height: bandHeight + LAYER_BAND_LABEL_SPACE,
      })
      cursor = bandLeft + bandWidth + LAYER_BAND_GAP
    }
  }

  return {
    nodes: nodes.map(node => ({
      id: node.id,
      column: node.kind === 'memory' ? 'memory' : 'skill',
      degree: degree(node.id),
      position: positions.get(node.id) || { x: 0, y: 0 },
    })),
    bands,
    layerOf: layer,
  }
}

/**
 * 把无向边摆成「上层 → 下层」，供分层视图统一取「底出 / 顶进」两个锚点。
 *
 * 返回 null 的两种情况都要跳过不画：
 *   - 端点不在当前可见图里（播放动画、隐藏孤立节点时会短暂出现）；
 *   - 两端同层（正确分层下不会发生，防御性处理，否则会画出一条横向线）。
 */
export function orientEdgeDownward(
  edge: JourneyEdge,
  layerOf: Map<string, number>,
): { source: string; target: string } | null {
  const sourceLayer = layerOf.get(edge.source)
  const targetLayer = layerOf.get(edge.target)
  if (sourceLayer === undefined || targetLayer === undefined) return null
  if (sourceLayer === targetLayer) return null
  return sourceLayer < targetLayer
    ? { source: edge.source, target: edge.target }
    : { source: edge.target, target: edge.source }
}
