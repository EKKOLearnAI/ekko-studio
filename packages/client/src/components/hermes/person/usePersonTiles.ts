import { computed, ref, shallowRef, useTemplateRef, watch, type Ref } from 'vue'
import { fitTiles, measureTiles, moveTile, tileBots, type Divider, type DropZone, type Rect, type Tile } from './person-tiles'

export function usePersonTiles(ids: Readonly<Ref<Set<string>>>) {
  const grid = useTemplateRef<HTMLElement>('grid')
  const bounds = shallowRef<Rect>({ x: 0, y: 0, width: 0, height: 0 })
  const custom = shallowRef<Tile | null>(null)
  const tree = computed(() => custom.value ?? tileBots([...ids.value], bounds.value.width, bounds.value.height))
  const layout = computed(() => measureTiles(tree.value, bounds.value))
  watch(grid, (element, _, cleanup) => {
    if (!element) return
    const measure = () => {
      bounds.value = { x: 0, y: 0, width: element.clientWidth, height: element.clientHeight }
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    measure()
    cleanup(() => observer.disconnect())
  }, { flush: 'post' })
  watch(() => [...ids.value].join('\n'), () => {
    if (custom.value) custom.value = ids.value.size < 2 ? null : fitTiles(custom.value, [...ids.value], bounds.value)
  })

  const preview = ref<{ id: string; zone: DropZone }>()
  function hover(event: PointerEvent, source: string) {
    // Pointer capture keeps the drag on the title. Hit-test the visible pane beneath it.
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('.person-chat-surface')
    const id = target?.dataset.sessionId
    if (!target || !id || id === source || target.parentElement !== grid.value) {
      preview.value = undefined
      return
    }
    const rect = target.getBoundingClientRect()
    const x = (event.clientX - rect.left) / rect.width
    const y = (event.clientY - rect.top) / rect.height
    const edge = Math.min(x, y, 1 - x, 1 - y)
    const zone = edge > .25 ? 'center' : edge === x ? 'left' : edge === y ? 'top' : edge === 1 - x ? 'right' : 'bottom'
    if (preview.value?.id !== id || preview.value.zone !== zone) preview.value = { id, zone }
  }
  function endMove(source: string, commit: boolean) {
    const target = preview.value
    preview.value = undefined
    if (commit && target && tree.value && ids.value.has(source) && ids.value.has(target.id)) {
      custom.value = moveTile(tree.value, source, target.id, target.zone)
    }
  }
  function tileStyle(id: string) {
    const rect = layout.value.rects.get(id)
    if (!rect) return
    return { left: rect.x + 3 + 'px', top: rect.y + 3 + 'px', width: Math.max(0, rect.width - 6) + 'px', height: Math.max(0, rect.height - 6) + 'px' }
  }
  function dividerStyle({ branch, rect, position }: Divider) {
    return branch.axis === 'x'
      ? { left: rect.x + position - 3 + 'px', top: rect.y + 'px', width: '6px', height: rect.height + 'px' }
      : { left: rect.x + 'px', top: rect.y + position - 3 + 'px', height: '6px', width: rect.width + 'px' }
  }
  function resize(divider: Divider, ratio: number) {
    const root = tree.value
    if (!root || typeof root === 'string') return
    divider.branch.ratio = Math.max(.05, Math.min(.95, ratio))
    custom.value = { ...root }
  }
  function dragDivider(event: PointerEvent, divider: Divider) {
    if (!grid.value || !(event.currentTarget as HTMLElement).hasPointerCapture(event.pointerId)) return
    const rect = grid.value.getBoundingClientRect()
    const { branch, rect: area } = divider
    resize(divider, branch.axis === 'x'
      ? (event.clientX - rect.left - area.x) / area.width : (event.clientY - rect.top - area.y) / area.height)
  }
  function nudge(event: KeyboardEvent, divider: Divider) {
    const keys = divider.branch.axis === 'x' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown']
    if (!keys.includes(event.key)) return
    event.preventDefault()
    resize(divider, divider.branch.ratio + (event.key === keys[0] ? -.05 : .05))
  }
  return { layout, custom, preview, endMove, hover, tileStyle, dividerStyle, dragDivider, nudge }
}
