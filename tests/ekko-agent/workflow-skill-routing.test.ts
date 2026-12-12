import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, it } from 'vitest'
import { setupEkkoAgent, type AgentRuntime, type EkkoAgentSetup, type ModelClient } from '../../packages/ekko-agent/src'

const workflowNodeMessage = [
  '[Workflow upstream results]',
  '',
  '[Upstream: Report node]',
  'The previous step exported a PDF summary.',
  '',
  '[Workflow selected skills]',
  '',
  '[Skill: ops-runbook]',
  'Export the incident timeline before closing an outage.',
  'Do not generate PDF reports from this runbook.',
  '',
  '[Current task]',
  'Update the kanban card status.',
].join('\n')

const currentTask = 'Update the kanban card status.'

let setup: EkkoAgentSetup
let runtime: AgentRuntime

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), 'ekko-workflow-routing-'))
  setup = setupEkkoAgent({ baseDirectory: root, hermesRootDirectory: join(root, 'hermes') })
  const skillDirectory = setup.ensureProfile('default').skillDirectory
  for (const name of ['pdf', 'kanban']) {
    await mkdir(join(skillDirectory, name), { recursive: true })
    await writeFile(join(skillDirectory, name, 'SKILL.md'), [
      '---', `name: ${name}`, `description: ${name} operations.`, `keywords: [${name}]`, '---', `${name} instructions.`,
    ].join('\n'))
  }
  runtime = setup.createRuntime({ memory: false, skillReviewEveryToolCalls: 0 })
  return async () => {
    setup.close()
    await rm(root, { recursive: true, force: true })
  }
})

function captureModel() {
  const requests: Parameters<ModelClient['create']>[0][] = []
  const modelClient: ModelClient = {
    provider: 'fixture',
    requestStyle: 'custom-runtime',
    capabilities: { streaming: false, tools: true, vision: false, jsonMode: false, systemPrompt: true },
    async create(request) {
      requests.push(request)
      return { content: 'Done' }
    },
    async *stream() { throw new Error('Unexpected streaming request') },
  }
  return { modelClient, requests }
}

function autoLoadedSkills(request: Parameters<ModelClient['create']>[0] | undefined): string[] {
  return (request?.messages || [])
    .filter(message => message.role === 'tool' && message.name === 'skill_view')
    .flatMap(message => message.content.match(/^\[skill_view\] name=(\S+)/)?.slice(1) || [])
}

it('routes a workflow node on its current task instead of the injected sections', async () => {
  const { modelClient, requests } = captureModel()
  await runtime.run({
    messages: [workflowNodeMessage],
    skillRoutingText: currentTask,
    modelClient,
    memoryEnabled: false,
    skillReviewEnabled: false,
  })

  const firstRequest = requests[0]
  const userMessage = firstRequest.messages.find(message => message.role === 'user')
  expect(userMessage?.content).toContain('The previous step exported a PDF summary.')
  expect(userMessage?.content).toContain('Do not generate PDF reports from this runbook.')
  expect(userMessage?.content).toContain(currentTask)
  expect(autoLoadedSkills(firstRequest)).toEqual(['kanban'])
})

it('keeps explicit routing text ahead of conflicting memory evidence', async () => {
  const { modelClient, requests } = captureModel()
  await runtime.run({
    messages: [workflowNodeMessage],
    skillRoutingText: currentTask,
    memoryInput: {
      messages: [{ role: 'user', content: 'Generate a PDF report.' }],
      evidence: [],
    },
    modelClient,
    memoryEnabled: false,
    skillReviewEnabled: false,
  })

  expect(autoLoadedSkills(requests[0])).toEqual(['kanban'])
})

it('routes on memory evidence only when the host supplies no routing text', async () => {
  const { modelClient, requests } = captureModel()
  await runtime.run({
    messages: [{ role: 'user', content: 'Summarize the release notes.' }],
    memoryInput: { messages: [{ role: 'user', content: currentTask }] },
    modelClient,
    memoryEnabled: false,
    skillReviewEnabled: false,
  })

  expect(autoLoadedSkills(requests[0])).toEqual(['kanban'])
})

it('keeps routing the latest user message when the host supplies no routing text', async () => {
  const { modelClient, requests } = captureModel()
  await runtime.run({
    messages: [workflowNodeMessage],
    modelClient,
    memoryEnabled: false,
    skillReviewEnabled: false,
  })

  expect(autoLoadedSkills(requests[0]).sort()).toEqual(['kanban', 'pdf'])
})
