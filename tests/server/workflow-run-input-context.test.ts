import { expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

it('keeps a configured start node prompt when a run input is supplied', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'studio-workflow-run-input-'))
  const script = `
    const assert = require('node:assert/strict');
    const base = process.cwd() + '/packages/server/src/modules/studio/';
    require(base + 'infrastructure/database/schemas').initAllHermesTables();
    const { WorkflowManager } = require(base + 'services/workflow/manager');
    const { configureWorkflowRuntime } = require(base + 'public/workflow-runtime');
    const manager = new WorkflowManager();
    const executed = [];
    configureWorkflowRuntime({
      isRunCoordinatorAvailable: () => true,
      abortSession: async () => {},
      stopAgentRun () {},
      deletePrimaryAgentSession: async () => false,
      getAvailableModelGroups: async () => [],
      runAndWait: async input => { executed.push(input); return { ok: true, output: 'node finished' }; },
    });
    const prompt = 'Requirement: run the preflight check, then answer inside a json fence.';
    const runInput = 'Follow PROJECT_BRIEF.md in the workspace.';
    const createWorkflow = (id, nodeInput) => manager.create({
      id, name: id, workspace: process.env.HERMES_WEB_UI_HOME,
      nodes: [{ id: 'start', type: 'agent', data: { title: 'Intake', agent: 'ekko-agent', agentMode: 'scoped', input: nodeInput } }],
      edges: [],
    });
    (async () => {
      createWorkflow('configured-start', prompt);
      await manager.runNow('configured-start', { input: runInput });
      const withRunInput = executed.at(-1).input;
      assert.equal(typeof withRunInput, 'string');
      assert.equal(withRunInput, '[Current task]\\n' + prompt + '\\n\\n[Run input]\\n' + runInput);

      createWorkflow('configured-start-without-run-input', prompt);
      await manager.runNow('configured-start-without-run-input');
      assert.equal(executed.at(-1).input, '[Current task]\\n' + prompt);

      createWorkflow('promptless-start', '');
      await manager.runNow('promptless-start', { input: runInput });
      assert.equal(executed.at(-1).input, '[Current task]\\n' + runInput);
      console.log('Workflow start node input assembly verified');
    })().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
  `
  const run = () => promisify(execFile)(process.execPath, ['-r', 'ts-node/register', '-e', script], {
    cwd: resolve('.'), timeout: 30_000,
    env: { ...process.env, NODE_ENV: 'test', HERMES_WEB_UI_TEST_DB_DIR: join(directory, 'db'),
      HERMES_WEB_UI_HOME: join(directory, 'web'), HERMES_HOME: join(directory, 'hermes'),
      TS_NODE_PROJECT: 'packages/server/tsconfig.json', TS_NODE_FILES: 'true', TS_NODE_TRANSPILE_ONLY: 'true', TS_NODE_COMPILER_OPTIONS: '{"rootDir":"."}' },
  })
  try {
    const { stdout } = await run()
    expect(stdout).toContain('Workflow start node input assembly verified')
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 45_000)