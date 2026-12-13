import type { DesktopRemoteDevice, StudioNetworkDevice } from '@/utils/desktop-bridge'

export interface StudioDeviceRow {
  key: string
  name: string
  address: string
  saved?: DesktopRemoteDevice
  peer?: StudioNetworkDevice
}

export function studioDevices(saved: DesktopRemoteDevice[], peers: StudioNetworkDevice[]): StudioDeviceRow[] {
  const rows: StudioDeviceRow[] = saved.map(device => ({
    key: 'saved-' + device.id, name: device.name, address: device.serverUrl, saved: device,
  }))
  // A manual alias can also point at an advertised Studio. Keep its name
  // and delete action, but use the embedded dialer to open the private IP.
  for (const peer of peers) {
    const host = peer.ip.includes(':') ? `[${peer.ip}]` : peer.ip
    const address = `http://${host}:8748`
    const existing = rows.find(row => row.saved?.serverUrl === address)
    if (existing) existing.peer = peer
    else rows.push({ key: 'peer-' + peer.id, name: peer.name, address: host + ':8748', peer })
  }
  return rows
}
