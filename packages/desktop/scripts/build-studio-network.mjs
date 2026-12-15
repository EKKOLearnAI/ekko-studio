import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

// afterPack runs per target, before electron-builder signs the app. In
// particular, macOS builds can package both architectures on the same host.
export function buildStudioNetwork(directory, platform, arch) {
  const goOS = { darwin: 'darwin', linux: 'linux', win32: 'windows' }[platform]
  const goArch = { x64: 'amd64', arm64: 'arm64' }[arch]
  if (!goOS || !goArch) throw new Error(`Unsupported Studio network target: ${platform}-${arch}`)
  mkdirSync(directory, { recursive: true })
  const binary = resolve(directory, platform === 'win32' ? 'studio-network.exe' : 'studio-network')
  execFileSync('go', ['build', '-mod=readonly', '-trimpath', '-ldflags=-s -w', '-o', binary, '.'], {
    cwd: join(root, 'tsnet'), stdio: 'inherit',
    env: { ...process.env, CGO_ENABLED: '0', GOOS: goOS, GOARCH: goArch, GOWORK: 'off' },
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildStudioNetwork(join(root, 'resources'), process.platform, process.arch)
}
