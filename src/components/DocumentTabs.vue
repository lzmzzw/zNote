<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ChevronLeft, ChevronRight, Circle, Code2, Columns2, Eye, FileCode2, FileJson2, FileSpreadsheet, FileText, Plus, X } from 'lucide-vue-next';
import type { DisplayMode, Note } from '../document';
import { needsSave } from '../note-file';

const props = defineProps<{ notes: Note[]; activeId: number; mode: DisplayMode }>();
const emit = defineEmits<{ select: [note: Note]; close: [note: Note]; create: []; mode: [mode: DisplayMode] }>();
const tabList = ref<HTMLElement | null>(null), tabContent = ref<HTMLElement | null>(null);
const canScrollLeft = ref(false), canScrollRight = ref(false);
const icons = { markdown: FileCode2, json: FileJson2, csv: FileSpreadsheet, txt: FileText };
const modes = [
  { value: 'source', label: '源码编辑', short: '源码', icon: Code2 },
  { value: 'live', label: '原位编辑', short: '原位', icon: Eye },
  { value: 'split', label: '分屏编辑与预览', short: '分屏', icon: Columns2 },
] as const;
let ro: ResizeObserver | undefined;
const tabs = () => Array.from(tabList.value?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? []);
function updateScroll() {
  const el = tabList.value;
  if (!el) return;
  canScrollLeft.value = el.scrollLeft > 1;
  canScrollRight.value = el.scrollWidth - el.clientWidth - el.scrollLeft > 1;
}
function scrollPage(dir: number) { const el = tabList.value; if (el) { el.scrollLeft += dir * Math.max(1, el.clientWidth * 0.8); updateScroll(); } }
function scrollTabs(e: WheelEvent) {
  const el = tabList.value;
  if (!el || e.ctrlKey || el.scrollWidth <= el.clientWidth || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
  e.preventDefault();
  el.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientWidth : 1);
  updateScroll();
}
function navigateTabs(e: KeyboardEvent, note: Note) {
  const n = props.notes.length, i = props.notes.findIndex((x) => x.id === note.id);
  const t = !n ? -1 : e.key === 'ArrowLeft' ? (i - 1 + n) % n : e.key === 'ArrowRight' ? (i + 1) % n : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : -1;
  if (t < 0) return;
  e.preventDefault(); emit('select', props.notes[t]!);
  const b = tabs()[t]; b?.focus({ preventScroll: true }); b?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

onMounted(() => {
  ro = new ResizeObserver(updateScroll);
  if (tabList.value) ro.observe(tabList.value);
  if (tabContent.value) ro.observe(tabContent.value);
  updateScroll();
});
onBeforeUnmount(() => ro?.disconnect());
watch([canScrollLeft, canScrollRight], async () => { await nextTick(); updateScroll(); });
watch(() => [props.activeId, props.notes.map((n) => `${n.id}:${n.name}`).join(',')], async () => {
  await nextTick();
  tabs().find((b) => b.getAttribute('aria-selected') === 'true')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  updateScroll();
}, { immediate: true });
</script>

<template>
  <div class="tabs">
    <button v-if="canScrollLeft" class="tab-scroll" aria-label="向左滚动标签" title="向左滚动标签" @click="scrollPage(-1)" @wheel="scrollTabs"><ChevronLeft :size="16" aria-hidden="true" /></button>
    <div ref="tabList" class="tab-list" role="tablist" aria-label="打开的文档" @wheel="scrollTabs" @scroll="updateScroll">
      <div ref="tabContent" class="tab-content" role="presentation">
        <div v-for="note in notes" :key="note.id" class="tab" :class="{ active: note.id === activeId }" @mousedown.middle.prevent @auxclick="$event.button === 1 && ($event.preventDefault(), emit('close', note))">
          <button
            role="tab" :aria-selected="note.id === activeId" :tabindex="note.id === activeId ? 0 : -1"
            :aria-label="`${note.name}，${note.readOnly ? '只读，' : ''}${needsSave(note.path, note.dirty) ? '未保存' : '已保存'}`"
            :title="note.path || note.name" @click="emit('select', note)" @keydown="navigateTabs($event, note)"
          >
            <component :is="icons[note.format]" class="file-icon" :class="{ unsaved: needsSave(note.path, note.dirty) }" :size="15" aria-hidden="true" />
            <span class="tab-name">{{ note.name }}</span>
            <span v-if="note.readOnly" class="read-only-label">只读</span>
            <Circle v-if="needsSave(note.path, note.dirty)" class="unsaved-dot" :size="6" fill="currentColor" aria-hidden="true" />
          </button>
          <button class="close-tab" :aria-label="`关闭 ${note.name}`" @click="emit('close', note)"><X :size="13" /></button>
        </div>
        <button class="add-tab" aria-label="新建笔记" @click="emit('create')"><Plus :size="16" /></button>
      </div>
    </div>
    <button v-if="canScrollRight" class="tab-scroll" aria-label="向右滚动标签" title="向右滚动标签" @click="scrollPage(1)" @wheel="scrollTabs"><ChevronRight :size="16" aria-hidden="true" /></button>
    <div class="mode-switch" role="group" aria-label="编辑模式">
      <button v-for="item in modes" :key="item.value" :aria-label="item.short" :data-tooltip="item.label" :aria-pressed="mode === item.value" :class="{ chosen: mode === item.value }" @click="emit('mode', item.value)"><component :is="item.icon" :size="16" /></button>
    </div>
  </div>
</template>
