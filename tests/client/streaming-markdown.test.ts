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
