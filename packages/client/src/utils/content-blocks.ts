import type { ContentBlock } from '@/api/studio/chat'

export type ParsedContentBlock = ContentBlock | Record<string, unknown>

export interface ParsedMessageReference {
  content: string
  reply: string
}

/**
 * Split a `<quoted_message>`-wrapped content string into the quoted content
 * and the reply that follows it. Returns null when the content carries no
 * quote wrapper.
 */
export function parseMessageReference(content: string): ParsedMessageReference | null {
  if (!content.startsWith('<quoted_message')) return null
  const openEnd = content.indexOf('>\n')
  if (openEnd === -1) return null
  const closeMarker = '\n</quoted_message>'
  const closeStart = content.indexOf(closeMarker, openEnd + 2)
  if (closeStart === -1) return null

  return {
    content: content.slice(openEnd + 2, closeStart).trim(),
    reply: content.slice(closeStart + closeMarker.length).trim(),
  }
}

/**
 * Tells a stored content block from any other value, such as an object of the
 * user's own JSON with a `type` field: the block must have what its type needs.
 */
function isContentBlock(value: any): boolean {
  if (!value || typeof value !== 'object') return false
  switch (value.type) {
    case 'text':
    case 'input_text':
      return typeof value.text === 'string'
    case 'image':
    case 'file':
      return typeof value.path === 'string' && value.path.trim() !== ''
    case 'image_url':
    case 'input_image':
      return typeof (value.image_url?.url ?? value.image_url) === 'string'
    case 'input_file':
      return ['file_id', 'file_url', 'file_data'].some(key => typeof value[key] === 'string')
    case 'input_audio':
      return typeof value.input_audio?.data === 'string'
    case 'thinking':
      return typeof value.thinking === 'string'
    case 'redacted_thinking':
      return typeof value.data === 'string'
    case 'tool_use':
      return typeof value.id === 'string' && typeof value.name === 'string'
    case 'tool_result':
      return typeof value.tool_use_id === 'string'
    default:
      return false
  }
}

/**
 * Parse a ContentBlock[] message content string. Returns null when the content
 * is plain text rather than a serialized block array, including text that is
 * itself a JSON array.
 *
 * Hermes Agent stored some multimodal user messages via Python str(list),
 * e.g. [{'type': 'text'}, {'type': 'image_url', ...}]. Convert that legacy
 * repr into JSON for display only.
 */
export function parseContentBlocks(content: string): ParsedContentBlock[] | null {
  const trimmed = content.trim()
  if (!trimmed) return null

  const parse = (value: string): ParsedContentBlock[] | null => {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) && parsed.length > 0 && parsed.every(isContentBlock)
      ? parsed as ParsedContentBlock[]
      : null
  }

  try {
    return parse(trimmed)
  } catch {
    if (!trimmed.startsWith("[{'") && !trimmed.startsWith('[{"')) return null
    try {
      return parse(
        trimmed
          .replace(/\bNone\b/g, 'null')
          .replace(/\bTrue\b/g, 'true')
          .replace(/\bFalse\b/g, 'false')
          .replace(/'/g, '"'),
      )
    } catch {
      return null
    }
  }
}

/**
 * Build the queue-panel preview text for parsed content blocks: text blocks
 * contribute their text (a `<quoted_message>` wrapper collapses to its reply,
 * or to the quoted content when no reply exists), attachments append their
 * file name in brackets, and text-less attachment messages fall back to the
 * marker list so the preview is never blank. Browser-selection context text
 * stays hidden, and internal video representative frames are skipped.
 */
export function blocksQueuePreview(blocks: ParsedContentBlock[], maxTextLength = 48): string {
  const textParts: string[] = []
  for (const block of blocks) {
    if (block?.type === 'text' && typeof (block as { text?: unknown }).text === 'string') {
      const text = (block as { text: string }).text.trim()
      if (text && !text.startsWith('<browser_selection_context')) textParts.push(text)
    }
  }
  const attachmentParts: string[] = []
  for (const block of blocks) {
    if (block?.type === 'image') {
      // Internal video representative frames are not user attachments.
      if ((block as { video_frame?: unknown }).video_frame === true) continue
      const name = (block as { name?: unknown }).name
      attachmentParts.push(`[${typeof name === 'string' && name.trim() ? name.trim() : 'image'}]`)
    } else if (block?.type === 'file') {
      const name = (block as { name?: unknown }).name
      attachmentParts.push(`[${typeof name === 'string' && name.trim() ? name.trim() : 'file'}]`)
    }
  }
  if (textParts.length === 0) return attachmentParts.join(' ') || '[…]'
  let text = textParts.join(' ').trim()
  // Parse the quote wrapper before collapsing whitespace: the wrapper's
  // newline markers are the anchors parseMessageReference matches against.
  const reference = parseMessageReference(text)
  if (reference) text = reference.reply || reference.content
  text = text.replace(/\s+/g, ' ').trim()
  if (text.length > maxTextLength) text = `${text.slice(0, maxTextLength)}...`
  return attachmentParts.length > 0 ? `${text} ${attachmentParts.join(' ')}` : text
}
