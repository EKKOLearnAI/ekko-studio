import type { HermesRuntimeAvailability } from '../../../shared/hermes-runtime'

type Reason = NonNullable<HermesRuntimeAvailability['unavailableReason']>

export const hermesIssueKeys = {
  HERMES_NOT_INSTALLED: 'profiles.runtime.hermesNotInstalled',
  HERMES_PATH_MISSING: 'profiles.runtime.hermesPathMissing',
  HERMES_ACTIVATION_FAILED: 'profiles.runtime.hermesActivationFailed',
  HERMES_INVENTORY_FAILED: 'profiles.runtime.hermesInventoryFailed',
  HERMES_BRIDGE_UNREACHABLE: 'profiles.runtime.bridgeUnreachable',
} satisfies Record<Reason | 'HERMES_BRIDGE_UNREACHABLE', string>

export function hermesUnavailableKey(bridge?: Partial<HermesRuntimeAvailability>): string | undefined {
  if (bridge?.unavailableReason) return hermesIssueKeys[bridge.unavailableReason]
  // Servers that only report installed=false have no more specific reason.
  if (bridge?.installed === false) return hermesIssueKeys.HERMES_NOT_INSTALLED
}
