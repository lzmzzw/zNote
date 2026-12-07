<script setup lang="ts">
import 'katex/dist/katex.min.css';
import { computed, onMounted, onBeforeUnmount, ref, shallowRef, watch, nextTick } from 'vue';
import { EditorState, Compartment, Text } from '@codemirror/state';
import { multipleSelection } from './editor/multi-selection';
import { EditorView, keymap, lineNumbers, highlightActiveLine, drawSelection } from '@codemirror/view';
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  undo,
  redo,
  undoDepth,
  redoDepth,
} from '@codemirror/commands';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { search, searchKeymap, openSearchPanel, searchPanelOpen } from '@codemirror/search';
import { bracketMatching } from '@codemirror/language';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { getVersion } from '@tauri-apps/api/app';
import { exit } from '@tauri-apps/plugin-process';
import { listen } from '@tauri-apps/api/event';
import { X } from 'lucide-vue-next';
import { renderMarkdown, markdownHeadings } from './preview';
import { buildOutline, visibleOutline, type OutlineNode } from './outline';
import { defaultCsvOptions, type CsvOptions } from './csv-options';
import { buildJsonPreview, type JsonPreviewRow } from './json-preview';
import { compactJsonc, formatJsonc } from './format';
import { liveMarkdownBlocks } from './live-markdown';
import { hydrateDiagrams } from './diagram';
import { conversionMenuState, displayMenuState, needsSave, nextUntitledName } from './note-file';
import { parseSession, serializeEditor, restoreEditor, type Session, type SessionNote } from './session';
import { createPreviewSync } from './editor/preview-sync';
import { editorAppearance, languageFor, editorPhrases } from './editor/config';
import {
  clampLine,
  clampPos,
  defaultMode,
  displayFormatFor,
  formatForName,
  LARGE_DOCUMENT_LIMIT,
  type NativeDocument,
  type SavedNativeDocument,
  type Note,
  type NoteFormat,
  type DisplayMode,
  type MarkdownWidth,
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

function samePath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return isMac ? a === b : a.toLowerCase() === b.toLowerCase();
}

const notes = shallowRef<Note[]>([]);
const activeId = ref(0);
let nextId = 1;
const active = computed(() => notes.value.find((n) => n.id === activeId.value));
const displayMenu = computed(() => displayMenuState(active.value?.path ?? null));
const conversionMenu = computed(() => conversionMenuState(active.value?.path ?? null));
const host = ref<HTMLElement>();
let view: EditorView | undefined;
const mode = ref<DisplayMode>('live');
const busy = ref(false);
const position = ref('行 1，列 1');
const count = ref(0);
const menu = ref<MenuName>(null);
const settings = ref<'general' | 'markdown' | 'csv' | null>(null);
const aboutOpen = ref(false);
const outlineCollapsed = ref(false);
const closingWindow = ref(false);

// Note 元数据是非深层响应式的，需直接订阅标签数组的刷新。
const currentFormat = computed(() => notes.value.find((note) => note.id === activeId.value)?.format);
const isStructuredText = computed(
  () => currentFormat.value === 'txt' && /\.(?:ya?ml|toml|xml|html|css|js|ts|rs|sql)$/i.test(active.value?.name ?? ''),
);
const isCsv = computed(() => currentFormat.value === 'csv');
const isMarkdown = computed(() => currentFormat.value === 'markdown');
const isJson = computed(() => currentFormat.value === 'json');
const large = computed(
  () => (notes.value.find((note) => note.id === activeId.value)?.state.doc.length ?? 0) > LARGE_DOCUMENT_LIMIT,
);
const isSplit = computed(
  () => mode.value === 'split' && (isCsv.value || (!large.value && (isMarkdown.value || isJson.value))),
);
const canExport = computed(() => !busy.value && !large.value && isMarkdown.value);

const preview = ref('');
const headings = shallowRef<OutlineNode[]>([]);
const cursorOffset = ref(0);
const collapsedHeadings = ref<Record<number, string[]>>({});
const allHeadings = computed(() => visibleOutline(headings.value, new Set()));
const visibleHeadings = computed(() =>
  visibleOutline(headings.value, new Set(collapsedHeadings.value[activeId.value] ?? [])),
);
const currentHeadingKey = computed(() => {
  const all = allHeadings.value;
  if (!all.length) return undefined;
  let low = 0;
  let high = all.length - 1;
  let matched = -1;
  const offset = cursorOffset.value;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (all[mid].from <= offset) {
      matched = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (matched < 0) return undefined;
  const current = all[matched];
  const visible = visibleHeadings.value;
  for (let i = visible.length - 1; i >= 0; i--) {
    const heading = visible[i];
    if (current.key === heading.key || current.key.startsWith(`${heading.key}/`)) return heading.key;
  }
  return undefined;
});

const gutterWidth = ref(37);
let gutterObserver: ResizeObserver | undefined;
function observeGutter() {
  gutterObserver?.disconnect();
  const gutters = view?.dom.querySelector<HTMLElement>('.cm-gutters');
  if (!gutters) return;
  const measure = () => {
    gutterWidth.value = Math.max(37, gutters.getBoundingClientRect().width);
  };
  gutterObserver = new ResizeObserver(measure);
  gutterObserver.observe(gutters);
  measure();
}

const markdownPreviewHost = ref<HTMLElement>();
const jsonPreviewPane = ref<InstanceType<typeof JsonPreviewPane>>();
const getPreviewEl = () => markdownPreviewHost.value ?? jsonPreviewPane.value?.element;
const previewSync = createPreviewSync(() => view, getPreviewEl);

const {
  dark,
  documentFontSize,
  focusMode,
  maximized,
  sidebarMax,
  effectiveSidebarWidth,
  showOutline,
  writingWidth,
  splitMin,
  effectiveSplitPercent,
  documentFontStyle,
  toast,
  toastError,
  notify,
  dismissToast,
  setSidebarWidth,
  setSplitPercent,
  resizeLayout,
  toggleFocusMode,
  setDocumentFontSize,
  setTheme,
  restoreLayoutPrefs,
  syncMaximized,
  toggleMaximized,
  disposeLayoutPrefs,
} = useLayoutPrefs({
  native,
  isMarkdown,
  outlineCollapsed,
  onLayoutChanged: () => {
    previewSync.invalidate();
    void nextTick(() => view?.requestMeasure());
  },
  onThemeChanged: () => {
    reconfigure();
    refreshDerived();
  },
  onFocusEditor: () => view?.focus(),
  onRequestMeasure: () => view?.requestMeasure(),
  onCloseMenu: () => {
    menu.value = null;
  },
});

const { appVersion, checkingUpdate, updateProgress, downloadingUpdate, checkUpdates } = useUpdater({
  native,
  busy,
  closingWindow,
  notify,
  persistRecovery: () => persistRecovery(undefined, true),
});

const csvPreview = ref<InstanceType<typeof CsvPreview>>();
const csvDocument = computed(() => notes.value.find((note) => note.id === activeId.value)?.state.doc);
const csvSelectedLine = computed(
  () => csvDocument.value?.lineAt(Math.min(cursorOffset.value, csvDocument.value.length)).number ?? 1,
);

const jsonRows = shallowRef<JsonPreviewRow[]>([]);
const jsonValid = ref(false);
const jsonPreviewText = ref('');
const jsonPreviewModes = ref<Record<number, 'compact' | 'expanded' | undefined>>({});
const jsonPreviewMode = computed(() => jsonPreviewModes.value[activeId.value]);

const theme = new Compartment();
const language = new Compartment();
const live = new Compartment();
const editability = new Compartment();
const wrapping = new Compartment();
const wrappingOverrides = ref<Record<number, boolean>>({});
const sourceWrapping = computed(() => wrappingOverrides.value[activeId.value] ?? !large.value);

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
let recoveryWrite: Promise<unknown> = Promise.resolve();
let sessionReady = false;
let recoveryLoadFailed = false;
let restoringScroll = false;
let scrollRestoreToken = 0;
let isDisposed = false;
let unlisten: (() => void) | undefined;
let unlistenAssociated: (() => void) | undefined;
let unlistenMenu: (() => void) | undefined;
let unlistenResize: (() => void) | undefined;
let openingAssociated = false;
let pendingAssociated = false;
const closePrompt = shallowRef<{ note: Note } | null>(null);
let closeQueue: number[] = [];

function touch() {
  notes.value = [...notes.value];
}

const formatWorker = useFormatWorker({
  notes,
  active,
  closingWindow,
  modifierLabel,
  getView: () => view,
  notify,
  touch,
  scheduleRecovery,
});

const { context, showContext, dismissContext, copyText, onContextPointer, editorClipboard, onContextMenu } =
  useContextMenu({
    notes,
    active,
    busy,
    closingWindow,
    menu,
    settings,
    headings,
    collapsedHeadings,
    jsonRows,
    jsonValid,
    jsonPreviewMode,
    jsonPreviewText,
    getView: () => view,
    getCsvContextMenu: (event) => csvPreview.value?.contextMenu(event) ?? false,
    notify,
    locateSource,
    openFile,
    saveNote,
    makeWritable,
    startCloseQueue,
    searchPanel,
    scheduleRecovery,
  });

function toggleHeading(key: string) {
  const collapsed = new Set(collapsedHeadings.value[activeId.value] ?? []);
  if (collapsed.has(key)) collapsed.delete(key);
  else collapsed.add(key);
  collapsedHeadings.value = { ...collapsedHeadings.value, [activeId.value]: [...collapsed] };
  scheduleRecovery();
}

function goToHeading(heading: OutlineNode) {
  view?.dispatch({ selection: { anchor: Math.min(heading.from, view.state.doc.length) }, scrollIntoView: true });
  view?.focus();
}

function setCsvWidths(widths: number[]) {
  if (!active.value) return;
  active.value.csvColumnWidths = widths;
  touch();
  scheduleRecovery();
}

function locateCsvLine(line: number) {
  if (active.value) locateSource(active.value, active.value.state.doc.line(clampLine(active.value.state.doc, line)).from);
}

function onCsvScroll(top: number, line: number) {
  if (!active.value) return;
  active.value.previewScrollTop = top;
  scheduleRecovery(3000);
  if (mode.value !== 'split' || !view || restoringScroll) return;
  const editor = view;
  editor.requestMeasure({
    read: () => editor.lineBlockAt(editor.state.doc.line(clampLine(editor.state.doc, line)).from).top,
    write: (height) => {
      if (view === editor && isCsv.value && mode.value === 'split') editor.scrollDOM.scrollTop = height;
    },
  });
}

function toggleWrapping() {
  wrappingOverrides.value = { ...wrappingOverrides.value, [activeId.value]: !sourceWrapping.value };
  reconfigure();
}

function locateSource(note: Note, from: number) {
  if (!notes.value.includes(note)) return;
  if (active.value !== note) selectNote(note);
  if (note.format === 'csv' && mode.value === 'live') changeMode('source');
  view?.dispatch({ selection: { anchor: clampPos(note.state.doc, from) }, scrollIntoView: true });
  view?.focus();
}

function captureScroll() {
  const note = active.value;
  if (!note || !view) return;
  note.scrollTop = view.scrollDOM.scrollTop;
  note.scrollLeft = view.scrollDOM.scrollLeft;
  const previewEl = getPreviewEl();
  note.previewScrollTop = previewEl?.scrollTop ?? note.previewScrollTop;
}

function onSourceScroll() {
  if (restoringScroll) return;
  captureScroll();
  scheduleRecovery(3000);
  if (mode.value === 'split' && isCsv.value && view) {
    const from = view.lineBlockAtHeight(view.scrollDOM.scrollTop).from;
    void csvPreview.value?.scrollToLine(view.state.doc.lineAt(from).number);
  } else if (mode.value === 'split') previewSync.sourceToPreview();
}

function onPreviewScroll() {
  if (restoringScroll) return;
  captureScroll();
  scheduleRecovery(3000);
  previewSync.previewToSource();
}

function onPreviewClick(event: MouseEvent) {
  const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-source-start]') : null;
  if (!target || !view) return;
  const doc = view.state.doc;
  const line = clampLine(doc, Number(target.dataset.sourceStart));
  const anchor =
    target.dataset.sourceFrom === undefined ? doc.line(line).from : clampPos(doc, Number(target.dataset.sourceFrom));
  if (isCsv.value && mode.value === 'live') changeMode('source');
  view.dispatch({ selection: { anchor }, scrollIntoView: true });
  void nextTick(() => {
    view?.requestMeasure();
    view?.focus();
  });
}

function stateFor(text: string, format: NoteFormat, tabMode: DisplayMode, editor?: SessionNote['editor']) {
  const effectiveFormat = displayFormatFor(format, text.length);
  const config = {
    doc: text,
    extensions: [
      EditorState.phrases.of(editorPhrases),
      history(),
      drawSelection(),
      multipleSelection(),
      wrapping.of(text.length <= LARGE_DOCUMENT_LIMIT ? EditorView.lineWrapping : []),
      lineNumbers(),
      highlightActiveLine(),
      bracketMatching(),
      closeBrackets(),
      search({ top: true }),
      keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
      theme.of(editorAppearance(dark.value)),
      language.of(languageFor(effectiveFormat, text.length)),
      live.of(
        tabMode === 'live' && effectiveFormat === 'markdown' && text.length <= LARGE_DOCUMENT_LIMIT
          ? liveMarkdownBlocks(dark.value)
          : [],
      ),
      EditorView.updateListener.of((u) => {
        const note = active.value;
        if (!note) return;
        note.state = u.state;
        if (u.docChanged) {
          const nextFormat = displayFormatFor(note.format, u.state.doc.length);
          const formatChanged = nextFormat !== note.format;
          if (formatChanged) {
            note.format = nextFormat;
            note.mode = 'source';
            mode.value = 'source';
          }
          const crossedLarge =
            u.startState.doc.length > LARGE_DOCUMENT_LIMIT !== u.state.doc.length > LARGE_DOCUMENT_LIMIT;
          if (crossedLarge)
            void nextTick(() => {
              if (view?.state.doc === u.state.doc) reconfigure();
            });
          const wasDirty = note.dirty;
          note.version++;
          note.dirty = note.metaDirty || !u.state.doc.eq(note.savedDoc);
          // 仅在状态变更、CSV 或跨越阈值时刷新标签数组，避免逐键浅拷贝触发整栏重算。
          if (note.dirty !== wasDirty || formatChanged || crossedLarge || note.format === 'csv') touch();
          clearTimeout(refreshTimer);
          refreshTimer = setTimeout(refreshDerived, 280);
          scheduleRecovery();
        }
        if (u.selectionSet || u.docChanged) {
          const p = u.state.selection.main.head;
          cursorOffset.value = p;
          const line = u.state.doc.lineAt(p);
          position.value = `行 ${line.number}，列 ${p - line.from + 1}`;
          count.value = u.state.doc.length;
          if (mode.value === 'split' && !large.value) previewSync.highlight();
        }
        if (u.selectionSet && !u.docChanged) scheduleRecovery(3000);
        if (!searchPanelOpen(u.state)) resetSearchPanelPosition(u.view);
      }),
      editability.of([]),
    ],
  };
  return editor ? restoreEditor(editor, config) : EditorState.create(config);
}

function createNote(doc?: NativeDocument, name = nextUntitledName(notes.value.map((note) => note.name))) {
  const text = doc?.text ?? '';
  const noteName = doc?.path?.split(/[\\/]/).pop() ?? name;
  const format = displayFormatFor(formatForName(noteName), text.length);
  const initialMode = defaultMode(format);
  const state = stateFor(text, format, initialMode);
  const { text: _text, ...metadata } = doc ?? { text: '' };
  const note: Note = {
    path: null,
    encoding: 'UTF-8',
    bom: false,
    lineEnding: 'LF',
    revision: null,
    readOnly: false,
    ...metadata,
    id: nextId++,
    name: noteName,
    format,
    mode: initialMode,
    markdownWidth: 'standard',
    state,
    savedDoc: state.doc,
    version: 0,
    metaVersion: 0,
    dirty: false,
    metaDirty: false,
    requiresSaveAs: false,
    csvOptions: defaultCsvOptions(),
    csvColumnWidths: [],
    scrollTop: 0,
    scrollLeft: 0,
    previewScrollTop: 0,
  };
  notes.value = [...notes.value, note];
  selectNote(note);
  return note;
}

function selectNote(note: Note) {
  if (view && active.value && active.value !== note) {
    active.value.state = view.state;
    captureScroll();
  }
  activeId.value = note.id;
  mode.value = note.mode;
  const token = ++scrollRestoreToken;
  if (view) restoringScroll = true;
  const { scrollTop, scrollLeft, previewScrollTop } = note;
  view?.setState(note.state);
  previewSync.reset();
  reconfigure();
  refreshDerived();
  observeGutter();
  const head = note.state.selection.main.head;
  cursorOffset.value = head;
  const line = note.state.doc.lineAt(head);
  position.value = `行 ${line.number}，列 ${head - line.from + 1}`;
  void nextTick(() => {
    if (token !== scrollRestoreToken) return;
    if (active.value !== note || !view) {
      restoringScroll = false;
      return;
    }
    if (isCsv.value && mode.value === 'live') {
      restoringScroll = false;
      return;
    }
    view.requestMeasure({
      read: () => null,
      write: () => {
        if (token !== scrollRestoreToken) return;
        if (active.value === note && view) {
          view.scrollDOM.scrollTop = scrollTop;
          view.scrollDOM.scrollLeft = scrollLeft;
          const previewEl = getPreviewEl();
          if (previewEl) previewEl.scrollTop = previewScrollTop;
        }
        restoringScroll = false;
      },
    });
    if (document.activeElement?.getAttribute('role') !== 'tab') view.focus();
  });
  scheduleRecovery(3000);
}

function reconfigure() {
  if (!view || !active.value) return;
  view.dispatch({
    effects: [
      theme.reconfigure(editorAppearance(dark.value)),
      language.reconfigure(languageFor(active.value.format, view.state.doc.length)),
      wrapping.reconfigure(sourceWrapping.value ? EditorView.lineWrapping : []),
      live.reconfigure(mode.value === 'live' && !large.value && isMarkdown.value ? liveMarkdownBlocks(dark.value) : []),
    ],
  });
}

function changeMode(value: DisplayMode) {
  const targetNote = active.value;
  captureScroll();
  const topBlock = view?.lineBlockAtHeight(view.scrollDOM.scrollTop);
  const topAnchor =
    view?.posAtCoords({
      x: view.contentDOM.getBoundingClientRect().left + 6,
      y: view.scrollDOM.getBoundingClientRect().top + 2,
    }) ??
    topBlock?.from ??
    0;
  const formatLiveJson =
    value === 'live' && mode.value !== 'live' && isJson.value && !large.value && !!active.value?.state.doc.length;
  mode.value = value;
  if (active.value) active.value.mode = value;
  previewSync.reset();
  reconfigure();
  refreshDerived();
  scheduleRecovery();
  void nextTick(() => {
    if (!view || active.value !== targetNote || mode.value !== value) return;
    view.dispatch({
      effects: EditorView.scrollIntoView(Math.min(topAnchor, view.state.doc.length), { y: 'start', yMargin: 0 }),
    });
  });
  if (formatLiveJson) formatJson();
}

function refreshDerived() {
  const note = active.value;
  if (!note) return;
  const doc = note.state.doc;
  count.value = doc.length;
  previewSync.invalidate();
  const nextDirty = note.metaDirty || !doc.eq(note.savedDoc);
  if (note.dirty !== nextDirty) {
    note.dirty = nextDirty;
    touch();
  }
  if (doc.length > LARGE_DOCUMENT_LIMIT) {
    headings.value = [];
    preview.value = '';
    jsonRows.value = [];
    jsonValid.value = false;
    jsonPreviewText.value = '';
    reconfigure();
    return;
  }
  const needsMarkdownText = isMarkdown.value;
  const needsJsonText = mode.value === 'split' && isJson.value;
  if (!needsMarkdownText && !needsJsonText) {
    if (headings.value.length) headings.value = [];
    if (preview.value) preview.value = '';
    if (jsonRows.value.length) jsonRows.value = [];
    jsonValid.value = false;
    jsonPreviewText.value = '';
    return;
  }
  const text = doc.toString();
  headings.value = needsMarkdownText
    ? buildOutline(
        markdownHeadings(text).map((item) => ({
          title: item.title,
          level: item.level,
          from: doc.line(clampLine(doc, item.line)).from,
        })),
      )
    : [];
  if (mode.value === 'split' || (mode.value === 'live' && isCsv.value)) {
    if (isMarkdown.value) preview.value = renderMarkdown(text);
    else if (isJson.value) {
      const strict = !/\.jsonc$/i.test(note.name);
      const result = buildJsonPreview(text, strict);
      jsonRows.value = result.rows;
      jsonValid.value = result.valid;
      jsonPreviewText.value =
        result.valid && jsonPreviewMode.value
          ? jsonPreviewMode.value === 'compact'
            ? compactJsonc(text, strict)
            : formatJsonc(text, strict)
          : '';
    }
    void nextTick(() => {
      if (isMarkdown.value && markdownPreviewHost.value) hydrateDiagrams(markdownPreviewHost.value, dark.value);
      previewSync.highlight();
      onSourceScroll();
    });
  }
}

function newNote() {
  createNote();
  notify('新建笔记');
}

async function openFile() {
  if (!native) {
    notify('浏览器预览模式：本地打开与保存请使用桌面版');
    return;
  }
  busy.value = true;
  try {
    const doc = await invoke<NativeDocument | null>('native_open');
    if (doc) {
      const existing = notes.value.find((n) => samePath(n.path, doc.path));
      if (existing) {
        existing.requiresSaveAs = false;
        existing.readOnly = doc.readOnly;
        selectNote(existing);
      } else createNote(doc);
      notify('文件已打开');
    }
  } catch (e) {
    notify(`操作失败：${e}`, { error: true });
  } finally {
    busy.value = false;
  }
}

function isUnusedStartupTab(note: Note) {
  return (
    note.path === null &&
    note.name === '未命名1.txt' &&
    note.format === 'txt' &&
    !note.dirty &&
    !note.metaDirty &&
    !note.state.doc.length &&
    undoDepth(note.state) === 0 &&
    redoDepth(note.state) === 0
  );
}

async function openAssociatedFiles() {
  if (closingWindow.value) return;
  if (openingAssociated) {
    pendingAssociated = true;
    return;
  }
  openingAssociated = true;
  try {
    do {
      pendingAssociated = false;
      const result = await invoke<{ documents: NativeDocument[]; errors: string[] }>('native_take_open_requests');
      for (const doc of result.documents) {
        const path = doc.path;
        if (!path) continue;
        const existing = notes.value.find((note) => samePath(note.path, path));
        if (existing) {
          existing.requiresSaveAs = false;
          existing.readOnly = doc.readOnly;
          selectNote(existing);
        } else {
          const placeholder = notes.value.length === 1 && !closePrompt.value && !busy.value ? notes.value[0] : undefined;
          const replacePlaceholder = placeholder && isUnusedStartupTab(placeholder);
          createNote(doc);
          if (replacePlaceholder) removeNote(placeholder);
        }
      }
      if (result.errors.length) notify(`打开文件失败：${result.errors.join('；')}`, { error: true });
      else if (result.documents.length) notify('文件已打开');
    } while (pendingAssociated);
  } catch (error) {
    notify(`关联文件打开失败：${error}`, { error: true });
  } finally {
    openingAssociated = false;
  }
}

async function saveNote(note = active.value, saveAs = false): Promise<boolean> {
  if (!note) return true;
  if (!native) {
    notify('浏览器预览模式无法保存本地文件，请使用桌面版', { error: true });
    return false;
  }
  if (note.lineEnding === 'Mixed') {
    notify('混合换行：请先在设置中选择 LF、CRLF 或 CR，再保存', { error: true });
    return false;
  }
  busy.value = true;
  const savingDoc = note.state.doc;
  const text = savingDoc.toString();
  const savingMetaVersion = note.metaVersion;
  const isSaveAs = saveAs || note.requiresSaveAs;
  try {
    const doc = await invoke<SavedNativeDocument | null>('native_save', {
      path: note.path,
      name: note.name,
      text,
      encoding: note.encoding,
      bom: note.bom,
      lineEnding: note.lineEnding,
      revision: note.revision,
      saveAs: isSaveAs,
    });
    if (!doc || !notes.value.includes(note)) return false;
    const metaChangedDuringSave = note.metaVersion !== savingMetaVersion;
    const savedName = doc.path?.split(/[\\/]/).pop() ?? note.name;
    const formatChanged = isSaveAs && savedName !== note.name;
    const nextFormat = formatChanged
      ? displayFormatFor(formatForName(savedName), note.state.doc.length)
      : note.format;
    const stillMetaDirty = metaChangedDuringSave && note.metaDirty;
    Object.assign(note, {
      path: doc.path,
      encoding: metaChangedDuringSave ? note.encoding : doc.encoding,
      bom: metaChangedDuringSave ? note.bom : doc.bom,
      lineEnding: metaChangedDuringSave ? note.lineEnding : doc.lineEnding,
      revision: doc.revision,
      readOnly: doc.readOnly,
      savedDoc: savingDoc,
      name: savedName,
      format: nextFormat,
      metaDirty: stillMetaDirty,
      dirty: stillMetaDirty || !note.state.doc.eq(savingDoc),
      requiresSaveAs: false,
    });
    touch();
    if (note === active.value) {
      reconfigure();
      if (formatChanged) refreshDerived();
    }
    scheduleRecovery();
    if (note.dirty) {
      notify('保存期间有新修改，请再次保存', { error: true });
      return false;
    }
    notify('已保存到本机');
    return true;
  } catch (e) {
    notify(`保存失败：${e}`, { error: true });
    return false;
  } finally {
    busy.value = false;
  }
}

let readOnlyRefreshVersion = 0;
async function refreshReadOnly() {
  if (!native || closingWindow.value || busy.value) return;
  const refreshVersion = ++readOnlyRefreshVersion;
  let changed = false;
  await Promise.allSettled(
    notes.value.map(async (note) => {
      const path = note.path;
      if (!path) return;
      const readOnly = await invoke<boolean>('native_read_only', { path });
      if (refreshVersion === readOnlyRefreshVersion && notes.value.includes(note) && note.path === path) {
        if (note.readOnly !== readOnly) {
          note.readOnly = readOnly;
          changed = true;
        }
      }
    }),
  );
  if (changed) touch();
}

async function makeWritable(note: Note) {
  const path = note.path;
  if (!native || !path || !note.readOnly || busy.value) return;
  readOnlyRefreshVersion++;
  busy.value = true;
  try {
    const readOnly = await invoke<boolean>('native_make_writable', { path });
    if (notes.value.includes(note) && note.path === path) {
      note.readOnly = readOnly;
      touch();
    }
    notify(readOnly ? '文件仍为只读' : '文件已转为可写', { error: readOnly });
  } catch (error) {
    notify(`转为可写失败：${error}`, { error: true });
  } finally {
    busy.value = false;
  }
}

async function exportFormat(format: 'docx' | 'pdf') {
  menu.value = null;
  const note = active.value;
  if (!note || !canExport.value || !native || !['docx', 'pdf'].includes(format)) {
    notify(native ? '仅支持导出 100 万字符以内的 Markdown 文档' : '请使用桌面版导出本地文件', { error: true });
    return;
  }
  const text = note.state.doc.toString();
  busy.value = true;
  notify(`正在生成 ${format.toUpperCase()}…`);
  try {
    const { exportMarkdown } = await import('./export');
    const bytes = await exportMarkdown(text, format);
    const saved = await invoke<boolean>('native_export', bytes, {
      headers: { 'x-znote-name': encodeURIComponent(note.name), 'x-znote-format': format },
    });
    notify(saved ? `已导出 ${format.toUpperCase()} 到本机` : '已取消导出');
  } catch (error) {
    notify(`导出失败：${error}`, { error: true });
  } finally {
    busy.value = false;
  }
}

function startCloseQueue(ids: number[]) {
  closeQueue = [...ids];
  advanceCloseQueue();
}

function advanceCloseQueue() {
  while (closeQueue.length) {
    const id = closeQueue.shift();
    const note = notes.value.find((n) => n.id === id);
    if (!note) continue;
    if (needsSave(note.path, note.dirty)) {
      closePrompt.value = { note };
      return;
    }
    removeNote(note);
  }
}

function requestClose(note: Note) {
  if (busy.value || closingWindow.value || closePrompt.value) return;
  startCloseQueue([note.id]);
}

function removeNote(note: Note) {
  const index = notes.value.indexOf(note);
  const nextActive = notes.value[index - 1] ?? notes.value[index + 1];
  const closedPath = note.path;
  notes.value = notes.value.filter((n) => n.id !== note.id);
  const { [note.id]: _removed, ...remaining } = collapsedHeadings.value;
  collapsedHeadings.value = remaining;
  const { [note.id]: _previewMode, ...previewModes } = jsonPreviewModes.value;
  jsonPreviewModes.value = previewModes;
  const { [note.id]: _wrap, ...wraps } = wrappingOverrides.value;
  wrappingOverrides.value = wraps;
  if (native && closedPath && !notes.value.some((n) => samePath(n.path, closedPath))) {
    void invoke('native_revoke_path', { path: closedPath }).catch(() => {});
  }
  if (!notes.value.length) createNote();
  else if (activeId.value === note.id && nextActive) selectNote(nextActive);
  scheduleRecovery();
}

async function resolveClose(action: 'save' | 'discard' | 'cancel') {
  const prompt = closePrompt.value;
  if (!prompt || busy.value) return;
  if (action === 'cancel') {
    closeQueue = [];
    closePrompt.value = null;
    return;
  }
  if (action === 'save' && !(await saveNote(prompt.note))) return;
  if (action === 'discard' && native) {
    busy.value = true;
    const persisted = await persistRecovery(prompt.note.id, true);
    busy.value = false;
    if (!persisted) return;
  }
  closePrompt.value = null;
  removeNote(prompt.note);
  advanceCloseQueue();
}

function formatJson() {
  const note = active.value;
  if (!note || busy.value || note.format !== 'json') return;
  if (note.state.doc.length > LARGE_DOCUMENT_LIMIT) {
    notify('大文件模式下暂不格式化');
    return;
  }
  formatWorker.submit(note, 'format');
}

function transformJson(operation: 'escape' | 'unescape') {
  const note = active.value;
  if (!note || busy.value || note.format !== 'json' || mode.value !== 'split' || large.value) return;
  formatWorker.submit(note, operation);
}

function setJsonPreviewMode(value: 'compact' | 'expanded') {
  const note = active.value;
  if (!note || !jsonValid.value || note.format !== 'json') return;
  jsonPreviewModes.value = {
    ...jsonPreviewModes.value,
    [note.id]: jsonPreviewMode.value === value ? undefined : value,
  };
  refreshDerived();
}

function updateCsvOptions(changes: Partial<CsvOptions>) {
  const note = active.value;
  if (!note || note.format !== 'csv') return;
  note.csvOptions = { ...note.csvOptions, ...changes };
  touch();
  refreshDerived();
  scheduleRecovery();
}

function setMarkdownWidth(width: MarkdownWidth) {
  const note = active.value;
  if (!note || note.format !== 'markdown') return;
  note.markdownWidth = width;
  touch();
  scheduleRecovery();
  void nextTick(() => view?.requestMeasure());
}

function displayAs(format: Exclude<NoteFormat, 'txt'>) {
  const note = active.value;
  menu.value = null;
  if (!note || displayMenuState(note.path) !== 'enabled') return;
  const resolved = displayFormatFor(format, note.state.doc.length);
  note.format = resolved;
  note.version++;
  touch();
  changeMode(defaultMode(resolved));
  notify(
    resolved !== format
      ? '文档超过 100 万字符，已保持 TXT 显示'
      : `显示为 ${resolved === 'markdown' ? 'Markdown' : resolved.toUpperCase()}`,
  );
}

function changeFormat(format: Exclude<NoteFormat, 'txt'>) {
  const note = active.value;
  menu.value = null;
  if (!note) return;
  if (conversionMenuState(note.path) !== 'enabled') return;
  if (formatForName(note.name) === format && note.path === null) return;
  const wasLocalTxt = note.path !== null;
  const resolved = displayFormatFor(format, note.state.doc.length);
  note.format = resolved;
  note.name = note.name.replace(/\.[^.]+$/, '') + { markdown: '.md', json: '.json', csv: '.csv' }[format];
  if (wasLocalTxt) {
    note.path = null;
    note.revision = null;
    note.readOnly = false;
    note.requiresSaveAs = false;
  }
  note.version++;
  note.metaVersion++;
  note.metaDirty = true;
  note.dirty = true;
  touch();
  changeMode(defaultMode(resolved));
  const label = format === 'markdown' ? 'Markdown' : format.toUpperCase();
  notify(resolved !== format ? `已切换为 ${label}（超过 100 万字符，以 TXT 显示）` : `已切换为 ${label}`);
  if (resolved === 'json' && note.state.doc.length && !/\.jsonc$/i.test(note.name)) formatJson();
}

function toggleMenu(value: MenuName) {
  menu.value = menu.value === value ? null : value;
}

function searchPanel(replace = false) {
  menu.value = null;
  if (!view) return;
  if (isCsv.value && mode.value === 'live') changeMode('source');
  openSearchPanel(view);
  decorateSearchPanel(view);
  void nextTick(() => {
    view?.requestMeasure();
    (
      view?.dom.querySelector(
        replace ? '.cm-search input[name="replace"]' : '.cm-search input[name="search"]',
      ) as HTMLInputElement | null
    )?.focus();
  });
}

async function clipboardAction(action: 'copy' | 'cut' | 'paste') {
  menu.value = null;
  if (!view || !active.value || busy.value || closingWindow.value) return;
  await editorClipboard(action, active.value);
}

function closeWindow() {
  if (native) void getCurrentWindow().close();
}

async function persistRecovery(excludeId?: number, sync = true): Promise<boolean> {
  if (!native) return true;
  if (!sessionReady || recoveryLoadFailed) {
    notify('原会话读取失败，未覆盖恢复文件；请先保存文档', { error: true });
    return false;
  }
  clearTimeout(recoveryTimer);
  captureScroll();
  const remaining = notes.value.filter((n) => n.id !== excludeId);
  const data: Session = {
    version: 1,
    activeIndex: Math.max(
      0,
      remaining.findIndex((n) => n.id === activeId.value),
    ),
    outlineCollapsed: outlineCollapsed.value,
    notes: remaining.map((n) => ({
      path: n.path,
      encoding: n.encoding,
      bom: n.bom,
      lineEnding: n.lineEnding,
      revision: n.revision,
      name: n.name,
      format: n.format,
      mode: n.mode,
      markdownWidth: n.markdownWidth,
      editor: serializeEditor(n.state),
      saved: n.state.doc.eq(n.savedDoc) ? null : n.savedDoc.toString(),
      dirty: n.dirty,
      metaDirty: n.metaDirty,
      requiresSaveAs: n.requiresSaveAs,
      csvOptions: { ...n.csvOptions },
      csvColumnWidths: [...n.csvColumnWidths],
      scrollTop: n.scrollTop,
      scrollLeft: n.scrollLeft,
      previewScrollTop: n.previewScrollTop,
      collapsedHeadings: collapsedHeadings.value[n.id] ?? [],
    })),
  };
  const json = JSON.stringify(data);
  if (json.length > 256 * 1024 * 1024) {
    notify('会话超过 256 MiB，无法安全退出；请保存并关闭部分标签', { error: true });
    return false;
  }
  const activePaths = remaining.map((n) => n.path).filter((p): p is string => !!p);
  let succeeded = true;
  recoveryWrite = recoveryWrite
    .then(() => invoke('recovery_save', { data: json, activePaths, sync }))
    .catch((e) => {
      succeeded = false;
      notify(`会话保存失败：${e}`, { error: true });
    });
  await recoveryWrite;
  return succeeded;
}

function scheduleRecovery(delay = 1500) {
  if (!native || !sessionReady || closingWindow.value) return;
  clearTimeout(recoveryTimer);
  recoveryTimer = setTimeout(() => {
    void persistRecovery(undefined, false);
  }, delay);
}
watch(outlineCollapsed, () => scheduleRecovery());

async function persistAndClose() {
  if (closingWindow.value) return;
  if (busy.value || openingAssociated) {
    notify('请等待当前文件操作完成后再退出', { error: true });
    return;
  }
  closingWindow.value = true;
  view?.dispatch({ effects: editability.reconfigure([EditorView.editable.of(false), EditorState.readOnly.of(true)]) });
  try {
    if (await persistRecovery(undefined, true)) {
      if (isMac) await exit(0);
      else await getCurrentWindow().destroy();
    }
  } catch (error) {
    notify(`退出失败：${error}`, { error: true });
  } finally {
    closingWindow.value = false;
    view?.dispatch({ effects: editability.reconfigure([]) });
  }
}

function shortcuts(event: KeyboardEvent) {
  if (closingWindow.value) {
    event.preventDefault();
    return;
  }
  if (closePrompt.value) {
    if (event.key === 'Escape') {
      event.preventDefault();
      void resolveClose('cancel');
    }
    if (event.ctrlKey || event.metaKey) event.preventDefault();
    return;
  }
  if (event.key === 'Escape') {
    if (
      focusMode.value &&
      !settings.value &&
      !aboutOpen.value &&
      !menu.value &&
      !context.value &&
      !(view && searchPanelOpen(view.state))
    )
      toggleFocusMode();
    menu.value = null;
    settings.value = null;
    aboutOpen.value = false;
  }
  if (settings.value || aboutOpen.value || !(event.ctrlKey || event.metaKey)) return;
  const key = event.key.toLowerCase();
  if (isMac && event.metaKey && !event.altKey) {
    if (key === ',') {
      event.preventDefault();
      menu.value = null;
      settings.value = 'general';
      return;
    }
    if (key === 'q') {
      event.preventDefault();
      if (native) void persistAndClose();
      return;
    }
    // ⌘H 是系统隐藏应用快捷键，不能被 WebView 的替换面板截获。
    if (key === 'h') return;
  }
  if (key === 'enter' && event.shiftKey) {
    event.preventDefault();
    toggleFocusMode();
    return;
  }
  if (key === 'f' || key === 'h') {
    event.preventDefault();
    searchPanel(key === 'h');
    return;
  }
  if (!['n', 'o', 's', 'w'].includes(key)) return;
  event.preventDefault();
  if (busy.value) return;
  if (key === 'n') newNote();
  if (key === 'o') void openFile();
  if (key === 's') void saveNote(active.value, event.shiftKey);
  if (key === 'w' && active.value) requestClose(active.value);
}

function setEncoding(value: string) {
  if (active.value) {
    active.value.encoding = value;
    active.value.bom = value.startsWith('UTF-16');
    active.value.dirty = true;
    active.value.metaDirty = true;
    active.value.version++;
    active.value.metaVersion++;
    touch();
    scheduleRecovery();
    notify(`保存时使用 ${value}`);
  }
}

function setLineEnding(value: string) {
  if (active.value) {
    active.value.lineEnding = value;
    active.value.dirty = true;
    active.value.metaDirty = true;
    active.value.version++;
    active.value.metaVersion++;
    touch();
    scheduleRecovery();
    notify(`保存时统一换行为 ${value}`);
  }
}

function handleAppPointerDown(event: PointerEvent) {
  if (menu.value && (!(event.target instanceof Element) || !event.target.closest('.app-menu'))) {
    menu.value = null;
  }
}

onMounted(async () => {
  restoreLayoutPrefs();
  window.addEventListener('resize', resizeLayout);
  if (native) {
    const [versionResult, , resizeResult] = await Promise.allSettled([
      getVersion(),
      syncMaximized(),
      getCurrentWindow().onResized(() => {
        void syncMaximized();
      }),
    ]);
    if (isDisposed) {
      if (resizeResult.status === 'fulfilled') resizeResult.value();
      return;
    }
    if (versionResult.status === 'fulfilled') appVersion.value = versionResult.value;
    if (resizeResult.status === 'fulfilled') unlistenResize = resizeResult.value;

    try {
      const raw = await invoke<unknown>('recovery_load');
      if (isDisposed) return;
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const session = parseSession(parsed);
      if (session) {
        const restored = session.notes.map((doc) => {
          const clampedFormat = displayFormatFor(doc.format, doc.editor.doc.length);
          const clampedMode = clampedFormat !== doc.format ? ('source' as const) : doc.mode;
          // 非活动标签延迟到选中时由 reconfigure() 激活 liveMarkdownBlocks，避免启动全量解析所有标签。
          const state = stateFor(doc.editor.doc, clampedFormat, 'source', doc.editor);
          const savedDoc = doc.saved === null ? state.doc : Text.of(doc.saved.split(/\r\n|\r|\n/));
          return {
            ...doc,
            readOnly: false,
            format: clampedFormat,
            mode: clampedMode,
            id: nextId++,
            state,
            savedDoc,
            version: 0,
            metaVersion: 0,
          };
        });
        const names = restored.map((note) => note.name);
        const seen = new Set<string>();
        for (const note of restored) {
          if (
            note.path === null &&
            /^未命名\d*\./.test(note.name) &&
            (/^未命名\./.test(note.name) || seen.has(note.name))
          ) {
            const extension = note.name.slice(note.name.lastIndexOf('.'));
            note.name = nextUntitledName(names).replace(/\.txt$/, extension);
            names.push(note.name);
          }
          seen.add(note.name);
        }
        notes.value = restored;
        for (const note of restored) collapsedHeadings.value[note.id] = note.collapsedHeadings;
        outlineCollapsed.value = session.outlineCollapsed;
        const selected = restored[session.activeIndex] ?? restored[0];
        if (selected) {
          activeId.value = selected.id;
          mode.value = selected.mode;
          notify(`已恢复 ${restored.length} 个标签`);
        }
      }
    } catch (error) {
      recoveryLoadFailed = true;
      notify(`会话读取失败，已保留原恢复文件：${error}`, { error: true });
    }
  }
  if (isDisposed) return;
  if (!notes.value.length) createNote();
  view = new EditorView({ state: active.value!.state, parent: host.value });
  view.scrollDOM.addEventListener('scroll', onSourceScroll);
  selectNote(active.value!);
  window.addEventListener('keydown', shortcuts);
  sessionReady = true;
  if (native) {
    const closeUnlisten = await getCurrentWindow().onCloseRequested(async (event) => {
      event.preventDefault();
      await persistAndClose();
    });
    if (isDisposed) {
      closeUnlisten();
      return;
    }
    unlisten = closeUnlisten;
    const assocUnlisten = await listen('associated-file-open', () => {
      void openAssociatedFiles();
    });
    if (isDisposed) {
      assocUnlisten();
      return;
    }
    unlistenAssociated = assocUnlisten;
    if (isMac) {
      const menuUnlisten = await listen<string>('native-menu-action', ({ payload }) => {
        if (payload === 'quit') void persistAndClose();
        if (payload === 'settings' && !closingWindow.value) {
          menu.value = null;
          settings.value = 'general';
        }
        if (payload === 'about' && !closingWindow.value) {
          menu.value = null;
          aboutOpen.value = true;
        }
        if (!busy.value && !closingWindow.value && !settings.value && !aboutOpen.value && !closePrompt.value && view) {
          if (payload === 'close-tab' && active.value) requestClose(active.value);
          if (payload === 'undo' || payload === 'redo') {
            if (view.hasFocus) (payload === 'undo' ? undo : redo)(view);
            else document.execCommand(payload);
          }
        }
      });
      if (isDisposed) {
        menuUnlisten();
        return;
      }
      unlistenMenu = menuUnlisten;
    }
    void invoke('native_frontend_ready').catch(() => {});
    await openAssociatedFiles();
    if (isDisposed) return;
    await refreshReadOnly();
    if (isDisposed) return;
    window.addEventListener('focus', refreshReadOnly);
    scheduleRecovery();
  }
});

onBeforeUnmount(() => {
  isDisposed = true;
  readOnlyRefreshVersion++;
  gutterObserver?.disconnect();
  view?.scrollDOM.removeEventListener('scroll', onSourceScroll);
  view?.destroy();
  formatWorker.dispose();
  unlisten?.();
  unlistenAssociated?.();
  unlistenMenu?.();
  unlistenResize?.();
  clearTimeout(refreshTimer);
  clearTimeout(recoveryTimer);
  disposeLayoutPrefs();
  window.removeEventListener('keydown', shortcuts);
  window.removeEventListener('resize', resizeLayout);
  window.removeEventListener('focus', refreshReadOnly);
});
</script>

<template>
  <div
    class="app"
    :class="{ dark, 'focus-mode': focusMode, macos: isMac }"
    :style="documentFontStyle"
    :inert="closingWindow"
    @contextmenu.capture="onContextMenu"
    @mousedown.capture="onContextPointer"
    @pointerdown="handleAppPointerDown"
  >
    <AppTitlebar
      :menu="menu"
      :modifier-label="modifierLabel"
      :is-mac="isMac"
      :native="native"
      :maximized="maximized"
      :busy="busy"
      :large="large"
      :can-export="canExport"
      :focus-mode="focusMode"
      :source-wrapping="sourceWrapping"
      :display-menu="displayMenu"
      :conversion-menu="conversionMenu"
      :is-markdown="isMarkdown"
      :is-csv="isCsv"
      :checking-update="checkingUpdate"
      :downloading-update="downloadingUpdate"
      :update-progress="updateProgress"
      :app-version="appVersion"
      :active-name="active?.name ?? 'zNote'"
      :active-needs-save="!!(active && needsSave(active.path, active.dirty))"
      @toggle-menu="toggleMenu"
      @close-menu="menu = null"
      @new-note="newNote"
      @open-file="openFile"
      @save-note="saveNote(active, $event)"
      @export-format="exportFormat"
      @clipboard="clipboardAction"
      @search-panel="searchPanel()"
      @toggle-focus="toggleFocusMode"
      @toggle-wrapping="toggleWrapping"
      @display-as="displayAs"
      @change-format="changeFormat"
      @open-settings="settings = $event"
      @check-updates="checkUpdates"
      @open-about="aboutOpen = true"
      @minimize="getCurrentWindow().minimize()"
      @toggle-maximize="toggleMaximized"
      @close-window="closeWindow"
    />
    <div class="app-body">
      <DocumentOutline
        v-if="showOutline"
        :style="{ width: `${effectiveSidebarWidth}px` }"
        :headings="headings"
        :current-key="currentHeadingKey"
        :collapsed="collapsedHeadings[activeId] ?? []"
        @toggle="toggleHeading"
        @select="goToHeading"
      />
      <DesktopSplitter
        v-if="showOutline"
        :model-value="effectiveSidebarWidth"
        :min="160"
        :max="sidebarMax"
        :reset-value="246"
        label="文档大纲宽度"
        @update:model-value="setSidebarWidth"
      />
      <main>
        <DocumentTabs
          :notes="notes"
          :active-id="activeId"
          :mode="mode"
          @select="selectNote"
          @close="requestClose"
          @create="newNote"
          @mode="changeMode"
        />
        <div
          class="writing-area"
          :style="{ '--source-width': `${effectiveSplitPercent}%` }"
          :class="[
            {
              split: isSplit,
              live: mode === 'live' && isMarkdown,
              reading: (currentFormat === 'txt' && !isStructuredText) || isMarkdown,
              structured: isJson || isCsv || isStructuredText,
            },
            isMarkdown ? `markdown-width-${active?.markdownWidth ?? 'standard'}` : '',
          ]"
        >
          <div class="source-pane" v-show="!(mode === 'live' && isCsv)">
            <div v-if="mode === 'split' && !large && isJson" class="json-float-actions" aria-label="JSON 源码操作">
              <button title="将整份源码转为 JSON 字符串" :disabled="busy || !count" @click="transformJson('escape')">
                转义
              </button>
              <button
                title="将完整 JSON 字符串去除一层转义"
                :disabled="busy || !count"
                @click="transformJson('unescape')"
              >
                去除转义
              </button>
            </div>
            <div ref="host" class="editor-host"></div>
          </div>
          <DesktopSplitter
            v-if="isSplit"
            :model-value="effectiveSplitPercent"
            :min="splitMin"
            :max="100 - splitMin"
            :reset-value="50"
            :step="1"
            unit="percent"
            :pixels-per-unit="writingWidth / 100"
            label="编辑与预览比例"
            @update:model-value="setSplitPercent"
          />
          <article
            v-if="mode === 'split' && !large && isMarkdown"
            ref="markdownPreviewHost"
            class="preview"
            aria-label="Markdown 预览"
            @scroll="onPreviewScroll"
            @click.prevent="onPreviewClick"
            v-html="preview"
          ></article>
          <JsonPreviewPane
            v-if="mode === 'split' && !large && isJson"
            ref="jsonPreviewPane"
            :rows="jsonRows"
            :valid="jsonValid"
            :preview-mode="jsonPreviewMode"
            :preview-text="jsonPreviewText"
            :font-size="documentFontSize"
            @set-mode="setJsonPreviewMode"
            @scroll="onPreviewScroll"
            @click="onPreviewClick"
          />
          <CsvPreview
            v-if="mode !== 'source' && isCsv && active && csvDocument"
            :key="activeId"
            ref="csvPreview"
            :document-id="activeId"
            :doc="csvDocument"
            :options="active.csvOptions"
            :widths="active.csvColumnWidths"
            :font-size="documentFontSize"
            :selected-line="csvSelectedLine"
            :scroll-top="active.previewScrollTop"
            :style="mode === 'live' ? { borderLeft: 'none' } : undefined"
            @widths="setCsvWidths"
            @locate="locateCsvLine"
            @scroll="onCsvScroll"
            @context="showContext"
            @copy="copyText"
            @error="notify($event, { error: true })"
          />
        </div>
        <AppFooter
          :is-markdown="isMarkdown"
          :is-csv="isCsv"
          :focus-mode="focusMode"
          :outline-collapsed="outlineCollapsed"
          :gutter-width="gutterWidth"
          :large="large"
          :busy="busy"
          :mode="mode"
          :position="position"
          :count="count"
          :encoding="active?.encoding"
          @toggle-outline="outlineCollapsed = !outlineCollapsed"
          @encoding="setEncoding"
        />
      </main>
    </div>
    <div v-if="toast" class="status-toast" :class="{ error: toastError }" :role="toastError ? 'alert' : 'status'">
      <span>{{ toast }}</span
      ><button class="dismiss-toast" aria-label="关闭提示" @click="dismissToast">
        <X :size="15" />
      </button>
    </div>
    <AppTooltip />
    <AppDialog
      v-if="aboutOpen"
      title="关于 zNote"
      panel-class="settings-modal about-modal"
      @close="aboutOpen = false"
      @restore-focus="view?.focus()"
    >
      <div class="about-brand">
        <img src="/znote.svg" alt="" width="44" height="44" />
        <div>
          <strong>zNote</strong><span>版本 {{ appVersion }} · {{ isMac ? 'macOS arm64' : 'Windows x64' }}</span>
        </div>
      </div>
      <p>GNU GPL v3.0</p>
    </AppDialog>
    <SettingsDialog
      v-if="settings"
      :kind="settings"
      :dark="dark"
      :font-size="documentFontSize"
      :encoding="active?.encoding"
      :line-ending="active?.lineEnding"
      :markdown-width="active?.markdownWidth"
      :csv-options="active?.csvOptions"
      @close="settings = null"
      @restore-focus="view?.focus()"
      @theme="setTheme"
      @font-size="setDocumentFontSize"
      @encoding="setEncoding"
      @line-ending="setLineEnding"
      @markdown-width="setMarkdownWidth"
      @csv-options="updateCsvOptions"
    />
    <AppDialog
      v-if="closePrompt"
      :key="closePrompt.note.id"
      title="保存更改？"
      labelled-by="close-title"
      :header="false"
      :dismissible="false"
      :busy="busy"
      @close="resolveClose('cancel')"
      @restore-focus="view?.focus()"
    >
      <h2 id="close-title">保存更改？</h2>
      <p>“{{ closePrompt.note.name }}”尚未保存。</p>
      <div>
        <button :disabled="busy" @click="resolveClose('cancel')">取消</button
        ><button :disabled="busy" @click="resolveClose('discard')">不保存</button
        ><button class="primary" :disabled="busy" @click="resolveClose('save')">
          {{ busy ? '保存中…' : '保存并关闭' }}
        </button>
      </div>
    </AppDialog>
    <ContextMenu v-if="context" :x="context.x" :y="context.y" :items="context.items" @close="dismissContext" />
  </div>
</template>
