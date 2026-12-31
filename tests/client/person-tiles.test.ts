import { expect, it } from 'vitest'
import { fitTiles, measureTiles, moveTile, tileBots } from '@/components/hermes/person/person-tiles'

const bounds = { x: 0, y: 0, width: 1051, height: 499 }

it.each([2, 3, 4, 8, 12, 25])('tiles %i windows without overlaps or lost area', count => {
  const ids = Array.from({ length: count }, (_, i) => String(i))
  const { rects, dividers } = measureTiles(tileBots(ids, bounds.width, bounds.height), bounds)
  expect([...rects.keys()]).toEqual(ids)
  expect(dividers).toHaveLength(count - 1)
  const boxes = [...rects.values()]
  expect(boxes.reduce((area, box) => area + box.width * box.height, 0)).toBe(bounds.width * bounds.height)
  for (const [i, box] of boxes.entries()) {
    expect(box.width).toBeGreaterThan(0)
    expect(box.height).toBeGreaterThan(0)
    for (const other of boxes.slice(i + 1)) {
      expect(box.x >= other.x + other.width || other.x >= box.x + box.width
        || box.y >= other.y + other.height || other.y >= box.y + box.height).toBe(true)
    }
  }
})

it('retains a custom split when adding or closing other panes', () => {
  const root = tileBots(['a', 'b', 'c'], bounds.width, bounds.height)!
  const split = moveTile(root, 'a', 'c', 'bottom')
  const fitted = fitTiles(split, ['a', 'b', 'c', 'd'], bounds)!
  const boxes = measureTiles(fitted, bounds).rects
  expect(boxes.size).toBe(4)
  expect(boxes.get('a')!.y).toBeGreaterThan(boxes.get('c')!.y)
  expect(fitTiles(fitted, ['a', 'b', 'c'], bounds)).toEqual(split)
})
