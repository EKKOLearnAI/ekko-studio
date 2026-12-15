// Protocol 1 runs this module in an iframe. Create UI in the supplied root's document.
const rootMark = 'data-ekko-chat-trace-root'
const rowMark = 'data-ekko-chat-trace-row'
const scope = '[' + rootMark + ']'
const target = kind => scope + ' [' + rowMark + '="' + kind + '"]'
const activity = target('activity') + '.thinking-status'
const live = target('reasoning') + '.live-reasoning-detail'
const note = target('reasoning') + '.thinking-block'
const toolNote = target('reasoning') + '.tool-detail-section'
const group = target('tool') + '.tool-run-card'
const call = target('tool') + '.tool-call-item'
const line = target('tool') + '.tool-line'

const css = `
${activity} .thinking-status-copy {
  gap: .65em;
  height: auto;
  max-height: 100%;
}
${activity} .thinking-status-label {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  animation: none;
  transform: none;
  filter: none;
  will-change: auto;
  background: none;
  color: var(--text-primary);
  font-weight: 650;
}
${activity} .thinking-status-time {
  flex: none;
  gap: .46em;
  align-items: center;
  margin: 0;
  padding-inline: .65em;
  border: 1px solid rgba(var(--accent-primary-rgb), .2);
  border-radius: 1em;
  color: var(--text-secondary);
  font-size: calc(var(--font-size-base, 14px) * .84);
  line-height: 1.6;
  box-sizing: border-box;
}
${activity} .thinking-status-time::before {
  content: "";
  width: .48em;
  height: .48em;
  border-radius: 50%;
  background: var(--accent-info);
}
${scope} .streaming-indicator:has(> .live-reasoning-status > .live-reasoning-detail:not(.is-empty) > .chat-trace-reader),
${scope} .live-reasoning-status:has(> .live-reasoning-detail:not(.is-empty) > .chat-trace-reader),
${live}:not(.is-empty):has(> .chat-trace-reader) {
  flex: none;
  height: auto;
  min-height: 0;
  max-height: none;
}
${live}:has(> .chat-trace-reader) {
  flex-direction: column;
  align-items: stretch;
  gap: .28em;
  border-radius: 0;
  border-block: 1px solid rgba(var(--text-primary-rgb), .12);
  background: transparent;
  padding: .45em .4em;
}
${live} .live-reasoning-label {
  color: var(--text-secondary);
  font-weight: 600;
}
${live}:has(> .chat-trace-reader) > .live-reasoning-body,
${live}.is-empty > .chat-trace-reader {
  display: none;
}
${live} > .chat-trace-reader {
  min-width: 0;
  max-height: min(9em, 24dvh);
  overflow: auto;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  overflow-anchor: none;
  overscroll-behavior-y: contain;
  scrollbar-width: thin;
  padding-inline-end: .4em;
  font-size: calc(var(--font-size-base, 14px) * .95);
  line-height: 1.5;
  color: var(--text-primary);
}
${live} > .chat-trace-reader:focus-visible {
  outline: 2px solid var(--accent-primary);
  outline-offset: -2px;
}

${note} {
  padding: 0;
  border: 1px solid rgba(var(--text-primary-rgb), .16);
  border-radius: var(--radius-component, 8px);
  min-width: 0;
}
${note} > .thinking-header {
  min-height: 2.3em;
  padding: .35em .8em;
  flex-wrap: wrap;
  gap: .28em .54em;
  box-sizing: border-box;
  border-radius: inherit;
  background: transparent;
  font-size: calc(var(--font-size-base, 14px) * .88);
  color: var(--text-primary);
}
${note} .thinking-label, ${group} .tool-run-count {
  font-weight: 650;
  color: var(--text-primary);
}
${note} .thinking-chevron {
  order: 1;
  margin-inline-start: auto;
  color: var(--text-secondary);
}
${note} .thinking-meta {
  color: var(--text-secondary);
}
${note} > .thinking-body {
  margin: 0 .8em;
  padding: .55em 0 .72em;
  border: 0;
  border-block-start: 1px solid rgba(var(--text-primary-rgb), .13);
  color: var(--text-primary);
  font-size: calc(var(--font-size-base, 14px) * .95);
  font-style: normal;
  line-height: 1.6;
  opacity: 1;
  overflow-wrap: anywhere;
}

${group} > .tool-run-header {
  gap: .6em;
  padding: .5em .8em;
  border-color: rgba(var(--text-primary-rgb), .19);
  color: var(--text-secondary);
  background: transparent;
  font-size: calc(var(--font-size-base, 14px) * .94);
}
${group} .tool-run-chevron { order: 1; }
${group} > .tool-run-header[aria-expanded="true"] {
  background: rgba(var(--accent-primary-rgb), .06);
}
${group} .tool-run-names {
  font-family: var(--font-code, monospace);
  color: var(--text-secondary);
}
${group} .tool-run-success, ${call} .tool-call-success-icon {
  color: var(--success);
}
${call} .tool-call-error-icon { color: var(--error); }
${line} {
  gap: .6em;
  min-height: 2.2em;
  padding: .28em .5em;
  color: var(--text-secondary);
  font-size: calc(var(--font-size-base, 14px) * .86);
}
${call} {
  gap: .45em;
  border: 1px solid rgba(var(--text-primary-rgb), .16);
  background: transparent;
}
${line} .tool-name, ${call} .tool-call-name {
  color: var(--text-primary);
  font-weight: 600;
}
${call} .tool-call-name { max-width: 65%; }
${call} .tool-call-preview, ${call} .tool-call-duration {
  color: var(--text-secondary);
}
${call} .tool-call-duration { font-variant-numeric: tabular-nums; }
${line} + .tool-details-expand > .tool-details {
  border-inline-start-color: rgba(var(--text-primary-rgb), .18);
  padding-block: .2em;
}
${line} + .tool-details-expand .tool-detail-label, ${toolNote} > .tool-detail-label {
  color: var(--text-secondary);
  text-transform: none;
  letter-spacing: normal;
  font-size: calc(var(--font-size-base, 14px) * .84);
}
${toolNote} > .tool-detail-reasoning {
  line-height: 1.6;
  color: var(--text-primary);
}
${group} > .tool-run-header:hover, ${note} > .thinking-header:hover,
${line}.expandable:hover, ${call}.subagent-entry:hover {
  background: var(--bg-hover);
}
${group} > .tool-run-header:focus-visible, ${note} > .thinking-header:focus-visible,
${line}.expandable:focus-visible, ${call}.subagent-entry:focus-visible {
  outline: 2px solid var(--accent-primary);
  outline-offset: -2px;
}
@media (prefers-reduced-motion: reduce) {
  ${note} .thinking-chevron, ${line} .tool-chevron { transition: none; }
  ${line} .tool-spinner, ${call} .tool-call-spinner { animation: none; }
}
`

// The native ticker contains the entire text with whitespace collapsed. Protocol 1
// supplies the original line breaks, but only for the last 4096 UTF-16 units.
function liveText(full, tail, previousFull, previousText) {
  const suffix = tail.replace(/\s+/g, ' ').trimEnd()
  if (suffix.trimStart() === full) return tail
  if (!suffix || !full.endsWith(suffix)) return full
  const start = full.length - suffix.length
  // When enabling mid-run or replacing a segment, keep even the unprojected prefix.
  if (!full.startsWith(previousFull)) return full.slice(0, start) + tail
  if (start > previousFull.length) {
    const gap = full.slice(previousFull.length, start)
    return previousText + (/\s$/.test(previousText) && gap.startsWith(' ') ? gap.slice(1) : gap) + tail
  }
  // Find the raw append boundary in the bounded suffix. Repeated phrases and
  // whitespace that straddles two deltas need no substring/overlap guessing.
  let overlap = previousFull.length - start
  for (const match of tail.matchAll(/\s+|\S+/g)) {
    if (overlap === 0) return previousText.trimEnd() + tail.slice(match.index)
    const width = /\s/.test(match[0][0]) ? 1 : match[0].length
    if (overlap < width) return previousText.trimEnd() + tail.slice(match.index + overlap)
    overlap -= width
  }
  return previousText
}

function bindLiveReader(detail) {
  const source = detail.querySelector(':scope > .live-reasoning-body')
  const label = detail.querySelector(':scope > .live-reasoning-label span:last-child')
  if (!source || !label) return
  const doc = detail.ownerDocument
  const win = doc.defaultView
  const reader = doc.createElement('div')
  reader.className = 'chat-trace-reader'
  reader.tabIndex = 0
  reader.setAttribute('role', 'region')
  const events = new win.AbortController()
  // The transcript also listens for upward gestures to suspend its own auto-scroll.
  function localScroll(event) {
    if (reader.scrollHeight > reader.clientHeight) event.stopPropagation()
  }
  for (const type of ['wheel', 'touchstart', 'touchmove', 'touchend', 'touchcancel']) {
    reader.addEventListener(type, localScroll, { passive: true, signal: events.signal })
  }
  function onKey(event) {
    if (['Home', 'End', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', ' '].includes(event.key)) localScroll(event)
    if (event.shiftKey || event.altKey || event.metaKey || (event.key !== 'Home' && event.key !== 'End')) return
    event.preventDefault()
    reader.scrollTop = event.key === 'Home' ? 0 : reader.scrollHeight
  }
  reader.addEventListener('keydown', onKey, { signal: events.signal })
  const content = reader.appendChild(doc.createTextNode(''))
  detail.append(reader)
  let tail = '', previousFull = '', frame = 0
  function render() {
    frame = 0
    const full = source.textContent
    const text = liveText(full, tail, previousFull, content.data)
    previousFull = full
    reader.setAttribute('aria-label', label.textContent)
    if (text === content.data) return
    const atBottom = reader.scrollHeight - reader.clientHeight - reader.scrollTop <= 2
    if (text.startsWith(content.data)) content.appendData(text.slice(content.length))
    else content.data = text
    if (atBottom) reader.scrollTop = reader.scrollHeight
  }
  function schedule() {
    if (!frame) frame = win.requestAnimationFrame(render)
  }
  // Repeated suffixes may leave the snapshot unchanged while the full ticker grows.
  const observer = new MutationObserver(schedule)
  observer.observe(source, { childList: true, characterData: true, subtree: true })
  observer.observe(label, { childList: true, characterData: true, subtree: true })
  return {
    update(text) { tail = text; schedule() },
    remove() {
      observer.disconnect()
      win.cancelAnimationFrame(frame)
      events.abort()
      reader.remove()
      if (source.isConnected) source.scrollLeft = source.scrollWidth
    },
  }
}

// Only supply keyboard semantics for the host's click-only disclosure.
// A class change can come from Vue or settings without a new text snapshot.
function bindDisclosure(block) {
  const header = block.querySelector(':scope > div.thinking-header')
  if (!header || ['role', 'tabindex', 'aria-expanded'].some(name => header.hasAttribute(name))) return
  const sync = () => header.setAttribute('aria-expanded', String(block.classList.contains('expanded')))
  const onKey = event => {
    if (event.target !== header || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    if (!event.repeat) header.click()
  }
  header.setAttribute('role', 'button')
  header.setAttribute('tabindex', '0')
  sync()
  const observer = new MutationObserver(sync)
  observer.observe(block, { attributes: true, attributeFilter: ['class'] })
  header.addEventListener('keydown', onKey)
  return () => {
    header.removeEventListener('keydown', onKey)
    observer.disconnect()
    header.removeAttribute('aria-expanded')
    header.removeAttribute('tabindex')
    header.removeAttribute('role')
  }
}

// Tool rows already handle Enter/Space in Studio. Add the missing tab stop and
// expansion state only to inline disclosures; subagent links have a different action.
function bindToolLine(line) {
  let enhanced = false
  function reset() {
    if (!enhanced) return
    if (!line.classList.contains('subagent-entry')) {
      line.removeAttribute('tabindex')
      line.removeAttribute('role')
    }
    line.removeAttribute('aria-expanded')
    enhanced = false
  }
  function sync() {
    if (!line.matches('.expandable:not(.subagent-entry)')) return reset()
    if (!enhanced) {
      if (['role', 'tabindex', 'aria-expanded'].some(name => line.hasAttribute(name))) return
      line.setAttribute('role', 'button')
      line.setAttribute('tabindex', '0')
      enhanced = true
    }
    line.setAttribute('aria-expanded', String(!!line.querySelector(':scope > .tool-chevron.rotated')))
  }
  sync()
  const observer = new MutationObserver(sync)
  observer.observe(line, { attributes: true, attributeFilter: ['class'], childList: true, subtree: true })
  return () => { observer.disconnect(); reset() }
}

export function mountPage(root, ctx) {
  if (ctx.page !== 'chat' || ctx.signal.aborted) return
  const style = ctx.own(root.ownerDocument.createElement('style'))
  style.textContent = css
  root.append(style)
  root.setAttribute(rootMark, '')
  const rows = new Map()

  function release(handle, row) {
    row.reader?.remove()
    row.unbind?.()
    row.element.removeAttribute(rowMark)
    rows.delete(handle)
  }

  const unsubscribe = ctx.subscribe(({ items }) => {
    const next = new Map(items.map(item => [item.handle, item]))
    // Release first: a recycled element can appear under a different handle in this frame.
    for (const [handle, row] of rows) {
      const item = next.get(handle)
      if (item?.element !== row.element || item.kind !== row.kind) release(handle, row)
    }
    for (const { handle, element, kind, text } of items) {
      let row = rows.get(handle)
      if (!row) {
        if (!root.contains(element)) continue
        element.setAttribute(rowMark, kind)
        row = { element, kind }
        if (kind === 'reasoning' && element.matches('.thinking-block')) row.unbind = bindDisclosure(element)
        if (kind === 'reasoning' && element.matches('.live-reasoning-detail')) row.reader = bindLiveReader(element)
        if (kind === 'tool' && element.matches('.tool-line')) row.unbind = bindToolLine(element)
        rows.set(handle, row)
      }
      row.reader?.update(text)
    }
  })
  return () => {
    unsubscribe()
    for (const [handle, row] of rows) release(handle, row)
    root.removeAttribute(rootMark)
    style.remove()
  }
}
