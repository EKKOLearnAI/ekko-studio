import MarkdownIt from 'markdown-it'
import katex from '@vscode/markdown-it-katex'
import { expect, it, vi } from 'vitest'
import { backslashMath } from '@/components/hermes/chat/backslashMath'
import { createMarkdownStream } from '@/components/hermes/chat/streamingMarkdown'

const md = new MarkdownIt().use(katex, { throwOnError: false }).use(backslashMath)

it('recognizes TeX delimiters before escapes without interpreting code or escaped openers', () => {
  const html = md.render(String.raw`Inline \(x_i\) and $y$.
\[
\begin{pmatrix}a & b \\[4pt] c & d\end{pmatrix}
\]
$$z$$`)
  expect(html.match(/class="katex"/g)).toHaveLength(4)
  expect(html.match(/class="katex-display"/g)).toHaveLength(2)
  expect(html).not.toContain('katex-error')
  expect(md.render('`\\(x\\)` and \\\\(x\\\\)\n\n~~~\n\\[x\\]\n~~~\n\n\\(open')).not.toContain('katex')
})

it('renders each settled block once and resets the preview on a non-append edit', () => {
  const render = vi.fn((src: string) => md.render(src))
  const update = createMarkdownStream(md, render)
  const first = '# Title\n\n'
  const prefix = update(first)
  for (const tail of ['a', 'a **word', 'a **word**\n']) {
    expect(update(first + tail).tail).toBe(tail)
  }
  expect(render).toHaveBeenCalledTimes(1)
  update(first + 'a **word**\n\n')
  expect(render).toHaveBeenLastCalledWith('a **word**\n\n', 1)
  const replacement = update('replacement\n\n')
  expect(replacement.blocks).not.toBe(prefix.blocks)
  expect(replacement.blocks.join('')).toBe(md.render('replacement'))
})

it('keeps unclosed displays, code fences and loose lists together across chunks', () => {
  for (const [start, end] of [
    ['\\[\nx\n\n', '+ y\n\\]\n'], ['$$\nx\n\n', '+ y\n$$\n'],
    ['````js\n```\n\n', '````\n'], ['- one\n\n', '- two\n\n'],
    ['|a|b|\n|-|-|\n', '|1|2|\n\n'],
  ]) {
    const update = createMarkdownStream(md, src => md.render(src))
    expect(update(start).count).toBe(0)
    const result = update(start + end + 'after\n')
    expect(result.blocks.join('')).toBe(md.render(start + end))
    expect(result.tail).toBe('after\n')
  }
})

it('filters split protocol tags but keeps them literal inside code', () => {
  const update = createMarkdownStream(md, src => md.render(src))
  expect(update('<tool_ca').tail).toBe('')
  const src = '<tool_call>hidden</tool_call>\n\n```\n<tool_call>sample</tool_call>\n```\n'
  const html = update(src).blocks.join('')
  expect(html).not.toContain('hidden')
  expect(html).toContain('&lt;tool_call&gt;sample')
})

it('keeps a display after prose intact when a list-like line arrives before its closer', () => {
  const first = '推导如下。\n\\[\nx\n- y\n'
  const full = first + '\\]\n\n# Next\n\n'
  const update = createMarkdownStream(md, src => md.render(src))
  expect(update(first).tail).toContain('\\[\nx\n- y')
  const streamed = update(full).blocks.join('')
  expect(streamed).toBe(md.render(full))
  expect(streamed).toContain('katex-display')
  expect(streamed).not.toContain('<ul>')
})

it('resumes after a split oversized fence without passing the large block to Markdown', () => {
  const parser = new MarkdownIt().use(katex).use(backslashMath)
  const parse = vi.spyOn(parser.block, 'parse')
  const update = createMarkdownStream(parser, src => parser.render(src))
  let text = '````js\r\n' + 'x'.repeat(16_000)
  update(text)
  text += 'x'.repeat(400) + '\r\n```\r\n\r\n~~~\r\n# still code\r\n<img src=x>\r\n``'
  expect(update(text).count).toBe(0)
  text += '```  \r\n\r\n# Later\n\n\\[z\\]\n\n'
  const html = update(text).blocks.join('')
  expect(html).toContain('<h1>Later</h1>')
  expect(html).toContain('katex-display')
  expect(html).not.toContain('<img')
  expect(html).not.toContain('<h1>still code')
  expect(update(text + '```js\na\n```\n').blocks.join('')).toContain('language-js')
  expect(parse.mock.calls.every(([src]) => src.length <= 16_384)).toBe(true)
})

it('discards oversized scanner state on a rewrite and recovers from a long tilde fence', () => {
  const update = createMarkdownStream(md, src => md.render(src))
  const large = 'x'.repeat(16_400)
  update('```js\n' + large + '\n')
  const replacement = '~~~\n' + large + '\n'
  expect(update(replacement).count).toBe(0)
  expect(update(replacement + '~~~\n\n# Live\n').blocks.join('')).toContain('<h1>Live</h1>')
})
