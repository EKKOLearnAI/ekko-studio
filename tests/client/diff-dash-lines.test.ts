// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { renderHighlightedCodeBlock } from '../../packages/client/src/components/hermes/chat/highlight'

function rows(patch: string) {
  const block = document.createElement('div')
  block.innerHTML = renderHighlightedCodeBlock(patch, 'diff', 'Copy')
  return [...block.querySelectorAll('.diff-line')].map(row => [
    row.className.replace('diff-line diff-line-', '').replace('diff-line', 'context'),
    row.querySelector('.diff-line-number')!.textContent,
    row.querySelector('.diff-line-content')!.textContent,
  ])
}

it('shows changed lines that start with -- or ++ as changes, not as file headers', () => {
  expect(rows([
    '--- a/query.sql',
    '+++ b/query.sql',
    '@@ -1,3 +1,2 @@',
    '--- first',
    '+++ added',
    ' SELECT 1;',
    '--- last',
    '--- a/next.sql',
    '+++ b/next.sql',
    '@@ -7 +7 @@',
    '-old',
    '+new',
  ].join('\n'))).toEqual([
    ['file-header', '', '--- a/query.sql'],
    ['file-header', '', '+++ b/query.sql'],
    ['hunk-header', '', '@@ -1,3 +1,2 @@'],
    ['removed', '1', '--- first'],
    ['added', '1', '+++ added'],
    ['context', '2', ' SELECT 1;'],
    ['removed', '3', '--- last'],
    ['file-header', '', '--- a/next.sql'],
    ['file-header', '', '+++ b/next.sql'],
    ['hunk-header', '', '@@ -7 +7 @@'],
    ['removed', '7', '-old'],
    ['added', '7', '+new'],
  ])
})
