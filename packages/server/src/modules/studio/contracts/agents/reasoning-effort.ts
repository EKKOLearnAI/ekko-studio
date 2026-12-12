const sessionEfforts = new Set(['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const additionalAgentEfforts = new Set(['ultra', 'disabled', 'enabled', 'off', 'on'])

export function isSessionReasoningEffort(effort: string, agent: string | undefined, globalMode: boolean): boolean {
  // These Codex CLI modes are not fixed reasoning.effort values in the Responses API.
  return sessionEfforts.has(effort) || (globalMode && agent === 'codex' && (effort === 'ultra' || effort === 'persistent'))
}

export function isAgentReasoningEffort(effort: string, agent: string, mode: string): boolean {
  return additionalAgentEfforts.has(effort) || isSessionReasoningEffort(effort, agent, mode === 'global')
}
