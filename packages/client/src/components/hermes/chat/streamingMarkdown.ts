import type MarkdownIt from 'markdown-it'
import { filterToolCallMarkup, type ToolCallMarkupState } from '../../../../../shared/tool-call-markup'

const MAX_PREVIEW_TAIL = 16_384

export interface MarkdownPreview {
  // Append-only within one stream. Snapshot the length for Vue's oldValue.
  blocks: readonly string[]
  count: number
  tail: string
}

// Use block maps, not blank-line splitting: a list, table or fence can span
// multiple chunks. The last line is still mutable until its newline arrives.
function stableLength(md: MarkdownIt, text: string): number {
  const complete = text.slice(0, text.lastIndexOf('\n') + 1)
  if (!complete) return 0
  const tokens: ReturnType<MarkdownIt['parse']> = []
  md.block.parse(complete.replace(/\r\n/g, '\n'), md, {}, tokens)
  const lines = complete.split('\n')
  const blocks = tokens.filter(token => token.level === 0 && token.map)
  // An incomplete backslash display is still a paragraph to markdown-it.
  // Do not promote lines inside it, even if they contain a blank line or list.
  const open = blocks.find(token => token.type === 'paragraph_open'
    && token.map && lines[token.map[0]].trim() === '\\[')
  const last = open ?? blocks.at(-1)
  if (!last?.map) return 0
  const [start, end] = last.map
  const finalLine = lines[end - 1]?.trim() ?? ''
  const closed = last.type === 'heading_open' || last.type === 'hr'
    || (last.type === 'math_block' && end < lines.length)
    || (last.type === 'fence' && end > start + 1 && finalLine.startsWith(last.markup)
      && /^(?:`+|~+)$/.test(finalLine) && !/^(?: {4}| *\t)/.test(lines[end - 1]))
    || (['paragraph_open', 'table_open', 'blockquote_open'].includes(last.type) && end < lines.length - 1)
  if (!open && closed) return complete.length
  if (!start) return 0
  return lines.slice(0, start).join('\n').length + 1
}

// One instance per active reply. Keep only the current snapshot and rendered
// prefix; never retain a sequence of deltas or parse entire prior blocks again.
export function createMarkdownStream(md: MarkdownIt, render: (text: string, headings: number) => string) {
  let filter: ToolCallMarkupState = {}
  let previous = ''
  let blocks: string[] = []
  let headings = 0
  let tail = ''
  return (source: string): MarkdownPreview => {
    if (!source.startsWith(previous)) {
      filter = {}
      previous = tail = ''
      blocks = []
      headings = 0
    }
    const delta = filterToolCallMarkup(filter, source.slice(previous.length))
    previous = source
    tail += delta
    // Don't repeatedly tokenize an arbitrarily large open block (e.g. pasted
    // logs). Its remaining text stays literal until the final document pass.
    if (delta.includes('\n') && tail.length <= MAX_PREVIEW_TAIL) {
      const length = stableLength(md, tail)
      if (length) {
        const html = render(tail.slice(0, length), headings)
        headings += html.match(/<h[1-6]\b/g)?.length ?? 0
        if (html) blocks.push(html)
        tail = tail.slice(length)
      }
    }
    return { blocks, count: blocks.length, tail }
  }
}
