<script setup lang="ts">
import { ref } from 'vue';

const props = withDefaults(
  defineProps<{ modelValue: number; min: number; max: number; resetValue: number; label: string; unit?: 'px' | 'percent'; step?: number; pixelsPerUnit?: number }>(),
  { unit: 'px', step: 8, pixelsPerUnit: 1 },
);
const emit = defineEmits<{ 'update:modelValue': [value: number] }>();
const dragging = ref(false);
let activePointer: number | null = null;
let startX = 0;
let startValue = 0;

const update = (v: number) => emit('update:modelValue', Math.min(props.max, Math.max(props.min, v)));
function onPointerDown(e: PointerEvent) {
  if (e.button !== 0 || activePointer !== null) return;
  e.preventDefault();
  const el = e.currentTarget as HTMLElement;
  el.focus({ preventScroll: true });
  el.setPointerCapture(e.pointerId);
  activePointer = e.pointerId;
  startX = e.clientX;
  startValue = props.modelValue;
  dragging.value = true;
}
function onPointerMove(e: PointerEvent) {
  if (e.pointerId === activePointer && props.pixelsPerUnit > 0) update(startValue + (e.clientX - startX) / props.pixelsPerUnit);
}
function onPointerEnd(e: PointerEvent) {
  if (e.pointerId !== activePointer) return;
  activePointer = null;
  dragging.value = false;
  const el = e.currentTarget as HTMLElement;
  if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
}
function onKeydown(e: KeyboardEvent) {
  const step = props.step * (e.shiftKey ? 5 : 1);
  const next = ({ ArrowLeft: props.modelValue - step, ArrowRight: props.modelValue + step, Home: props.min, End: props.max })[e.key];
  if (next === undefined) return;
  e.preventDefault();
  e.stopPropagation();
  update(next);
}
</script>

<template>
  <div
    class="desktop-splitter"
    :class="{ 'is-dragging': dragging }"
    role="separator"
    tabindex="0"
    aria-orientation="vertical"
    :aria-label="label"
    :aria-valuemin="min"
    :aria-valuemax="max"
    :aria-valuenow="modelValue"
    :aria-valuetext="`${Math.round(modelValue)}${unit === 'percent' ? '%' : 'px'}`"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerEnd"
    @pointercancel="onPointerEnd"
    @lostpointercapture="onPointerEnd"
    @keydown="onKeydown"
    @dblclick="update(resetValue)"
  />
</template>
