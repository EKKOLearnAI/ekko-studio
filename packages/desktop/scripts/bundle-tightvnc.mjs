import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import tightVnc from '../src/main/tightvnc.json' with { type: 'json' }

// Fetch only on the build host. A pre-populated directory allows offline
// builds and must pass the same checks as the official downloads.
function verifiedFile({ name, size, sha256 }) {
  const directory = process.env.STUDIO_TIGHTVNC_DIR
  const bytes = directory ? readFileSync(join(directory, name)) : execFileSync('curl', [
    '--disable', '--fail', '--silent', '--show-error', '--retry', '2',
    '--connect-timeout', '30', '--max-time', '300', '--max-filesize', String(size),
    `https://www.tightvnc.com/download/${tightVnc.version}/${name}`,
  ], { maxBuffer: size + 1 })
  if (bytes.length !== size || createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw new Error(`TightVNC integrity check failed for ${name}`)
  }
  return bytes
}

export function bundleTightVnc(resources, platform, arch) {
  if (platform !== 'win32' || arch !== 'x64') return
  const { installer, source } = tightVnc
  const msi = verifiedFile(installer)
  const archive = verifiedFile(source)
  const destination = join(resources, 'tightvnc')
  mkdirSync(destination, { recursive: true })
  writeFileSync(join(destination, installer.name), msi)
  writeFileSync(join(destination, source.name), archive)
  writeFileSync(join(destination, 'NOTICE.txt'), [
    `TightVNC ${tightVnc.version} for Windows is a separate, optional GPL-licensed program.`,
    'The original installer and corresponding source archive are provided unmodified.',
    `See ${source.name} for the source code and copyright notices.`,
    'The GNU GPL v2 license text is in wix-installer/LICENSE.txt inside the archive.',
    'https://www.tightvnc.com/download/',
    '',
  ].join('\r\n'))
}
