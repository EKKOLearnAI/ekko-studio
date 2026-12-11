<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NInput, NSelect } from 'naive-ui'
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
let mounted = true
onBeforeUnmount(() => { mounted = false })
const options = computed(() => {
  const projects = new Map([...(props.projects || []), ...created.value].map(project => [project.id, project]))
  return [
    { value: '', label: t('person.projectNone') },
    ...Array.from(projects.values(), project => ({ value: project.id, label: project.name })),
    { value: '+', label: '＋ ' + t('person.projectCreate') },
  ]
})
function edit(open: boolean) {
  editing.value = open
  name.value = ''
  error.value = ''
  emit('editing', open)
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
    <span>{{ t('person.project') }}</span>
    <NSelect v-if="!editing" :value="value || ''" :options="options" :disabled="disabled" :aria-label="t('person.project')" @update:value="select" />
    <div v-else class="person-project-create">
      <NInput v-model:value="name" :maxlength="100" :disabled="disabled || saving" :placeholder="t('person.projectName')" :input-props="{ 'aria-label': t('person.projectName') }" @keydown.enter.prevent="create" />
      <NButton size="small" type="primary" :loading="saving" :disabled="disabled || !name.trim()" @click="create">{{ t('person.projectCreate') }}</NButton>
      <NButton size="small" :disabled="saving" @click="edit(false)">{{ t('common.cancel') }}</NButton>
    </div>
    <span>{{ t('person.projectHint') }}</span>
    <span v-if="error" role="alert">{{ error }}</span>
  </div>
</template>

<style scoped>
.person-project-picker { display: grid; gap: 4px; min-width: 0; }
.person-project-create { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.person-project-create :deep(.n-input) { flex: 1 1 120px; min-width: 0; }
</style>
