import { ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'
import type { DesktopRemoteDevices } from './remote-devices'
import { isTrustedDesktopAppUrl } from './window-open-policy'

interface RemoteDeviceContext {
  mainContents: WebContents | null
  serverUrl: string | null
  recoveryUrl: string | null
  onChanged?: () => void
}

export function registerRemoteDevicesIpc(
  devices: () => DesktopRemoteDevices,
  context: () => RemoteDeviceContext,
): void {
  function authorize(event: IpcMainInvokeEvent, recovery = false): void {
    const current = context()
    if (!current.mainContents || event.sender !== current.mainContents
      || event.senderFrame !== event.sender.mainFrame
      || (!isTrustedDesktopAppUrl(event.senderFrame?.url || '', current.serverUrl)
        && !(recovery && current.recoveryUrl && event.senderFrame?.url === current.recoveryUrl))) {
      throw new Error('Remote devices can only be managed from the main Studio window')
    }
  }
  ipcMain.handle('hermes-desktop:remote-devices-list', event => {
    authorize(event)
    return devices().state()
  })
  ipcMain.handle('hermes-desktop:remote-devices-add', (event, input: unknown) => {
    authorize(event)
    const state = devices().add(input)
    context().onChanged?.()
    return state
  })
  ipcMain.handle('hermes-desktop:remote-devices-login', (event, id: unknown, login: unknown) => {
    authorize(event)
    return devices().saveLogin(id, login)
  })
  ipcMain.handle('hermes-desktop:remote-devices-rename', (event, id: unknown, name: unknown) => {
    authorize(event)
    return devices().rename(id, name)
  })
  ipcMain.handle('hermes-desktop:remote-devices-remove', (event, id: unknown) => {
    authorize(event)
    const state = devices().remove(id)
    context().onChanged?.()
    return state
  })
  ipcMain.handle('hermes-desktop:remote-devices-open', async (event, id: unknown) => {
    // The recovery document can only open the local Studio.
    authorize(event, id === null)
    const opening = devices().openInNewInstance(id)
    context().onChanged?.()
    try { await opening } finally { context().onChanged?.() }
  })
}
