import type { FunctionDirective } from 'vue'

// Keep the fast innerHTML path for ordinary messages. While a reply streams,
// replacing a video (even with identical markup) resets both playback and any
// pointer gesture in progress on its native controls or caption.
export const vMarkdownHtml: FunctionDirective<HTMLElement, string> = (root, { value, oldValue }) => {
  if (value === oldValue) return
  if (!oldValue?.includes('<video ') || !value.includes('<video ')) {
    root.innerHTML = value
    return
  }

  // Template contents are inert. Comparing before insertion avoids starting
  // another download for each text delta.
  const template = document.createElement('template')
  template.innerHTML = value
  patchVideoBlocks(root, template.content)
}

function patchVideoBlocks(parent: Element, incoming: ParentNode) {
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
      patchVideoBlocks(old, child)
    } else {
      old.replaceWith(child)
    }
  }
  for (const extra of current.slice(next.length)) extra.remove()
}
