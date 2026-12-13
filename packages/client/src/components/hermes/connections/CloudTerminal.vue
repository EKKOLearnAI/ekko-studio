<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { NAlert, NButton, NDrawer, NDrawerContent, NEmpty, NPopconfirm, NSelect } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { subscribe } from '@/api/studio/cloud-service-client'
import type { WorkspaceInfo } from '@/api/studio/cloud-chat'

type Shell = { id: string; shell: string; pid: number; cwd: string; exitCode: number | null }
type Output = { terminalId: string; lease: string; chunks: { data: string; seq: number }[]
  cursor: number; latest: number; exitCode: number | null; truncated: boolean }

const { info, sessionId } = defineProps<{ info: WorkspaceInfo; sessionId: string }>()
const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()
const container = ref<HTMLElement>()
const shells = shallowRef<Shell[]>([])
const active = shallowRef<Shell>()
const failed = ref(false)
const busy = ref(true)
const exited = ref(false)
let terminal: Terminal | undefined
let fit: FitAddon
let observer: ResizeObserver | undefined
let timer: ReturnType<typeof setTimeout>
let disposed = false
let lease = ''
let sequence = 0
let cursor = 0
let pending = ''
let sending = false
let reading = false
let channel: ReturnType<typeof subscribe> | undefined

function reset() {
  clearTimeout(timer)
  lease = pending = ''
  sequence = cursor = 0
  sending = reading = exited.value = false
  active.value = undefined
  terminal?.reset()
}

function fail() {
  if (disposed) return
  failed.value = true
  busy.value = false
  reset()
  channel?.close()
}

async function call<T = unknown>(op: string, payload: Record<string, unknown> = {}): Promise<T> {
  if (disposed || !channel || failed.value) throw new Error('closed')
  const result = await channel.call<{ ok: boolean; data: T }>('terminal.' + op, payload)
  if (disposed || !result?.ok) throw new Error('terminal_failed')
  return result.data
}

const dimensions = () => ({ cols: Math.min(500, terminal?.cols || 80), rows: Math.min(300, terminal?.rows || 24) })
const context = () => ({ terminalId: active.value?.id, lease })

async function acknowledge() {
  if (reading || !lease || exited.value) return
  const owner = lease
  reading = true
  clearTimeout(timer)
  try {
    let sent: number
    do {
      sent = cursor
      await call('read', { ...context(), cursor, stream: true })
    } while (lease === owner && cursor !== sent && !exited.value)
    if (lease === owner && !exited.value) timer = setTimeout(acknowledge, 5000)
  } catch { if (lease === owner) fail() }
  finally { if (lease === owner) reading = false }
}

function output(data: Output) {
  if (!lease || data.lease !== lease || data.terminalId !== active.value?.id || !terminal) return
  const term = terminal
  if (data.truncated) term.reset()
  term.write(data.chunks.map(chunk => chunk.data).join(''), () => {
    if (data.lease !== lease) return
    cursor = data.cursor
    if (data.exitCode !== null && cursor >= data.latest) exited.value = true
    else void acknowledge()
  })
}

// Never replay unacknowledged keystrokes on a different PTY or connection.
async function flush() {
  if (sending || !lease || busy.value || exited.value) return
  const owner = lease
  sending = true
  try {
    while (pending && lease === owner) {
      let end = Math.min(4096, pending.length)
      if (end < pending.length && /[\uD800-\uDBFF]/.test(pending[end - 1]!)) end--
      const data = pending.slice(0, end)
      pending = pending.slice(end)
      await call('input', { ...context(), seq: ++sequence, data })
    }
  } catch { if (owner === lease) fail() }
  finally { if (owner === lease) sending = false }
}

async function select(id?: string, close = false) {
  if (busy.value || failed.value) return
  busy.value = true
  const previous = context()
  reset()
  try {
    if (previous.lease) await call(close ? 'close' : 'detach', previous)
    if (close) {
      shells.value = shells.value.filter(item => item.id !== previous.terminalId)
      return
    }
    if (!id) {
      const { terminal: created } = await call<{ terminal: Shell }>('create', { requestId: crypto.randomUUID(), ...dimensions() })
      shells.value = [...shells.value, created]
      id = created.id
    }
    const attached = await call<Shell & { lease: string }>('attach', { terminalId: id })
    if (!attached?.lease || attached.id !== id) return fail()
    active.value = attached
    lease = attached.lease
    await nextTick()
    fit.fit()
    await call('resize', { ...context(), ...dimensions() })
    terminal?.focus()
    void acknowledge()
  } catch { fail() }
  finally { busy.value = false }
}

onMounted(async () => {
  if (!info.terminal) return
  channel = subscribe('terminal', (event, data) => {
    if (event === 'terminal.output') output(data as Output)
    if (event === 'disconnect' || event === 'connect_error') fail()
  }, sessionId)
  try {
    const caps = await call<{ available: boolean; version: number; outputPush: boolean }>('capabilities')
    if (!caps?.available || caps.version !== 1 || !caps.outputPush) return fail()
    shells.value = (await call<{ terminals: Shell[] }>('list')).terminals
    await nextTick()
    if (!container.value || disposed) return
    const term = terminal = new Terminal({ cursorBlink: true, fontSize: 14, scrollback: 5000 })
    fit = new FitAddon()
    term.loadAddon(fit)
    term.open(container.value)
    term.onData(data => {
      if (busy.value || !lease || exited.value) return
      pending += data
      void flush()
    })
    term.onResize(() => {
      if (!lease || busy.value || exited.value) return
      const owner = lease
      void call('resize', { ...context(), ...dimensions() }).catch(() => { if (lease === owner) fail() })
    })
    observer = new ResizeObserver(() => { if (lease) fit.fit() })
    observer.observe(container.value)
    busy.value = false
  } catch { fail() }
})
onBeforeUnmount(() => {
  disposed = true
  lease = pending = ''
  clearTimeout(timer)
  observer?.disconnect()
  terminal?.dispose()
  channel?.close()
})
</script>

<template>
  <NDrawer show placement="bottom" height="min(78vh, 720px)" @update:show="emit('close')">
    <NDrawerContent :title="t('sidebar.terminal') + ' · ' + info.name + ' · ' + info.machineId.slice(-6) + ' · ' + info.username + ' · ' + info.profile" closable>
      <NAlert v-if="!info.terminal || failed" type="warning">{{ t(info.terminal ? 'terminal.connectionFailed' : 'remoteDevices.terminalPermission') }}</NAlert>
      <section v-else class="shell">
        <div class="toolbar">
          <NSelect :aria-label="t('terminal.sessions')" :value="active?.id" :disabled="busy" :loading="busy"
            :options="shells.map(s => ({ label: s.shell + ' · ' + s.pid + ' · ' + s.cwd, value: s.id }))"
            @update:value="select" />
          <NButton :disabled="busy" @click="select()">{{ t('terminal.newTab') }}</NButton>
          <NPopconfirm v-if="active" @positive-click="select(undefined, true)">
            <template #trigger><NButton :disabled="busy">{{ t('common.close') }}</NButton></template>
            {{ t('terminal.closeSession') }}
          </NPopconfirm>
        </div>
        <NEmpty v-if="!busy && !active" :description="t('terminal.noSessions')" />
        <div v-show="active" ref="container" class="screen" />
        <small v-if="exited">{{ t('terminal.sessionExited') }}</small>
      </section>
    </NDrawerContent>
  </NDrawer>
</template>

<style scoped lang="scss">
.shell { display: flex; flex-direction: column; gap: 12px; height: 100%; min-height: 280px; }
.toolbar { display: flex; align-items: center; gap: 12px; }
.screen { flex: 1; min-height: 0; overflow: hidden; }
</style>
