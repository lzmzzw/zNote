<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref, useId, type CSSProperties } from 'vue';

const id = `tooltip-${useId()}`;
const label = ref('');
const tooltip = ref<HTMLElement>();
const position = ref<CSSProperties>({ left: '0px', top: '0px', visibility: 'hidden' });
let target: HTMLElement | null = null;
let hovered: HTMLElement | null = null;
let focused: HTMLElement | null = null;
let prevDesc: string | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let ac: AbortController | undefined;

const closest = (n: EventTarget | null) => (n instanceof Element ? n.closest<HTMLElement>('[data-tooltip]') : null);
function hide() {
  clearTimeout(timer);
  timer = undefined;
  if (target) {
    if (prevDesc === null) target.removeAttribute('aria-describedby');
    else target.setAttribute('aria-describedby', prevDesc);
  }
  target = null;
  label.value = '';
  position.value.visibility = 'hidden';
}
async function show(el: HTMLElement) {
  hide();
  if (!el.isConnected || !el.dataset.tooltip) return;
  target = el;
  prevDesc = el.getAttribute('aria-describedby');
  el.setAttribute('aria-describedby', [prevDesc, id].filter(Boolean).join(' '));
  label.value = el.dataset.tooltip;
  await nextTick();
  if (target !== el || !tooltip.value) return;
  const a = el.getBoundingClientRect(), b = tooltip.value.getBoundingClientRect(), m = 8;
  const left = Math.max(m, Math.min(a.left + (a.width - b.width) / 2, window.innerWidth - b.width - m));
  const below = a.bottom + m;
  const top = Math.max(m, Math.min(below + b.height <= window.innerHeight - m ? below : a.top - b.height - m, window.innerHeight - b.height - m));
  position.value = { left: `${left}px`, top: `${top}px`, visibility: 'visible' };
}
const dismiss = () => { hovered = focused = null; hide(); };

onMounted(() => {
  ac = new AbortController();
  const s = ac.signal;
  document.addEventListener('pointerover', (e) => {
    const el = closest(e.target);
    if (el === hovered) return;
    hovered = el;
    if (focused) return;
    hide();
    if (el) timer = setTimeout(() => void show(el), 400);
  }, { signal: s });
  document.addEventListener('pointerout', (e) => { if (closest(e.relatedTarget) !== hovered) { hovered = null; if (!focused) hide(); } }, { signal: s });
  document.addEventListener('focusin', (e) => { focused = closest(e.target); if (focused) void show(focused); else hide(); }, { signal: s });
  document.addEventListener('focusout', (e) => { if (closest(e.relatedTarget) !== focused) { focused = null; hide(); } }, { signal: s });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') dismiss(); }, { signal: s });
  document.addEventListener('scroll', dismiss, { capture: true, signal: s });
  window.addEventListener('resize', dismiss, { signal: s });
});
onUnmounted(() => { dismiss(); ac?.abort(); });
</script>

<template>
  <div v-if="label" :id="id" ref="tooltip" class="app-tooltip" role="tooltip" :style="{ position: 'fixed', ...position }">{{ label }}</div>
</template>
