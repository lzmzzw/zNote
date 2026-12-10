import { computed, nextTick, ref, type Ref } from 'vue';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { DEFAULT_DOCUMENT_FONT_SIZE, isDocumentFontSize, restoreDocumentFontSize } from '../typography';

const ERROR_RE = /失败|错误|无法|超过|请先|请再次|未覆盖|读取失败/;

export function useLayoutPrefs(options: {
  native: boolean; isMarkdown: Ref<boolean>; outlineCollapsed: Ref<boolean>;
  onLayoutChanged: () => void; onThemeChanged: () => void; onFocusEditor: () => void;
  onRequestMeasure: () => void; onCloseMenu: () => void;
}) {
  const dark = ref(false);
  const documentFontSize = ref(DEFAULT_DOCUMENT_FONT_SIZE);
  const focusMode = ref(false);
  const windowWidth = ref(window.innerWidth || 1280);
  const sidebarWidth = ref(246);
  const splitPercent = ref(50);
  const maximized = ref(false);
  const toast = ref('');
  const toastError = ref(false);
  let toastTimer: ReturnType<typeof setTimeout> | undefined;

  const sidebarMax = computed(() => Math.max(160, Math.min(360, windowWidth.value - 560)));
  const effectiveSidebarWidth = computed(() => Math.min(sidebarWidth.value, sidebarMax.value));
  const showOutline = computed(() => options.isMarkdown.value && !options.outlineCollapsed.value && !focusMode.value);
  const writingWidth = computed(() => Math.max(320, windowWidth.value - (showOutline.value ? effectiveSidebarWidth.value + 6 : 0)));
  const splitMin = computed(() => Math.min(45, (240 / writingWidth.value) * 100));
  const effectiveSplitPercent = computed(() => Math.max(splitMin.value, Math.min(100 - splitMin.value, splitPercent.value)));
  const documentFontStyle = computed(() => ({ '--font-size-reading': `${documentFontSize.value}px`, '--font-size-code': `${documentFontSize.value}px` }));

  function dismissToast() {
    clearTimeout(toastTimer);
    toast.value = '';
    toastError.value = false;
  }
  function notify(message: string, opts?: { error?: boolean }) {
    toast.value = message;
    toastError.value = opts?.error ?? ERROR_RE.test(message);
    clearTimeout(toastTimer);
    if (!toastError.value) toastTimer = setTimeout(dismissToast, 4000);
  }
  function setSidebarWidth(v: number) { sidebarWidth.value = v; localStorage.setItem('znote-sidebar-width', String(v)); options.onLayoutChanged(); }
  function setSplitPercent(v: number) { splitPercent.value = v; localStorage.setItem('znote-split-percent', String(v)); options.onLayoutChanged(); }
  function resizeLayout() { windowWidth.value = window.innerWidth; options.onLayoutChanged(); }
  function toggleFocusMode() {
    focusMode.value = !focusMode.value;
    options.onCloseMenu();
    options.onLayoutChanged();
    void nextTick(() => options.onFocusEditor());
  }
  function setDocumentFontSize(v: number) {
    if (!isDocumentFontSize(v)) return;
    documentFontSize.value = v;
    localStorage.setItem('znote-font-size', String(v));
    void nextTick(() => options.onRequestMeasure());
  }
  function setTheme(night: boolean) {
    dark.value = night;
    localStorage.setItem('znote-theme', night ? 'dark' : 'light');
    options.onThemeChanged();
  }
  function restoreLayoutPrefs() {
    const sb = Number(localStorage.getItem('znote-sidebar-width'));
    const sp = Number(localStorage.getItem('znote-split-percent'));
    if (Number.isFinite(sb) && sb >= 160 && sb <= 360) sidebarWidth.value = sb;
    if (Number.isFinite(sp) && sp >= 10 && sp <= 90) splitPercent.value = sp;
    dark.value = localStorage.getItem('znote-theme') === 'dark';
    documentFontSize.value = restoreDocumentFontSize(localStorage.getItem('znote-font-size'));
  }
  async function syncMaximized() { if (options.native) maximized.value = await getCurrentWindow().isMaximized(); }
  async function toggleMaximized() { await getCurrentWindow().toggleMaximize(); await syncMaximized(); }
  function disposeLayoutPrefs() { clearTimeout(toastTimer); }

  return {
    dark, documentFontSize, focusMode, maximized, sidebarMax, effectiveSidebarWidth, showOutline,
    writingWidth, splitMin, effectiveSplitPercent, documentFontStyle, toast, toastError,
    notify, dismissToast, setSidebarWidth, setSplitPercent, resizeLayout, toggleFocusMode,
    setDocumentFontSize, setTheme, restoreLayoutPrefs, syncMaximized, toggleMaximized, disposeLayoutPrefs,
  };
}
