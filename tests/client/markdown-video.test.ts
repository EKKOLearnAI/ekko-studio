// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { h, withDirectives } from 'vue'
import { expect, it } from 'vitest'
import { vMarkdownHtml } from '@/components/hermes/chat/markdownHtml'

it('retains independent players in growing lists and replaces a changed or removed source', async () => {
  const video = (path: string) => `<video class="markdown-video" src="${path}"></video>`
  const list = (path: string, tail: string) =>
    `<ul><li>${video('/a.mp4')}</li><li>${video(path)}${tail}</li></ul>`
  const wrapper = mount({
    props: { html: { type: String, required: true } },
    render() { return withDirectives(h('div'), [[vMarkdownHtml, this.html]]) },
  }, { props: { html: list('/a.mp4', '') } })

  const players = () => wrapper.findAll('video').map(player => player.element)
  const [first, second] = players()
  expect(first).not.toBe(second)
  await wrapper.setProps({ html: list('/a.mp4', 'new text') })
  expect(players()[0]).toBe(first)
  expect(players()[1]).toBe(second)
  expect(wrapper.text()).toBe('new text')
  await wrapper.setProps({ html: list('/b.mp4', '') })
  expect(players()[0]).toBe(first)
  expect(players()[1]).not.toBe(second)
  expect(players()[1].getAttribute('src')).toBe('/b.mp4')
  await wrapper.setProps({ html: '<p>done</p>' })
  expect(players()).toHaveLength(0)
  expect(wrapper.text()).toBe('done')
  wrapper.unmount()
})
