// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'
import MarkdownRenderer from '@/components/hermes/chat/MarkdownRenderer.vue'

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('naive-ui', () => ({ useMessage: () => ({}) }))
vi.mock('@/api/client', () => ({
  getActiveProfileName: () => 'work',
  getApiKey: () => '',
  getBaseUrlValue: () => '',
}))

it('routes assistant image paths through the profile download endpoint only when enabled', async () => {
  const content = '![slide](slide.png) ![chart](./charts/a%20%26%20b.JPG) [file](slide.png)'
  const wrapper = mount(MarkdownRenderer, { props: { content } })
  const sources = () => wrapper.findAll('img').map(img => img.attributes('src'))
  expect(sources()[0]).toBe('slide.png')
  await wrapper.setProps({ resolveRelativeImages: true })
  expect(sources()).toEqual([
    '/api/studio/files/download?path=slide.png&profile=work',
    '/api/studio/files/download?path=.%2Fcharts%2Fa+%26+b.JPG&profile=work',
  ])
  expect(wrapper.get('a').attributes('href')).toBe('slide.png')
  await wrapper.setProps({ resolveImageUrl: () => '/group' })
  expect(sources()[0]).toBe('slide.png')
  await wrapper.setProps({ deferImages: true })
  expect(sources()).toEqual([])
  wrapper.unmount()
})

it('leaves external, parent, query and non-image paths alone', () => {
  const paths = [
    'https://example.org/a.png', '//example.org/a.png', '../a.png', '%2E%2E/a.png',
    'x?file=a.png', 'file.txt', '%2Froot.png', 'a%5Cb.png', 'x#y.png',
  ]
  const content = paths.map(path => `![](${path})`).join(' ')
  const wrapper = mount(MarkdownRenderer, { props: { content, resolveRelativeImages: true } })
  expect(wrapper.findAll('img').map(img => img.attributes('src'))).toEqual(paths)
  wrapper.unmount()
})
