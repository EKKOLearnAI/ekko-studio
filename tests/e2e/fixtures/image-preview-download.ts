import { createApp, h } from 'vue'
import { createPinia } from 'pinia'
import { NMessageProvider } from 'naive-ui'
import { i18nReady } from '../../../packages/client/src/i18n'
import MarkdownRenderer from '../../../packages/client/src/components/hermes/chat/MarkdownRenderer.vue'
import FilePreview from '../../../packages/client/src/components/hermes/files/FilePreview.vue'
import { useFilesStore } from '../../../packages/client/src/stores/hermes/files'
import '../../../packages/client/src/styles/global.scss'

const pinia = createPinia()
await useFilesStore(pinia).openPreview({
  name: 'panel.png', path: '/images/panel.png', isDir: false, size: 0, modTime: '',
}, { profile: 'workspace' })

createApp({
  render: () => h(NMessageProvider, null, () => [
    h(MarkdownRenderer, { content: '![图示](</images/示例 图.png>)' }),
    h(FilePreview),
  ]),
}).use(pinia).use(await i18nReady).mount('#app')
