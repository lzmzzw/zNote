<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { RotateCw, Square } from 'lucide-vue-next';
import type { Text } from '@codemirror/state';
import type { CsvOptions } from '../csv-options';
import { CsvWorkerClient } from '../csv-client';
import type { CsvState, CsvWindow } from '../csv-engine';
import type { ContextMenuItem } from '../context-menu';
import { columnViewport, rowScrollOffset, rowViewport } from './csv-viewport';

const props = defineProps<{
  documentId: number; doc: Text; options: CsvOptions; widths: number[];
  fontSize: number; selectedLine: number; scrollTop: number;
}>();
const emit = defineEmits<{
  widths: [widths: number[]]; locate: [line: number]; scroll: [top: number, line: number];
  context: [event: MouseEvent, items: ContextMenuItem[]]; copy: [text: string]; error: [message: string];
}>();

const ROW_NUM_W = 72;
const viewport = ref<HTMLElement>(), dims = ref({ width: 800, height: 500 }), offset = ref({ x: 0, y: props.scrollTop });
const state = shallowRef<CsvState>({ status: 'parsing', progress: 0, rowCount: 0, columnCount: 0, error: null });
const data = shallowRef<CsvWindow>(), header = shallowRef<CsvWindow>(), draftWidths = shallowRef<number[] | null>(null);
const stopped = ref(false), copying = ref(false), gotoRow = ref(1);
const client = new CsvWorkerClient();
let jobId = '', gen = 0, req = 0, locReq = 0, scheduled = false, syncSource = false;
let timer: ReturnType<typeof setTimeout> | undefined, ignoredScroll: number | undefined, scrollTarget: number | undefined;
let observer: ResizeObserver | undefined, resize: { col: number; x: number; widths: number[]; ac: AbortController } | undefined;

const widths = computed(() => draftWidths.value ?? props.widths);
const rowH = computed(() => Math.ceil(props.fontSize * 1.7) + 16);
const hdr = computed(() => (props.options.firstRowHeader ? 1 : 0));
const bodyCount = computed(() => Math.max(0, state.value.rowCount - hdr.value));
const bodyH = computed(() => Math.max(1, dims.value.height - hdr.value * rowH.value));
const rows = computed(() => rowViewport(bodyCount.value, rowH.value, offset.value.y, bodyH.value));
const cols = computed(() => columnViewport(state.value.columnCount, widths.value, offset.value.x, Math.max(1, dims.value.width - ROW_NUM_W)));
const visibleRows = computed(() => (data.value?.rows ?? []).map((cells, i) => ({ cells, index: data.value!.rowStart + i, line: data.value!.rowLines[i] })));
const headerColStart = computed(() => header.value?.colStart ?? cols.value.start);
const headerCells = computed(() => header.value?.rows[0] ?? []);
const dataColStart = computed(() => data.value?.colStart ?? cols.value.start);
const dataColCount = computed(() => data.value?.colCount ?? 0);

const widthAt = (c: number) => (widths.value.length === state.value.columnCount ? widths.value[c] : 160);
const spanW = (s: number, n: number) => { let sum = 0; for (let i = 0; i < n; i++) sum += widthAt(s + i); return sum; };
const colLeftPx = (s: number) => cols.value.origin + (cols.value.position(s) - cols.value.position(cols.value.start)) + ROW_NUM_W;
const bodyTopPx = computed(() => rows.value.origin + (Math.max(0, (data.value?.rowStart ?? 0) - hdr.value) - rows.value.start) * rowH.value + hdr.value * rowH.value);
const tableStyle = (left: number, top: number, width: number) => ({ left: `${left}px`, top: `${top}px`, width: `${width}px`, '--csv-row-height': `${rowH.value}px` });
const reportError = (e: unknown) => { if (!(e && typeof e === 'object' && 'name' in e && e.name === 'AbortError')) emit('error', `CSV 处理失败：${e}`); };

function reset() {
  clearTimeout(timer); stopResize();
  const cur = ++gen;
  jobId = `${props.documentId}:${cur}`; stopped.value = false; data.value = header.value = undefined; scrollTarget = props.scrollTop;
  state.value = { status: 'parsing', progress: 0, rowCount: 0, columnCount: 0, error: null };
  client.start(jobId, props.doc.toString(), props.options, (v) => {
    if (cur !== gen) return;
    state.value = v;
    const needRows = !data.value || data.value.rowStart + data.value.rowCount < rows.value.end;
    if (scrollTarget !== undefined && v.rowCount) {
      void nextTick(() => {
        if (cur !== gen || scrollTarget === undefined || !v.rowCount || !viewport.value) return;
        viewport.value.scrollTop = scrollTarget; ignoredScroll = viewport.value.scrollTop;
        offset.value = { x: viewport.value.scrollLeft, y: viewport.value.scrollTop };
        if (v.status !== 'parsing' || viewport.value.scrollTop >= scrollTarget) scrollTarget = undefined;
        scheduleWindow();
      });
    } else if (v.status !== 'parsing' || needRows) scheduleWindow();
  });
}
function scheduleWindow() {
  if (scheduled || stopped.value || !state.value.rowCount) return;
  scheduled = true;
  void nextTick(() => { scheduled = false; void loadWindow(); });
}
async function loadWindow() {
  const cur = ++req, id = jobId;
  const win = { rowStart: rows.value.start + hdr.value, rowCount: rows.value.end - rows.value.start, colStart: cols.value.start, colCount: cols.value.end - cols.value.start };
  const needHdr = props.options.firstRowHeader && (!header.value || header.value.colStart !== win.colStart || header.value.colCount !== win.colCount);
  try {
    const [body, first] = await Promise.all([
      client.getWindow(id, win),
      needHdr ? client.getWindow(id, { ...win, rowStart: 0, rowCount: 1 }) : Promise.resolve(props.options.firstRowHeader ? header.value : undefined),
    ]);
    if (cur !== req || id !== jobId || stopped.value) return;
    data.value = body; header.value = first;
    if (syncSource && viewport.value) {
      syncSource = false;
      emit('scroll', viewport.value.scrollTop, body.rowLines[Math.max(0, rows.value.first + hdr.value - body.rowStart)]?.start ?? 1);
    }
  } catch (e) { reportError(e); }
}
const cancel = () => { clearTimeout(timer); gen++; req++; client.dispose(); stopped.value = true; stopResize(); };
function onScroll() {
  const el = viewport.value;
  if (!el) return;
  offset.value = { x: el.scrollLeft, y: el.scrollTop };
  if (ignoredScroll !== undefined && Math.abs(el.scrollTop - ignoredScroll) < 1) ignoredScroll = undefined;
  else { syncSource = true; scrollTarget = undefined; }
  scheduleWindow();
}
function goToRow(row: number, notify = true) {
  scrollTarget = undefined;
  const el = viewport.value;
  if (!el) return;
  el.scrollTop = rowScrollOffset(Math.max(0, Math.min(bodyCount.value - 1, row - 1 - hdr.value)), bodyCount.value, rowH.value, bodyH.value);
  if (!notify) ignoredScroll = el.scrollTop;
  onScroll();
  if (!notify) { ignoredScroll = el.scrollTop; syncSource = false; }
}
async function scrollToLine(line: number) {
  if (!data.value || !viewport.value) return;
  const first = visibleRows.value.find((r) => r.index === rows.value.first + hdr.value);
  if (first && line >= first.line.start && line <= first.line.end) return;
  const id = jobId, seq = ++locReq;
  try { const row = await client.rowAtLine(id, line); if (id === jobId && seq === locReq && row >= 0) goToRow(row + 1, false); }
  catch (e) { reportError(e); }
}
const cloneWidths = () => (widths.value.length === state.value.columnCount ? [...widths.value] : Array<number>(state.value.columnCount).fill(160));
function nudgeColumn(col: number, delta: number) {
  if (state.value.columnCount > 100_000) return;
  const next = cloneWidths(); next[col] = Math.max(80, Math.min(1200, next[col] + delta)); emit('widths', next);
}
function startResize(e: PointerEvent, col: number) {
  if (e.button !== 0 || state.value.columnCount > 100_000) return;
  stopResize();
  const ac = new AbortController(), sig = { signal: ac.signal };
  resize = { col, x: e.clientX, widths: cloneWidths(), ac };
  window.addEventListener('pointermove', (ev) => {
    if (!resize) return;
    const next = [...resize.widths]; next[resize.col] = Math.max(80, Math.min(1200, next[resize.col] + ev.clientX - resize.x));
    draftWidths.value = next;
  }, sig);
  window.addEventListener('pointerup', () => { const w = draftWidths.value; stopResize(); if (w) emit('widths', w); }, sig);
  window.addEventListener('pointercancel', stopResize, sig);
}
function stopResize() { resize?.ac.abort(); resize = undefined; draftWidths.value = null; }
async function copy(kind: 'cell' | 'row' | 'column', row: number, column: number, id = jobId) {
  if (id !== jobId) return;
  copying.value = true;
  try { const text = await client.copy(id, { kind, row, column }); if (id === jobId && !stopped.value) emit('copy', text); }
  catch (e) { reportError(e); } finally { copying.value = false; }
}
function contextMenu(e: MouseEvent) {
  const cell = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-csv-row][data-csv-column]') : null;
  if (!cell) return false;
  const row = Number(cell.dataset.csvRow), col = Number(cell.dataset.csvColumn), line = Number(cell.dataset.sourceStart), id = jobId;
  const disabled = copying.value || state.value.status !== 'ready';
  emit('context', e, [
    { label: '复制单元格', disabled, action: () => copy('cell', row, col, id) },
    { label: '复制整行', disabled, action: () => copy('row', row, col, id) },
    { label: '复制整列', disabled, action: () => copy('column', row, col, id) },
    { label: '定位到源码', action: () => { if (id === jobId) emit('locate', line); } },
  ]);
  return true;
}

watch(() => [props.documentId, props.doc, props.options.delimiter, props.options.customDelimiter, props.options.escapeChar, props.options.skipEmptyLines], () => {
  cancel(); data.value = header.value = undefined; stopped.value = false;
  state.value = { status: 'parsing', progress: 0, rowCount: 0, columnCount: 0, error: null };
  timer = setTimeout(reset, 280);
});
watch(() => props.options.firstRowHeader, () => { header.value = undefined; scheduleWindow(); });
watch(() => [rows.value.start, rows.value.end, cols.value.start, cols.value.end], scheduleWindow);
onMounted(() => {
  observer = new ResizeObserver(() => { if (viewport.value) dims.value = { width: viewport.value.clientWidth || 800, height: viewport.value.clientHeight || 500 }; });
  observer.observe(viewport.value!); reset();
});
onBeforeUnmount(() => { gen++; clearTimeout(timer); client.dispose(); observer?.disconnect(); stopResize(); });
defineExpose({ contextMenu, scrollToLine });
</script>

<template>
  <section class="preview csv-preview" aria-label="CSV 预览" :aria-busy="state.status === 'parsing' && !stopped">
    <Teleport to="#csv-status-slot" defer>
      <div class="csv-status">
        <span v-if="stopped">解析已暂停</span>
        <span v-else-if="state.status === 'parsing'" role="status">解析 {{ Math.round(state.progress * 100) }}%</span>
        <span v-else>{{ state.rowCount.toLocaleString() }} 行 · {{ state.columnCount.toLocaleString() }} 列</span>
        <span v-if="copying" role="status">正在复制</span>
        <form v-if="state.rowCount" @submit.prevent="goToRow(gotoRow)"><label>行 <input v-model.number="gotoRow" type="number" min="1" :max="state.rowCount" aria-label="跳转到 CSV 行" /></label></form>
        <button v-if="state.status === 'parsing' && !stopped" aria-label="取消 CSV 解析" @click="cancel"><Square :size="14" /></button>
        <button v-if="stopped || state.status === 'error'" aria-label="重新解析 CSV" @click="reset"><RotateCw :size="15" /></button>
      </div>
    </Teleport>
    <p v-if="state.error" class="csv-error" role="alert">{{ state.error }}</p>
    <div ref="viewport" class="csv-table-wrap" tabindex="0" aria-label="CSV 表格" @scroll="onScroll">
      <div class="csv-canvas" :style="{ height: `${Math.max(dims.height, rows.extent + hdr * rowH)}px`, width: `${Math.max(dims.width, cols.extent + ROW_NUM_W)}px` }">
        <table v-if="data && visibleRows.length" class="csv-resized csv-body-table" :style="tableStyle(colLeftPx(dataColStart), bodyTopPx, spanW(dataColStart, dataColCount))" :aria-rowcount="state.rowCount" :aria-colcount="state.columnCount">
          <colgroup><col v-for="c in dataColCount" :key="dataColStart + c" :style="{ width: `${widthAt(dataColStart + c - 1)}px` }" /></colgroup>
          <tbody>
            <tr v-for="r in visibleRows" :key="r.index" :aria-rowindex="r.index + 1" :data-source-start="r.line.start" :data-source-end="r.line.end" :class="{ 'preview-selected': selectedLine >= r.line.start && selectedLine <= r.line.end, 'csv-even': r.index % 2 === 0 }">
              <td v-for="(cell, c) in r.cells" :key="dataColStart + c" :aria-colindex="dataColStart + c + 1" :data-csv-row="r.index" :data-csv-column="dataColStart + c" :data-source-start="r.line.start" @click="emit('locate', r.line.start)">
                <div class="csv-cell-value">{{ cell }}</div>
                <span v-if="!options.firstRowHeader && state.columnCount <= 100_000" class="csv-resize-handle" role="separator" aria-orientation="vertical" tabindex="0" :aria-label="`调整第 ${dataColStart + c + 1} 列宽度`" @pointerdown.stop.prevent="startResize($event, dataColStart + c)" @keydown.left.stop.prevent="nudgeColumn(dataColStart + c, -16)" @keydown.right.stop.prevent="nudgeColumn(dataColStart + c, 16)" @click.stop></span>
              </td>
            </tr>
          </tbody>
        </table>
        <table v-if="options.firstRowHeader && headerCells.length" class="csv-resized csv-header-table" :style="tableStyle(colLeftPx(headerColStart), offset.y, spanW(headerColStart, headerCells.length))" :aria-colcount="state.columnCount">
          <colgroup><col v-for="c in headerCells.length" :key="headerColStart + c" :style="{ width: `${widthAt(headerColStart + c - 1)}px` }" /></colgroup>
          <thead>
            <tr :data-source-start="header?.rowLines[0]?.start" :data-source-end="header?.rowLines[0]?.end">
              <th v-for="(cell, c) in headerCells" :key="headerColStart + c" scope="col" :aria-colindex="headerColStart + c + 1" data-csv-row="0" :data-csv-column="headerColStart + c" :data-source-start="header?.rowLines[0]?.start" @click="emit('locate', header?.rowLines[0]?.start ?? 1)">
                <div class="csv-cell-value">{{ cell }}</div>
                <span v-if="state.columnCount <= 100_000" class="csv-resize-handle" role="separator" aria-orientation="vertical" tabindex="0" :aria-label="`调整第 ${headerColStart + c + 1} 列宽度`" @pointerdown.stop.prevent="startResize($event, headerColStart + c)" @keydown.left.stop.prevent="nudgeColumn(headerColStart + c, -16)" @keydown.right.stop.prevent="nudgeColumn(headerColStart + c, 16)" @click.stop></span>
              </th>
            </tr>
          </thead>
        </table>
        <table v-if="data && visibleRows.length" class="csv-row-numbers" aria-label="CSV 行号" :style="tableStyle(offset.x, bodyTopPx, ROW_NUM_W)">
          <tbody><tr v-for="r in visibleRows" :key="r.index"><th scope="row" :aria-label="`第 ${r.index + 1} 行`" @click="emit('locate', r.line.start)"><div class="csv-cell-value">{{ r.index + 1 }}</div></th></tr></tbody>
        </table>
        <table v-if="options.firstRowHeader && headerCells.length" class="csv-row-numbers csv-row-number-header" aria-label="CSV 表头行号" :style="tableStyle(offset.x, offset.y, ROW_NUM_W)">
          <tbody><tr><th scope="row" aria-label="第 1 行" @click="emit('locate', 1)"><div class="csv-cell-value">1</div></th></tr></tbody>
        </table>
      </div>
      <p v-if="state.status === 'ready' && !state.rowCount" class="csv-empty">表格为空</p>
    </div>
  </section>
</template>
