<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NDropdown, NInput } from 'naive-ui'
import { personRequest } from '@/api/person'

type Project = { id: string; name: string }
const props = defineProps<{ value: string | null; projects?: Project[]; disabled?: boolean }>()
const emit = defineEmits<{ 'update:value': [value: string | null]; editing: [value: boolean] }>()
const { t } = useI18n()
const created = ref<Project[]>([])
const editing = ref(false)
const saving = ref(false)
const name = ref('')
const error = ref('')
const menuOpen = ref(false)
const trigger = ref<HTMLButtonElement | null>(null)
const editor = ref<InstanceType<typeof NInput> | null>(null)
let mounted = true
onBeforeUnmount(() => { mounted = false })
const options = computed(() => {
  const projects = new Map([...(props.projects || []), ...created.value].map(project => [project.id, project]))
  return [
    { key: '', label: t('person.projectNone') },
    ...Array.from(projects.values(), project => ({ key: project.id, label: project.name })),
    { key: '+', label: '＋ ' + t('person.projectCreate') },
  ]
})
const selectedLabel = computed(() => options.value.find(option => option.key === (props.value || ''))?.label || t('person.projectNone'))
function edit(open: boolean) {
  editing.value = open
  name.value = ''
  error.value = ''
  emit('editing', open)
  void nextTick(() => open ? editor.value?.focus() : trigger.value?.focus())
}
function select(value: string | number) {
  if (value === '+') edit(true)
  else emit('update:value', String(value) || null)
}
async function create() {
  if (!name.value.trim() || saving.value || props.disabled) return
  saving.value = true
  try {
    const project = await personRequest<Project>('/projects', { name: name.value.trim() })
    if (!mounted) return
    created.value.push(project)
    emit('update:value', project.id)
    edit(false)
  } catch (cause) {
    if (mounted) error.value = cause instanceof Error ? cause.message : String(cause)
  } finally { saving.value = false }
}
</script>

<template>
  <div class="person-project-picker">
    <NDropdown v-model:show="menuOpen" trigger="click" placement="bottom-start" :options="options" :disabled="disabled || editing" @select="select">
      <button ref="trigger" type="button" class="draft-field draft-action draft-project-field" :disabled="disabled || editing"
        :aria-label="t('person.project') + ' · ' + selectedLabel" aria-haspopup="menu" :aria-expanded="menuOpen" :title="t('person.projectHint')">
        <span class="draft-caption">{{ t('person.project') }}</span>
        <span class="draft-value"><span class="draft-text">{{ selectedLabel }}</span><span class="project-chevron" aria-hidden="true"></span></span>
      </button>
    </NDropdown>
    <div v-if="editing" class="person-project-editor">
      <div class="person-project-create">
        <NInput ref="editor" v-model:value="name" :maxlength="100" :disabled="disabled || saving" :placeholder="t('person.projectName')" :input-props="{ 'aria-label': t('person.projectName') }" @keydown.enter.prevent="!$event.isComposing && create()" />
        <NButton size="small" type="primary" :loading="saving" :disabled="disabled || !name.trim()" @click="create">{{ t('person.projectCreate') }}</NButton>
        <NButton size="small" :disabled="saving" @click="edit(false)">{{ t('common.cancel') }}</NButton>
      </div>
      <span v-if="error" class="project-note" role="alert">{{ error }}</span>
      <span v-else class="project-note">{{ t('person.projectHint') }}</span>
    </div>
  </div>
</template>

<style scoped>
.person-project-picker { display: contents; }
.draft-project-field { grid-column: 2; grid-row: 1; position: relative; min-width: 0; }
.person-project-editor { grid-row: 2; grid-column: 1 / -1; min-width: 0; padding: 10px 8px 4px; }
.person-project-create { display: flex; align-items: center; gap: 6px; }
.person-project-create :deep(.n-input) { flex: 1; min-width: 0; }
.project-note { display: block; margin: 6px 0 0; font-size: 12px; line-height: 1.45; }
.project-note { color: var(--text-secondary); }
.project-chevron { flex: none; width: 6px; height: 6px; margin: -3px 2px 0; border-right: 1.5px solid currentColor; border-bottom: 1.5px solid currentColor; transform: rotate(45deg); }
</style>
