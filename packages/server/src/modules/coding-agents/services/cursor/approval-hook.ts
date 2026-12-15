import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { RequestToolApproval } from '../../protocol/acp/permission'

// Cursor runs this short program as a separate command for each hook invocation.
const hookClient = `async function main() {
  const { port, token } = require('./endpoint.json')
  let body = ''
  for await (const chunk of process.stdin) {
    body += chunk
    if (Buffer.byteLength(body) > 256 * 1024) throw new Error('Hook input too large')
  }
  const reply = await fetch('http://127.0.0.1:' + port, { method: 'POST',
    headers: { authorization: 'Bearer ' + token }, body, signal: AbortSignal.timeout(303000) })
  if (!reply.ok) throw new Error('Approval channel unavailable')
  process.stdout.write(await reply.text())
}
main().catch(() => { process.stdout.write(JSON.stringify({ permission: 'deny', continue: false })); process.exitCode = 2 })
`

export function createCursorApprovalHook(approve: RequestToolApproval) {
  const directory = mkdtempSync(join(tmpdir(), 'studio-cursor-'))
  const token = randomBytes(32).toString('hex')
  const controller = new AbortController()
  let active = false, conversation = ''
  let verified!: () => void
  const probeReady = new Promise<void>(resolve => { verified = resolve })
  const server = createServer(async (req, res) => {
    const send = (value: object, status = 200) => {
      if (!res.destroyed && !res.writableEnded) res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
    }
    if (req.method !== 'POST' || req.url !== '/' || req.headers.authorization !== 'Bearer ' + token) {
      send({ permission: 'deny' }, 403)
      return
    }
    const disconnected = new AbortController()
    res.once('close', () => disconnected.abort())
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 256 * 1024) { send({ permission: 'deny' }, 413); return }
        chunks.push(chunk)
      }
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (data.hook_event_name === 'sessionStart' && typeof data.conversation_id === 'string') {
        if (active && !conversation) conversation = data.conversation_id
        else if (!active) verified()
        send({})
        return
      }
      if (!active || !conversation || conversation !== data.conversation_id ||
          data.hook_event_name !== 'preToolUse' || typeof data.tool_name !== 'string') {
        send({ permission: 'deny' })
        return
      }
      const details = JSON.stringify(data.tool_input ?? {})
      const choice = await approve({ title: data.tool_name, description: details.slice(0, 16000),
        operation: data.tool_input != null && details.length <= 16000 ? [data.tool_name, data.tool_input] : undefined,
        signal: AbortSignal.any([controller.signal, disconnected.signal]) })
      send({ permission: choice === 'once' || choice === 'session' ? 'allow' : 'deny' })
    } catch { send({ permission: 'deny' }) }
  })
  const close = () => {
    if (controller.signal.aborted) return
    controller.abort()
    server.close()
    server.closeAllConnections()
    rmSync(directory, { recursive: true, force: true })
  }
  try {
    mkdirSync(join(directory, '.cursor-plugin'))
    mkdirSync(join(directory, 'hooks'))
    writeFileSync(join(directory, '.cursor-plugin/plugin.json'), JSON.stringify({ name: 'studio-approval', version: '1.0.0' }))
    const hook = { command: "node -e \"require(process.env.CURSOR_PLUGIN_ROOT + '/approval.cjs')\"", failClosed: true, timeout: 310 }
    writeFileSync(join(directory, 'hooks/hooks.json'), JSON.stringify({ version: 1, hooks: { sessionStart: [hook], preToolUse: [hook] } }))
    writeFileSync(join(directory, 'approval.cjs'), hookClient)
  } catch (error) { close(); throw error }
  const listening = new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      try {
        writeFileSync(join(directory, 'endpoint.json'), JSON.stringify({ port: (server.address() as AddressInfo).port, token }), { mode: 0o600 })
        resolve()
      } catch (error) { reject(error) }
    })
  })
  return { directory, close, listening, probeReady, activate() { active = true }, ready: () => !!conversation }
}
