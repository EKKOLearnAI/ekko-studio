import { expect, it, vi } from 'vitest'
import { createProfile } from '../../packages/server/src/modules/hermes/services/runtime/cli'
import { execHermesWithBin } from '../../packages/server/src/modules/hermes/services/runtime/process'

vi.mock('../../packages/server/src/modules/hermes/services/runtime/process', () => ({
  execHermesWithBin: vi.fn(),
}))

it('allows three minutes for Hermes to install default plugins during profile creation', async () => {
  vi.mocked(execHermesWithBin).mockResolvedValueOnce({ stdout: 'created', stderr: '' })

  await createProfile('work')

  expect(execHermesWithBin).toHaveBeenCalledWith(
    expect.any(String),
    ['profile', 'create', 'work'],
    expect.objectContaining({ timeout: 180_000 }),
  )
})
