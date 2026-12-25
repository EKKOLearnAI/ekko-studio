import type { FunctionDirective } from 'vue'
import type { MarkdownPreview } from './streamingMarkdown'

// Keep the fast innerHTML path for ordinary messages. While a reply streams,
// replacing a video (even with identical markup) resets both playback and any
// pointer gesture in progress on its native controls or caption.
export const vMarkdownHtml: FunctionDirective<HTMLElement, string | MarkdownPreview> = (root, { value, oldValue }) => {
  if (value === oldValue) return
  if (typeof value !== 'string') {
    const previous = typeof oldValue === 'object' ? oldValue : null
    const append = previous && value.blocks === previous.blocks
    let tail = root.lastElementChild
    if (!append || !tail) {
      tail = document.createElement('div')
      tail.className = 'markdown-stream-tail'
      tail.setAttribute('dir', 'auto')
      root.replaceChildren(tail)
    }
    for (let i = append ? previous.count : 0; i < value.count; i++) {
      tail.insertAdjacentHTML('beforebegin', value.blocks[i])
    }
    if (value.tail !== previous?.tail || !append) {
      if (tail.firstChild instanceof Text) tail.firstChild.data = value.tail
      else tail.textContent = value.tail
    }
    return
  }
  if (oldValue && typeof oldValue !== 'string') {
    // The final full parse may resolve references differently. Reuse the DOM
    // only if the entire preview prefix is byte-for-byte identical.
    let offset = 0
    const matches = oldValue.blocks.every(block => {
      if (!value.startsWith(block, offset)) return false
      offset += block.length
      return true
    })
    if (matches) {
      root.lastElementChild?.remove()
      if (offset < value.length) root.insertAdjacentHTML('beforeend', value.slice(offset))
      return
    }
  } else if (!oldValue?.includes('<video ') || !value.includes('<video ')) {
    root.innerHTML = value
    return
  }

  // Template contents are inert. Comparing before insertion avoids starting
  // another download for each text delta.
  const template = document.createElement('template')
  template.innerHTML = value
  patchBlocks(root, template.content)
}

function patchBlocks(parent: Element, incoming: ParentNode) {
  const current = Array.from(parent.childNodes)
  const next = Array.from(incoming.childNodes)
  for (const [index, child] of next.entries()) {
    const old = current[index]
    if (!old) {
      parent.append(child)
    } else if (old.isEqualNode(child)) {
      continue
    } else if (old instanceof HTMLVideoElement && child instanceof HTMLVideoElement
      && old.getAttribute('src') === child.getAttribute('src')) {
      // Preserve user changes to playback options, such as looping.
      continue
    } else if (old instanceof Element && child instanceof Element && old.querySelector('video.markdown-video')
      && old.cloneNode(false).isEqualNode(child.cloneNode(false))) {
      // A list, table or quote can grow around an existing video.
      patchBlocks(old, child)
    } else {
      old.replaceWith(child)
    }
  }
  for (const extra of current.slice(next.length)) extra.remove()
}
