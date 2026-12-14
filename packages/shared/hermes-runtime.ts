// Installation, runtime selection and Bridge connectivity are independent.
export interface HermesRuntimeAvailability {
  installed: boolean
  unavailableReason?: 'HERMES_NOT_INSTALLED' | 'HERMES_PATH_MISSING' | 'HERMES_ACTIVATION_FAILED' | 'HERMES_INVENTORY_FAILED'
}
