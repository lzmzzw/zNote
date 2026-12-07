import { shallowRef, type Ref, type ShallowRef } from 'vue';
import type { EditorView } from '@codemirror/view';
import { clampLine, type Note } from '../document';
import { tabCloseTargets, type ContextMenuItem } from '../context-menu';
import type { JsonPreviewRow } from '../json-preview';
import { visibleOutline, type OutlineNode } from '../outline';

export function useContextMenu(options: {
  notes: ShallowRef<Note[]>;
  active: Ref<Note | undefined>;
  busy: Ref<boolean>;
  closingWindow: Ref<boolean>;
  menu: Ref<'file' | 'edit' | 'format' | 'help' | null>;
  settings: Ref<'general' | 'markdown' | 'csv' | null>;
  headings: Ref<OutlineNode[]>;
  collapsedHeadings: Ref<Record<number, string[]>>;
  jsonRows: ShallowRef<JsonPreviewRow[]>;
  jsonValid: Ref<boolean>;
  jsonPreviewMode: Ref<'compact' | 'expanded' | undefined>;
  jsonPreviewText: Ref<string>;
  getView: () => EditorView | undefined;
  getCsvContextMenu: (event: MouseEvent) => boolean;
  notify: (message: string, opts?: { error?: boolean }) => void;
  locateSource: (note: Note, from: number) => void;
  openFile: () => Promise<void>;
  saveNote: (note?: Note, saveAs?: boolean) => Promise<boolean>;
  makeWritable: (note: Note) => Promise<void>;
  startCloseQueue: (ids: number[]) => void;
  searchPanel: (replace?: boolean) => void;
  scheduleRecovery: (delay?: number) => void;
}) {
  const context = shallowRef<{ x: number; y: number; items: ContextMenuItem[] } | null>(null);
  let contextFocus: HTMLElement | null = null;

  function dismissContext() {
    context.value = null;
    if (contextFocus?.isConnected) contextFocus.focus({ preventScroll: true });
  }

  function showContext(event: MouseEvent, items: ContextMenuItem[]) {
    contextFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const target = event.target instanceof Element ? event.target : null;
    const rect = target?.getBoundingClientRect();
    context.value = { x: event.clientX || rect?.left || 0, y: event.clientY || rect?.bottom || 0, items };
  }

  async function copyText(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      options.notify('已复制');
    } catch (error) {
      options.notify(`复制失败：${error}`, { error: true });
    }
  }

  function selectedText(container: Element) {
    const selection = window.getSelection();
    if (!selection?.rangeCount || !container.contains(selection.anchorNode) || !container.contains(selection.focusNode))
      return '';
    return selection.toString();
  }

  function lineRange(note: Note, start: number, end: number) {
    const doc = note.state.doc;
    const from = doc.line(clampLine(doc, start)).from;
    const to = doc.line(clampLine(doc, end)).to;
    return { from, text: doc.sliceString(from, to) };
  }

  function onContextPointer(event: MouseEvent) {
    if (event.button === 2) event.preventDefault();
  }

  async function editorClipboard(action: 'copy' | 'cut' | 'paste', note: Note, selection = note.state.selection) {
    const version = note.version;
    const valid = () =>
      options.active.value === note &&
      options.notes.value.includes(note) &&
      note.version === version &&
      note.state.selection.eq(selection) &&
      !options.busy.value &&
      !options.closingWindow.value;
    try {
      if (action === 'paste') {
        const text = await navigator.clipboard.readText();
        if (!valid()) return;
        options.getView()?.dispatch({ ...note.state.replaceSelection(text), userEvent: 'input.paste' });
      } else {
        if (selection.ranges.every((range) => range.empty)) return;
        await navigator.clipboard.writeText(
          selection.ranges.map((range) => note.state.doc.sliceString(range.from, range.to)).join('\n'),
        );
        if (action === 'cut' && valid()) {
          options.getView()?.dispatch({
            ...note.state.replaceSelection(''),
            userEvent: 'delete.cut',
          });
        }
      }
      if (valid() || options.active.value === note) options.getView()?.focus();
    } catch (error) {
      options.notify(`剪贴板操作失败：${error}`, { error: true });
    }
  }

  function inputContext(input: HTMLInputElement | HTMLTextAreaElement): ContextMenuItem[] {
    const start = input.selectionStart ?? 0;
    const end = input.selectionEnd ?? start;
    const original = input.value;
    const editable = !input.disabled && !input.readOnly;
    const run = async (action: 'undo' | 'cut' | 'copy' | 'paste' | 'all') => {
      if (!input.isConnected || input.value !== original) return;
      try {
        if (action === 'copy' || action === 'cut') await navigator.clipboard.writeText(original.slice(start, end));
        const pasted = action === 'paste' ? await navigator.clipboard.readText() : '';
        if (!input.isConnected || input.value !== original) return;
        input.focus();
        input.setSelectionRange(start, end);
        if (action === 'all') input.select();
        else if (action === 'undo') document.execCommand('undo');
        else if (action === 'paste' || action === 'cut') {
          const inserted = action === 'paste' ? pasted : '';
          if (!document.execCommand?.('insertText', false, inserted)) {
            input.setRangeText(inserted, start, end, 'end');
            input.dispatchEvent(new Event('input', { bubbles: true }));
          }
        }
      } catch (error) {
        options.notify(`输入框操作失败：${error}`, { error: true });
      }
    };
    return [
      { label: '撤销', disabled: !editable, action: () => run('undo') },
      { label: '剪切', disabled: !editable || start === end, action: () => run('cut') },
      { label: '复制', disabled: start === end, action: () => run('copy') },
      { label: '粘贴', disabled: !editable, action: () => run('paste') },
      { label: '全选', disabled: !original.length, action: () => run('all') },
    ];
  }

  function onContextMenu(event: MouseEvent) {
    event.preventDefault();
    event.stopPropagation();
    context.value = null;
    options.menu.value = null;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest('.context-menu') || options.closingWindow.value || options.busy.value) return;

    const scrollable = target.closest<HTMLElement>(
      '.cm-scroller, .tab-list, .csv-table-wrap, .preview, .outline, .diagram-preview, pre, table, .katex-display',
    );
    if (scrollable === target && (event.clientX || event.clientY)) {
      const bounds = scrollable.getBoundingClientRect();
      if (
        (scrollable.scrollHeight > scrollable.clientHeight &&
          event.clientX >= bounds.left + scrollable.clientLeft + scrollable.clientWidth) ||
        (scrollable.scrollWidth > scrollable.clientWidth &&
          event.clientY >= bounds.top + scrollable.clientTop + scrollable.clientHeight)
      )
        return;
    }

    const input = target.closest<HTMLInputElement | HTMLTextAreaElement>(
      'input:not([type=checkbox]):not([type=radio]), textarea',
    );
    if (input && input.selectionStart !== null) {
      showContext(event, inputContext(input));
      return;
    }
    if (
      target.closest(
        '.titlebar, .mode-switch, .json-float-actions, footer, .cm-gutters, .cm-search, .modal-backdrop, button.close-tab, button.add-tab',
      )
    )
      return;

    const tab = target.closest<HTMLElement>('.tab');
    if (tab) {
      const index = [...(tab.parentElement?.querySelectorAll('.tab') ?? [])].indexOf(tab);
      const note = options.notes.value[index];
      if (!note) return;
      const closeItems = (
        [
          ['关闭', 'current'],
          ['关闭左侧标签', 'left'],
          ['关闭右侧标签', 'right'],
          ['关闭其他标签', 'others'],
          ['关闭全部标签', 'all'],
        ] as const
      ).map(([label, scope]) => {
        const ids = tabCloseTargets(
          options.notes.value.map((n) => n.id),
          note.id,
          scope,
        );
        return { label, disabled: !ids.length, action: () => options.startCloseQueue(ids) };
      });
      const name = note.name;
      const path = note.path;
      showContext(event, [
        {
          label: '保存',
          action: async () => {
            await options.saveNote(note);
          },
        },
        {
          label: '另存为',
          action: async () => {
            await options.saveNote(note, true);
          },
        },
        ...(path && note.readOnly ? [{ label: '转为可写文件', action: () => options.makeWritable(note) }] : []),
        { label: '复制文件名', separator: true, action: () => copyText(name) },
        { label: '复制完整路径', disabled: !path, action: () => copyText(path ?? '') },
        ...closeItems.map((item, idx) => ({ ...item, separator: idx === 0 })),
      ]);
      return;
    }

    if (target.closest('.tabs')) {
      showContext(event, [{ label: '打开文件', action: options.openFile }]);
      return;
    }

    const outlineRow = target.closest('.outline-row');
    if (outlineRow) {
      const title = outlineRow.querySelector('.outline-link')?.textContent ?? '';
      showContext(event, [{ label: '复制标题', action: () => copyText(title) }]);
      return;
    }

    if (target.closest('.sidebar')) {
      const note = options.active.value;
      if (!note) return;
      const all = visibleOutline(options.headings.value, new Set())
        .filter((heading) => heading.children.length)
        .map((heading) => heading.key);
      const set = (keys: string[]) => {
        options.collapsedHeadings.value = { ...options.collapsedHeadings.value, [note.id]: keys };
        options.scheduleRecovery();
      };
      showContext(event, [
        { label: '全部展开', disabled: !all.length, action: () => set([]) },
        { label: '全部折叠', disabled: !all.length, action: () => set(all) },
      ]);
      return;
    }

    const note = options.active.value;
    if (!note) return;

    const liveBlock = target.closest<HTMLElement>('.live-rendered');
    if (liveBlock) {
      const block = lineRange(note, Number(liveBlock.dataset.blockStart), Number(liveBlock.dataset.blockEnd));
      const plain = (liveBlock.innerText ?? liveBlock.textContent ?? '').replace(/\n+$/, '');
      showContext(event, [
        { label: '编辑块', action: () => options.locateSource(note, block.from) },
        { label: '复制块原文', action: () => copyText(block.text) },
        { label: '复制块纯文本', action: () => copyText(plain) },
      ]);
      return;
    }

    if (target.closest('.csv-preview')) {
      if (!options.getCsvContextMenu(event)) {
        showContext(event, [
          {
            label: 'CSV 设置',
            action: () => {
              options.settings.value = 'csv';
            },
          },
        ]);
      }
      return;
    }

    const jsonPreview = target.closest('.json-preview');
    if (jsonPreview) {
      if (options.jsonPreviewMode.value && options.jsonValid.value) {
        const selected = selectedText(jsonPreview);
        const text = options.jsonPreviewText.value;
        showContext(event, [
          { label: '复制选中文字', disabled: !selected, action: () => copyText(selected) },
          { label: '复制预览全文', action: () => copyText(text) },
        ]);
        return;
      }
      const rowElement = target.closest<HTMLElement>('.json-preview-row');
      const rowIndex = rowElement?.dataset.rowIndex !== undefined ? Number(rowElement.dataset.rowIndex) : -1;
      const row = rowIndex >= 0 ? options.jsonRows.value[rowIndex] : undefined;
      const selected = selectedText(jsonPreview);
      const doc = note.state.doc;
      const slice = (from: number, to: number) =>
        doc.sliceString(Math.max(0, Math.min(from, doc.length)), Math.max(0, Math.min(to, doc.length)));
      showContext(event, [
        { label: '复制选中文字', disabled: !selected, action: () => copyText(selected) },
        {
          label: '复制属性名',
          disabled: row?.propertyName === undefined,
          action: () => copyText(row?.propertyName ?? ''),
        },
        {
          label: '复制值',
          disabled: row?.valueFrom === undefined || row?.valueTo === undefined,
          action: () => copyText(slice(row!.valueFrom!, row!.valueTo!)),
        },
        {
          label: '复制节点原文',
          disabled: !row,
          action: () => copyText(slice(row!.nodeFrom ?? row!.from, row!.nodeTo ?? row!.to)),
        },
        { label: '定位到源码', disabled: !row, action: () => options.locateSource(note, row!.from) },
      ]);
      return;
    }

    const markdownPreview = target.closest<HTMLElement>('article.preview');
    if (markdownPreview) {
      const mapped = target.closest<HTMLElement>('[data-source-start]');
      const block = mapped
        ? lineRange(
            note,
            Number(mapped.dataset.sourceStart),
            Number(mapped.dataset.sourceEnd ?? mapped.dataset.sourceStart),
          )
        : undefined;
      const selected = selectedText(markdownPreview);
      showContext(event, [
        { label: '复制选中文字', disabled: !selected, action: () => copyText(selected) },
        { label: '复制所在块原文', disabled: !block, action: () => copyText(block!.text) },
        { label: '定位到源码', disabled: !block, action: () => options.locateSource(note, block!.from) },
      ]);
      return;
    }

    if (target.closest('.cm-content, .cm-line, .cm-scroller, .editor-host')) {
      const view = options.getView();
      if (event.clientX || event.clientY) {
        const pos = view?.posAtCoords({ x: event.clientX, y: event.clientY });
        const selection = note.state.selection;
        if (pos != null && !selection.ranges.some((range) => pos >= range.from && pos <= range.to))
          view?.dispatch({ selection: { anchor: pos } });
      }
      const selection = note.state.selection;
      const version = note.version;
      const clipboard = (action: 'copy' | 'cut' | 'paste') => {
        if (options.active.value === note && note.version === version) return editorClipboard(action, note, selection);
      };
      showContext(event, [
        { label: '剪切', disabled: selection.ranges.every((range) => range.empty), action: () => clipboard('cut') },
        { label: '复制', disabled: selection.ranges.every((range) => range.empty), action: () => clipboard('copy') },
        { label: '粘贴', action: () => clipboard('paste') },
        { label: '纯文本粘贴', action: () => clipboard('paste') },
        {
          label: '查找与替换',
          separator: true,
          action: () => {
            if (options.active.value === note) options.searchPanel();
          },
        },
      ]);
    }
  }

  return {
    context,
    showContext,
    dismissContext,
    copyText,
    onContextPointer,
    editorClipboard,
    onContextMenu,
  };
}
