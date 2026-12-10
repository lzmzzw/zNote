<script setup lang="ts">
import 'katex/dist/katex.min.css';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { Compartment, EditorState, Text } from '@codemirror/state';
import { drawSelection, EditorView, highlightActiveLine, keymap, lineNumbers } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, redoDepth, undo, undoDepth } from '@codemirror/commands';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { openSearchPanel, search, searchKeymap, searchPanelOpen } from '@codemirror/search';
import { bracketMatching } from '@codemirror/language';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { getVersion } from '@tauri-apps/api/app';
import { exit } from '@tauri-apps/plugin-process';
import { listen } from '@tauri-apps/api/event';
import { X } from 'lucide-vue-next';
import { multipleSelection } from './editor/multi-selection';
import { markdownHeadings, parseMarkdownDocument } from './preview';
import { invokeNativeOpen, invokeNativeSave, readRecoveryBlob, writeRecoveryBlob } from './ipc';
import { buildOutline, visibleOutline, type OutlineNode } from './outline';
import { defaultCsvOptions, type CsvOptions } from './csv-options';
import { buildJsonPreview, findJsonPreviewRowIndex, type JsonPreviewRow } from './json-preview';
import { compactJsonc, formatJsonc } from './format';
import { liveMarkdownBlocks } from './live-markdown';
import { hydrateDiagrams } from './diagram';
import { conversionMenuState, displayMenuState, needsSave, nextUntitledName } from './note-file';
import { parseSession, restoreEditor, serializeEditor, type Session, type SessionNote } from './session';
import { createPreviewSync } from './editor/preview-sync';
import { editorAppearance, editorPhrases, languageFor } from './editor/config';
import {
  clampLine, clampPos, defaultMode, displayFormatFor, formatForName, LARGE_DOCUMENT_LIMIT,
  type DisplayMode, type MarkdownWidth, type NativeDocument, type Note, type NoteFormat,
} from './document';
import { decorateSearchPanel, resetSearchPanelPosition } from './editor/search-panel';
import AppDialog from './components/AppDialog.vue';
import SettingsDialog from './components/SettingsDialog.vue';
import DocumentTabs from './components/DocumentTabs.vue';
import DocumentOutline from './components/DocumentOutline.vue';
import DesktopSplitter from './components/DesktopSplitter.vue';
import AppTooltip from './components/AppTooltip.vue';
import CsvPreview from './components/CsvPreview.vue';
import ContextMenu from './components/ContextMenu.vue';
import AppTitlebar, { type MenuName } from './components/AppTitlebar.vue';
import AppFooter from './components/AppFooter.vue';
import JsonPreviewPane from './components/JsonPreviewPane.vue';
import { useLayoutPrefs } from './composables/useLayoutPrefs';
import { useUpdater } from './composables/useUpdater';
import { useFormatWorker } from './composables/useFormatWorker';
import { useContextMenu } from './composables/useContextMenu';

const native = isTauri();
const isMac = /Macintosh|Mac OS X/i.test(navigator.userAgent) || /Mac/i.test(navigator.platform);
const modifierLabel = isMac ? '⌘' : 'Ctrl';
const INLINE_BLOB_THRESHOLD = 65_536;
const blobKeySeed = Math.random().toString(36).slice(2, 8);
const normPath = (p: string) => p.replace(/^\\\\\?\\/, '').replace(/\//g, '\\').toLowerCase();
const samePath = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && (isMac ? a === b : normPath(a) === normPath(b));

const notes = shallowRef<Note[]>([]);
const activeId = ref(0), mode = ref<DisplayMode>('live'), busy = ref(false), count = ref(0), cursorOffset = ref(0), cursorLine = ref(1), gutterWidth = ref(37);
const position = ref('行 1，列 1'), preview = ref(''), jsonPreviewText = ref('');
const menu = ref<MenuName>(null), settings = ref<'general' | 'markdown' | 'csv' | null>(null);
const aboutOpen = ref(false), outlineCollapsed = ref(false), closingWindow = ref(false), jsonValid = ref(false);
const closePrompt = shallowRef<{ note: Note } | null>(null), headings = shallowRef<OutlineNode[]>([]), jsonRows = shallowRef<JsonPreviewRow[]>([]);
const collapsedHeadings = ref<Record<number, string[]>>({}), jsonPreviewModes = ref<Record<number, 'compact' | 'expanded' | undefined>>({}), wrappingOverrides = ref<Record<number, boolean>>({});
const host = ref<HTMLElement>(), markdownPreviewHost = ref<HTMLElement>();
const jsonPreviewPane = ref<InstanceType<typeof JsonPreviewPane>>(), csvPreview = ref<InstanceType<typeof CsvPreview>>();

let view: EditorView | undefined, gutterObserver: ResizeObserver | undefined;
let nextId = 1, blobCounter = 0, readOnlyVer = 0, scrollRestoreToken = 0;
let refreshTimer: ReturnType<typeof setTimeout> | undefined, recoveryTimer: ReturnType<typeof setTimeout> | undefined;
let recoveryWrite: Promise<unknown> = Promise.resolve();
let sessionReady = false, recoveryLoadFailed = false, recoveryCloseWarned = false, wasSearchOpen = false, restoringScroll = false, isDisposed = false, openingAssociated = false, pendingAssociated = false;
let appliedConfig = { dark: false, format: '', large: false, wrapping: false, live: false, initialized: false };
let closeQueue: number[] = [];
const cleanups: (() => void)[] = [];
const theme = new Compartment(), language = new Compartment(), live = new Compartment(), editability = new Compartment(), wrapping = new Compartment();

// Note 元数据非深层响应式，依赖 notes.value.find(...) 以响应 touch() 触发的标签变更。
const active = computed(() => notes.value.find((n) => n.id === activeId.value));
const currentFormat = computed(() => notes.value.find((n) => n.id === activeId.value)?.format);
const large = computed(() => (notes.value.find((n) => n.id === activeId.value)?.state.doc.length ?? 0) > LARGE_DOCUMENT_LIMIT);
const csvDocument = computed(() => notes.value.find((n) => n.id === activeId.value)?.state.doc);
const csvSelectedLine = computed(() => csvDocument.value?.lineAt(Math.min(cursorOffset.value, csvDocument.value.length)).number ?? 1);
const displayMenu = computed(() => displayMenuState(active.value?.path ?? null));
const conversionMenu = computed(() => conversionMenuState(active.value?.path ?? null));
const isStructuredText = computed(() => currentFormat.value === 'txt' && /\.(?:ya?ml|toml|xml|html|css|js|ts|rs|sql)$/i.test(active.value?.name ?? ''));
const isCsv = computed(() => currentFormat.value === 'csv'), isMarkdown = computed(() => currentFormat.value === 'markdown'), isJson = computed(() => currentFormat.value === 'json');
const isSplit = computed(() => mode.value === 'split' && (isCsv.value || (!large.value && (isMarkdown.value || isJson.value))));
const canExport = computed(() => !busy.value && !large.value && isMarkdown.value);
const jsonPreviewMode = computed(() => jsonPreviewModes.value[activeId.value]);
const jsonSelectedIndex = computed(() =>
  mode.value === 'split' && !large.value && isJson.value && !jsonPreviewMode.value
    ? findJsonPreviewRowIndex(jsonRows.value, cursorOffset.value, cursorLine.value)
    : -1,
);
const sourceWrapping = computed(() => wrappingOverrides.value[activeId.value] ?? !large.value);
const allHeadings = computed(() => visibleOutline(headings.value, new Set()));
const visibleHeadings = computed(() => visibleOutline(headings.value, new Set(collapsedHeadings.value[activeId.value] ?? [])));
const currentHeadingKey = computed(() => {
  const all = allHeadings.value;
  if (!all.length) return undefined;
  let lo = 0, hi = all.length - 1, matched = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (all[mid].from <= cursorOffset.value) { matched = mid; lo = mid + 1; } else hi = mid - 1; }
  if (matched < 0) return undefined;
  const cur = all[matched], vis = visibleHeadings.value;
  for (let i = vis.length - 1; i >= 0; i--) if (cur.key === vis[i].key || cur.key.startsWith(`${vis[i].key}/`)) return vis[i].key;
  return undefined;
});

const getPreviewEl = () => markdownPreviewHost.value ?? jsonPreviewPane.value?.element;
const previewSync = createPreviewSync(() => view, getPreviewEl);
const trackCleanup = (fn: () => void) => { if (isDisposed) fn(); else cleanups.push(fn); };
const onAppPointerDown = (e: PointerEvent) => { if (menu.value && (!(e.target instanceof Element) || !e.target.closest('.app-menu'))) menu.value = null; };
const touch = () => { notes.value = [...notes.value]; };

const {
  dark, documentFontSize, focusMode, maximized, sidebarMax, effectiveSidebarWidth, showOutline, writingWidth,
  splitMin, effectiveSplitPercent, documentFontStyle, toast, toastError, notify, dismissToast, setSidebarWidth,
  setSplitPercent, resizeLayout, toggleFocusMode, setDocumentFontSize, setTheme, restoreLayoutPrefs,
  syncMaximized, toggleMaximized, disposeLayoutPrefs,
} = useLayoutPrefs({
  native, isMarkdown, outlineCollapsed,
  onLayoutChanged: () => { previewSync.invalidate(); void nextTick(() => view?.requestMeasure()); },
  onThemeChanged: () => { reconfigure(); refreshDerived(); },
  onFocusEditor: () => view?.focus(), onRequestMeasure: () => view?.requestMeasure(), onCloseMenu: () => { menu.value = null; },
});
const { appVersion, checkingUpdate, updateProgress, downloadingUpdate, checkUpdates } = useUpdater({
  native, busy, closingWindow, notify, persistRecovery: () => persistRecovery(undefined, true),
});
const formatWorker = useFormatWorker({ notes, active, closingWindow, modifierLabel, getView: () => view, notify, touch, scheduleRecovery });
const { context, showContext, dismissContext, copyText, onContextPointer, editorClipboard, onContextMenu } = useContextMenu({
  notes, active, busy, closingWindow, menu, settings, headings, collapsedHeadings, jsonRows, jsonValid,
  jsonPreviewMode, jsonPreviewText, getView: () => view, getCsvContextMenu: (e) => csvPreview.value?.contextMenu(e) ?? false,
  notify, locateSource, openFile, saveNote, makeWritable, startCloseQueue, searchPanel, scheduleRecovery,
});

function observeGutter() {
  gutterObserver?.disconnect();
  const gutters = view?.dom.querySelector<HTMLElement>('.cm-gutters');
  if (!gutters) return;
  const measure = () => { gutterWidth.value = Math.max(37, gutters.getBoundingClientRect().width); };
  gutterObserver = new ResizeObserver(measure); gutterObserver.observe(gutters); measure();
}
function toggleHeading(key: string) {
  const s = new Set(collapsedHeadings.value[activeId.value] ?? []);
  if (s.has(key)) s.delete(key); else s.add(key);
  collapsedHeadings.value = { ...collapsedHeadings.value, [activeId.value]: [...s] };
  scheduleRecovery();
}
function goToHeading(h: OutlineNode) { view?.dispatch({ selection: { anchor: Math.min(h.from, view.state.doc.length) }, scrollIntoView: true }); view?.focus(); }
function setCsvWidths(widths: number[]) { if (active.value) { active.value.csvColumnWidths = widths; touch(); scheduleRecovery(); } }
const locateCsvLine = (line: number) => { if (active.value) locateSource(active.value, active.value.state.doc.line(clampLine(active.value.state.doc, line)).from); };
function onCsvScroll(top: number, line: number) {
  if (!active.value) return;
  active.value.previewScrollTop = top; scheduleRecovery(3000);
  if (mode.value !== 'split' || !view || restoringScroll) return;
  const ed = view;
  ed.requestMeasure({
    read: () => ed.lineBlockAt(ed.state.doc.line(clampLine(ed.state.doc, line)).from).top,
    write: (y) => { if (view === ed && isCsv.value && mode.value === 'split') ed.scrollDOM.scrollTop = y; },
  });
}
function toggleWrapping() { wrappingOverrides.value = { ...wrappingOverrides.value, [activeId.value]: !sourceWrapping.value }; reconfigure(); }
function locateSource(note: Note, from: number) {
  if (!notes.value.includes(note)) return;
  if (active.value !== note) selectNote(note);
  if (note.format === 'csv' && mode.value === 'live') changeMode('source');
  view?.dispatch({ selection: { anchor: clampPos(note.state.doc, from) }, scrollIntoView: true }); view?.focus();
}
function captureScroll() {
  const note = active.value;
  if (!note || !view) return;
  note.scrollTop = view.scrollDOM.scrollTop; note.scrollLeft = view.scrollDOM.scrollLeft;
  note.previewScrollTop = getPreviewEl()?.scrollTop ?? note.previewScrollTop;
}
function onSourceScroll() {
  if (restoringScroll) return;
  captureScroll(); scheduleRecovery(3000);
  if (mode.value === 'split' && isCsv.value && view) void csvPreview.value?.scrollToLine(view.state.doc.lineAt(view.lineBlockAtHeight(view.scrollDOM.scrollTop).from).number);
  else if (mode.value === 'split') previewSync.sourceToPreview();
}
function onPreviewScroll() { if (!restoringScroll) { captureScroll(); scheduleRecovery(3000); previewSync.previewToSource(); } }
function onPreviewClick(e: MouseEvent) {
  const el = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-source-start]') : null;
  if (!el || !view) return;
  const doc = view.state.doc, anchor = el.dataset.sourceFrom === undefined ? doc.line(clampLine(doc, Number(el.dataset.sourceStart))).from : clampPos(doc, Number(el.dataset.sourceFrom));
  if (isCsv.value && mode.value === 'live') changeMode('source');
  view.dispatch({ selection: { anchor }, scrollIntoView: true });
  void nextTick(() => { view?.requestMeasure(); view?.focus(); });
}

function stateFor(text: string, format: NoteFormat, tabMode: DisplayMode, editor?: SessionNote['editor']) {
  const eff = displayFormatFor(format, text.length);
  const config = {
    doc: text,
    extensions: [
      EditorState.phrases.of(editorPhrases), history(), drawSelection(), multipleSelection(),
      wrapping.of(text.length <= LARGE_DOCUMENT_LIMIT ? EditorView.lineWrapping : []),
      lineNumbers(), highlightActiveLine(), bracketMatching(), closeBrackets(), search({ top: true }),
      keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
      theme.of(editorAppearance(dark.value)), language.of(languageFor(eff, text.length)),
      live.of(tabMode === 'live' && eff === 'markdown' && text.length <= LARGE_DOCUMENT_LIMIT ? liveMarkdownBlocks(dark.value) : []),
      EditorView.updateListener.of((u) => {
        const note = active.value;
        if (!note) return;
        note.state = u.state;
        if (u.docChanged) {
          const nextFmt = displayFormatFor(note.baseFormat, u.state.doc.length), fmtChanged = nextFmt !== note.format;
          if (fmtChanged) { note.format = nextFmt; if (nextFmt === 'txt') { note.mode = 'source'; mode.value = 'source'; } }
          const crossed = (u.startState.doc.length > LARGE_DOCUMENT_LIMIT) !== (u.state.doc.length > LARGE_DOCUMENT_LIMIT);
          if (crossed || fmtChanged) void nextTick(() => { if (active.value === note && view) reconfigure(); });
          const wasDirty = note.dirty; note.version++; note.dirty = note.metaDirty || !u.state.doc.eq(note.savedDoc);
          if (note.dirty !== wasDirty || fmtChanged || crossed || note.format === 'csv') touch();
          clearTimeout(refreshTimer); refreshTimer = setTimeout(refreshDerived, 280); scheduleRecovery();
        }
        if (u.selectionSet || u.docChanged) {
          const p = u.state.selection.main.head, line = u.state.doc.lineAt(p);
          cursorOffset.value = p; cursorLine.value = line.number; position.value = `行 ${line.number}，列 ${p - line.from + 1}`; count.value = u.state.doc.length;
          if (mode.value === 'split' && !large.value && isMarkdown.value) previewSync.highlight();
        }
        if (u.selectionSet && !u.docChanged) scheduleRecovery(3000);
        const searchOpen = searchPanelOpen(u.state);
        if (wasSearchOpen && !searchOpen) resetSearchPanelPosition(u.view);
        wasSearchOpen = searchOpen;
      }),
      editability.of([]),
    ],
  };
  return editor ? restoreEditor(editor, config) : EditorState.create(config);
}

function createNote(doc?: NativeDocument, name = nextUntitledName(notes.value.map((n) => n.name))) {
  const text = doc?.text ?? '', noteName = doc?.path?.split(/[\\/]/).pop() ?? name;
  const baseFormat = formatForName(noteName), format = displayFormatFor(baseFormat, text.length), initialMode = defaultMode(format);
  const state = stateFor(text, format, initialMode), { text: _t, ...meta } = doc ?? { text: '' };
  const note: Note = {
    path: null, encoding: 'UTF-8', bom: false, lineEnding: 'LF', revision: null, readOnly: false, ...meta,
    id: nextId++, name: noteName, baseFormat, format, mode: initialMode, markdownWidth: 'standard',
    state, savedDoc: state.doc, version: 0, metaVersion: 0, dirty: false, metaDirty: false, requiresSaveAs: false,
    csvOptions: defaultCsvOptions(), csvColumnWidths: [], scrollTop: 0, scrollLeft: 0, previewScrollTop: 0,
  };
  notes.value = [...notes.value, note]; selectNote(note); return note;
}

function selectNote(note: Note) {
  if (view && active.value && active.value !== note) { active.value.state = view.state; captureScroll(); }
  activeId.value = note.id; mode.value = note.mode;
  const token = ++scrollRestoreToken, { scrollTop, scrollLeft, previewScrollTop } = note;
  if (view) restoringScroll = true;
  view?.setState(note.state); appliedConfig.initialized = false;
  previewSync.reset(); reconfigure(); refreshDerived(); observeGutter();
  const head = note.state.selection.main.head, line = note.state.doc.lineAt(head);
  cursorOffset.value = head; cursorLine.value = line.number; position.value = `行 ${line.number}，列 ${head - line.from + 1}`;
  void nextTick(() => {
    if (token !== scrollRestoreToken) return;
    if (active.value !== note || !view || (isCsv.value && mode.value === 'live')) { restoringScroll = false; return; }
    view.requestMeasure({
      read: () => null,
      write: () => {
        if (token !== scrollRestoreToken) return;
        if (active.value === note && view) {
          view.scrollDOM.scrollTop = scrollTop; view.scrollDOM.scrollLeft = scrollLeft;
          const prev = getPreviewEl(); if (prev) prev.scrollTop = previewScrollTop;
        }
        restoringScroll = false;
      },
    });
    if (document.activeElement?.getAttribute('role') !== 'tab') view.focus();
  });
  scheduleRecovery(3000);
}

function reconfigure(force = false) {
  if (!view || !active.value) return;
  const d = dark.value, f = active.value.format, l = view.state.doc.length > LARGE_DOCUMENT_LIMIT;
  const w = sourceWrapping.value, lv = mode.value === 'live' && !l && isMarkdown.value, init = !appliedConfig.initialized;
  const effects = [];
  if (force || init || appliedConfig.dark !== d) effects.push(theme.reconfigure(editorAppearance(d)));
  if (force || init || appliedConfig.format !== f || appliedConfig.large !== l) effects.push(language.reconfigure(languageFor(f, view.state.doc.length)));
  if (force || init || appliedConfig.wrapping !== w) effects.push(wrapping.reconfigure(w ? EditorView.lineWrapping : []));
  if (force || init || appliedConfig.live !== lv || (lv && appliedConfig.dark !== d)) effects.push(live.reconfigure(lv ? liveMarkdownBlocks(d) : []));
  appliedConfig = { dark: d, format: f, large: l, wrapping: w, live: lv, initialized: true };
  if (effects.length) view.dispatch({ effects });
}

function changeMode(value: DisplayMode) {
  const target = active.value; captureScroll();
  const topAnchor = view?.posAtCoords({ x: view.contentDOM.getBoundingClientRect().left + 6, y: view.scrollDOM.getBoundingClientRect().top + 2 })
    ?? view?.lineBlockAtHeight(view.scrollDOM.scrollTop).from ?? 0;
  const formatLiveJson = value === 'live' && mode.value !== 'live' && isJson.value && !large.value && !!active.value?.state.doc.length;
  mode.value = value; if (active.value) active.value.mode = value;
  previewSync.reset(); reconfigure(); refreshDerived(); scheduleRecovery();
  void nextTick(() => {
    if (view && active.value === target && mode.value === value)
      view.dispatch({ effects: EditorView.scrollIntoView(Math.min(topAnchor, view.state.doc.length), { y: 'start', yMargin: 0 }) });
  });
  if (formatLiveJson) formatJson();
}

function refreshDerived() {
  const note = active.value;
  if (!note) return;
  const doc = note.state.doc; count.value = doc.length; previewSync.invalidate();
  const nextDirty = note.metaDirty || !doc.eq(note.savedDoc);
  if (note.dirty !== nextDirty) { note.dirty = nextDirty; touch(); }
  const clearAll = () => { if (headings.value.length) headings.value = []; if (preview.value) preview.value = ''; if (jsonRows.value.length) jsonRows.value = []; jsonValid.value = false; jsonPreviewText.value = ''; };
  const needMdPrev = mode.value === 'split' && isMarkdown.value, needOutline = isMarkdown.value && showOutline.value, needJson = mode.value === 'split' && isJson.value;
  if (doc.length > LARGE_DOCUMENT_LIMIT || (!needMdPrev && !needOutline && !needJson)) return clearAll();
  const text = doc.toString();
  const toOutline = (items: { title: string; level: number; line: number }[]) => buildOutline(items.map((h) => ({ title: h.title, level: h.level, from: doc.line(clampLine(doc, h.line)).from })));
  if (needMdPrev) {
    const parsed = parseMarkdownDocument(text);
    headings.value = needOutline ? toOutline(parsed.headings) : [];
    preview.value = parsed.blocks.map((b) => b.html).join('\n');
    void nextTick(() => { if (isMarkdown.value && markdownPreviewHost.value) hydrateDiagrams(markdownPreviewHost.value, dark.value); previewSync.highlight(); onSourceScroll(); });
  } else headings.value = needOutline ? toOutline(markdownHeadings(text)) : [];
  if (needJson) {
    const strict = !/\.jsonc$/i.test(note.name), res = buildJsonPreview(text, strict);
    jsonRows.value = res.rows; jsonValid.value = res.valid;
    jsonPreviewText.value = res.valid && jsonPreviewMode.value ? (jsonPreviewMode.value === 'compact' ? compactJsonc(text, strict) : formatJsonc(text, strict)) : '';
    void nextTick(() => { onSourceScroll(); });
  }
}

const newNote = () => { createNote(); notify('新建笔记'); };
const isUnusedStartupTab = (n: Note) =>
  n.path === null && n.name === '未命名1.txt' && n.format === 'txt' && !n.dirty && !n.metaDirty && !n.state.doc.length && undoDepth(n.state) === 0 && redoDepth(n.state) === 0;

function openNativeDoc(doc: NativeDocument, replaceUnused = false) {
  const existing = notes.value.find((n) => samePath(n.path, doc.path));
  if (existing) { existing.requiresSaveAs = false; existing.readOnly = doc.readOnly; selectNote(existing); return; }
  const placeholder = replaceUnused && notes.value.length === 1 && !closePrompt.value && !busy.value ? notes.value[0] : undefined;
  const shouldReplace = !!(placeholder && isUnusedStartupTab(placeholder));
  createNote(doc);
  if (shouldReplace && placeholder) removeNote(placeholder);
}

async function openFile() {
  if (!native) return notify('浏览器预览模式：本地打开与保存请使用桌面版');
  if (busy.value || closingWindow.value) return;
  busy.value = true; readOnlyVer++;
  try { const doc = await invokeNativeOpen(); if (doc) { openNativeDoc(doc); notify('文件已打开'); } }
  catch (e) { notify(`操作失败：${e}`, { error: true }); }
  finally { busy.value = false; if (pendingAssociated && !closingWindow.value) void openAssociatedFiles(); }
}

async function openAssociatedFiles() {
  if (closingWindow.value) return;
  if (busy.value || openingAssociated) { pendingAssociated = true; return; }
  openingAssociated = true;
  try {
    do {
      pendingAssociated = false;
      const res = await invoke<{ documents: NativeDocument[]; errors: string[] }>('native_take_open_requests');
      for (const doc of res.documents) if (doc.path) openNativeDoc(doc, true);
      if (res.errors.length) notify(`打开文件失败：${res.errors.join('；')}`, { error: true });
      else if (res.documents.length) notify('文件已打开');
    } while (pendingAssociated);
  } catch (e) { notify(`关联文件打开失败：${e}`, { error: true }); }
  finally { openingAssociated = false; }
}

async function saveNote(note = active.value, saveAs = false): Promise<boolean> {
  if (!note) return true;
  if (!native) { notify('浏览器预览模式无法保存本地文件，请使用桌面版', { error: true }); return false; }
  if (busy.value || closingWindow.value || !notes.value.includes(note)) return false;
  if (note.lineEnding === 'Mixed') { notify('混合换行：请先在设置中选择 LF、CRLF 或 CR，再保存', { error: true }); return false; }
  busy.value = true; readOnlyVer++;
  const savingDoc = note.state.doc, savingMetaVer = note.metaVersion, hadPath = note.path !== null, isSaveAs = saveAs || note.requiresSaveAs;
  try {
    const doc = await invokeNativeSave({ path: note.path, name: note.name, text: savingDoc.toString(), encoding: note.encoding, bom: note.bom, lineEnding: note.lineEnding, revision: note.revision, saveAs: isSaveAs });
    if (!doc || !notes.value.includes(note)) return false;
    const metaChanged = note.metaVersion !== savingMetaVer, savedName = doc.path?.split(/[\\/]/).pop() ?? note.name;
    const renamed = (isSaveAs || !hadPath) && savedName !== note.name;
    const nextBase = renamed ? formatForName(savedName) : note.baseFormat, nextFmt = renamed ? displayFormatFor(nextBase, note.state.doc.length) : note.format;
    const fmtChanged = nextFmt !== note.format, nextMode = fmtChanged ? defaultMode(nextFmt) : note.mode, stillMetaDirty = metaChanged && note.metaDirty;
    Object.assign(note, {
      path: doc.path, revision: doc.revision, readOnly: doc.readOnly, savedDoc: savingDoc, name: savedName,
      encoding: metaChanged ? note.encoding : doc.encoding, bom: metaChanged ? note.bom : doc.bom, lineEnding: metaChanged ? note.lineEnding : doc.lineEnding,
      baseFormat: nextBase, format: nextFmt, mode: nextMode, metaDirty: stillMetaDirty, dirty: stillMetaDirty || !note.state.doc.eq(savingDoc), requiresSaveAs: false,
    });
    if (note === active.value && fmtChanged) mode.value = nextMode;
    touch();
    if (note === active.value && fmtChanged) { reconfigure(); refreshDerived(); }
    scheduleRecovery();
    if (note.dirty) { notify('保存期间有新修改，请再次保存', { error: true }); return false; }
    notify('已保存到本机'); return true;
  } catch (e) { notify(`保存失败：${e}`, { error: true }); return false; }
  finally { busy.value = false; if (pendingAssociated && !closingWindow.value) void openAssociatedFiles(); }
}

async function refreshReadOnly() {
  if (!native || closingWindow.value || busy.value) return;
  const ver = ++readOnlyVer; let changed = false;
  await Promise.allSettled(notes.value.map(async (note) => {
    const path = note.path; if (!path) return;
    const ro = await invoke<boolean>('native_read_only', { path });
    if (ver === readOnlyVer && notes.value.includes(note) && note.path === path && note.readOnly !== ro) { note.readOnly = ro; changed = true; }
  }));
  if (changed) touch();
}
async function makeWritable(note: Note) {
  const path = note.path;
  if (!native || !path || !note.readOnly || busy.value) return;
  readOnlyVer++; busy.value = true;
  try {
    const ro = await invoke<boolean>('native_make_writable', { path });
    if (notes.value.includes(note) && note.path === path) { note.readOnly = ro; touch(); }
    notify(ro ? '文件仍为只读' : '文件已转为可写', { error: ro });
  } catch (e) { notify(`转为可写失败：${e}`, { error: true }); } finally { busy.value = false; }
}
async function exportFormat(format: 'docx' | 'pdf') {
  menu.value = null; const note = active.value;
  if (!note || !canExport.value || !native || !['docx', 'pdf'].includes(format))
    return notify(native ? '仅支持导出 100 万字符以内的 Markdown 文档' : '请使用桌面版导出本地文件', { error: true });
  const text = note.state.doc.toString(); busy.value = true;
  notify(format === 'pdf' ? '正在打开原生 PDF 打印预览…' : '正在生成 DOCX…');
  try {
    if (format === 'pdf') { await (await import('./export')).printMarkdownAsPdf(note.name, text); notify('已打开系统打印/保存 PDF 对话框'); }
    else {
      const bytes = await (await import('./export')).exportMarkdown(text, 'docx');
      const saved = await invoke<boolean>('native_export', bytes, { headers: { 'x-znote-name': encodeURIComponent(note.name), 'x-znote-format': 'docx' } });
      notify(saved ? '已导出 DOCX 到本机' : '已取消导出');
    }
  } catch (e) { notify(`导出失败：${e}`, { error: true }); } finally { busy.value = false; }
}

function startCloseQueue(ids: number[]) { closeQueue = [...ids]; advanceCloseQueue(); }
function advanceCloseQueue() {
  while (closeQueue.length) {
    const id = closeQueue.shift(), note = notes.value.find((n) => n.id === id);
    if (!note) continue;
    if (needsSave(note.path, note.dirty)) { closePrompt.value = { note }; return; }
    removeNote(note);
  }
}
const requestClose = (note: Note) => { if (!busy.value && !closingWindow.value && !closePrompt.value) startCloseQueue([note.id]); };
const revokePathIfUnused = (path: string | null, exclude?: Note) => {
  if (native && path && !notes.value.some((n) => n !== exclude && samePath(n.path, path))) void invoke('native_revoke_path', { path }).catch(() => {});
};
function removeNote(note: Note) {
  const idx = notes.value.indexOf(note), next = notes.value[idx - 1] ?? notes.value[idx + 1];
  notes.value = notes.value.filter((n) => n.id !== note.id);
  const omit = <T,>(rec: Record<number, T>) => { const { [note.id]: _, ...rest } = rec; return rest; };
  collapsedHeadings.value = omit(collapsedHeadings.value); jsonPreviewModes.value = omit(jsonPreviewModes.value); wrappingOverrides.value = omit(wrappingOverrides.value);
  revokePathIfUnused(note.path);
  if (!notes.value.length) createNote(); else if (activeId.value === note.id && next) selectNote(next);
  scheduleRecovery();
}
async function resolveClose(action: 'save' | 'discard' | 'cancel') {
  const prompt = closePrompt.value;
  if (!prompt || busy.value) return;
  if (action === 'cancel') { closeQueue = []; closePrompt.value = null; return; }
  if (action === 'save' && !(await saveNote(prompt.note))) return;
  if (action === 'discard' && native) { busy.value = true; const ok = await persistRecovery(prompt.note.id, true); busy.value = false; if (!ok) return; }
  closePrompt.value = null; removeNote(prompt.note); advanceCloseQueue();
}

function formatJson() {
  const note = active.value;
  if (!note || busy.value || note.format !== 'json') return;
  if (note.state.doc.length > LARGE_DOCUMENT_LIMIT) return notify('大文件模式下暂不格式化');
  formatWorker.submit(note, 'format');
}
const transformJson = (op: 'escape' | 'unescape') => { const n = active.value; if (n && !busy.value && n.format === 'json' && mode.value === 'split' && !large.value) formatWorker.submit(n, op); };
function setJsonPreviewMode(val: 'compact' | 'expanded') {
  const note = active.value;
  if (!note || !jsonValid.value || note.format !== 'json') return;
  jsonPreviewModes.value = { ...jsonPreviewModes.value, [note.id]: jsonPreviewMode.value === val ? undefined : val };
  refreshDerived();
}
function updateCsvOptions(changes: Partial<CsvOptions>) { if (active.value?.format === 'csv') { active.value.csvOptions = { ...active.value.csvOptions, ...changes }; touch(); refreshDerived(); scheduleRecovery(); } }
function setMarkdownWidth(width: MarkdownWidth) { if (active.value?.format === 'markdown') { active.value.markdownWidth = width; touch(); scheduleRecovery(); void nextTick(() => view?.requestMeasure()); } }

function displayAs(format: Exclude<NoteFormat, 'txt'>) {
  const note = active.value; menu.value = null;
  if (!note || displayMenuState(note.path) !== 'enabled') return;
  const resolved = displayFormatFor(format, note.state.doc.length);
  Object.assign(note, { baseFormat: format, format: resolved, version: note.version + 1 });
  touch(); changeMode(defaultMode(resolved));
  notify(resolved !== format ? '文档超过 100 万字符，已保持 TXT 显示' : `显示为 ${resolved === 'markdown' ? 'Markdown' : resolved.toUpperCase()}`);
}
function changeFormat(format: Exclude<NoteFormat, 'txt'>) {
  const note = active.value; menu.value = null;
  if (!note || conversionMenuState(note.path) !== 'enabled' || (formatForName(note.name) === format && note.path === null)) return;
  const oldPath = note.path, resolved = displayFormatFor(format, note.state.doc.length);
  Object.assign(note, {
    baseFormat: format, format: resolved, name: note.name.replace(/\.[^.]+$/, '') + { markdown: '.md', json: '.json', csv: '.csv' }[format],
    version: note.version + 1, metaVersion: note.metaVersion + 1, metaDirty: true, dirty: true,
    ...(oldPath ? { path: null, revision: null, readOnly: false, requiresSaveAs: false } : {}),
  });
  revokePathIfUnused(oldPath, note); touch(); changeMode(defaultMode(resolved));
  const label = format === 'markdown' ? 'Markdown' : format.toUpperCase();
  notify(resolved !== format ? `已切换为 ${label}（超过 100 万字符，以 TXT 显示）` : `已切换为 ${label}`);
  if (resolved === 'json' && note.state.doc.length && !/\.jsonc$/i.test(note.name)) formatJson();
}
function updateNoteMeta(patch: Partial<Pick<Note, 'encoding' | 'bom' | 'lineEnding'>>, msg: string) {
  if (!active.value) return;
  Object.assign(active.value, patch, { dirty: true, metaDirty: true, version: active.value.version + 1, metaVersion: active.value.metaVersion + 1 });
  touch(); scheduleRecovery(); notify(msg);
}
const setEncoding = (v: string) => updateNoteMeta({ encoding: v, bom: v.startsWith('UTF-16') }, `保存时使用 ${v}`);
const setLineEnding = (v: string) => updateNoteMeta({ lineEnding: v }, `保存时统一换行为 ${v}`);

function searchPanel(replace = false) {
  menu.value = null; if (!view) return;
  if (isCsv.value && mode.value === 'live') changeMode('source');
  openSearchPanel(view); decorateSearchPanel(view);
  void nextTick(() => { view?.requestMeasure(); view?.dom.querySelector<HTMLInputElement>(replace ? '.cm-search input[name="replace"]' : '.cm-search input[name="search"]')?.focus(); });
}
async function clipboardAction(action: 'copy' | 'cut' | 'paste') {
  menu.value = null;
  if (view && active.value && !busy.value && !closingWindow.value) await editorClipboard(action, active.value);
}

async function persistRecovery(excludeId?: number, sync = true): Promise<boolean> {
  if (!native) return true;
  if (!sessionReady || recoveryLoadFailed) { notify('原会话读取失败，未覆盖恢复文件；请先保存文档', { error: true }); return false; }
  clearTimeout(recoveryTimer); captureScroll();
  const remaining = notes.value.filter((n) => n.id !== excludeId);
  const pendingBlobs: { id: string; payload: string; onDone: () => void }[] = [], activeBlobs: string[] = [];
  const sessionNotes: SessionNote[] = remaining.map((n) => {
    let editorBlobId: string | null = null, editor: SessionNote['editor'];
    if (n.state.doc.length >= INLINE_BLOB_THRESHOLD) {
      editorBlobId = n.blobId ?? (n.blobId = `ed_${blobKeySeed}_${++blobCounter}`); activeBlobs.push(editorBlobId);
      if (n.persistedBlobVersion !== n.version) {
        const snap = n.version;
        pendingBlobs.push({ id: editorBlobId, payload: JSON.stringify(serializeEditor(n.state)), onDone: () => { n.persistedBlobVersion = snap; } });
      }
      editor = { doc: '', selection: n.state.selection.toJSON() } as SessionNote['editor'];
    } else editor = serializeEditor(n.state);
    let saved: string | null = null, savedBlobId: string | null = null;
    if (!n.state.doc.eq(n.savedDoc)) {
      if (n.savedDoc.length >= INLINE_BLOB_THRESHOLD) {
        savedBlobId = `${n.blobId ?? (n.blobId = `ed_${blobKeySeed}_${++blobCounter}`)}_saved`; activeBlobs.push(savedBlobId);
        const key = `${n.revision ?? ''}:${n.savedDoc.length}`;
        if (n.persistedSavedKey !== key) pendingBlobs.push({ id: savedBlobId, payload: n.savedDoc.toString(), onDone: () => { n.persistedSavedKey = key; } });
      } else saved = n.savedDoc.toString();
    }
    return {
      path: n.path, encoding: n.encoding, bom: n.bom, lineEnding: n.lineEnding, revision: n.revision, name: n.name,
      format: n.format, mode: n.mode, markdownWidth: n.markdownWidth, editor, saved,
      ...(editorBlobId ? { editorBlobId } : {}), ...(savedBlobId ? { savedBlobId } : {}),
      dirty: n.dirty, metaDirty: n.metaDirty, requiresSaveAs: n.requiresSaveAs, csvOptions: { ...n.csvOptions },
      csvColumnWidths: [...n.csvColumnWidths], scrollTop: n.scrollTop, scrollLeft: n.scrollLeft,
      previewScrollTop: n.previewScrollTop, collapsedHeadings: collapsedHeadings.value[n.id] ?? [],
    };
  });
  const data: Session = { version: 1, activeIndex: Math.max(0, remaining.findIndex((n) => n.id === activeId.value)), outlineCollapsed: outlineCollapsed.value, notes: sessionNotes };
  const json = JSON.stringify(data);
  if (json.length > 256 * 1024 * 1024) { notify('会话超过 256 MiB，无法安全退出；请保存并关闭部分标签', { error: true }); return false; }
  const activePaths = remaining.map((n) => n.path).filter((p): p is string => !!p);
  let ok = true;
  recoveryWrite = recoveryWrite.then(async () => {
    for (const b of pendingBlobs) { await writeRecoveryBlob(b.id, b.payload, sync); b.onDone(); }
    await invoke('recovery_save', { data: json, activePaths, activeBlobs, sync });
  }).catch((e) => { ok = false; notify(`会话保存失败：${e}`, { error: true }); });
  await recoveryWrite; return ok;
}

function scheduleRecovery(delay = 1500) {
  if (!native || !sessionReady || recoveryLoadFailed || closingWindow.value) return;
  clearTimeout(recoveryTimer); recoveryTimer = setTimeout(() => { void persistRecovery(undefined, false); }, delay);
}
watch(outlineCollapsed, () => scheduleRecovery());
watch(showOutline, (v) => { if (v && isMarkdown.value && !headings.value.length) refreshDerived(); });

async function persistAndClose() {
  if (closingWindow.value) return;
  if (busy.value || openingAssociated) return notify('请等待当前文件操作完成后再退出', { error: true });
  const doExit = () => (isMac ? exit(0) : getCurrentWindow().destroy());
  if (recoveryLoadFailed) {
    if (notes.value.some((n) => n.dirty || (n.path === null && n.state.doc.length > 0)) && !recoveryCloseWarned) {
      recoveryCloseWarned = true; return notify('原会话读取失败，未覆盖恢复文件；请先保存未保存文档，或再次关闭以直接退出', { error: true });
    }
    closingWindow.value = true;
    try { await doExit(); } catch (e) { notify(`退出失败：${e}`, { error: true }); } finally { closingWindow.value = false; }
    return;
  }
  closingWindow.value = true;
  view?.dispatch({ effects: editability.reconfigure([EditorView.editable.of(false), EditorState.readOnly.of(true)]) });
  try { if (await persistRecovery(undefined, true)) await doExit(); }
  catch (e) { notify(`退出失败：${e}`, { error: true }); }
  finally { closingWindow.value = false; view?.dispatch({ effects: editability.reconfigure([]) }); }
}

function shortcuts(e: KeyboardEvent) {
  if (closingWindow.value) { e.preventDefault(); return; }
  if (closePrompt.value) { if (e.key === 'Escape') { e.preventDefault(); void resolveClose('cancel'); } if (e.ctrlKey || e.metaKey) e.preventDefault(); return; }
  if (e.key === 'Escape') {
    if (focusMode.value && !settings.value && !aboutOpen.value && !menu.value && !context.value && !(view && searchPanelOpen(view.state))) toggleFocusMode();
    menu.value = settings.value = null; aboutOpen.value = false;
  }
  if (settings.value || aboutOpen.value || !(e.ctrlKey || e.metaKey)) return;
  const k = e.key.toLowerCase();
  if (isMac && e.metaKey && !e.altKey) {
    if (k === ',') { e.preventDefault(); menu.value = null; settings.value = 'general'; return; }
    if (k === 'q') { e.preventDefault(); if (native) void persistAndClose(); return; }
    if (k === 'h') return;
  }
  if (k === 'enter' && e.shiftKey) { e.preventDefault(); toggleFocusMode(); return; }
  if (k === 'f' || k === 'h') { e.preventDefault(); searchPanel(k === 'h'); return; }
  if (!['n', 'o', 's', 'w'].includes(k)) return;
  e.preventDefault(); if (busy.value) return;
  if (k === 'n') newNote(); else if (k === 'o') void openFile(); else if (k === 's') void saveNote(active.value, e.shiftKey); else if (k === 'w' && active.value) requestClose(active.value);
}

onMounted(async () => {
  restoreLayoutPrefs(); window.addEventListener('resize', resizeLayout);
  if (native) {
    const [verRes, , resRes] = await Promise.allSettled([getVersion(), syncMaximized(), getCurrentWindow().onResized(() => { void syncMaximized(); })]);
    if (resRes.status === 'fulfilled') trackCleanup(resRes.value);
    if (isDisposed) return;
    if (verRes.status === 'fulfilled') appVersion.value = verRes.value;
    try {
      const raw = await invoke<unknown>('recovery_load');
      if (isDisposed) return;
      const session = parseSession(typeof raw === 'string' ? JSON.parse(raw) : raw);
      if (session) {
        const restored = await Promise.all(session.notes.map(async (doc) => {
          let editorData = doc.editor, savedText = doc.saved;
          if (doc.editorBlobId) { const b = await readRecoveryBlob(doc.editorBlobId); if (b) editorData = JSON.parse(b) as SessionNote['editor']; }
          if (doc.savedBlobId) { const b = await readRecoveryBlob(doc.savedBlobId); if (b !== null) savedText = b; }
          const baseFormat = doc.path ? formatForName(doc.name) : doc.format, clampedFmt = displayFormatFor(baseFormat, editorData.doc.length);
          const state = stateFor(editorData.doc, clampedFmt, 'source', editorData);
          const savedDoc = savedText === null ? state.doc : Text.of(savedText.split(/\r\n|\r|\n/));
          return {
            ...doc, readOnly: false, baseFormat, format: clampedFmt, mode: clampedFmt !== doc.format ? ('source' as const) : doc.mode,
            dirty: doc.metaDirty || !state.doc.eq(savedDoc), id: nextId++, state, savedDoc, version: 0, metaVersion: 0,
            blobId: doc.editorBlobId ?? undefined, persistedBlobVersion: doc.editorBlobId ? 0 : undefined,
            persistedSavedKey: doc.savedBlobId ? `${doc.revision ?? ''}:${savedDoc.length}` : undefined,
          };
        }));
        const names = restored.map((n) => n.name), seen = new Set<string>();
        for (const n of restored) {
          if (n.path === null && /^未命名\d*\./.test(n.name) && (/^未命名\./.test(n.name) || seen.has(n.name))) {
            n.name = nextUntitledName(names).replace(/\.txt$/, n.name.slice(n.name.lastIndexOf('.'))); names.push(n.name);
          }
          seen.add(n.name);
        }
        notes.value = restored;
        for (const n of restored) collapsedHeadings.value[n.id] = n.collapsedHeadings;
        outlineCollapsed.value = session.outlineCollapsed;
        const selected = restored[session.activeIndex] ?? restored[0];
        if (selected) { activeId.value = selected.id; mode.value = selected.mode; notify(`已恢复 ${restored.length} 个标签`); }
      }
    } catch (e) { recoveryLoadFailed = true; notify(`会话读取失败，已保留原恢复文件：${e}`, { error: true }); }
  }
  if (isDisposed) return;
  if (!notes.value.length) createNote();
  view = new EditorView({ state: active.value!.state, parent: host.value });
  view.scrollDOM.addEventListener('scroll', onSourceScroll); selectNote(active.value!);
  window.addEventListener('keydown', shortcuts); sessionReady = true;
  if (native) {
    trackCleanup(await getCurrentWindow().onCloseRequested(async (e) => { e.preventDefault(); await persistAndClose(); }));
    if (isDisposed) return;
    trackCleanup(await listen('associated-file-open', () => { void openAssociatedFiles(); }));
    if (isDisposed) return;
    if (isMac) {
      trackCleanup(await listen<string>('native-menu-action', ({ payload }) => {
        if (payload === 'quit') void persistAndClose();
        if (payload === 'settings' && !closingWindow.value) { menu.value = null; settings.value = 'general'; }
        if (payload === 'about' && !closingWindow.value) { menu.value = null; aboutOpen.value = true; }
        if (!busy.value && !closingWindow.value && !settings.value && !aboutOpen.value && !closePrompt.value && view) {
          if (payload === 'close-tab' && active.value) requestClose(active.value);
          if (payload === 'undo' || payload === 'redo') { if (view.hasFocus) (payload === 'undo' ? undo : redo)(view); else document.execCommand(payload); }
        }
      }));
      if (isDisposed) return;
    }
    void invoke('native_frontend_ready').catch(() => {});
    await openAssociatedFiles(); if (isDisposed) return;
    await refreshReadOnly(); if (isDisposed) return;
    window.addEventListener('focus', refreshReadOnly); scheduleRecovery();
  }
});

onBeforeUnmount(() => {
  isDisposed = true; readOnlyVer++; gutterObserver?.disconnect();
  view?.scrollDOM.removeEventListener('scroll', onSourceScroll); view?.destroy(); formatWorker.dispose();
  for (const fn of cleanups.splice(0)) fn();
  clearTimeout(refreshTimer); clearTimeout(recoveryTimer); disposeLayoutPrefs();
  window.removeEventListener('keydown', shortcuts); window.removeEventListener('resize', resizeLayout); window.removeEventListener('focus', refreshReadOnly);
});
</script>

<template>
  <div class="app" :class="{ dark, 'focus-mode': focusMode, macos: isMac }" :style="documentFontStyle" :inert="closingWindow" @contextmenu.capture="onContextMenu" @mousedown.capture="onContextPointer" @pointerdown="onAppPointerDown">
    <AppTitlebar
      :menu="menu" :modifier-label="modifierLabel" :is-mac="isMac" :native="native" :maximized="maximized" :busy="busy" :large="large" :can-export="canExport" :focus-mode="focusMode" :source-wrapping="sourceWrapping" :display-menu="displayMenu" :conversion-menu="conversionMenu" :is-markdown="isMarkdown" :is-csv="isCsv" :checking-update="checkingUpdate" :downloading-update="downloadingUpdate" :update-progress="updateProgress" :app-version="appVersion" :active-name="active?.name ?? 'zNote'" :active-needs-save="!!(active && needsSave(active.path, active.dirty))"
      @toggle-menu="menu = menu === $event ? null : $event" @close-menu="menu = null" @new-note="newNote" @open-file="openFile" @save-note="saveNote(active, $event)" @export-format="exportFormat" @clipboard="clipboardAction" @search-panel="searchPanel()" @toggle-focus="toggleFocusMode" @toggle-wrapping="toggleWrapping" @display-as="displayAs" @change-format="changeFormat" @open-settings="settings = $event" @check-updates="checkUpdates" @open-about="aboutOpen = true" @minimize="getCurrentWindow().minimize()" @toggle-maximize="toggleMaximized" @close-window="native && void getCurrentWindow().close()"
    />
    <div class="app-body">
      <DocumentOutline v-if="showOutline" :style="{ width: `${effectiveSidebarWidth}px` }" :headings="headings" :current-key="currentHeadingKey" :collapsed="collapsedHeadings[activeId] ?? []" @toggle="toggleHeading" @select="goToHeading" />
      <DesktopSplitter v-if="showOutline" :model-value="effectiveSidebarWidth" :min="160" :max="sidebarMax" :reset-value="246" label="文档大纲宽度" @update:model-value="setSidebarWidth" />
      <main>
        <DocumentTabs :notes="notes" :active-id="activeId" :mode="mode" @select="selectNote" @close="requestClose" @create="newNote" @mode="changeMode" />
        <div class="writing-area" :style="{ '--source-width': `${effectiveSplitPercent}%` }" :class="[{ split: isSplit, live: mode === 'live' && isMarkdown, reading: (currentFormat === 'txt' && !isStructuredText) || isMarkdown, structured: isJson || isCsv || isStructuredText }, isMarkdown ? `markdown-width-${active?.markdownWidth ?? 'standard'}` : '']">
          <div class="source-pane" v-show="!(mode === 'live' && isCsv)">
            <div v-if="mode === 'split' && !large && isJson" class="json-float-actions" aria-label="JSON 源码操作">
              <button title="将整份源码转为 JSON 字符串" :disabled="busy || !count" @click="transformJson('escape')">转义</button>
              <button title="将完整 JSON 字符串去除一层转义" :disabled="busy || !count" @click="transformJson('unescape')">去除转义</button>
            </div>
            <div ref="host" class="editor-host"></div>
          </div>
          <DesktopSplitter v-if="isSplit" :model-value="effectiveSplitPercent" :min="splitMin" :max="100 - splitMin" :reset-value="50" :step="1" unit="percent" :pixels-per-unit="writingWidth / 100" label="编辑与预览比例" @update:model-value="setSplitPercent" />
          <article v-if="mode === 'split' && !large && isMarkdown" ref="markdownPreviewHost" class="preview" aria-label="Markdown 预览" @scroll="onPreviewScroll" @click.prevent="onPreviewClick" @auxclick.prevent v-html="preview"></article>
          <JsonPreviewPane v-if="mode === 'split' && !large && isJson" ref="jsonPreviewPane" :rows="jsonRows" :valid="jsonValid" :preview-mode="jsonPreviewMode" :preview-text="jsonPreviewText" :font-size="documentFontSize" :selected-index="jsonSelectedIndex" @set-mode="setJsonPreviewMode" @scroll="onPreviewScroll" @click="onPreviewClick" />
          <CsvPreview v-if="mode !== 'source' && isCsv && active && csvDocument" :key="activeId" ref="csvPreview" :document-id="activeId" :doc="csvDocument" :options="active.csvOptions" :widths="active.csvColumnWidths" :font-size="documentFontSize" :selected-line="csvSelectedLine" :scroll-top="active.previewScrollTop" :style="mode === 'live' ? { borderLeft: 'none' } : undefined" @widths="setCsvWidths" @locate="locateCsvLine" @scroll="onCsvScroll" @context="showContext" @copy="copyText" @error="notify($event, { error: true })" />
        </div>
        <AppFooter :is-markdown="isMarkdown" :is-csv="isCsv" :focus-mode="focusMode" :outline-collapsed="outlineCollapsed" :gutter-width="gutterWidth" :large="large" :busy="busy" :mode="mode" :position="position" :count="count" :encoding="active?.encoding" @toggle-outline="outlineCollapsed = !outlineCollapsed" @encoding="setEncoding" />
      </main>
    </div>
    <div v-if="toast" class="status-toast" :class="{ error: toastError }" :role="toastError ? 'alert' : 'status'"><span>{{ toast }}</span><button class="dismiss-toast" aria-label="关闭提示" @click="dismissToast"><X :size="15" /></button></div>
    <AppTooltip />
    <AppDialog v-if="aboutOpen" title="关于 zNote" panel-class="settings-modal about-modal" @close="aboutOpen = false" @restore-focus="view?.focus()">
      <div class="about-brand"><img src="/znote.svg" alt="" width="44" height="44" /><div><strong>zNote</strong><span>版本 {{ appVersion }} · {{ isMac ? 'macOS arm64' : 'Windows x64' }}</span></div></div>
      <p>GNU GPL v3.0</p>
    </AppDialog>
    <SettingsDialog v-if="settings" :kind="settings" :dark="dark" :font-size="documentFontSize" :encoding="active?.encoding" :line-ending="active?.lineEnding" :markdown-width="active?.markdownWidth" :csv-options="active?.csvOptions" @close="settings = null" @restore-focus="view?.focus()" @theme="setTheme" @font-size="setDocumentFontSize" @encoding="setEncoding" @line-ending="setLineEnding" @markdown-width="setMarkdownWidth" @csv-options="updateCsvOptions" />
    <AppDialog v-if="closePrompt" :key="closePrompt.note.id" title="保存更改？" labelled-by="close-title" :header="false" :dismissible="false" :busy="busy" @close="resolveClose('cancel')" @restore-focus="view?.focus()">
      <h2 id="close-title">保存更改？</h2>
      <p>“{{ closePrompt.note.name }}”尚未保存。</p>
      <div><button :disabled="busy" @click="resolveClose('cancel')">取消</button><button :disabled="busy" @click="resolveClose('discard')">不保存</button><button class="primary" :disabled="busy" @click="resolveClose('save')">{{ busy ? '保存中…' : '保存并关闭' }}</button></div>
    </AppDialog>
    <ContextMenu v-if="context" :x="context.x" :y="context.y" :items="context.items" @close="dismissContext" />
  </div>
</template>
