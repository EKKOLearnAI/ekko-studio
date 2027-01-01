// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { readSplitLayout, saveSplitLayout } from '@/components/hermes/person/person-split-layout'

const key = 'test-split'
const ids = ['person-main-a', 'person-main-b']
const custom = { axis: 'x' as const, ratio: .65, first: ids[1]!, second: ids[0]! }
const layout = { ids, recent: [...ids].reverse(), custom }
afterEach(() => sessionStorage.clear())

it('retains member order, activation history and custom tiles only within the saved scope', () => {
  saveSplitLayout(key, layout)
  expect(readSplitLayout(key)).toEqual(layout)
  expect(readSplitLayout('another-user')).toBeNull()
  saveSplitLayout(key, { ...layout, ids: ids.slice(1) })
  expect(readSplitLayout(key)).toBeNull()
})

it('falls back to automatic tiling for corrupt dividers and drops unrelated recent entries', () => {
  for (const tile of [{ ...custom, ratio: 2 }, { ...custom, second: ids[1] }, { ...custom, first: 'unrelated' }]) {
    sessionStorage.setItem(key, JSON.stringify({ ids, recent: ['unrelated', ids[1], ids[1]], custom: tile }))
    expect(readSplitLayout(key)).toEqual({ ...layout, custom: null })
  }
})

it('ignores malformed storage, duplicate members and non-Bot sessions', () => {
  for (const raw of ['{', JSON.stringify({ ids: [...ids, ids[0]] }), JSON.stringify({ ids: [...ids, 'ordinary'] })]) {
    sessionStorage.setItem(key, raw)
    expect(readSplitLayout(key)).toBeNull()
  }
})
