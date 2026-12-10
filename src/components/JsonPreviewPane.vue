<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type { JsonPreviewRow } from '../json-preview';
import { rowViewport } from './csv-viewport';

const props = defineProps<{ rows: JsonPreviewRow[]; valid: boolean; previewMode?: 'compact' | 'expanded'; previewText: string; fontSize: number; selectedIndex?: number }>();
const emit = defineEmits<{ 'set-mode': [mode: 'compact' | 'expanded']; scroll: []; click: [event: MouseEvent] }>();
const sectionEl = ref<HTMLElement>();
const scrollTop = ref(0);
const viewportHeight = ref(600);
let observer: ResizeObserver | undefined;

const showTextPreview = computed(() => !!(props.previewMode && props.valid));
const isVirtualized = computed(() => !showTextPreview.value && props.rows.length > 400);
const rowHeight = computed(() => Math.ceil(props.fontSize * 1.6) + 2);
const windowRange = computed(() =>
  isVirtualized.value
    ? rowViewport(props.rows.length, rowHeight.value, scrollTop.value, viewportHeight.value)
    : { start: 0, end: props.rows.length, first: 0, origin: 0, extent: 0 },
);
const visibleRows = computed(() => {
  if (showTextPreview.value) return [];
  const { start, end } = windowRange.value;
  return props.rows.slice(start, end).map((row, offset) => ({ row, index: start + offset }));
});
const handleScroll = () => { if (sectionEl.value) scrollTop.value = sectionEl.value.scrollTop; emit('scroll'); };

onMounted(() => {
  if (!sectionEl.value) return;
  viewportHeight.value = sectionEl.value.clientHeight || 600;
  observer = new ResizeObserver(() => { if (sectionEl.value) viewportHeight.value = sectionEl.value.clientHeight || 600; });
  observer.observe(sectionEl.value);
});
onBeforeUnmount(() => observer?.disconnect());
defineExpose({ element: sectionEl });
</script>

<template>
  <div class="json-preview-pane">
    <div v-if="valid" class="json-float-actions" aria-label="JSON 预览操作">
      <button title="压缩预览；再次点击返回结构视图" :aria-pressed="previewMode === 'compact'" @click="emit('set-mode', 'compact')">压缩</button>
      <button title="展开预览；再次点击返回结构视图" :aria-pressed="previewMode === 'expanded'" @click="emit('set-mode', 'expanded')">展开</button>
    </div>
    <section ref="sectionEl" class="preview json-preview" :aria-label="showTextPreview ? 'JSON 文本预览' : 'JSON 结构预览'" @scroll="handleScroll" @click="emit('click', $event)">
      <pre v-if="showTextPreview" class="json-preview-text">{{ previewText }}</pre>
      <div v-else :style="isVirtualized ? { height: `${windowRange.extent}px`, position: 'relative' } : undefined">
        <div :style="isVirtualized ? { transform: `translateY(${windowRange.origin}px)` } : undefined">
          <div
            v-for="item in visibleRows"
            :key="item.index"
            class="json-preview-row"
            :class="[`json-${item.row.kind}`, { 'preview-selected': item.index === selectedIndex }]"
            :data-row-index="item.index"
            :data-source-start="item.row.line"
            :data-source-end="item.row.endLine ?? item.row.line"
            :data-source-from="item.row.from"
            :data-source-to="item.row.to"
            :style="{ paddingLeft: `${item.row.depth * 18}px`, ...(isVirtualized ? { minHeight: `${rowHeight}px` } : {}) }"
          >
            <span v-if="item.row.propertyName !== undefined" class="json-key">{{ item.row.label || '""' }}: </span><span>{{ item.row.value }}</span>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
