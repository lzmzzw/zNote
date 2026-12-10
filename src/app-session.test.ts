// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, nextTick, type App as VueApp } from 'vue';
import { EditorView } from '@codemirror/view';
import { undo } from '@codemirror/commands';
import App from './App.vue';
import { TestCsvWorker } from './testing/csv-worker';

const bridge = vi.hoisted(() => ({
  data: null as unknown,
  close: undefined as undefined | ((event: { preventDefault(): void }) => Promise<void>),
  destroy: vi.fn(),
  fail: false,
  open: null as unknown,
  requests: [] as unknown[],
  associatedOpen: undefined as undefined | (() => void),
  saveArgs: null as unknown,
  saveResult: null as unknown,
  blobs: {} as Record<string, string>,
  readOnly: {} as Record<string, boolean>,
  writableArgs: null as unknown,
  writableFail: false,
  maximized: false,
  resized: undefined as undefined | (() => void),
  menu: undefined as undefined | ((event: { payload: string }) => void),
}));
const updater = vi.hoisted(() => ({ check: vi.fn(), download: vi.fn(), install: vi.fn(), close: vi.fn(), relaunch: vi.fn(), exit: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => true,
  invoke: vi.fn(async (command: string, args?: unknown, options?: { headers?: Record<string, string> }) => {
    const typed = args as { data?: unknown; id?: string; path?: string } | undefined;
    if (command === 'recovery_load') return bridge.data;
    if (command === 'recovery_write_blob') {
      const id = options?.headers?.['x-znote-blob-id'] ?? '';
      const bytes = ArrayBuffer.isView(args)
        ? new Uint8Array(args.buffer, args.byteOffset, args.byteLength)
        : new Uint8Array();
      bridge.blobs[id] = new TextDecoder().decode(bytes);
      return;
    }
    if (command === 'recovery_read_blob') {
      const payload = bridge.blobs[typed?.id ?? ''];
      return payload !== undefined ? new TextEncoder().encode(payload).buffer : new ArrayBuffer(0);
    }
    if (command === 'recovery_save') {
      if (bridge.fail) throw new Error('disk full');
      bridge.data =
        typeof typed?.data === 'string' ? JSON.parse(typed.data) : JSON.parse(JSON.stringify(typed?.data));
    }
    if (command === 'native_take_open_requests') return { documents: bridge.requests.splice(0), errors: [] };
    if (command === 'native_open') return bridge.open;
    if (command === 'native_read_only') return bridge.readOnly[typed?.path ?? ''] ?? false;
    if (command === 'native_make_writable') {
      bridge.writableArgs = args;
      if (bridge.writableFail) throw new Error('access denied');
      bridge.readOnly[typed?.path ?? ''] = false;
      return false;
    }
    if (command === 'native_save') {
      if (ArrayBuffer.isView(args) && options?.headers?.['x-znote-meta']) {
        const meta = JSON.parse(decodeURIComponent(options.headers['x-znote-meta']));
        const bytes = new Uint8Array(args.buffer, args.byteOffset, args.byteLength);
        bridge.saveArgs = { ...meta, text: new TextDecoder().decode(bytes) };
      } else {
        bridge.saveArgs = args;
      }
      return bridge.saveResult;
    }
  }),
}));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    onCloseRequested: async (handler: typeof bridge.close) => {
      bridge.close = handler;
      return () => {};
    },
    onResized: async (handler: () => void) => {
      bridge.resized = handler;
      return () => {};
    },
    isMaximized: async () => bridge.maximized,
    toggleMaximize: async () => {
      bridge.maximized = !bridge.maximized;
      bridge.resized?.();
    },
    destroy: bridge.destroy,
  }),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: (event: { payload: string }) => void) => {
    if (name === 'native-menu-action') bridge.menu = handler;
    if (name === 'associated-file-open') bridge.associatedOpen = () => handler({ payload: '' });
    return () => {};
  },
}));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '0.1.2' }));
vi.mock('@tauri-apps/plugin-updater', () => ({ check: updater.check }));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: updater.relaunch, exit: updater.exit }));
let app: VueApp | undefined;
let root: HTMLDivElement;
const writeText = vi.fn(async (_text: string) => {});
const readText = vi.fn(async () => 'pasted');
let formatWorker: {
  onmessage: ((event: MessageEvent<{ id: number; text?: string; error?: string }>) => void) | null;
  posted: { id: number; kind: string; text: string }[];
};
async function mount() {
  root = document.createElement('div');
  document.body.append(root);
  app = createApp(App);
  app.mount(root);
  await new Promise((resolve) => setTimeout(resolve, 30));
  await nextTick();
}
function unmount() {
  app?.unmount();
  app = undefined;
  root?.remove();
}
function key(value: string) {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: value, ctrlKey: true, bubbles: true }));
}
function editor() {
  return EditorView.findFromDOM(root.querySelector('.cm-editor')!)!;
}
async function close() {
  await bridge.close!({ preventDefault: vi.fn() });
}
beforeEach(() => {
  localStorage.removeItem('znote-sidebar-width');
  localStorage.removeItem('znote-split-percent');
  localStorage.removeItem('znote-font-size');
  bridge.data = null;
  bridge.fail = false;
  bridge.open = null;
  bridge.requests = [];
  bridge.saveArgs = null;
  bridge.saveResult = null;
  bridge.blobs = {};
  bridge.readOnly = {};
  bridge.writableArgs = null;
  bridge.writableFail = false;
  bridge.maximized = false;
  bridge.resized = undefined;
  bridge.menu = undefined;
  bridge.destroy.mockClear();
  updater.exit.mockClear();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('Worker', function (url: URL) {
    if (String(url).includes('csv.worker')) return new TestCsvWorker();
    formatWorker = {
      onmessage: null,
      posted: [],
      postMessage(message: { id: number; kind: string; text: string }) {
        this.posted.push(message);
      },
      terminate() {},
    } as typeof formatWorker & { postMessage(message: unknown): void; terminate(): void };
    return formatWorker;
  });
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  Element.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText, readText } });
  Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => false) });
  writeText.mockClear();
  readText.mockClear();
});
describe('window controls', () => {
  it('uses macOS chrome and Command shortcuts without intercepting Hide', async () => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    try {
      await mount();
      expect(root.querySelector('.app.macos')).not.toBeNull();
      expect(root.querySelector('.window-controls')).toBeNull();
      expect(root.querySelector('.titlebar-document')?.textContent).toContain('未命名1.txt');
      root.querySelector<HTMLButtonElement>('.app-menu .menu-group > button')!.click();
      await nextTick();
      expect(root.querySelector('.menu-popup kbd')?.textContent).toBe('⌘+N');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', metaKey: true, bubbles: true }));
      await nextTick();
      expect(root.querySelectorAll('[role="tab"]')).toHaveLength(2);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', metaKey: true, bubbles: true }));
      await nextTick();
      expect(root.querySelector('.cm-search')).toBeNull();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', metaKey: true, bubbles: true }));
      await nextTick();
      expect(root.querySelector('[role="dialog"]')).not.toBeNull();
    } finally {
      platform.mockRestore();
    }
  });
  it('persists edits before Command-Q exits on macOS, and blocks exit on failure', async () => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    try {
      await mount();
      editor().dispatch({ changes: { from: 0, insert: 'macOS unsaved text' } });
      bridge.fail = true;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', metaKey: true, bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(bridge.destroy).not.toHaveBeenCalled();
      expect(updater.exit).not.toHaveBeenCalled();
      bridge.fail = false;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', metaKey: true, bubbles: true }));
      await vi.waitFor(() => expect(updater.exit).toHaveBeenCalledWith(0));
      expect(JSON.stringify(bridge.data)).toContain('macOS unsaved text');
    } finally {
      platform.mockRestore();
    }
  });
  it('routes native macOS menu and Dock quit through recovery', async () => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    try {
      await mount();
      editor().dispatch({ changes: { from: 0, insert: 'native quit text' } });
      bridge.menu!({ payload: 'settings' });
      await nextTick();
      expect(root.querySelector('[role="dialog"]')).not.toBeNull();
      bridge.menu!({ payload: 'quit' });
      await vi.waitFor(() => expect(updater.exit).toHaveBeenCalledWith(0));
      expect(JSON.stringify(bridge.data)).toContain('native quit text');
      expect(bridge.destroy).not.toHaveBeenCalled();
    } finally {
      platform.mockRestore();
    }
  });
  it('closes only the current tab from the native macOS Command-W menu', async () => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    try {
      await mount();
      await openDoc('first.txt', 'first');
      await openDoc('second.txt', 'second');
      bridge.menu!({ payload: 'close-tab' });
      await nextTick();
      expect(root.querySelector('[role="tab"][aria-label="second.txt，已保存"]')).toBeNull();
      expect(root.querySelector('[role="tab"][aria-label="first.txt，已保存"]')).not.toBeNull();
      expect(updater.exit).not.toHaveBeenCalled();
      expect(bridge.destroy).not.toHaveBeenCalled();
    } finally {
      platform.mockRestore();
    }
  });
  it.each(['large.md', 'large.json', 'large.jsonc', 'large.geojson'])(
    'opens %s as plain TXT and restores the fallback',
    async (name) => {
      await mount();
      await openDoc(name, '# Large\n\n' + 'paragraph\n'.repeat(100_001));
      expect(editor().state.lineBreak).toBe('\n');
      expect(editor().lineWrapping).toBe(false);
      expect(root.querySelector('.live-rendered')).toBeNull();
      expect(root.querySelector('footer .large-file-status')?.textContent).toContain('TXT 显示');
      expect(root.querySelector('footer .outline-toggle')).toBeNull();
      expect(root.querySelector('.sidebar')).toBeNull();
      expect(root.querySelector('.json-preview-pane')).toBeNull();
      expect(root.querySelector('.writing-area')?.previousElementSibling?.classList.contains('tabs')).toBe(true);
      root.querySelectorAll<HTMLButtonElement>('.app-menu > .menu-group > button')[2].click();
      await nextTick();
      root.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"]')!.click();
      await nextTick();
      expect(root.querySelector('[role="menuitemcheckbox"]')?.getAttribute('aria-checked')).toBe('true');
      expect(editor().contentDOM.classList.contains('cm-lineWrapping')).toBe(true);
      expect(root.querySelector(`[role="tab"][aria-label="${name}，已保存"]`)).not.toBeNull();
      await close();
      unmount();
      const legacy = bridge.data as { notes: { name: string; format: string; mode: string }[] };
      const restoredNote = legacy.notes.find(note => note.name === name)!;
      restoredNote.format = name.endsWith('.md') ? 'markdown' : 'json';
      restoredNote.mode = name.endsWith('.md') ? 'live' : 'split';
      await mount();
      expect(root.querySelector('footer .large-file-status')?.textContent).toContain('TXT 显示');
      expect(root.querySelector('.sidebar')).toBeNull();
    },
  );
  it('keeps a CRLF CSV clean when opened, switched and restored, but detects edits', async () => {
    await mount();
    await openDoc('windows.csv', 'name,value\r\na,1\r\n');
    await vi.waitFor(() => expect(root.querySelector('.csv-row-numbers [aria-label="第 2 行"]')?.textContent).toContain('2'));
    expect(root.querySelector('.csv-row-number-header [aria-label="第 1 行"]')?.textContent).toContain('1');
    expect(root.querySelector('footer .csv-status')).not.toBeNull();
    expect(root.querySelector('.csv-preview .csv-status')).toBeNull();
    expect(root.querySelector('[role="tab"][aria-label="windows.csv，已保存"]')).not.toBeNull();
    root.querySelector<HTMLButtonElement>('[aria-label="源码"]')!.click();
    await nextTick();
    root.querySelector<HTMLButtonElement>('[aria-label="分屏"]')!.click();
    await nextTick();
    expect(root.querySelector('[role="tab"][aria-label="windows.csv，已保存"]')).not.toBeNull();
    await close();
    unmount();
    await mount();
    expect(root.querySelector('[role="tab"][aria-label="windows.csv，已保存"]')).not.toBeNull();
    editor().dispatch({ changes: { from: 0, insert: 'edited' } });
    await nextTick();
    expect(root.querySelector('[role="tab"][aria-label="windows.csv，未保存"]')).not.toBeNull();
  });
  it('shows a single close control without an automatic close tooltip in About', async () => {
    await mount();
    root.querySelectorAll<HTMLButtonElement>('.app-menu > .menu-group > button')[3].click();
    await nextTick();
    [...root.querySelectorAll<HTMLButtonElement>('.menu-popup button')]
      .find((button) => button.textContent?.includes('关于 zNote'))!
      .click();
    await nextTick();
    await nextTick();
    expect(root.querySelectorAll('[role="dialog"] button')).toHaveLength(1);
    expect(root.querySelector('[role="tooltip"]')).toBeNull();
    expect(root.querySelector('[role="dialog"] button')?.getAttribute('aria-label')).toBe('关闭 关于 zNote');
  });
  it('keeps keyboard tab navigation focused and marks the current outline heading', async () => {
    await mount();
    await openDoc('note.md', '# First\n\ntext\n\n## Second\n\nlast');
    editor().dispatch({ selection: { anchor: 28 } });
    await nextTick();
    expect(root.querySelector('.outline-link[aria-current="location"]')?.textContent).toContain('Second');
    key('n');
    await nextTick();
    const tab = root.querySelectorAll<HTMLButtonElement>('[role="tab"]')[2];
    tab.focus();
    tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    await nextTick();
    await nextTick();
    expect(document.activeElement?.getAttribute('role')).toBe('tab');
    expect(document.activeElement?.getAttribute('aria-selected')).toBe('true');
  });
  it('adjusts and restores pane preferences without altering text, and exits focus mode', async () => {
    await mount();
    await openDoc('note.md', '# Heading\n\ntext');
    const original = editor().state.doc.toString();
    const splitter = root.querySelector<HTMLElement>('[aria-label="文档大纲宽度"]')!;
    splitter.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await nextTick();
    expect(localStorage.getItem('znote-sidebar-width')).toBe('254');
    root.querySelector<HTMLButtonElement>('[aria-label="分屏"]')!.click();
    await nextTick();
    root
      .querySelector<HTMLElement>('[aria-label="编辑与预览比例"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await nextTick();
    expect(localStorage.getItem('znote-split-percent')).toBe('51');
    root.querySelector<HTMLButtonElement>('.focus-toggle')!.click();
    await nextTick();
    expect(root.querySelector('.app')?.classList.contains('focus-mode')).toBe(true);
    expect(root.querySelector('.sidebar')).toBeNull();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await nextTick();
    expect(root.querySelector('.sidebar')).not.toBeNull();
    expect(editor().state.doc.toString()).toBe(original);
    unmount();
    await mount();
    expect(root.querySelector('.writing-area')?.getAttribute('style')).toContain('51%');
  });
  it('shows the restore icon while maximized and tracks external resize', async () => {
    await mount();
    const control = root.querySelector<HTMLButtonElement>('.window-controls button:nth-child(2)')!;
    expect(control.getAttribute('aria-label')).toBe('最大化');
    control.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await nextTick();
    expect(control.getAttribute('aria-label')).toBe('还原');
    bridge.maximized = false;
    bridge.resized?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await nextTick();
    expect(control.getAttribute('aria-label')).toBe('最大化');
  });
});
describe('software updates', () => {
  beforeEach(() => {
    Object.values(updater).forEach((mock) => mock.mockReset());
    updater.close.mockResolvedValue(undefined);
  });
  it('shows cumulative progress, permits editing and retries after a download failure', async () => {
    let progress!: (event: import('@tauri-apps/plugin-updater').DownloadEvent) => void;
    let failDownload!: (reason: Error) => void;
    updater.check.mockResolvedValue({
      version: '0.1.3',
      download: updater.download,
      install: updater.install,
      close: updater.close,
    });
    updater.download.mockImplementation((callback) => {
      progress = callback;
      return new Promise<void>((_, reject) => {
        failDownload = reject;
      });
    });
    await mount();
    root.querySelectorAll<HTMLButtonElement>('.app-menu > .menu-group > button')[3].click();
    await nextTick();
    const button = [...root.querySelectorAll<HTMLButtonElement>('.menu-popup button')].find((entry) =>
      entry.textContent?.includes('检查更新'),
    )!;
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    progress({ event: 'Started', data: { contentLength: 1000 } });
    progress({ event: 'Progress', data: { chunkLength: 200 } });
    progress({ event: 'Progress', data: { chunkLength: 150 } });
    await nextTick();
    expect(button.textContent).toContain('35%');
    expect(button.disabled).toBe(true);
    expect(root.querySelector('.menu-popup')).not.toBeNull();
    expect(editor().state.facet(EditorView.editable)).toBe(true);
    editor().dispatch({ changes: { from: 0, insert: 'download in background' } });
    expect(editor().state.doc.toString()).toContain('download in background');
    expect(updater.install).not.toHaveBeenCalled();
    progress({ event: 'Started', data: {} });
    await nextTick();
    expect(button.textContent).toContain('下载中…');
    failDownload(new Error('network interrupted'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await nextTick();
    expect(button.disabled).toBe(false);
    expect(button.textContent).toContain('v0.1.2');
    expect(root.textContent).toContain('下载更新失败');
    expect(updater.close).toHaveBeenCalled();
    updater.check.mockResolvedValue(null);
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(updater.check).toHaveBeenCalledTimes(2);
    expect(updater.install).not.toHaveBeenCalled();
  });
  it('checks, installs and relaunches from the Help menu', async () => {
    updater.check.mockResolvedValue({
      version: '0.1.3',
      download: updater.download,
      install: updater.install,
      close: updater.close,
    });
    updater.download.mockResolvedValue(undefined);
    updater.install.mockResolvedValue(undefined);
    updater.close.mockResolvedValue(undefined);
    updater.relaunch.mockResolvedValue(undefined);
    await mount();
    root.querySelectorAll<HTMLButtonElement>('.app-menu > .menu-group > button')[3].click();
    await nextTick();
    const updateButton = [...root.querySelectorAll<HTMLButtonElement>('.menu-popup button')].find((button) =>
      button.textContent?.includes('检查更新'),
    )!;
    expect(updateButton.textContent).toContain('v0.1.2');
    expect(root.textContent).not.toContain('当前版本');
    updateButton.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(updater.check).toHaveBeenCalled();
    expect(updater.download).toHaveBeenCalled();
    expect(updater.install).toHaveBeenCalled();
    expect(updater.relaunch).toHaveBeenCalled();
  });
});
describe('Markdown width settings', () => {
  it('keeps the outline toggle usable after switching tabs and rebinds gutter measurements', async () => {
    const observers: { callback: () => void; target?: Element; disconnect: ReturnType<typeof vi.fn> }[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        entry = { callback: () => {}, target: undefined as Element | undefined, disconnect: vi.fn() };
        constructor(callback: () => void) {
          this.entry.callback = callback;
          observers.push(this.entry);
        }
        observe(target: Element) {
          this.entry.target = target;
        }
        disconnect() {
          this.entry.disconnect();
        }
      },
    );
    await mount();
    await openDoc('note.md', '# heading');
    const first = observers.at(-1)!;
    expect(first.target).toBe(root.querySelector('.cm-gutters'));
    root.querySelector<HTMLButtonElement>('.outline-toggle')!.click();
    await nextTick();
    expect(root.querySelector('.sidebar')).toBeNull();
    await openDoc('other.txt', 'text');
    expect(first.disconnect).toHaveBeenCalled();
    expect(first.target?.isConnected).toBe(false);
    expect(root.querySelector('.outline-toggle')).toBeNull();
    root.querySelectorAll<HTMLButtonElement>('.tab [role="tab"]')[1].click();
    await nextTick();
    const current = observers.at(-1)!;
    expect(current.target).toBe(root.querySelector('.cm-gutters'));
    expect(current.target?.isConnected).toBe(true);
    const toggle = root.querySelector<HTMLButtonElement>('.outline-toggle')!;
    current.callback();
    await nextTick();
    expect(toggle.style.width).toBe('37px');
    expect(toggle.getAttribute('aria-label')).toBe('展开文档大纲');
    toggle.click();
    await nextTick();
    expect(root.querySelector('.sidebar')).not.toBeNull();
    expect(toggle.getAttribute('aria-label')).toBe('收起文档大纲');
    vi.spyOn(current.target!, 'getBoundingClientRect').mockReturnValue({ width: 64 } as DOMRect);
    current.callback();
    await nextTick();
    expect(toggle.style.width).toBe('64px');
  });

  it('defaults to standard width and restores a per-tab width choice', async () => {
    await mount();
    await openDoc('note.md', '# heading');
    expect(root.querySelector('.writing-area')?.classList.contains('markdown-width-standard')).toBe(true);
    [...root.querySelectorAll<HTMLButtonElement>('.menu-group > button')]
      .find((button) => button.textContent === '格式')!
      .click();
    await nextTick();
    [...root.querySelectorAll<HTMLButtonElement>('.menu-popup button')]
      .find((button) => button.textContent?.includes('Markdown 设置'))!
      .click();
    await nextTick();
    await nextTick();
    const width = root.querySelector<HTMLSelectElement>('select[aria-label="显示宽度"]')!;
    width.value = 'compact';
    width.dispatchEvent(new Event('change', { bubbles: true }));
    await nextTick();
    expect(root.querySelector('.writing-area')?.classList.contains('markdown-width-compact')).toBe(true);
    root.querySelector<HTMLButtonElement>('[aria-label="关闭 Markdown 设置"]')!.click();
    await nextTick();
    await openDoc('other.md', '# second');
    expect(root.querySelector('.writing-area')?.classList.contains('markdown-width-standard')).toBe(true);
    root.querySelectorAll<HTMLButtonElement>('.tab [role="tab"]')[1].click();
    await nextTick();
    expect(root.querySelector('.writing-area')?.classList.contains('markdown-width-compact')).toBe(true);
    await close();
    expect((bridge.data as { notes: { markdownWidth: string }[] }).notes[1].markdownWidth).toBe('compact');
    unmount();
    await mount();
    expect(root.querySelector('.writing-area')?.classList.contains('markdown-width-compact')).toBe(true);
  });
});

async function rightClick(element: Element) {
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
  element.dispatchEvent(event);
  await nextTick();
  await nextTick();
  expect(event.defaultPrevented).toBe(true);
}
function labels() {
  return [...root.querySelectorAll('[role="menuitem"]')].map((button) => button.textContent);
}
async function choose(label: string) {
  const button = [...root.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (button) => button.textContent === label,
  )!;
  expect(button).toBeDefined();
  button.click();
  await new Promise((resolve) => setTimeout(resolve, 10));
  await nextTick();
}
async function openDoc(name: string, text: string, readOnly = false) {
  bridge.open = { path: `C:/${name}`, text, encoding: 'UTF-8', bom: false, lineEnding: 'LF', revision: 'revision', readOnly };
  bridge.readOnly[`C:/${name}`] = readOnly;
  key('o');
  await new Promise((resolve) => setTimeout(resolve, 30));
  await nextTick();
}
describe('regional context menus', () => {
  it('marks read-only files and makes the targeted inactive file writable without losing edits', async () => {
    await mount();
    await openDoc('readonly.txt', 'original', true);
    editor().dispatch({ changes: { from: 0, insert: 'edited ' } });
    await openDoc('writable.txt', 'other');
    const readonlyTab = root.querySelectorAll('.tab')[1]!;
    expect(readonlyTab.textContent).toContain('只读');
    expect(root.querySelector('.tab.active .read-only-label')).toBeNull();
    await rightClick(root.querySelector('.tab.active')!);
    expect(labels()).not.toContain('转为可写文件');
    await rightClick(readonlyTab);
    expect(labels()).toContain('转为可写文件');
    await choose('转为可写文件');
    expect(bridge.writableArgs).toEqual({ path: 'C:/readonly.txt' });
    expect(readonlyTab.querySelector('.read-only-label')).toBeNull();
    expect(root.querySelector('.tab.active')?.textContent).toContain('writable.txt');
    await rightClick(readonlyTab);
    expect(labels()).not.toContain('转为可写文件');
    readonlyTab.querySelector<HTMLButtonElement>('[role="tab"]')!.click();
    await nextTick();
    expect(editor().state.doc.toString()).toBe('edited original');
    expect(root.querySelector('.tab.active [role="tab"]')?.getAttribute('aria-label')).toContain('未保存');
  });
  it('retains the read-only mark on failure and reads disk attributes again after restoring a session', async () => {
    await mount();
    await openDoc('readonly.txt', 'original', true);
    bridge.writableFail = true;
    await rightClick(root.querySelector('.tab.active')!);
    await choose('转为可写文件');
    expect(root.querySelector('.tab.active .read-only-label')).not.toBeNull();
    expect(root.textContent).toContain('转为可写失败');
    await close();
    unmount();
    await mount();
    expect(root.querySelector('.tab.active .read-only-label')).not.toBeNull();
    bridge.readOnly['C:/readonly.txt'] = false;
    window.dispatchEvent(new Event('focus'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(root.querySelector('.tab.active .read-only-label')).toBeNull();
  });
  it('targets an inactive tab and exposes the exact tab and blank-area commands', async () => {
    await mount();
    key('n');
    await nextTick();
    await rightClick(root.querySelector('.tab')!);
    expect(labels()).toEqual([
      '保存',
      '另存为',
      '复制文件名',
      '复制完整路径',
      '关闭',
      '关闭左侧标签',
      '关闭右侧标签',
      '关闭其他标签',
      '关闭全部标签',
    ]);
    await choose('复制文件名');
    expect(writeText).toHaveBeenLastCalledWith('未命名1.txt');
    expect(root.querySelector('.tab.active')?.textContent).toContain('未命名2.txt');
    await rightClick(root.querySelector('.tab-list')!);
    expect(labels()).toEqual(['打开文件']);
  });
  it('preserves source selection and only offers approved editing commands', async () => {
    await mount();
    editor().dispatch({ changes: { from: 0, insert: 'selected text' }, selection: { anchor: 0, head: 8 } });
    await rightClick(root.querySelector('.cm-content')!);
    expect(labels()).toEqual(['剪切', '复制', '粘贴', '纯文本粘贴', '查找与替换']);
    await choose('复制');
    expect(writeText).toHaveBeenLastCalledWith('selected');
    expect(editor().state.selection.main.to).toBe(8);
    await rightClick(root.querySelector('.cm-content')!);
    await choose('纯文本粘贴');
    expect(editor().state.doc.toString()).toBe('pasted text');
  });
  it('rejects delayed paste after the document changes', async () => {
    await mount();
    let resolve!: (text: string) => void;
    readText.mockImplementationOnce(
      () =>
        new Promise<string>((done) => {
          resolve = done;
        }),
    );
    await rightClick(root.querySelector('.cm-content')!);
    const paste = [...root.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (button) => button.textContent === '粘贴',
    )!;
    paste.click();
    editor().dispatch({ changes: { from: 0, insert: 'newer' } });
    resolve('stale');
    await new Promise((done) => setTimeout(done, 10));
    expect(editor().state.doc.toString()).toBe('newer');
  });
  it('stops a close-left batch on cancel without closing later tabs', async () => {
    await mount();
    key('n');
    key('n');
    await nextTick();
    await rightClick(root.querySelectorAll('.tab')[2]);
    await choose('关闭左侧标签');
    expect(root.querySelector('[role="dialog"]')?.textContent).toContain('未命名1.txt');
    [...root.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
      .find((button) => button.textContent === '取消')!
      .click();
    await nextTick();
    expect(root.querySelectorAll('.tab')).toHaveLength(3);
  });
  it('closes a batch in order and retains one empty tab after closing all', async () => {
    await mount();
    key('n');
    key('n');
    await nextTick();
    await rightClick(root.querySelectorAll('.tab')[1]);
    await choose('关闭全部标签');
    for (const name of ['未命名1.txt', '未命名2.txt', '未命名3.txt']) {
      expect(root.querySelector('[role="dialog"]')?.textContent).toContain(name);
      expect(document.activeElement?.textContent).toBe('取消');
      const discard = [...root.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
        (button) => button.textContent === '不保存',
      )!;
      discard.focus();
      discard.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(root.querySelectorAll('.tab')).toHaveLength(1);
    expect(editor().state.doc.length).toBe(0);
    expect(root.querySelector('[role="dialog"]')).toBeNull();
  });
  it('copies CSV cells, rows and columns with TSV quoting and maps to source', async () => {
    await mount();
    await openDoc('table.csv', 'name,value\n"a,b","x\ny"\nc,3');
    const cell = root.querySelector('tbody td')!;
    await rightClick(cell);
    expect(labels()).toEqual(['复制单元格', '复制整行', '复制整列', '定位到源码']);
    await choose('复制整行');
    expect(writeText).toHaveBeenLastCalledWith('a,b\t"x\ny"');
    await rightClick(cell);
    await choose('复制整列');
    expect(writeText).toHaveBeenLastCalledWith('name\r\na,b\r\nc');
    await rightClick(root.querySelector('.csv-preview')!);
    expect(labels()).toEqual(['CSV 设置']);
    await rightClick(cell);
    await choose('定位到源码');
    expect(editor().state.selection.main.head).toBe(11);
  });
  it('copies JSON properties, values and node source without losing integer precision', async () => {
    await mount();
    await openDoc('data.json', '{"id":9007199254740993,"nested":{"x":1}}');
    const row = [...root.querySelectorAll('.json-preview-row')].find((row) => row.textContent?.includes('id:'))!;
    await rightClick(row);
    expect(labels()).toEqual(['复制选中文字', '复制属性名', '复制值', '复制节点原文', '定位到源码']);
    await choose('复制值');
    expect(writeText).toHaveBeenLastCalledWith('9007199254740993');
    await rightClick(row);
    await choose('复制节点原文');
    expect(writeText).toHaveBeenLastCalledWith('"id":9007199254740993');
    await rightClick(row);
    await choose('复制属性名');
    expect(writeText).toHaveBeenLastCalledWith('id');
  });
  it('syncs JSON split preview selection with cursor at trailing comma, indentation, and preview clicks', async () => {
    const source = [
      '{',
      '  "kind": "event",',
      '  "meta": {',
      '    "subEvents": [',
      '      "异常徘徊",',
      '      "超时滞留"',
      '    ],',
      '    "triggerMode": "small_model"',
      '  }',
      '}',
    ].join('\n');
    await mount();
    await openDoc('event.json', source);

    const selectedText = () => root.querySelector('.json-preview-row.preview-selected')?.textContent?.trim();
    const moveCursor = async (anchor: number) => {
      editor().dispatch({ selection: { anchor } });
      await nextTick();
    };

    const itemStart = source.indexOf('"异常徘徊"');
    const itemLineStart = source.lastIndexOf('\n', itemStart) + 1;
    const afterComma = itemStart + '"异常徘徊",'.length;
    await moveCursor(afterComma);
    expect(selectedText()).toBe('"异常徘徊"');

    await moveCursor(itemLineStart);
    expect(selectedText()).toBe('"异常徘徊"');

    const closeAfterComma = source.indexOf('],') + 2;
    await moveCursor(closeAfterComma);
    expect(selectedText()).toBe(']');

    // Clicking a parent container row selects it and still copies the full array/node via context menu
    const subEventsRow = [...root.querySelectorAll<HTMLElement>('.json-preview-row')].find((r) => r.textContent?.includes('subEvents:'))!;
    subEventsRow.click();
    await nextTick();
    expect(selectedText()).toBe('subEvents: [');
    await rightClick(subEventsRow);
    await choose('复制值');
    expect(writeText).toHaveBeenLastCalledWith('[\n      "异常徘徊",\n      "超时滞留"\n    ]');
  });
  it('shows compact and expanded JSON text without changing the source, and copies the visible preview', async () => {
    const source = '{ "id": 9007199254740993, "id": 2 }';
    await mount();
    await openDoc('data.json', source);
    const compact = root.querySelector<HTMLButtonElement>('.json-preview-pane button[title^="压缩预览"]')!;
    compact.click();
    await nextTick();
    expect(root.querySelector('.json-preview-text')?.textContent).toBe('{"id":9007199254740993,"id":2}');
    await rightClick(root.querySelector('.json-preview-text')!);
    expect(labels()).toEqual(['复制选中文字', '复制预览全文']);
    await choose('复制预览全文');
    expect(writeText).toHaveBeenLastCalledWith('{"id":9007199254740993,"id":2}');
    root.querySelector<HTMLButtonElement>('.json-preview-pane button[title^="展开预览"]')!.click();
    await nextTick();
    const expanded = root.querySelector('.json-preview-text')!.textContent!;
    expect(expanded).toContain('\n  "id": 9007199254740993,');
    await rightClick(root.querySelector('.json-preview-text')!);
    await choose('复制预览全文');
    expect(writeText).toHaveBeenLastCalledWith(expanded);
    expect(editor().state.doc.toString()).toBe(source);
    expect(root.querySelector('[role="tab"][aria-label="data.json，已保存"]')).not.toBeNull();
  });
  it('formats JSON when entering live mode and keeps the result editable and undoable', async () => {
    const source = '{"id":9007199254740993,"nested":{"x":1}}';
    await mount();
    await openDoc('data.json', source);
    root.querySelector<HTMLButtonElement>('.mode-switch button[aria-label="原位"]')!.click();
    await nextTick();
    const request = formatWorker.posted.at(-1)!;
    expect(request).toMatchObject({ kind: 'json', text: source });
    formatWorker.onmessage!({
      data: { id: request.id, text: '{\n  "id": 9007199254740993,\n  "nested": {\n    "x": 1\n  }\n}' },
    } as MessageEvent);
    await nextTick();
    expect(editor().state.doc.toString()).toContain('\n  "id": 9007199254740993,');
    editor().dispatch({ changes: { from: editor().state.doc.length - 1, insert: ' ' } });
    expect(editor().state.doc.toString()).toContain('\n }');
    expect(undo(editor())).toBe(true);
    expect(undo(editor())).toBe(true);
    expect(editor().state.doc.toString()).toBe(source);
  });
  it('keeps right preview buttons limited to valid JSON and accepts JSONC comments', async () => {
    await mount();
    await openDoc('broken.json', '{"x":}');
    expect(root.querySelector('.json-preview-pane button')).toBeNull();
    expect(root.querySelector('.json-raw')).not.toBeNull();
    await openDoc('commented.jsonc', '// keep\n{"x":1,}');
    root.querySelector<HTMLButtonElement>('.json-preview-pane button[title^="压缩预览"]')!.click();
    await nextTick();
    expect(root.querySelector('.json-preview-text')?.textContent).toBe('// keep\n{"x":1,}');
  });
  it('exposes JSON actions after display-as and convert-to, and applies source transforms as one undoable edit', async () => {
    await mount();
    editor().dispatch({ changes: { from: 0, insert: '{"x":1}' } });
    const formatMenu = () =>
      [...root.querySelectorAll<HTMLButtonElement>('.app-menu button')].find(
        (button) => button.textContent === '格式',
      )!;
    formatMenu().click();
    await nextTick();
    [...root.querySelectorAll<HTMLButtonElement>('.menu-popup button')]
      .find((button) => button.textContent === '显示为 JSON')!
      .click();
    await nextTick();
    expect(root.querySelector('.json-float-actions button')).not.toBeNull();
    root.querySelector<HTMLButtonElement>('.json-float-actions button')!.click();
    const escape = formatWorker.posted.at(-1)!;
    expect(escape.kind).toBe('escape');
    formatWorker.onmessage!({ data: { id: escape.id, text: JSON.stringify(escape.text) } } as MessageEvent);
    await nextTick();
    expect(editor().state.doc.toString()).toBe('"{\\"x\\":1}"');
    root.querySelectorAll<HTMLButtonElement>('.json-float-actions button')[1].click();
    const unescape = formatWorker.posted.at(-1)!;
    expect(unescape.kind).toBe('unescape');
    formatWorker.onmessage!({ data: { id: unescape.id, text: JSON.parse(unescape.text) } } as MessageEvent);
    await nextTick();
    expect(editor().state.doc.toString()).toBe('{"x":1}');
    undo(editor());
    await nextTick();
    expect(editor().state.doc.toString()).toBe('"{\\"x\\":1}"');
    key('n');
    await nextTick();
    editor().dispatch({ changes: { from: 0, insert: '{"y":2}' } });
    formatMenu().click();
    await nextTick();
    [...root.querySelectorAll<HTMLButtonElement>('.menu-popup button')]
      .find((button) => button.textContent === '转为 JSON')!
      .click();
    await nextTick();
    expect(root.querySelector('.json-preview-pane button')).not.toBeNull();
    expect(root.querySelectorAll('.json-float-actions button')).toHaveLength(4);
  });
  it('does not enter a live Markdown block on right-click and copies source or plain text', async () => {
    await mount();
    await openDoc('note.md', '# Title\n\n**bold** text');
    const block = root.querySelector('.live-rendered')!;
    const anchor = editor().state.selection.main.head;
    block.dispatchEvent(new MouseEvent('mousedown', { button: 2, bubbles: true, cancelable: true }));
    await rightClick(block);
    expect(editor().state.selection.main.head).toBe(anchor);
    expect(labels()).toEqual(['编辑块', '复制块原文', '复制块纯文本']);
    await choose('复制块原文');
    expect(writeText).toHaveBeenLastCalledWith('**bold** text');
    await rightClick(block);
    await choose('复制块纯文本');
    expect(writeText).toHaveBeenLastCalledWith('bold text');
  });
  it('provides preview and outline commands and suppresses chrome-region menus', async () => {
    await mount();
    await openDoc('note.md', '# Title\n\n## Child\n\nParagraph');
    await rightClick(root.querySelector('.outline-link')!);
    expect(labels()).toEqual(['复制标题']);
    await choose('复制标题');
    expect(writeText).toHaveBeenLastCalledWith('Title');
    await rightClick(root.querySelector('.sidebar')!);
    expect(labels()).toEqual(['全部展开', '全部折叠']);
    await choose('全部折叠');
    expect(root.querySelectorAll('.outline-link')).toHaveLength(1);
    root.querySelector<HTMLButtonElement>('[aria-label="分屏"]')!.click();
    await nextTick();
    await rightClick(root.querySelector('article.preview p')!);
    expect(labels()).toEqual(['复制选中文字', '复制所在块原文', '定位到源码']);
    await choose('复制所在块原文');
    expect(writeText).toHaveBeenLastCalledWith('Paragraph');
    for (const selector of ['.titlebar', '.mode-switch', 'footer', '.cm-gutters']) {
      await rightClick(root.querySelector(selector)!);
      expect(root.querySelector('[role="menu"]')).toBeNull();
    }
  });
  it('limits search-input clipboard operations to that input', async () => {
    await mount();
    editor().dispatch({ changes: { from: 0, insert: 'document' } });
    key('f');
    await nextTick();
    const input = root.querySelector<HTMLInputElement>('input[name="search"]')!;
    input.value = 'query';
    input.setSelectionRange(0, 5);
    await rightClick(input);
    expect(labels()).toEqual(['撤销', '剪切', '复制', '粘贴', '全选']);
    await choose('复制');
    expect(writeText).toHaveBeenLastCalledWith('query');
    expect(editor().state.doc.toString()).toBe('document');
    await rightClick(input);
    await choose('粘贴');
    expect(input.value).toBe('pasted');
    expect(editor().state.doc.toString()).toBe('document');
  });
});
afterEach(() => {
  unmount();
  vi.unstubAllGlobals();
});

describe('editor typography', () => {
  it('changes global font size in settings and restores it after remounting', async () => {
    await mount();
    expect((root.querySelector('.app') as HTMLElement).style.getPropertyValue('--font-size-reading')).toBe('14px');
    [...root.querySelectorAll<HTMLButtonElement>('.menu-group > button')]
      .find((button) => button.textContent === '帮助')!
      .click();
    await nextTick();
    [...root.querySelectorAll<HTMLButtonElement>('.menu-popup button')]
      .find((button) => button.textContent?.trim() === '设置')!
      .click();
    await nextTick();
    await nextTick();
    const input = root.querySelector<HTMLInputElement>('input[aria-label="字体大小"]')!;
    expect(input.value).toBe('14');
    input.value = '20';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await nextTick();
    const appRoot = root.querySelector('.app') as HTMLElement;
    expect(appRoot.style.getPropertyValue('--font-size-reading')).toBe('20px');
    expect(appRoot.style.getPropertyValue('--font-size-code')).toBe('20px');
    expect(localStorage.getItem('znote-font-size')).toBe('20');
    for (const value of ['', '9', '33', '14.5']) {
      input.value = value;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await nextTick();
      expect(input.value).toBe('20');
      expect(localStorage.getItem('znote-font-size')).toBe('20');
    }
    unmount();
    await mount();
    expect((root.querySelector('.app') as HTMLElement).style.getPropertyValue('--font-size-code')).toBe('20px');
  });

  it('uses reading type for prose and monospaced type for structured text', async () => {
    await mount();
    expect(root.querySelector('.writing-area')?.classList.contains('reading')).toBe(true);
    await openDoc('query.sql', 'select 1');
    expect(root.querySelector('.writing-area')?.classList.contains('structured')).toBe(true);
    await openDoc('notes.txt', '中文正文');
    expect(root.querySelector('.writing-area')?.classList.contains('reading')).toBe(true);
    [...root.querySelectorAll<HTMLButtonElement>('.app-menu button')]
      .find((button) => button.textContent === '格式')!
      .click();
    await nextTick();
    [...root.querySelectorAll<HTMLButtonElement>('.menu-popup button')]
      .find((button) => button.textContent === '显示为 JSON')!
      .click();
    await nextTick();
    expect(root.querySelector('.writing-area')?.classList.contains('structured')).toBe(true);
  });
});
describe('session lifecycle', () => {
  it('saves dialog-opened files to their original path and leaves new files without a path', async () => {
    await mount();
    key('s');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(bridge.saveArgs).toMatchObject({ path: null, saveAs: false });
    await openDoc('original.txt', 'original');
    editor().dispatch({ changes: { from: 0, insert: 'edited ' } });
    key('s');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(bridge.saveArgs).toMatchObject({ path: 'C:/original.txt', text: 'edited original', saveAs: false });
  });
  it('selects the nearest left tab after closing the active tab, or the right tab when first', async () => {
    await mount();
    await openDoc('a.txt', 'a');
    await openDoc('b.txt', 'b');
    root.querySelectorAll<HTMLButtonElement>('.tab .close-tab')[2].click();
    await nextTick();
    expect(root.querySelector('.tab.active')?.textContent).toContain('a.txt');
    root.querySelectorAll<HTMLButtonElement>('.tab [role="tab"]')[0].click();
    await nextTick();
    root.querySelectorAll<HTMLButtonElement>('.tab .close-tab')[0].click();
    await nextTick();
    [...root.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
      .find((button) => button.textContent === '不保存')!
      .click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await nextTick();
    expect(root.querySelector('.tab.active')?.textContent).toContain('a.txt');
    await openDoc('c.txt', 'c');
    root.querySelectorAll<HTMLButtonElement>('.tab [role="tab"]')[0].click();
    await nextTick();
    root.querySelectorAll<HTMLButtonElement>('.tab .close-tab')[1].click();
    await nextTick();
    expect(root.querySelector('.tab.active')?.textContent).toContain('a.txt');
  });
  it.each(['blank', 'draft', 'undo history', 'multiple tabs'])('opens an associated file in a running window: %s', async (scenario) => {
    await mount();
    if (scenario === 'multiple tabs') key('n');
    if (scenario === 'draft' || scenario === 'undo history') {
      editor().dispatch({ changes: { from: 0, insert: 'draft' } });
      if (scenario === 'undo history') undo(editor());
    }
    bridge.requests.push({ path: 'C:/external.txt', text: 'external', encoding: 'UTF-8', bom: false, lineEnding: 'LF', revision: 'rev', readOnly: false });
    bridge.associatedOpen!();
    await vi.waitFor(() => expect(root.querySelector('.tab.active')?.textContent).toContain('external.txt'));
    expect(editor().state.doc.toString()).toBe('external');
    expect(root.querySelectorAll('[role="tab"]')).toHaveLength(scenario === 'blank' ? 1 : scenario === 'multiple tabs' ? 3 : 2);
  });
  it('shows associated files of every format as saved until their content changes', async () => {
    bridge.requests = ['txt', 'md', 'json', 'csv'].map((extension) => ({
      path: `C:/sample.${extension}`,
      text: extension === 'csv' ? 'name,value\na,1' : 'content',
      encoding: 'UTF-8',
      bom: false,
      lineEnding: 'LF',
      revision: 'revision',
    }));
    await mount();
    expect(root.querySelectorAll('[role="tab"]')).toHaveLength(4);
    for (const extension of ['txt', 'md', 'json', 'csv']) {
      expect(root.querySelector(`[role="tab"][aria-label="sample.${extension}，已保存"]`)).not.toBeNull();
    }
    expect(root.querySelector('.csv-preview table')).not.toBeNull();
    key('s');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(bridge.saveArgs).toMatchObject({ path: 'C:/sample.csv', saveAs: false });
    key('w');
    await nextTick();
    expect(root.querySelector('[role="dialog"]')).toBeNull();
    expect(root.querySelector('[role="tab"][aria-label="sample.csv，已保存"]')).toBeNull();
    root.querySelector<HTMLButtonElement>('[role="tab"][aria-label="sample.txt，已保存"]')!.click();
    await nextTick();
    editor().dispatch({ changes: { from: 0, insert: 'edited ' } });
    await nextTick();
    expect(root.querySelector('[role="tab"][aria-label="sample.txt，未保存"]')).not.toBeNull();
    key('s');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(bridge.saveArgs).toMatchObject({ path: 'C:/sample.txt', text: 'edited content', saveAs: false });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey: true, bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(bridge.saveArgs).toMatchObject({ path: 'C:/sample.txt', saveAs: true });
  });
  it('resizes CSV columns without changing save status and restores the widths', async () => {
    await mount();
    await openDoc('table.csv', 'name,value\na,1');
    const handle = root.querySelector<HTMLElement>('.csv-preview th .csv-resize-handle')!;
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await nextTick();
    expect(root.querySelector('.csv-header-table')?.outerHTML).toContain('176px');
    handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 100 }));
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 150 }));
    window.dispatchEvent(new MouseEvent('pointerup'));
    await nextTick();
    expect(root.querySelector('.csv-header-table')?.outerHTML).toContain('226px');
    expect(root.querySelector('[role="tab"][aria-label="table.csv，已保存"]')).not.toBeNull();
    await close();
    expect((bridge.data as { notes: { csvColumnWidths: number[] }[] }).notes[1].csvColumnWidths).toEqual([226, 160]);
    (bridge.data as { notes: { csvOptions: { firstRowHeader: boolean } }[] }).notes[1].csvOptions.firstRowHeader =
      false;
    unmount();
    await mount();
    expect(root.querySelector('.csv-preview col')?.getAttribute('style')).toContain('226px');
    expect(root.querySelector('.csv-preview td .csv-resize-handle')).not.toBeNull();
    expect(root.querySelector('[role="tab"][aria-label="table.csv，已保存"]')).not.toBeNull();
  });
  it('starts with empty txt and restores temporary tabs with no exit prompt', async () => {
    await mount();
    expect(root.textContent).not.toContain('欢迎使用');
    expect(editor().state.doc.length).toBe(0);
    editor().dispatch({ changes: { from: 0, insert: 'temporary text' }, selection: { anchor: 6 } });
    key('n');
    await nextTick();
    await close();
    expect(bridge.destroy).toHaveBeenCalledOnce();
    expect(root.querySelector('[role="dialog"]')).toBeNull();
    const data = bridge.data as { notes: { editor: { doc: string } }[]; activeIndex: number };
    expect(data.notes.map((n) => n.editor.doc)).toEqual(['temporary text', '']);
    expect(data.activeIndex).toBe(1);
    expect((bridge.data as { notes: { name: string }[] }).notes.map((n) => n.name)).toEqual([
      '未命名1.txt',
      '未命名2.txt',
    ]);
    unmount();
    await mount();
    expect(root.querySelectorAll('.tab')).toHaveLength(2);
    expect(editor().state.doc.length).toBe(0);
    key('n');
    await nextTick();
    expect(root.textContent).toContain('未命名3.txt');
    key('w');
    await nextTick();
    expect(root.querySelector('[role="dialog"]')?.textContent).toContain('保存更改');
    const cancel = [...root.querySelectorAll('button')].find((button) => button.textContent === '取消')!;
    cancel.click();
    await nextTick();
    expect(root.querySelectorAll('.tab')).toHaveLength(3);
  });
  it('keeps original paths and dirty content without writing the source file', async () => {
    bridge.open = {
      path: 'C:/test.txt',
      text: 'on disk',
      encoding: 'UTF-8',
      bom: false,
      lineEnding: 'LF',
      revision: 'disk-version',
    };
    await mount();
    key('o');
    await new Promise((resolve) => setTimeout(resolve, 10));
    editor().dispatch({ changes: { from: 0, to: 7, insert: 'unsaved change' } });
    await close();
    unmount();
    await mount();
    expect(editor().state.doc.toString()).toBe('unsaved change');
    await close();
    const data = bridge.data as { notes: { path: string | null; dirty: boolean; saved: string; revision: string }[] };
    expect(data.notes[1]).toMatchObject({
      path: 'C:/test.txt',
      dirty: true,
      saved: 'on disk',
      revision: 'disk-version',
    });
  });
  it('blocks exit when persistence fails and retries successfully', async () => {
    await mount();
    editor().dispatch({ changes: { from: 0, insert: 'keep me' } });
    bridge.fail = true;
    await close();
    await nextTick();
    expect(bridge.destroy).not.toHaveBeenCalled();
    expect(root.textContent).toContain('会话保存失败');
    bridge.fail = false;
    await close();
    expect(bridge.destroy).toHaveBeenCalledOnce();
  });
  it('removes discarded tabs from the next restored session', async () => {
    await mount();
    editor().dispatch({ changes: { from: 0, insert: 'discard me' } });
    key('w');
    await nextTick();
    [...root.querySelectorAll('button')].find((button) => button.textContent === '不保存')!.click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await close();
    unmount();
    await mount();
    expect(editor().state.doc.length).toBe(0);
    expect(root.querySelectorAll('.tab')).toHaveLength(1);
  });
  it('virtualizes large JSON structural previews and clamps out-of-range preview clicks', async () => {
    const bigJson = JSON.stringify(Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`k${i}`, i])), null, 2);
    bridge.open = {
      path: 'C:/big.json',
      text: bigJson,
      encoding: 'UTF-8',
      bom: false,
      lineEnding: 'LF',
      revision: 'v1',
      readOnly: false,
    };
    await mount();
    key('o');
    await new Promise((resolve) => setTimeout(resolve, 30));
    await nextTick();
    const renderedRows = root.querySelectorAll('.json-preview-row');
    expect(renderedRows.length).toBeGreaterThan(0);
    expect(renderedRows.length).toBeLessThan(200);
    const stale = document.createElement('div');
    stale.dataset.sourceStart = '999999';
    stale.dataset.sourceFrom = '999999999';
    root.querySelector('.json-preview')!.append(stale);
    expect(() => stale.click()).not.toThrow();
    expect(editor().state.selection.main.head).toBe(editor().state.doc.length);
  });

  it('CE 2.3: switches an untitled tab to Markdown when saved via first Ctrl+S as .md', async () => {
    await mount();
    editor().dispatch({ changes: { from: 0, insert: '# Hello' } });
    await nextTick();
    bridge.saveResult = {
      path: 'C:/notes/first.md',
      encoding: 'UTF-8',
      bom: false,
      lineEnding: 'LF',
      revision: 'rev-md-1',
      readOnly: false,
    };
    key('s');
    await vi.waitFor(() => expect(root.querySelector('.tab-name')?.textContent).toBe('first.md'));
    await nextTick();
    expect(root.querySelector('.writing-area')?.classList.contains('markdown-width-standard')).toBe(true);
    expect(root.querySelector('.outline')).not.toBeNull();
  });

  it('CE 3.5: lets the window close without overwriting corrupt recovery when recovery_load fails', async () => {
    bridge.data = '{corrupt-json';
    await mount();
    await nextTick();
    expect(root.textContent).toContain('会话读取失败');
    await close();
    // 干净空标签场景直接放行退出，且绝不覆盖原恢复文件
    expect(bridge.destroy).toHaveBeenCalledOnce();
    expect(bridge.data).toBe('{corrupt-json');
  });

  it('CE 5.1: restores Markdown format when undoing a temporary >1M character paste', async () => {
    await mount();
    await openDoc('reversible.md', '# Heading\n' + 'a'.repeat(999_990));
    expect(root.querySelector('.writing-area')?.classList.contains('markdown-width-standard')).toBe(true);
    editor().dispatch({ changes: { from: editor().state.doc.length, insert: '12345' } });
    await nextTick();
    expect(root.querySelector('.writing-area')?.classList.contains('markdown-width-standard')).toBe(false);
    editor().dispatch({ changes: { from: editor().state.doc.length - 5, to: editor().state.doc.length } });
    await nextTick();
    expect(root.querySelector('.writing-area')?.classList.contains('markdown-width-standard')).toBe(true);
  });
});
