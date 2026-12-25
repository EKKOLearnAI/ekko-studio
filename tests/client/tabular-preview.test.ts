import { describe, expect, it } from 'vitest'
import { parseCsvPreview } from '@/utils/hermes/tabular-preview'

describe('parseCsvPreview', () => {
  it('keeps a quote inside an unquoted field as text', () => {
    expect(parseCsvPreview('item,size,qty\nMonitor,27",4\nTV,55",2\nCable,2m,9\n').rows).toEqual([
      ['item', 'size', 'qty'],
      ['Monitor', '27"', '4'],
      ['TV', '55"', '2'],
      ['Cable', '2m', '9'],
    ])
  })

  it('detects the delimiter when a header contains a literal quote', () => {
    expect(parseCsvPreview('27" screens;stock\n4;2\n').rows).toEqual([
      ['27" screens', 'stock'],
      ['4', '2'],
    ])
  })

  it('still reads quoted fields, including after leading spaces', () => {
    expect(parseCsvPreview('name,note\n"a ""b"", c", "x, y"\n"two\nlines",""\n').rows).toEqual([
      ['name', 'note'],
      ['a "b", c', ' x, y'],
      ['two\nlines', ''],
    ])
  })
})
