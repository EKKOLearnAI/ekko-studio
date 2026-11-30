<script setup lang="ts">
import { NSwitch } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import type { AgentUpdatePolicyState } from '@/api/coding-agents'

defineProps<{
  state: AgentUpdatePolicyState
  disabled?: boolean
  inline?: boolean
}>()

defineEmits<{ change: [enabled: boolean] }>()

const { t } = useI18n()
</script>

<template>
  <div class="agent-update-policy" :class="{ 'agent-update-policy--inline': inline }">
    <div class="agent-update-policy-row">
      <span class="agent-update-policy-label">{{ t('agentAutoUpdate.label') }}</span>
      <NSwitch
        class="agent-update-switch"
        size="small"
        :aria-label="t('agentAutoUpdate.label')"
        :aria-disabled="disabled || !state.autoUpdateSupported"
        :theme-overrides="{ railHeightSmall: '16px', railWidthSmall: '28px', buttonHeightSmall: '12px', buttonWidthSmall: '12px' }"
        :disabled="disabled || !state.autoUpdateSupported"
        :value="state.autoUpdate"
        @update:value="$emit('change', $event)"
      />
    </div>
    <small v-if="state.autoUpdateSupported && state.error" class="agent-update-error">
      {{ t('codingAgents.checkUpdateFailed') }}
    </small>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.agent-update-policy {
  min-width: 0;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: calc(4px * var(--spacing-scale, 1));
}

.agent-update-policy:not(.agent-update-policy--inline) {
  width: 100%;
  padding-top: calc(10px * var(--spacing-scale, 1));
  border-top: var(--border-width, 1px) solid $border-light;
}

.agent-update-policy-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: calc(8px * var(--spacing-scale, 1));
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  color: $text-secondary;
  white-space: nowrap;
}

.agent-update-policy--inline {
  width: auto;
  align-items: flex-end;

  .agent-update-policy-row {
    justify-content: flex-end;
  }
}

.agent-update-policy-label {
  line-height: 1.2;
}

.agent-update-error {
  display: block;
  overflow-wrap: anywhere;
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  line-height: 1.3;
  color: $error;
}
</style>
