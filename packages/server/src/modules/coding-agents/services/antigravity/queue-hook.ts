import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

// AGY starts global hooks in ~/.gemini/config. The script and command are
// constant across turns. Only a live Studio child inherits an IPC endpoint.
const script = `import { readFileSync } from 'node:fs'
import { createConnection } from 'node:net'

async function preInvocation() {
  if (!process.env.EKKO_AGY_QUEUE) return {}
  const { path, nonce } = JSON.parse(process.env.EKKO_AGY_QUEUE)
  const { hookEventName, conversationId, rootConversationId, invocationNum, initialNumSteps } =
    JSON.parse(readFileSync(0, 'utf8'))
  if (hookEventName !== 'PreInvocation' || !conversationId || rootConversationId !== conversationId) return {}
  const socket = createConnection(path)
  socket.setTimeout(3000, () => socket.destroy())
  socket.write(JSON.stringify({ nonce, conversationId, invocationNum, initialNumSteps }) + '\\n')
  let response = ''
  socket.setEncoding('utf8')
  for await (const chunk of socket) response += chunk
  return JSON.parse(response)
}

console.log(JSON.stringify(await preInvocation().catch(() => ({}))))
`

export function antigravityHookCommand(node: string, platform = process.platform, electron = !!process.versions.electron) {
  if (/[\r\n\0]/.test(node)) return
  if (platform === 'win32') {
    // cmd expands %variables% even between quotes. Fail closed for such paths.
    if (/["%!]/.test(node)) return
    return `${electron ? 'set "ELECTRON_RUN_AS_NODE=1" && ' : ''}"${node}" ../../studio-agy-queue-hook.mjs`
  }
  return `${electron ? 'ELECTRON_RUN_AS_NODE=1 ' : ''}'${node.replaceAll("'", "'\\''")}' ../../studio-agy-queue-hook.mjs`
}

// Older runtime homes may contain a link to the user's hooks.json. Replace
// that directory entry atomically, never open the destination for writing.
async function replacePrivateFile(path: string, content: string) {
  const temp = path + '.' + randomUUID()
  await writeFile(temp, content, { mode: 0o600, flag: 'wx' })
  try { await rename(temp, path) } finally { await rm(temp, { force: true }) }
}

export async function prepareAntigravityHook(source: string, root: string, enabled = false) {
  const path = join(root, '.gemini', 'config', 'hooks.json')
  const original = await readFile(join(source, 'config', 'hooks.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  const configured = process.env.HERMES_AGENT_NODE?.trim()
  const node = configured && isAbsolute(configured) ? configured : process.execPath
  const command = antigravityHookCommand(node, process.platform, node === process.execPath && !!process.versions.electron)
  let hooks
  try { hooks = JSON.parse(original?.replace(/^\uFEFF/, '') ?? '{}') } catch { /* preserve invalid config verbatim */ }
  // Installation only enables the probe. The main session must still send a
  // valid first PreInvocation before startAntigravitySteering offers insertion.
  if (enabled && command && hooks && typeof hooks === 'object' && !Array.isArray(hooks)) {
    let name = 'ekko-studio-safe-insert'
    while (Object.hasOwn(hooks, name)) name += '-studio'
    hooks[name] = { PreInvocation: [{ type: 'command', command }] }
    try {
      await replacePrivateFile(join(root, 'studio-agy-queue-hook.mjs'), script)
      await replacePrivateFile(path, JSON.stringify(hooks, null, 2))
      return true
    } catch { /* restore the unmodified native configuration below */ }
  }
  if (original !== undefined) await replacePrivateFile(path, original)
  else await rm(path, { force: true })
  return false
}
