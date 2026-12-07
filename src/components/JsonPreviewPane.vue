<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type { JsonPreviewRow } from '../json-preview';
import { rowViewport } from './csv-viewport';

const VIRTUALIZE_THRESHOLD = 400;

const props = defineProps<{
  rows: JsonPreviewRow[];
  valid: boolean;
  previewMode?: 'compact' | 'expanded';
  previewText: string;
  fontSize: number;
}>();

const emit = defineEmits<{
  'set-mode': [mode: 'compact' | 'expanded'];
  scroll: [];
  click: [event: MouseEvent];
}>();

const sectionEl = ref<HTMLElement>();
const scrollTop = ref(0);
const viewportHeight = ref(600);
let observer: ResizeObserver | undefined;

const showTextPreview = computed(() => !!(props.previewMode && props.valid));
const isVirtualized = computed(() => !showTextPreview.value && props.rows.length > VIRTUALIZE_THRESHOLD);
const rowHeight = computed(() => Math.ceil(props.fontSize * 1.6) + 2);
const windowRange = computed(() =>
  isVirtualized.value
    ? rowViewport(props.rows.length, rowHeight.value, scrollTop.value, viewportHeight.value)
    : { start: 0, end: props.rows.length, first: 0, origin: 0, extent: 0 },
);
const visibleRows = computed(() => {
  if (showTextPreview.value) return [];
  const start = windowRange.value.start;
  const end = windowRange.value.end;
  const list: { row: JsonPreviewRow; index: number }[] = [];
  for (let i = start; i < end; i++) {
    list.push({ row: props.rows[i], index: i });
  }
  return list;
});

function handleScroll() {
  if (sectionEl.value) scrollTop.value = sectionEl.value.scrollTop;
  emit('scroll');
}

onMounted(() => {
  if (sectionEl.value) {
    viewportHeight.value = sectionEl.value.clientHeight || 600;
    observer = new ResizeObserver(() => {
      if (sectionEl.value) viewportHeight.value = sectionEl.value.clientHeight || 600;
    });
    observer.observe(sectionEl.value);
  }
});
onBeforeUnmount(() => {
  observer?.disconnect();
});

defineExpose({ element: sectionEl });
</script>

<template>
  <div class="json-preview-pane">
    <div v-if="valid" class="json-float-actions" aria-label="JSON 预览操作">
      <button
        title="压缩预览；再次点击返回结构视图"
        :aria-pressed="previewMode === 'compact'"
        @click="emit('set-mode', 'compact')"
      >
        压缩
      </button>
      <button
        title="展开预览；再次点击返回结构视图"
        :aria-pressed="previewMode === 'expanded'"
        @click="emit('set-mode', 'expanded')"
      >
        展开
      </button>
    </div>
    <section
      ref="sectionEl"
      class="preview json-preview"
      :aria-label="showTextPreview ? 'JSON 文本预览' : 'JSON 结构预览'"
      @scroll="handleScroll"
      @click="emit('click', $event)"
    >
      <pre v-if="showTextPreview" class="json-preview-text">{{ previewText }}</pre>
      <div
        v-else-if="isVirtualized"
        :style="{ height: `${windowRange.extent}px`, position: 'relative' }"
      >
        <div :style="{ transform: `translateY(${windowRange.origin}px)` }">
          <div
            v-for="item in visibleRows"
            :key="item.index"
            class="json-preview-row"
            :class="`json-${item.row.kind}`"
            :data-row-index="item.index"
            :data-source-start="item.row.line"
            :data-source-end="item.row.line"
            :data-source-from="item.row.from"
            :data-source-to="item.row.to"
            :style="{ paddingLeft: `${item.row.depth * 18}px`, minHeight: `${rowHeight}px` }"
          >
            <span v-if="item.row.propertyName !== undefined" class="json-key">{{ item.row.label || '""' }}: </span
            ><span>{{ item.row.value }}</span>
          </div>
        </div>
      </div>
      <template v-else>
        <div
          v-for="item in visibleRows"
          :key="item.index"
          class="json-preview-row"
          :class="`json-${item.row.kind}`"
          :data-row-index="item.index"
          :data-source-start="item.row.line"
          :data-source-end="item.row.line"
          :data-source-from="item.row.from"
          :data-source-to="item.row.to"
          :style="{ paddingLeft: `${item.row.depth * 18}px` }"
        >
          <span v-if="item.row.propertyName !== undefined" class="json-key">{{ item.row.label || '""' }}: </span
          ><span>{{ item.row.value }}</span>
        </div>
      </template>
    </section>
  </div>
</template>
