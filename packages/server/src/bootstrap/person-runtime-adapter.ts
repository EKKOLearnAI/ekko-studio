import { resolveAgentGatewayRuntime, resolveAgentGatewayModelConfigs } from './provider-gateway-client'
import { pluginAgent, isPluginAgentId } from '../modules/studio/services/agents/registry'
import { createPersonAgent } from './person-chat-agent'
import { createPersonDefaultWorkspace } from './person-workspace'
import { AgentRuntime, AgentToolRegistry } from '../../../ekko-agent/src'
import { personBudgetedClient } from './person-model-context'
import { configurePersonRuntime } from '../modules/studio/public/person-runtime'
import { getChatRunServer } from '../modules/studio/public/chat-run'
import { createEkkoAuthorizedProviderFetch } from '../modules/ekko/services/provider-runtime'
import { createModelClient } from '../../../ekko-agent/src'
import { getCodingAgentModels } from '../modules/coding-agents/services'
import { executePersonTask, stopPersonTask } from './person-task-runtime'
import { getAvailableModelConfigForProfile } from '../modules/hermes/controllers/models'

configurePersonRuntime({
  createDefaultWorkspace: createPersonDefaultWorkspace,
  modelConfig: getAvailableModelConfigForProfile,
  chatAgent: createPersonAgent,
  async model(input) {
    const selection = input.selection
    const config = await resolveAgentGatewayRuntime({ profile: selection.profile, provider: selection.provider, model: selection.model, apiMode: selection.apiMode })
    const { providerConfig } = resolveAgentGatewayModelConfigs({ ...config, provider: selection.provider, model: selection.model })
    const client = createModelClient(providerConfig, { fetch: createEkkoAuthorizedProviderFetch({ profile: selection.profile, provider: selection.provider, model: selection.model, accessToken: config.apiKey }) })
    const guarded = personBudgetedClient(client, input)
    if (input.purpose === 'task_title') {
      // One text request, with no Agent tool loop, history, memory or model retries.
      const response = await guarded.create({
        model: selection.model, signal: input.signal, maxTokens: 512,
        messages: [{ role: 'system', content: input.systemPrompt }, ...input.messages],
      })
      return response.content
    }
    const registry = new AgentToolRegistry()
    for (const tool of input.tools) registry.register({ definition: { name: tool.name, description: tool.description, parameters: tool.parameters }, async execute(args) {
      input.beforeRequest?.()
      if (input.signal.aborted) throw input.signal.reason || new Error('Cancelled')
      const value = await tool.execute(args)
      const content = JSON.stringify(value)
      if (content.length > 18000) throw new Error('Tool result too large; request a smaller page')
      return { ok: true, content }
    } })
    const runtime = new AgentRuntime({ modelClient: guarded, tools: registry, skillsEnabled: false, backgroundDelegationEnabled: false,
      systemPrompt: input.systemPrompt, maxSteps: input.maxSteps, maxModelRetries: 1, modelDefaults: { maxTokens: 2048 } })
    const result = await runtime.run({ messages: input.messages, signal: input.signal, memoryEnabled: false, skillReviewEnabled: false,
      ...(input.workspace ? { toolContext: { cwd: input.workspace, workspaceRoot: input.workspace } } : {}),
      ephemeralContext: true, reasoningEffort: input.reasoningEffort, onEvent: input.onEvent })
    return result.output.content
  },
  async nativeModels(runtime, identity, selection) {
    if (isPluginAgentId(runtime)) {
      const agent = pluginAgent(runtime)
      return selection ? agent.models({ ...identity, surface: 'ui' }, false, undefined, selection) : agent.models(identity)
    }
    const result = await getCodingAgentModels({ agent: runtime, selection })
    const catalog = result.agents[0]
    return { status: catalog?.status || 'unsupported', models: catalog?.models.filter(m => !m.hidden).map(m => ({ id: m.id, name: m.name, isDefault: m.isDefault, reasoningEffort: m.reasoningEffort, reasoningEfforts: m.reasoningEfforts })) || [] }
  },
  execute: executePersonTask,
  safeInsertion: input => getChatRunServer()?.taskSafeInsertion(input),
  async interruptForInsertion(sessionId, expectedRunId, expectedRunMarker) {
    const server = getChatRunServer()
    if (!server) throw new Error('Chat runtime unavailable')
    return server.interruptTaskRun(sessionId, expectedRunId, expectedRunMarker)
  },
  async deliver(input) {
    const server = getChatRunServer()
    if (!server) throw new Error('Chat runtime unavailable')
    await server.deliverPersonResult(input)
  },
  async deliverStage(input) {
    const server = getChatRunServer()
    if (!server) throw new Error('Chat runtime unavailable')
    await server.deliverPersonStage(input)
  },
  async answer(sessionId, id, response, approval) {
    return await getChatRunServer()?.respondPersonInteraction(sessionId, id, response, approval) || false
  },
  stop: stopPersonTask,
})
