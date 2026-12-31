import { createApp, h } from 'vue'
import { createPinia } from 'pinia'
import { NMessageProvider } from 'naive-ui'
import { i18nReady } from '../../../packages/client/src/i18n'
import FilePreview from '../../../packages/client/src/components/hermes/files/FilePreview.vue'
import { useFilesStore } from '../../../packages/client/src/stores/hermes/files'
import '../../../packages/client/src/styles/global.scss'

const pinia = createPinia()
await useFilesStore(pinia).openPreview({
  name: 'scan.pdf', path: '/docs/scan.pdf', isDir: false, size: 0, modTime: '',
}, { profile: 'workspace' })

createApp({
  render: () => h(NMessageProvider, null, () => h(FilePreview)),
}).use(pinia).use(await i18nReady).mount('#app')
