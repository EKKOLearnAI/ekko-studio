import { expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

it('passes the node task as routing text while keeping selected skill content in the node message', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'studio-workflow-routing-'))
  const script = `
    const assert = require('node:assert/strict');
    const { mkdirSync, writeFileSync } = require('node:fs');
    const { join } = require('node:path');
    const base = process.cwd() + '/packages/server/src/modules/studio/';
    require(base + 'infrastructure/database/schemas').initAllHermesTables();
    require(process.cwd() + '/packages/server/src/bootstrap/agent-profile-adapter');
    const skillDirectory = join(require(base + 'public/profile-config').getProfileDir('default'), 'skills', 'ops-runbook');
    mkdirSync(skillDirectory, { recursive: true });
    writeFileSync(join(skillDirectory, 'SKILL.md'), [
      '---', 'name: ops-runbook', 'description: Ops runbook.', '---',
      'Do not generate PDF reports from this runbook.',
    ].join('\\n'));
    const executed = [];
    require(base + 'public/workflow-runtime').configureWorkflowRuntime({
      isRunCoordinatorAvailable: () => true,
      abortSession: async () => {},
      stopAgentRun() {}, deletePrimaryAgentSession: async () => false, getAvailableModelGroups: async () => [],
      runAndWait: async input => { executed.push(input); return { ok: true, output: 'Node output' }; },
    });
    const { WorkflowManager } = require(base + 'services/workflow/manager');
    const manager = new WorkflowManager();
    (async () => {
      const node = { id: 'n1', type: 'agent', data: { title: 'Node', agent: 'ekko-agent', agentMode: 'scoped', provider: '', model: '', apiMode: '', reasoningEffort: 'default', input: 'Update the kanban card status', skills: ['ops-runbook'], images: [], approvalRequired: false, orchestration: { join: 'all' } } };
      manager.create({ id: 'routing-fixture', name: 'Routing fixture', workspace: process.env.HERMES_WEB_UI_HOME, nodes: [node], edges: [] });
      const result = await manager.runNow('routing-fixture', {});
      assert.equal(result.run.status, 'completed', result.run.error);
      assert.equal(executed.length, 1);
      assert.equal(executed[0].skill_routing_text, 'Update the kanban card status');
      assert.match(executed[0].input, /\\[Skill: ops-runbook\\]/);
      assert.match(executed[0].input, /Do not generate PDF reports from this runbook\\./);
      assert.match(executed[0].input, /\\[Current task\\]\\nUpdate the kanban card status/);
      const override = await manager.runNow('routing-fixture', { input: 'Review the kanban backlog' });
      assert.equal(override.run.status, 'completed', override.run.error);
      assert.equal(executed.length, 2);
      assert.equal(executed[1].skill_routing_text, 'Review the kanban backlog');
      assert.match(executed[1].input, /\\[Current task\\]\\nReview the kanban backlog/);
      console.log('Workflow node routing text verified');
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
    expect(stdout).toContain('Workflow node routing text verified')
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 40_000)
