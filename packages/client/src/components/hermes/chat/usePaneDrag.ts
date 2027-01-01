import { ref, type Ref } from 'vue'

export function usePaneDrag(dragType: string, enabled: Readonly<Ref<boolean>>, open: (id: string) => void) {
  const dragging = ref('')
  const over = ref(false)
  function endDrag() {
    dragging.value = ''
    over.value = false
  }
  function startDrag(event: DragEvent, id: string) {
    if (!enabled.value || !event.dataTransfer) { event.preventDefault(); return }
    event.dataTransfer.clearData()
    event.dataTransfer.effectAllowed = 'copy'
    event.dataTransfer.setData(dragType, id)
    dragging.value = id
  }
  function dragOver(event: DragEvent) {
    if (!enabled.value || !dragging.value || !event.dataTransfer?.types.includes(dragType)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
    over.value = true
  }
  function dragLeave(event: DragEvent) {
    if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) over.value = false
  }
  function drop(event: DragEvent) {
    if (!dragging.value || event.dataTransfer?.getData(dragType) !== dragging.value) return
    event.preventDefault()
    event.stopPropagation()
    const id = dragging.value
    endDrag()
    if (enabled.value) void open(id)
  }
  return { dragging, over, startDrag, endDrag, dragOver, dragLeave, drop }
}
