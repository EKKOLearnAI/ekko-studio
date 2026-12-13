import { createApp, h } from 'vue'
import { createPinia } from 'pinia'
import { NConfigProvider, NDialogProvider, NMessageProvider } from 'naive-ui'
import RemoteDevicesPanel from '../../../packages/client/src/components/hermes/connections/RemoteDevicesPanel.vue'
import RemoteControlModal from '../../../packages/client/src/components/layout/RemoteControlModal.vue'
import { useRemoteControlStore } from '../../../packages/client/src/stores/remote-control'
import { newCloudKey, saveCloudKey } from '../../../packages/client/src/api/studio/cloud-key'
import { cloudViewerKey } from '../../../packages/client/src/api/studio/website-account'
import { i18nReady } from '../../../packages/client/src/i18n'
import '../../../packages/client/src/styles/global.scss'

const fixture = window as any
const options = new URLSearchParams(location.search)
const devices: Array<{ id: string; name: string; serverUrl: string }> = []
fixture.views = {}
fixture.openedUrls = []
fixture.hermesDesktop = {
  isDesktop: true,
  remoteMode: options.has('remoteMode'),
  remoteDevices: {
    openWindow: async (id: string) => { fixture.openedUrls.push(id) },
    list: async () => ({ devices: [...devices] }),
    add: async (device: { name: string; serverUrl: string }) => {
      devices.push({ id: 'url-' + devices.length, ...device })
      return { devices: [...devices] }
    },
  },
  cloudWorkspace: {
    open(id: string, info: { connectionId: string }) { fixture.views[info.connectionId] = id },
    focus(id: string) { fixture.focused = id },
    onCommand(fn: Function) {
      fixture.command = (id: string, command: any) => {
        // Playwright bindings use JSON for ArrayBuffers, unlike Electron IPC.
        if (command.action?.bytes) command.action.bytes = Uint8Array.from(command.action.bytes).buffer
        if (command.attachment?.bytes) command.attachment.bytes = Uint8Array.from(command.attachment.bytes).buffer
        fn(id, command)
      }
      return () => {}
    },
    update(id: string, data: any) {
      const key = Object.keys(fixture.views).find(k => fixture.views[k] === id)
      if (!key) return
      if (data?.result?.bytes) data.result.bytes = Array.from(new Uint8Array(data.result.bytes))
      if (data) void fixture.deliver(id, data)
      else delete fixture.views[key]
    },
  },
}
localStorage.setItem('hermes_api_key', 'local.' + btoa(JSON.stringify({ sub: 1 })) + '.secret')
localStorage.setItem('draft:same', 'local draft')
const viewer = 'a'.repeat(64)
if (options.has('signedOut')) {
  localStorage.removeItem(cloudViewerKey())
} else {
  localStorage.setItem(cloudViewerKey(), viewer)
  await saveCloudKey(viewer, (await newCloudKey())!.privateKey)
}
createApp({
  setup() {
    const remote = useRemoteControlStore()
    return () => h(NConfigProvider, {}, { default: () => h(NMessageProvider, {}, {
      default: () => h(NDialogProvider, {}, { default: () => [
        h(RemoteDevicesPanel),
        remote.picker && h(RemoteControlModal, { show: true, 'onUpdate:show': value => { remote.picker = value } }),
      ] }),
    }) })
  },
}).use(createPinia()).use(await i18nReady).mount('#app')
