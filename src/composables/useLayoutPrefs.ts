import { computed, nextTick, ref, watch, type Ref } from 'vue';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { DEFAULT_DOCUMENT_FONT_SIZE, isDocumentFontSize, restoreDocumentFontSize } from '../typography';

const ERROR_PATTERN = /失败|错误|无法|超过|请先|请再次|未覆盖|读取失败/;

export function useLayoutPrefs(options: {
  native: boolean;
  isMarkdown: Ref<boolean>;
  outlineCollapsed: Ref<boolean>;
  onLayoutChanged: () => void;
  onThemeChanged: () => void;
  onFocusEditor: () => void;
  onRequestMeasure: () => void;
  onCloseMenu: () => void;
}) {
  const dark = ref(false);
  const documentFontSize = ref(DEFAULT_DOCUMENT_FONT_SIZE);
  const focusMode = ref(false);
  const windowWidth = ref(window.innerWidth || 1280);
  const sidebarWidth = ref(246);
  const splitPercent = ref(50);
  const maximized = ref(false);

  const sidebarMax = computed(() => Math.max(160, Math.min(360, windowWidth.value - 560)));
  const effectiveSidebarWidth = computed(() => Math.min(sidebarWidth.value, sidebarMax.value));
  const showOutline = computed(() => options.isMarkdown.value && !options.outlineCollapsed.value && !focusMode.value);
  const writingWidth = computed(() =>
    Math.max(320, windowWidth.value - (showOutline.value ? effectiveSidebarWidth.value + 6 : 0)),
  );
  const splitMin = computed(() => Math.min(45, (240 / writingWidth.value) * 100));
  const effectiveSplitPercent = computed(() =>
    Math.max(splitMin.value, Math.min(100 - splitMin.value, splitPercent.value)),
  );
  const documentFontStyle = computed(() => ({
    '--font-size-reading': `${documentFontSize.value}px`,
    '--font-size-code': `${documentFontSize.value}px`,
  }));

  const status = ref('准备就绪');
  const toast = ref('');
  const toastError = ref(false);
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  let explicitErrorFlag: boolean | undefined;

  function dismissToast() {
    clearTimeout(toastTimer);
    toast.value = '';
    toastError.value = false;
    status.value = '准备就绪';
  }

  function notify(message: string, opts?: { error?: boolean }) {
    explicitErrorFlag = opts?.error;
    if (status.value === message) {
      // 允许重复触发相同提示刷新计时器。
      showToast(message, opts?.error);
      explicitErrorFlag = undefined;
    } else {
      status.value = message;
    }
  }

  function showToast(value: string, explicitError?: boolean) {
    toast.value = value;
    toastError.value = explicitError ?? ERROR_PATTERN.test(value);
    clearTimeout(toastTimer);
    if (!toastError.value) {
      toastTimer = setTimeout(() => {
        dismissToast();
      }, 4000);
    }
  }

  watch(status, (value) => {
    const isError = explicitErrorFlag;
    explicitErrorFlag = undefined;
    if (value === '准备就绪') return;
    showToast(value, isError);
  });

  function setSidebarWidth(value: number) {
    sidebarWidth.value = value;
    localStorage.setItem('znote-sidebar-width', String(value));
    options.onLayoutChanged();
  }

  function setSplitPercent(value: number) {
    splitPercent.value = value;
    localStorage.setItem('znote-split-percent', String(value));
    options.onLayoutChanged();
  }

  function resizeLayout() {
    windowWidth.value = window.innerWidth;
    options.onLayoutChanged();
  }

  function toggleFocusMode() {
    focusMode.value = !focusMode.value;
    options.onCloseMenu();
    options.onLayoutChanged();
    void nextTick(() => options.onFocusEditor());
  }

  function setDocumentFontSize(value: number) {
    if (!isDocumentFontSize(value)) return;
    documentFontSize.value = value;
    localStorage.setItem('znote-font-size', String(value));
    void nextTick(() => options.onRequestMeasure());
  }

  function setTheme(night: boolean) {
    dark.value = night;
    localStorage.setItem('znote-theme', night ? 'dark' : 'light');
    options.onThemeChanged();
  }

  function restoreLayoutPrefs() {
    const savedSidebar = Number(localStorage.getItem('znote-sidebar-width'));
    const savedSplit = Number(localStorage.getItem('znote-split-percent'));
    if (Number.isFinite(savedSidebar) && savedSidebar >= 160 && savedSidebar <= 360) sidebarWidth.value = savedSidebar;
    if (Number.isFinite(savedSplit) && savedSplit >= 10 && savedSplit <= 90) splitPercent.value = savedSplit;
    dark.value = localStorage.getItem('znote-theme') === 'dark';
    documentFontSize.value = restoreDocumentFontSize(localStorage.getItem('znote-font-size'));
  }

  async function syncMaximized() {
    if (options.native) maximized.value = await getCurrentWindow().isMaximized();
  }

  async function toggleMaximized() {
    await getCurrentWindow().toggleMaximize();
    await syncMaximized();
  }

  function disposeLayoutPrefs() {
    clearTimeout(toastTimer);
  }

  return {
    dark,
    documentFontSize,
    focusMode,
    windowWidth,
    sidebarWidth,
    splitPercent,
    maximized,
    sidebarMax,
    effectiveSidebarWidth,
    showOutline,
    writingWidth,
    splitMin,
    effectiveSplitPercent,
    documentFontStyle,
    status,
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
  };
}
