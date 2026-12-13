import { createApp, h } from 'vue'
import { createPinia } from 'pinia'
import { createI18n } from 'vue-i18n'
import { createRouter, createWebHashHistory, RouterView } from 'vue-router'
import { NConfigProvider, NDialogProvider, NMessageProvider, darkTheme } from 'naive-ui'
import ConnectionsPanel from '../../../packages/client/src/components/hermes/connections/ConnectionsPanel.vue'
import zh from '../../../packages/client/src/i18n/locales/zh'
import { useTheme } from '../../../packages/client/src/composables/useTheme'
import { getThemeOverrides } from '../../../packages/client/src/styles/theme'
import '../../../packages/client/src/styles/global.scss'

const theme = useTheme()
await theme.setBrightness('light')
;(window as any).deviceTheme = theme
const router = createRouter({
  history: createWebHashHistory(),
  routes: [{ path: '/hermes/connections', name: 'hermes.connections', component: ConnectionsPanel }],
})
const root = { setup: () => () => h(NConfigProvider, {
  theme: theme.isDark.value ? darkTheme : null,
  themeOverrides: getThemeOverrides(theme.isDark.value, theme.isComic.value, theme.customization.value, theme.hasCustomBackground.value),
}, () => h(NDialogProvider, null, () => h(NMessageProvider, null, () => h(RouterView)))) }
createApp(root).use(createPinia()).use(router).use(createI18n({ legacy: false, locale: 'zh', messages: { zh } })).mount('#app')
