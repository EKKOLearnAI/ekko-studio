<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { personAvatarAnimation, personAvatarStyle, type ChatAgentAvatar } from '@/utils/chat-agent-avatar'

defineProps<{ agent: ChatAgentAvatar }>()
const { t } = useI18n()
</script>

<template>
  <div class="empty-state">
    <img :src="agent.src" :alt="agent.label" class="empty-logo"
      :class="{ 'empty-logo--person': !!personAvatarAnimation(agent, 'idle') }" :style="personAvatarStyle(agent)" />
    <p>{{ agent.label === 'Hermes' ? t('chat.emptyState') : t('chat.emptyStateAgent', { agent: agent.label }) }}</p>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;
@use '@/styles/person-avatar' as *;

.empty-state {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  color: $text-muted;
  gap: calc(12px * var(--spacing-scale, 1));

  .empty-logo {
    width: 48px;
    height: 48px;
    object-fit: contain;
    opacity: 0.25;
    &--person { @include person-avatar(48px); opacity: 1; }
  }

  p {
    font-size: calc(var(--font-size-base, 14px) * 14 / 14);
  }
}
</style>
