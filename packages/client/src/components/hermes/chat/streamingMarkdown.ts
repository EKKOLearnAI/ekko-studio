import type MarkdownIt from 'markdown-it'
import { filterToolCallMarkup, type ToolCallMarkupState } from '../../../../../shared/tool-call-markup'
import { isClosingFence, parseFence } from './markdownFenceRepair'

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
  // Until the closer arrives, the opener can be a continuation of prose.
  // Keep the whole paragraph pending even if a later line starts a list.
  const open = blocks.find(token => {
    if (!token.map || (token.type !== 'paragraph_open' && token.type !== 'heading_open')) return false
    for (let line = token.map[0]; line < token.map[1]; line++) {
      if (lines[line].trim() === '\\[') return true
    }
    return false
  })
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

// Once a pending block exceeds the tokenizer budget, scan completed lines
// only once. Blank lines inside a fence are not safe restart points.
function createOversizedScanner() {
  let cursor = 0
  let fence: ReturnType<typeof parseFence> = null
  let display = ''
  return (text: string): number => {
    let end: number
    while ((end = text.indexOf('\n', cursor)) !== -1) {
      const line = text.slice(cursor, end).replace(/\r$/, '')
      cursor = end + 1
      if (fence) {
        if (isClosingFence(line, fence)) return cursor
      } else if (display) {
        if (line.trimEnd().endsWith(display)) return cursor
      } else {
        const trimmed = line.trim()
        if (!trimmed) return cursor
        if (trimmed === '\\[') display = '\\]'
        else if (trimmed === '$$') display = '$$'
        else fence = parseFence(line)
      }
    }
    return 0
  }
}

// One instance per active reply. Keep only the current snapshot and rendered
// prefix; never retain a sequence of deltas or parse entire prior blocks again.
export function createMarkdownStream(md: MarkdownIt, render: (text: string, headings: number) => string) {
  let filter: ToolCallMarkupState = {}
  let previous = ''
  let blocks: string[] = []
  let scan: ReturnType<typeof createOversizedScanner> | undefined
  let headings = 0
  let tail = ''
  return (source: string): MarkdownPreview => {
    if (!source.startsWith(previous)) {
      filter = {}
      scan = undefined
      previous = tail = ''
      blocks = []
      headings = 0
    }
    const delta = filterToolCallMarkup(filter, source.slice(previous.length))
    previous = source
    tail += delta
    if (delta.includes('\n')) {
      while (tail.length > MAX_PREVIEW_TAIL) {
        scan ??= createOversizedScanner()
        const end = scan(tail)
        if (!end) return { blocks, count: blocks.length, tail }
        // This block alone stays literal until finalization. Never insert raw
        // source as HTML or send the oversized block through highlighting.
        const literal = md.utils.escapeHtml(tail.slice(0, end))
        blocks.push(`<div class="markdown-stream-tail" dir="auto">${literal}</div>`)
        tail = tail.slice(end)
        scan = undefined
      }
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
