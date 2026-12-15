import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, it } from 'vitest'
import { setupEkkoAgent, type AgentRuntime, type EkkoAgentSetup, type ModelClient } from '../../packages/ekko-agent/src'

const skillName = 'shared-example'
const skillContent = [
  '---', `name: ${skillName}`, 'description: Example shared skill.', '---', 'Read this shared instruction.',
].join('\n')
let setup: EkkoAgentSetup
let sharedRoot: string

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), 'ekko-profile-skills-'))
  sharedRoot = join(root, 'shared')
  await mkdir(join(sharedRoot, skillName), { recursive: true })
  await writeFile(join(sharedRoot, skillName, 'SKILL.md'), skillContent)
  setup = setupEkkoAgent({ baseDirectory: root, hermesRootDirectory: join(root, 'hermes') })
  return async () => {
    setup.close()
    await rm(root, { recursive: true, force: true })
  }
})

function fixtureModel(create: ModelClient['create']): ModelClient {
  return {
    provider: 'fixture',
    requestStyle: 'custom-runtime',
    capabilities: { streaming: false, tools: true, vision: false, jsonMode: false, systemPrompt: true },
    create,
    async *stream() { throw new Error('Unexpected streaming request') },
  }
}

async function checkSkill(runtime: AgentRuntime, sessionId: string, beforeList?: () => Promise<void>) {
  const modelClient = fixtureModel(async ({ messages }) => {
    if (messages.some(message => message.role === 'tool' && message.name === 'skill_list')) {
      return { content: 'Done' }
    }
    await beforeList?.()
    return { content: '', toolCalls: [{ id: 'list', name: 'skill_list', arguments: { query: skillName } }] }
  })
  const result = await runtime.run({
    messages: [`Describe ${skillName}`], contextKey: sessionId, modelClient,
    memoryEnabled: false, skillReviewEnabled: false, maxSteps: 2,
  })
  const list = result.messages.find(message => message.role === 'tool' && message.name === 'skill_list')
  if (!list) throw new Error('Expected a skill_list result')
  const listedSkills: { name: string; enabled: boolean }[] = JSON.parse(list.content).skills
  return {
    skills: listedSkills.map(({ name, enabled }) => ({ name, enabled })),
    inPrompt: result.messages.some(message => message.role === 'system' && message.content.includes(skillName)),
    loaded: result.messages.some(message => message.role === 'tool' && message.name === 'skill_view' && message.content.endsWith(skillContent)),
  }
}

const absent = { skills: [], inPrompt: false, loaded: false }
const available = { skills: [{ name: skillName, enabled: true }], inPrompt: true, loaded: true }

it('uses saved skill directories and enabled flags on the next turn of the same chat', async () => {
  const runtime = setup.createRuntime()
  const other = setup.createRuntime({ profile: 'other' })
  expect(await checkSkill(runtime, 'same-chat')).toEqual(absent)

  setup.config.setSkillExternalDirectories([sharedRoot])
  expect(await checkSkill(runtime, 'same-chat')).toEqual(available)
  expect(await checkSkill(other, 'other-chat')).toEqual(absent)

  setup.config.setSkillEnabled(skillName, false)
  expect(await checkSkill(runtime, 'same-chat')).toEqual({ ...absent, skills: [{ name: skillName, enabled: false }] })
  setup.config.setSkillExternalDirectories([])
  expect(await checkSkill(runtime, 'same-chat')).toEqual(absent)
})

it('preserves explicit runtime skill directories when the Profile changes', async () => {
  const fixed = setup.createRuntime({ externalSkillDirectories: [{ directory: sharedRoot, sourcePath: sharedRoot }] })
  const isolated = setup.createRuntime({ skillDirectory: setup.ensureProfile('other').skillDirectory })
  setup.config.setSkillExternalDirectories([sharedRoot])
  expect(await checkSkill(isolated, 'isolated')).toEqual(absent)

  setup.config.setSkillExternalDirectories([])
  expect(await checkSkill(fixed, 'fixed')).toEqual(available)
})

it('reloads the skill from its new directory when the same chat replays a previous view', async () => {
  setup.config.setSkillExternalDirectories([sharedRoot])
  const modelClient = fixtureModel(async () => ({ content: 'Done' }))
  const runtime = setup.createRuntime({ modelClient, memory: false, skillReviewEveryToolCalls: 0 })
  const question = { role: 'user' as const, content: `Describe ${skillName}` }
  const first = await runtime.run({ messages: [question], contextKey: 'same-chat' })
  const movedRoot = `${sharedRoot} moved`
  await rename(sharedRoot, movedRoot)
  setup.config.setSkillExternalDirectories([movedRoot])
  const history = first.messages.filter(message => message.role !== 'system')
  const next = await runtime.run({ messages: [...history, question], contextKey: 'same-chat' })
  const views = next.messages.filter(message => message.role === 'tool' && message.name === 'skill_view')
  expect(views).toHaveLength(1)
  expect(views[0].content).toContain(`baseDirectory=${await realpath(join(movedRoot, skillName))}\n`)
})

it('keeps in-flight tool calls on their original directories while a new turn sees the change', async () => {
  const runtime = setup.createRuntime()
  const paused = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const first = checkSkill(runtime, 'first-chat', async () => {
    paused.resolve()
    await resume.promise
  })
  try {
    await Promise.race([paused.promise, first])
    setup.config.setSkillExternalDirectories([sharedRoot])
    expect(await checkSkill(runtime, 'second-chat')).toEqual(available)
  } finally {
    resume.resolve()
    expect(await first).toEqual(absent)
  }
})
