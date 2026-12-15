// @vitest-environment jsdom
import { createApp, h, nextTick, ref, withDirectives } from 'vue'
import { expect, it, vi } from 'vitest'
import { PageNodes, vPageNode } from '../../packages/client/src/plugins/page-nodes'
import type { PageSnapshot } from '../../packages/plugin-sdk/src/page-script'

it('delivers real registered elements and assigns a fresh handle when a virtual row is reused', async () => {
  let callback: FrameRequestCallback | undefined
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { callback = fn; return 1 })
  vi.stubGlobal('cancelAnimationFrame', () => { callback = undefined })
  const root = document.createElement('main')
  root.setAttribute('data-studio-page-root', '')
  document.body.append(root)
  const row = ref('one')
  const app = createApp({ render() {
    const key = row.value
    return h('section', [
      h('p', { 'data-studio-page-node': '' }, 'unregistered'),
      withDirectives(h('p', { id: 'target' }, key), [[vPageNode, () => ({ key, kind: 'reasoning', text: key })]]),
      h('aside', { 'data-studio-page-root': '' }, [withDirectives(h('b', 'nested'), [[vPageNode, () => ({ key: 1, kind: 'reasoning', text: 'other scope' })]])]),
    ])
  } })
  app.mount(root)
  expect(callback).toBeUndefined()
  const nodes = new PageNodes(root, 'chat'), received: PageSnapshot[] = []
  try {
    const stop = nodes.subscribe('reader', ['reasoning'], snapshot => received.push(snapshot))
    callback!(0)
    const first = received.at(-1)!
    expect(first.items.map(item => item.text)).toEqual(['one'])
    const native = root.querySelector('#target')
    expect(first.items[0]!.element).toBe(native)
    row.value = 'two'
    await nextTick()
    callback!(0)
    const last = received.at(-1)!
    expect(last.items[0]!.element).toBe(native)
    expect(last.items[0]!.text).toBe('two')
    expect(last.items[0]!.handle).not.toBe(first.items[0]!.handle)
    expect(last.revision).toBeGreaterThan(first.revision)
    stop()
    callback = undefined
    row.value = 'three'
    await nextTick()
    expect(callback).toBeUndefined()
    expect(native?.textContent).toBe('three')
  } finally { nodes.close(); app.unmount(); root.remove(); vi.unstubAllGlobals() }
})
