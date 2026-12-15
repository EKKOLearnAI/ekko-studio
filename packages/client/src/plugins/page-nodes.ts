import type { ObjectDirective } from 'vue'
import type { PageNode, PageSnapshot, PageTarget, PluginPage } from '../../../plugin-sdk/src/page-script'

interface Target { key: string | number; kind: PageTarget; text?: string | null }
type ReadTarget = () => Target
const targets = new WeakMap<HTMLElement, ReadTarget>()
const roots = new Map<HTMLElement, PageNodes>()
const marker = 'data-studio-page-node'

function owner(el: HTMLElement) {
  if (roots.size) return roots.get(el.closest<HTMLElement>('[data-studio-page-root]')!)
}
/** The selector is only a discovery hint. Only Vue-registered elements can become handles. */
export const vPageNode: ObjectDirective<HTMLElement, ReadTarget> = {
  mounted(el, { value }) { targets.set(el, value); el.setAttribute(marker, ''); owner(el)?.update(el) },
  updated(el, { value }) { targets.set(el, value); owner(el)?.update(el) },
  beforeUnmount(el) { owner(el)?.remove(el); targets.delete(el) },
}

interface Entry { el: HTMLElement; key: string | number; kind: PageTarget; handle: number }
interface Subscriber {
  targets: PageTarget[]
  send: (value: PageSnapshot) => void
  items: Map<number, PageNode>
  revision: number
}

export class PageNodes {
  private entries = new Map<HTMLElement, Entry>()
  private serial = 0
  private subscriptions = new Map<string, Subscriber>()
  private frame = 0
  readonly root: HTMLElement
  private page: PluginPage
  constructor(root: HTMLElement, page: PluginPage) {
    this.root = root
    this.page = page
    roots.set(root, this)
    root.querySelectorAll<HTMLElement>('[' + marker + ']').forEach(el => this.update(el))
  }
  update(el: HTMLElement) {
    const info = targets.get(el)?.()
    if (!info || el.closest('[data-studio-page-root]') !== this.root) return
    const old = this.entries.get(el)
    if (!old || old.key !== info.key || old.kind !== info.kind) {
      this.remove(el)
      const entry = { el, key: info.key, kind: info.kind, handle: ++this.serial }
      this.entries.set(el, entry)
    }
    this.schedule()
  }
  remove(el: HTMLElement) {
    if (this.entries.delete(el)) this.schedule()
  }
  private schedule() {
    if (!this.frame && this.subscriptions.size) this.frame = requestAnimationFrame(() => {
      this.frame = 0
      this.publish()
    })
  }
  private publish() {
    const items: PageNode[] = []
    for (const entry of this.entries.values()) {
      const node = targets.get(entry.el)?.()
      if (node && entry.el.closest('[data-studio-page-root]') === this.root)
        items.push({ element: entry.el, handle: entry.handle, kind: entry.kind, text: (node.text || '').slice(-4096) })
    }
    for (const sub of this.subscriptions.values()) {
      const selected = items.filter(item => sub.targets.includes(item.kind)).slice(-128)
      if (sub.revision && sub.items.size === selected.length && selected.every(item => sub.items.get(item.handle)?.text === item.text)) continue
      sub.items = new Map(selected.map(item => [item.handle, item]))
      sub.send({ type: 'snapshot', page: this.page, revision: ++sub.revision, items: selected })
    }
  }
  subscribe(id: string, allowed: PageTarget[], send: Subscriber['send']) {
    const sub: Subscriber = { targets: allowed, send, revision: 0, items: new Map() }
    this.subscriptions.set(id, sub)
    this.schedule()
    return () => { this.subscriptions.delete(id) }
  }
  close() {
    if (this.frame) cancelAnimationFrame(this.frame)
    this.subscriptions.clear()
    this.entries.clear()
    roots.delete(this.root)
  }
}
