<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { NPopover } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import { useAccountStore } from '@/stores/account'
import ProfileAvatar from '@/components/hermes/profiles/ProfileAvatar.vue'
import SidebarAccountControls from './SidebarAccountControls.vue'
import RemoteControlModal from './RemoteControlModal.vue'
import WebsiteAccountRow from './WebsiteAccountRow.vue'
import { useNavigationStore } from '@/stores/navigation'
import { useMobileNavigation } from '@/composables/usePageSidebar'
import { useNavigationRail } from '@/composables/useNavigationRail'

const props = defineProps<{ collapsed?: boolean; rail?: boolean }>()
const hasNavigationRail = useNavigationRail()

const route = useRoute()
const { t } = useI18n()
const accountStore = useAccountStore()
const showMenu = ref(false)
const showRemoteControl = ref(false)
const navigation = useNavigationStore()
const mobileNavigation = useMobileNavigation()
const footer = ref<HTMLElement | null>(null)
const sidebarWidth = ref<number>()
let sidebarObserver: ResizeObserver | undefined
const trigger = ref<HTMLButtonElement | null>(null)
const panel = ref<HTMLElement | null>(null)
const menuId = useId()
const displayName = computed(() => accountStore.username || t('settings.tabs.account'))

function syncSidebarWidth() {
  const sidebar = footer.value?.parentElement
  if (!sidebar || !footer.value) return
  sidebarWidth.value = props.collapsed
    ? sidebarWidth.value || parseFloat(getComputedStyle(footer.value).getPropertyValue('--account-menu-width'))
    : sidebar.getBoundingClientRect().width
}

onMounted(() => {
  void accountStore.loadAccount()
})
watch(footer, (element) => {
  sidebarObserver?.disconnect()
  if (!element?.parentElement) return
  syncSidebarWidth()
  sidebarObserver = new ResizeObserver(syncSidebarWidth)
  sidebarObserver.observe(element.parentElement)
}, { flush: 'post' })
onBeforeUnmount(() => { sidebarObserver?.disconnect() })
watch(() => route.fullPath, () => { showMenu.value = false })
watch(hasNavigationRail, () => { showMenu.value = false })

function closeMenu() {
  showMenu.value = false
}

function openNavigationSettings() {
  closeMenu()
  if (mobileNavigation) mobileNavigation.open.value = false
  navigation.settingsOpen = true
}

function handleEscape() {
  closeMenu()
  trigger.value?.focus()
}

async function focusMenu() {
  showMenu.value = true
  await nextTick()
  panel.value?.focus()
}

</script>

<template>
  <div v-if="rail || !hasNavigationRail" ref="footer" class="page-sidebar-bottom" :class="{ 'is-collapsed': collapsed }">
    <NPopover
      v-model:show="showMenu"
      class="sidebar-account-popover"
      trigger="click"
      :placement="rail ? 'right-start' : 'top'"
      display-directive="show"
      :show-arrow="false"
      :width="sidebarWidth"
      :style="{ maxWidth: 'calc(100vw - 24px)', padding: '0' }"
    >
      <template #trigger>
        <button
          ref="trigger"
          class="page-sidebar-account-btn"
          :class="{ active: showMenu }"
          type="button"
          :title="displayName"
          :aria-label="displayName"
          aria-haspopup="dialog"
          :aria-expanded="showMenu"
          :aria-controls="menuId"
          @keydown.esc.stop.prevent="handleEscape"
          @keydown.up.prevent="focusMenu"
          @keydown.down.prevent="focusMenu"
        >
          <ProfileAvatar :name="accountStore.username || 'default'" :avatar="accountStore.profileAvatar" :size="30" />
          <span class="account-name">{{ displayName }}</span>
          <svg class="account-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="6 14 12 8 18 14" />
          </svg>
        </button>
      </template>
      <section
        :id="menuId"
        ref="panel"
        class="sidebar-account-menu"
        role="dialog"
        :aria-label="t('settings.tabs.account')"
        tabindex="-1"
        @keydown.esc.stop.prevent="handleEscape"
      >
        <div class="account-menu-heading">
          <div class="local-account-row">
            <ProfileAvatar :name="accountStore.username || 'default'" :avatar="accountStore.profileAvatar" :size="34" />
            <div class="account-menu-identity">
              <span class="account-name" :title="displayName">{{ displayName }}</span>
              <span class="account-label">{{ t('settings.tabs.account') }}</span>
            </div>
          </div>
          <WebsiteAccountRow v-if="showMenu" @remote="closeMenu(); showRemoteControl = true" />
        </div>
        <SidebarAccountControls @open-modal="closeMenu" @open-navigation-settings="openNavigationSettings" />
      </section>
    </NPopover>
    <RemoteControlModal v-model:show="showRemoteControl" />
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.page-sidebar-bottom {
  --account-menu-width: #{$sidebar-width};
  flex-shrink: 0;
  padding: calc(10px * var(--spacing-scale, 1)) calc(12px * var(--spacing-scale, 1));
}

.page-sidebar-account-btn {
  width: 100%;
  min-width: 0;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: $text-secondary;
  display: flex;
  align-items: center;
  gap: calc(10px * var(--spacing-scale, 1));
  padding: calc(8px * var(--spacing-scale, 1)) calc(10px * var(--spacing-scale, 1));
  cursor: pointer;
  text-align: start;
  font: inherit;
  font-size: calc(var(--font-size-base, 14px) * 13 / 14);
  transition: background-color $transition-fast, color $transition-fast;

  &:hover,
  &.active {
    background: rgba(var(--accent-primary-rgb), 0.06);
    color: $text-primary;
  }

  &:focus-visible {
    outline: 2px solid $accent-primary;
    outline-offset: -2px;
  }
}

.account-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: calc(var(--font-size-base, 14px) * 13 / 14);
  font-weight: 500;
  color: $text-primary;
}

.page-sidebar-account-btn .account-name { flex: 1; }
.account-chevron { flex-shrink: 0; color: $text-muted; }
.page-sidebar-account-btn.active .account-chevron { transform: rotate(180deg); }

.is-collapsed {
  padding-inline: 0;

  .page-sidebar-account-btn { justify-content: center; padding-inline: calc(4px * var(--spacing-scale, 1)); }
  .account-name,
  .account-chevron { display: none; }
}

.sidebar-account-menu {
  max-height: calc(100dvh - 88px);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: calc(8px * var(--spacing-scale, 1));
  outline: none;
}

.account-menu-heading {
  display: grid;
  gap: calc(6px * var(--spacing-scale, 1));
  padding-block: calc(8px * var(--spacing-scale, 1));
  margin-bottom: 12px;
  border-bottom: var(--border-width, 1px) solid $border-color;
}

.local-account-row {
  display: flex;
  align-items: center;
  gap: calc(10px * var(--spacing-scale, 1));
  padding-inline: calc(12px * var(--spacing-scale, 1));
  min-width: 0;
}

.account-menu-identity { display: flex; flex-direction: column; min-width: 0; gap: calc(2px * var(--spacing-scale, 1)); }
.account-label { font-size: calc(var(--font-size-base, 14px) * 11 / 14); color: $text-muted; }
</style>
