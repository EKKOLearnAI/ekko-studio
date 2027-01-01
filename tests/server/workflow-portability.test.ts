import { expect, it } from 'vitest'
import {
  exportWorkflowDefinition,
  inspectWorkflowImportDocument,
} from '../../packages/server/src/modules/studio/services/workflow/portability'

const validateGraph = () => undefined

const boundNodeData = {
  title: 'Scoped node',
  agent: 'hermes',
  agentMode: 'scoped',
  priorAgentMode: 'global',
  agentPreset: 'careful',
  provider: 'openai',
  model: 'gpt-4o',
  apiMode: 'chat_completions',
  reasoningEffort: 'high',
  input: 'summarize',
  skills: ['summarize'],
  images: ['data:image/png;base64,AA=='],
  approvalRequired: false,
  orchestration: { join: 'all' as const },
}

const workflow = {
  name: 'Bound workflow',
  nodes: [{ id: 'node-1', type: 'agent', position: { x: 0, y: 0 }, data: boundNodeData }],
  edges: [],
  viewport: null,
} as any

const expectedBinding = {
  agent: 'hermes',
  agentMode: 'scoped',
  priorAgentMode: 'global',
  agentPreset: 'careful',
  provider: 'openai',
  model: 'gpt-4o',
  apiMode: 'chat_completions',
  reasoningEffort: 'high',
  skills: ['summarize'],
  images: ['data:image/png;base64,AA=='],
}

it('exportWorkflowDefinition keeps the node model binding and image fields', () => {
  const data = exportWorkflowDefinition(workflow).definition.nodes[0].data
  expect(data).toMatchObject(expectedBinding)
})

it('import keeps runtime binding keys that the import allowlist accepts', () => {
  const { priorAgentMode: _prior, images: _images, ...importableData } = boundNodeData
  const envelope = {
    format: 'hermes-studio.workflow',
    version: 1,
    definition: { name: 'Bound workflow', nodes: [{ id: 'node-1', type: 'agent', position: { x: 0, y: 0 }, data: importableData }], edges: [], viewport: null },
  }
  const data = inspectWorkflowImportDocument(JSON.stringify(envelope), validateGraph).nodes[0].data
  expect(data).toMatchObject({
    provider: 'openai',
    model: 'gpt-4o',
    apiMode: 'chat_completions',
    reasoningEffort: 'high',
  })
})

it('export followed by import round-trips the node model binding', () => {
  const envelope = exportWorkflowDefinition(workflow)
  const imported = inspectWorkflowImportDocument(JSON.stringify(envelope), validateGraph)
  expect(imported.nodes[0].data).toMatchObject(expectedBinding)
})
