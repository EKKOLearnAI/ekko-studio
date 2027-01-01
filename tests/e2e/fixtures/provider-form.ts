import { createApp, h } from 'vue'
import { createPinia } from 'pinia'
import { NConfigProvider, NDialogProvider, NMessageProvider, darkTheme } from 'naive-ui'
import ProviderFormModal from '../../../packages/client/src/components/hermes/models/ProviderFormModal.vue'
import { useTheme } from '../../../packages/client/src/composables/useTheme'
import { getThemeOverrides } from '../../../packages/client/src/styles/theme'
import { i18nReady } from '../../../packages/client/src/i18n'
import '../../../packages/client/src/styles/global.scss'

localStorage.setItem('hermes_api_key', 'form-fixture')
const app = createApp({ setup() {
  const theme = useTheme()
  return () => h(NConfigProvider, {
    theme: theme.isDark.value ? darkTheme : null,
    themeOverrides: getThemeOverrides(theme.isDark.value, false, theme.customization.value, false),
  }, { default: () => h(NMessageProvider, {}, {
    default: () => h(NDialogProvider, {}, { default: () => h(ProviderFormModal) }),
  }) })
} })
app.use(createPinia()).use(await i18nReady).mount('#app')
