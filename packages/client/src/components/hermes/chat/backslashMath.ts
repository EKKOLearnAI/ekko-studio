import type MarkdownIt from 'markdown-it'

// Match only unescaped delimiters. In particular, a TeX row break followed
// by an optional length (\\[4pt]) is not another display opener.
function findClose(src: string, start: number, end: number, close: string): number | null {
  for (let i = start; i < end; i++) {
    if (src[i] === '`') return null
    if (src[i] !== '\\' || i + 1 >= end) continue
    const next = src[++i]
    if (next === close) return i - 1
    if (next === '(' || next === '[') return null
  }
  return -1
}

export function backslashMath(md: MarkdownIt) {
  // Let markdown-it handle code and escapes, and reuse the KaTeX renderers.
  md.inline.ruler.before('escape', 'backslash_math', (state, silent) => {
    const { src, pos, posMax } = state
    if (src[pos] !== '\\' || (src[pos + 1] !== '(' && src[pos + 1] !== '[')) return false
    const display = src[pos + 1] === '['
    const end = findClose(src, pos + 2, posMax, display ? ']' : ')')
    if (end === null || end < 0) return false
    const content = src.slice(pos + 2, end).trim()
    if (!content) return false
    if (!silent) {
      const token = state.push(display ? 'math_inline_block' : 'math_inline', 'math', 0)
      token.markup = src.slice(pos, pos + 2)
      token.content = content
    }
    state.pos = end + 2
    return true
  })

  // Standalone displays can interrupt paragraphs and contain Markdown-like
  // lines. getLines removes indentation from list and blockquote containers.
  md.block.ruler.before('math_block', 'backslash_display', (state, start, stop, silent) => {
    const first = state.bMarks[start] + state.tShift[start]
    if (!state.src.startsWith('\\[', first)) return false
    for (let line = start; line < stop; line++) {
      const begin = state.bMarks[line] + state.tShift[line]
      const end = state.eMarks[line]
      if (line > start && begin < end && state.sCount[line] < state.blkIndent) return false
      if (state.src.startsWith('~~~', begin)) return false
      const close = findClose(state.src, begin + (line === start ? 2 : 0), end, ']')
      if (close === null) return false
      if (close < 0) continue
      if (state.src.slice(close + 2, end).trim()) return false
      const content = state.getLines(start, line + 1, state.blkIndent, false).trim().slice(2, -2).trim()
      if (!content) return false
      if (silent) return true
      const token = state.push('math_block', 'math', 0)
      token.block = true
      token.markup = '\\['
      token.content = content
      token.map = [start, line + 1]
      state.line = line + 1
      return true
    }
    return false
  }, { alt: ['paragraph', 'reference', 'blockquote', 'list'] })
}
