<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { ContextMenuItem } from '../context-menu';

const props = defineProps<{ items: ContextMenuItem[]; x: number; y: number }>();
const emit = defineEmits<{ close: [] }>();
const menu = ref<HTMLElement | null>(null);
const position = ref({ left: props.x, top: props.y });
const style = computed(() => ({ left: `${position.value.left}px`, top: `${position.value.top}px` }));
let previousFocus: HTMLElement | null = null;
let ac: AbortController | undefined;

const buttons = () => Array.from(menu.value?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
const close = () => emit('close');

async function placeAndFocus() {
  await nextTick();
  const bounds = menu.value?.getBoundingClientRect();
  if (!bounds) return;
  position.value = {
    left: Math.max(4, Math.min(props.x, window.innerWidth - bounds.width - 4)),
    top: Math.max(4, Math.min(props.y, window.innerHeight - bounds.height - 4)),
  };
  (buttons()[0] ?? menu.value)?.focus({ preventScroll: true });
}

function keydown(event: KeyboardEvent) {
  if (event.key === 'Escape' || event.key === 'Tab') { event.preventDefault(); close(); return; }
  const list = buttons();
  const idx = list.indexOf(document.activeElement as HTMLButtonElement);
  const next =
    event.key === 'ArrowDown' ? (idx + 1) % list.length :
    event.key === 'ArrowUp' ? (idx < 0 ? list.length - 1 : (idx + list.length - 1) % list.length) :
    event.key === 'Home' ? 0 :
    event.key === 'End' ? list.length - 1 : -1;
  if (next >= 0) { event.preventDefault(); list[next]?.focus(); }
}

onMounted(() => {
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  ac = new AbortController();
  const sig = ac.signal;
  const outside = (e: Event) => { if (!(e.target instanceof Node) || !menu.value?.contains(e.target)) close(); };
  document.addEventListener('pointerdown', outside, { capture: true, signal: sig });
  window.addEventListener('scroll', outside, { capture: true, signal: sig });
  window.addEventListener('resize', close, { signal: sig });
  void placeAndFocus();
});
watch(() => [props.x, props.y, props.items], () => { void placeAndFocus(); });
onBeforeUnmount(() => {
  ac?.abort();
  if (menu.value?.contains(document.activeElement) || document.activeElement === document.body) previousFocus?.focus({ preventScroll: true });
});
</script>

<template>
  <div ref="menu" class="context-menu" role="menu" aria-label="右键菜单" tabindex="-1" :style="style" @keydown.stop="keydown" @contextmenu.stop.prevent>
    <template v-for="(item, index) in items" :key="index">
      <div v-if="item.separator" class="context-menu-separator" role="separator" />
      <button type="button" role="menuitem" :disabled="item.disabled" :aria-disabled="!!item.disabled" @click="!item.disabled && (close(), void item.action())">{{ item.label }}</button>
    </template>
  </div>
</template>
