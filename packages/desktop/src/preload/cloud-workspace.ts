import { contextBridge, ipcRenderer } from 'electron'

// No desktop token, filesystem, browser or general IPC in the cloud renderer.
contextBridge.exposeInMainWorld('hermesDesktop', {
  platform: process.platform,
  remoteMode: true,
  getWindowState: () => ipcRenderer.invoke('hermes-desktop:get-window-state'),
  windowControl: (action: string) => ipcRenderer.invoke('hermes-desktop:window-control', action),
})
contextBridge.exposeInMainWorld('cloudChat', {
  desktop: (command: unknown) => ipcRenderer.invoke('cloud-workspace:desktop', command),
  send: (command: unknown) => ipcRenderer.send('cloud-workspace:command', command),
  listen: (callback: (update: unknown) => void) => {
    ipcRenderer.on('cloud-workspace:update', (_event, update) => callback(update))
  },
})
