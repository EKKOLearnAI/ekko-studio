import { describe, expect, it } from 'vitest'
import type { JourneyEdge, JourneyNode } from '@/api/hermes/journey'
import { journeyNeighborIds, layoutJourneyGraph, layoutJourneyLayers, orientEdgeDownward } from '@/utils/hermes/journey-layout'

function node(id: string, kind: 'memory' | 'skill', timestamp: number): JourneyNode {
  return {
    id,
    kind,
    timestamp,
    label: id,
    category: kind,
  }
}

describe('journey layout', () => {
  it('places memories left of skills and spreads both columns across the same height', () => {
    const nodes = [
      node('memory:1', 'memory', 1),
      node('memory:2', 'memory', 2),
      node('memory:3', 'memory', 3),
      node('skill:1', 'skill', 4),
      node('skill:2', 'skill', 5),
    ]
    const layout = layoutJourneyGraph(nodes, [])
    const memories = layout.filter(item => item.column === 'memory')
    const skills = layout.filter(item => item.column === 'skill')

    expect(memories.every(item => item.position.x < skills[0].position.x)).toBe(true)
    expect(memories.map(item => item.position.y)).toEqual([0, 112, 224])
    expect(skills.map(item => item.position.y)).toEqual([56, 168])
  })

  it('uses neighbor barycenters to keep related nodes close together deterministically', () => {
    const nodes = [
      node('memory:a', 'memory', 1),
      node('memory:b', 'memory', 2),
      node('skill:b', 'skill', 3),
      node('skill:a', 'skill', 4),
    ]
    const edges: JourneyEdge[] = [
      { source: 'memory:a', target: 'skill:a' },
      { source: 'memory:b', target: 'skill:b' },
    ]

    const first = layoutJourneyGraph(nodes, edges)
    const second = layoutJourneyGraph([...nodes].reverse(), [...edges].reverse())
    const position = (layout: typeof first, id: string) => layout.find(item => item.id === id)!.position.y

    expect(position(first, 'memory:a')).toBe(position(first, 'skill:a'))
    expect(position(first, 'memory:b')).toBe(position(first, 'skill:b'))
    expect(first).toEqual(second)
  })

  it('counts unique neighbors and ignores edges whose nodes are absent', () => {
    const nodes = [
      node('memory:1', 'memory', 1),
      node('skill:1', 'skill', 2),
    ]
    const edges: JourneyEdge[] = [
      { source: 'memory:1', target: 'skill:1' },
      { source: 'memory:1', target: 'skill:1' },
      { source: 'memory:missing', target: 'skill:1' },
    ]
    const layout = layoutJourneyGraph(nodes, edges)

    expect(layout.find(item => item.id === 'memory:1')?.degree).toBe(1)
    expect(layout.find(item => item.id === 'skill:1')?.degree).toBe(1)
    expect(journeyNeighborIds('memory:1', edges)).toEqual(new Set(['skill:1']))
  })

  it('centers a single node against a taller opposite column', () => {
    const nodes = [
      node('memory:1', 'memory', 1),
      node('memory:2', 'memory', 2),
      node('memory:3', 'memory', 3),
      node('skill:1', 'skill', 4),
    ]
    const layout = layoutJourneyGraph(nodes, [])

    expect(layout.find(item => item.id === 'skill:1')?.position.y).toBe(112)
  })

  it('wraps long columns horizontally at the configured row limit', () => {
    const nodes = Array.from({ length: 7 }, (_, index) =>
      node(`memory:${index}`, 'memory', index + 1))
    nodes.push(node('skill:1', 'skill', 20))

    const layout = layoutJourneyGraph(nodes, [], { maxRows: 3 })
    const memories = layout.filter(item => item.column === 'memory')
    const distinctX = new Set(memories.map(item => item.position.x))

    expect(distinctX.size).toBe(3)
    expect(Math.max(...memories.map(item => item.position.y))).toBe(224)
    expect(layout.find(item => item.id === 'skill:1')!.position.x).toBeGreaterThan(
      Math.max(...memories.map(item => item.position.x)),
    )
  })
})

describe('journey layered layout', () => {
  const layered = (nodes: JourneyNode[], edges: JourneyEdge[]) =>
    layoutJourneyLayers(nodes, edges, { direction: 'vertical' })
  const skill = (id: string, time = 1): JourneyNode => node(`skill:${id}`, 'skill', time)
  const memory = (id: string, time = 1): JourneyNode => node(`memory:${id}`, 'memory', time)
  const link = (a: JourneyNode, b: JourneyNode): JourneyEdge => ({ source: a.id, target: b.id })

  it('stacks isolated memories at L0, linked memories at L1, then skills below', () => {
    const lonely = memory('lonely')
    const linked = memory('linked')
    const first = skill('first')
    const second = skill('second')
    const layout = layered([lonely, linked, first, second], [link(linked, first), link(first, second)])

    expect(layout.layerOf.get(lonely.id)).toBe(0)
    expect(layout.layerOf.get(linked.id)).toBe(1)
    expect(layout.layerOf.get(first.id)).toBe(2)
    expect(layout.layerOf.get(second.id)).toBe(3)
  })

  it('puts a skill that only has outgoing edges on the first skill layer', () => {
    // 没有任何记忆入口的技能孤岛：a 只有输出，b 只有输入
    const a = skill('a')
    const b = skill('b')
    const layout = layered([a, b], [link(a, b)])

    expect(layout.layerOf.get(a.id)).toBe(2)
    expect(layout.layerOf.get(b.id)).toBe(3)
  })

  it('keeps every edge pointing from a shallower layer to a deeper one', () => {
    const m = memory('m')
    const a = skill('a')
    const b = skill('b')
    const c = skill('c')
    const d = skill('d')
    const edges = [link(m, a), link(m, b), link(a, c), link(b, c), link(c, d), link(a, d)]
    const layout = layered([m, a, b, c, d], edges)

    for (const edge of edges) {
      const sourceLayer = layout.layerOf.get(edge.source)!
      const targetLayer = layout.layerOf.get(edge.target)!
      expect(Math.abs(targetLayer - sourceLayer)).toBeGreaterThanOrEqual(1)
    }
  })

  it('breaks skill cycles without leaving two nodes on one layer', () => {
    const a = skill('a')
    const b = skill('b')
    const c = skill('c')
    const edges = [link(a, b), link(b, c), link(c, a)]
    const layout = layered([a, b, c], edges)

    const layers = [a, b, c].map(item => layout.layerOf.get(item.id)!)
    expect(new Set(layers).size).toBe(3)
    expect(Math.min(...layers)).toBe(2)
  })

  it('parks fully isolated skills on the last layer', () => {
    const m = memory('m')
    const s = skill('s')
    const orphan = skill('orphan')
    const layout = layered([m, s, orphan], [link(m, s)])

    expect(layout.layerOf.get(orphan.id)).toBeGreaterThan(layout.layerOf.get(s.id)!)
  })

  it('orients edges downwards for the view, rejecting same-layer pairs', () => {
    const layerOf = new Map([
      ['memory:m', 1],
      ['skill:a', 2],
      ['skill:b', 3],
    ])

    expect(orientEdgeDownward({ source: 'skill:b', target: 'skill:a' }, layerOf))
      .toEqual({ source: 'skill:a', target: 'skill:b' })
    expect(orientEdgeDownward({ source: 'memory:m', target: 'skill:b' }, layerOf))
      .toEqual({ source: 'memory:m', target: 'skill:b' })
    expect(orientEdgeDownward({ source: 'skill:a', target: 'skill:a' }, layerOf)).toBeNull()
  })
})
