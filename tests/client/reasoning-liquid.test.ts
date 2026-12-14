import { describe, expect, it } from 'vitest'
import { liquidTarget } from '@/components/hermes/chat/reasoningLiquid'

describe('reasoning liquid track', () => {
  it('uses the actual stop count for length and the named effort for color', () => {
    expect(liquidTarget({ index: 1, count: 2, effort: 'high' })).toEqual({ position: 1, level: 3 })
    expect(liquidTarget({ index: 3, count: 5, effort: 'xhigh' })).toEqual({ position: 0.75, level: 4 })
    for (const effort of ['max', 'ultra']) {
      expect(liquidTarget({ index: 4, count: 7, effort }).level).toBe(5)
    }
  })

  it('handles provider-defined levels and a catalog shrinking during selection', () => {
    expect(liquidTarget({ index: 1, count: 3, effort: 'custom' })).toEqual({ position: 0.5, level: 2.5 })
    expect(liquidTarget({ index: 6, count: 3, effort: 'persistent' })).toEqual({ position: 1, level: 5 })
    expect(liquidTarget({ index: 0, count: 1, effort: '' })).toEqual({ position: 0, level: 0 })
  })
})
