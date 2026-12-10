import { shallowRef, type Ref, type ShallowRef } from 'vue';
import type { EditorView } from '@codemirror/view';
import { clampLine, type Note } from '../document';
import { tabCloseTargets, type ContextMenuItem } from '../context-menu';
import type { JsonPreviewRow } from '../json-preview';
import { visibleOutline, type OutlineNode } from '../outline';

const SCROLLABLE = '.cm-scroller, .tab-list, .csv-table-wrap, .preview, .outline, .diagram-preview, pre, table, .katex-display';
const IGNORED = '.titlebar, .mode-switch, .json-float-actions, footer, .cm-gutters, .cm-search, .modal-backdrop, button.close-tab, button.add-tab';
const CLOSE_SCOPES = [['关闭', 'current'], ['关闭左侧标签', 'left'], ['关闭右侧标签', 'right'], ['关闭其他标签', 'others'], ['关闭全部标签', 'all']] as const;

export function useContextMenu(options: {
  notes: ShallowRef<Note[]>; active: Ref<Note | undefined>; busy: Ref<boolean>; closingWindow: Ref<boolean>;
  menu: Ref<'file' | 'edit' | 'format' | 'help' | null>; settings: Ref<'general' | 'markdown' | 'csv' | null>;
  headings: Ref<OutlineNode[]>; collapsedHeadings: Ref<Record<number, string[]>>;
  jsonRows: ShallowRef<JsonPreviewRow[]>; jsonValid: Ref<boolean>;
  jsonPreviewMode: Ref<'compact' | 'expanded' | undefined>; jsonPreviewText: Ref<string>;
  getView: () => EditorView | undefined; getCsvContextMenu: (e: MouseEvent) => boolean;
  notify: (msg: string, opts?: { error?: boolean }) => void; locateSource: (note: Note, from: number) => void;
  openFile: () => Promise<void>; saveNote: (note?: Note, saveAs?: boolean) => Promise<boolean>;
  makeWritable: (note: Note) => Promise<void>; startCloseQueue: (ids: number[]) => void;
  searchPanel: (replace?: boolean) => void; scheduleRecovery: (delay?: number) => void;
}) {
  const context = shallowRef<{ x: number; y: number; items: ContextMenuItem[] } | null>(null);
  let contextFocus: HTMLElement | null = null;

  const dismissContext = () => { context.value = null; if (contextFocus?.isConnected) contextFocus.focus({ preventScroll: true }); };
  const showContext = (e: MouseEvent, items: ContextMenuItem[]) => {
    contextFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const rect = (e.target instanceof Element ? e.target : null)?.getBoundingClientRect();
    context.value = { x: e.clientX || rect?.left || 0, y: e.clientY || rect?.bottom || 0, items };
  };
  const copyText = async (text: string) => {
    try { await navigator.clipboard.writeText(text); options.notify('已复制'); }
    catch (err) { options.notify(`复制失败：${err}`, { error: true }); }
  };
  const copyItem = (label: string, getText: () => string, disabled = false, separator = false): ContextMenuItem =>
    ({ label, disabled, separator, action: () => copyText(getText()) });
  const selectedText = (el: Element) => {
    const sel = window.getSelection();
    return sel?.rangeCount && el.contains(sel.anchorNode) && el.contains(sel.focusNode) ? sel.toString() : '';
  };
  const lineRange = (note: Note, start: number, end: number) => {
    const doc = note.state.doc, from = doc.line(clampLine(doc, start)).from, to = doc.line(clampLine(doc, end)).to;
    return { from, text: doc.sliceString(from, to) };
  };
  const onContextPointer = (e: MouseEvent) => { if (e.button === 2) e.preventDefault(); };

  async function editorClipboard(action: 'copy' | 'cut' | 'paste', note: Note, selection = note.state.selection) {
    const version = note.version;
    const valid = () => options.active.value === note && options.notes.value.includes(note) && note.version === version && note.state.selection.eq(selection) && !options.busy.value && !options.closingWindow.value;
    try {
      if (action === 'paste') {
        const text = await navigator.clipboard.readText();
        if (!valid()) return;
        options.getView()?.dispatch({ ...note.state.replaceSelection(text), userEvent: 'input.paste' });
      } else {
        if (selection.ranges.every((r) => r.empty)) return;
        await navigator.clipboard.writeText(selection.ranges.map((r) => note.state.doc.sliceString(r.from, r.to)).join('\n'));
        if (action === 'cut' && valid()) options.getView()?.dispatch({ ...note.state.replaceSelection(''), userEvent: 'delete.cut' });
      }
      if (valid() || options.active.value === note) options.getView()?.focus();
    } catch (err) { options.notify(`剪贴板操作失败：${err}`, { error: true }); }
  }

  function inputContext(input: HTMLInputElement | HTMLTextAreaElement): ContextMenuItem[] {
    const start = input.selectionStart ?? 0, end = input.selectionEnd ?? start, orig = input.value, editable = !input.disabled && !input.readOnly;
    const run = async (a: 'undo' | 'cut' | 'copy' | 'paste' | 'all') => {
      if (!input.isConnected || input.value !== orig) return;
      try {
        if (a === 'copy' || a === 'cut') await navigator.clipboard.writeText(orig.slice(start, end));
        const pasted = a === 'paste' ? await navigator.clipboard.readText() : '';
        if (!input.isConnected || input.value !== orig) return;
        input.focus(); input.setSelectionRange(start, end);
        if (a === 'all') input.select();
        else if (a === 'undo') document.execCommand('undo');
        else if (a === 'paste' || a === 'cut') {
          const ins = a === 'paste' ? pasted : '';
          if (!document.execCommand?.('insertText', false, ins)) { input.setRangeText(ins, start, end, 'end'); input.dispatchEvent(new Event('input', { bubbles: true })); }
        }
      } catch (err) { options.notify(`输入框操作失败：${err}`, { error: true }); }
    };
    return [
      { label: '撤销', disabled: !editable, action: () => run('undo') },
      { label: '剪切', disabled: !editable || start === end, action: () => run('cut') },
      { label: '复制', disabled: start === end, action: () => run('copy') },
      { label: '粘贴', disabled: !editable, action: () => run('paste') },
      { label: '全选', disabled: !orig.length, action: () => run('all') },
    ];
  }

  function onContextMenu(event: MouseEvent) {
    event.preventDefault(); event.stopPropagation(); context.value = null; options.menu.value = null;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest('.context-menu') || options.closingWindow.value || options.busy.value) return;
    const sc = target.closest<HTMLElement>(SCROLLABLE);
    if (sc === target && (event.clientX || event.clientY)) {
      const b = sc.getBoundingClientRect();
      if ((sc.scrollHeight > sc.clientHeight && event.clientX >= b.left + sc.clientLeft + sc.clientWidth) || (sc.scrollWidth > sc.clientWidth && event.clientY >= b.top + sc.clientTop + sc.clientHeight)) return;
    }
    const input = target.closest<HTMLInputElement | HTMLTextAreaElement>('input:not([type=checkbox]):not([type=radio]), textarea');
    if (input && input.selectionStart !== null) return showContext(event, inputContext(input));
    if (target.closest(IGNORED)) return;

    const tab = target.closest<HTMLElement>('.tab');
    if (tab) {
      const note = options.notes.value[[...(tab.parentElement?.querySelectorAll('.tab') ?? [])].indexOf(tab)];
      if (!note) return;
      const allIds = options.notes.value.map((n) => n.id);
      return showContext(event, [
        { label: '保存', action: () => { void options.saveNote(note); } },
        { label: '另存为', action: () => { void options.saveNote(note, true); } },
        ...(note.path && note.readOnly ? [{ label: '转为可写文件', action: () => options.makeWritable(note) }] : []),
        copyItem('复制文件名', () => note.name, false, true),
        copyItem('复制完整路径', () => note.path ?? '', !note.path),
        ...CLOSE_SCOPES.map(([label, scope], i) => {
          const ids = tabCloseTargets(allIds, note.id, scope);
          return { label, separator: i === 0, disabled: !ids.length, action: () => options.startCloseQueue(ids) };
        }),
      ]);
    }
    if (target.closest('.tabs')) return showContext(event, [{ label: '打开文件', action: options.openFile }]);
    const outlineRow = target.closest('.outline-row');
    if (outlineRow) return showContext(event, [copyItem('复制标题', () => outlineRow.querySelector('.outline-link')?.textContent ?? '')]);

    const note = options.active.value;
    if (!note) return;
    if (target.closest('.sidebar')) {
      const all = visibleOutline(options.headings.value, new Set()).filter((h) => h.children.length).map((h) => h.key);
      const set = (keys: string[]) => { options.collapsedHeadings.value = { ...options.collapsedHeadings.value, [note.id]: keys }; options.scheduleRecovery(); };
      return showContext(event, [{ label: '全部展开', disabled: !all.length, action: () => set([]) }, { label: '全部折叠', disabled: !all.length, action: () => set(all) }]);
    }
    const liveBlock = target.closest<HTMLElement>('.live-rendered');
    if (liveBlock) {
      const block = lineRange(note, Number(liveBlock.dataset.blockStart), Number(liveBlock.dataset.blockEnd));
      return showContext(event, [
        { label: '编辑块', action: () => options.locateSource(note, block.from) },
        copyItem('复制块原文', () => block.text),
        copyItem('复制块纯文本', () => (liveBlock.innerText ?? liveBlock.textContent ?? '').replace(/\n+$/, '')),
      ]);
    }
    if (target.closest('.csv-preview')) {
      if (!options.getCsvContextMenu(event)) showContext(event, [{ label: 'CSV 设置', action: () => { options.settings.value = 'csv'; } }]);
      return;
    }
    const jsonEl = target.closest('.json-preview');
    if (jsonEl) {
      const sel = selectedText(jsonEl);
      if (options.jsonPreviewMode.value && options.jsonValid.value)
        return showContext(event, [copyItem('复制选中文字', () => sel, !sel), copyItem('复制预览全文', () => options.jsonPreviewText.value)]);
      const idx = Number(target.closest<HTMLElement>('.json-preview-row')?.dataset.rowIndex ?? -1);
      const row = idx >= 0 ? options.jsonRows.value[idx] : undefined;
      const doc = note.state.doc, slice = (f: number, t: number) => doc.sliceString(Math.max(0, Math.min(f, doc.length)), Math.max(0, Math.min(t, doc.length)));
      return showContext(event, [
        copyItem('复制选中文字', () => sel, !sel),
        copyItem('复制属性名', () => row?.propertyName ?? '', row?.propertyName === undefined),
        copyItem('复制值', () => slice(row!.valueFrom!, row!.valueTo!), row?.valueFrom === undefined || row?.valueTo === undefined),
        copyItem('复制节点原文', () => slice(row!.nodeFrom ?? row!.from, row!.nodeTo ?? row!.to), !row),
        { label: '定位到源码', disabled: !row, action: () => options.locateSource(note, row!.from) },
      ]);
    }
    const mdEl = target.closest<HTMLElement>('article.preview');
    if (mdEl) {
      const m = target.closest<HTMLElement>('[data-source-start]');
      const blk = m ? lineRange(note, Number(m.dataset.sourceStart), Number(m.dataset.sourceEnd ?? m.dataset.sourceStart)) : undefined;
      const sel = selectedText(mdEl);
      return showContext(event, [copyItem('复制选中文字', () => sel, !sel), copyItem('复制所在块原文', () => blk!.text, !blk), { label: '定位到源码', disabled: !blk, action: () => options.locateSource(note, blk!.from) }]);
    }
    if (target.closest('.cm-content, .cm-line, .cm-scroller, .editor-host')) {
      const view = options.getView();
      if (event.clientX || event.clientY) {
        const pos = view?.posAtCoords({ x: event.clientX, y: event.clientY });
        if (pos != null && !note.state.selection.ranges.some((r) => pos >= r.from && pos <= r.to)) view?.dispatch({ selection: { anchor: pos } });
      }
      const sel = note.state.selection, ver = note.version, empty = sel.ranges.every((r) => r.empty);
      const clip = (a: 'copy' | 'cut' | 'paste') => (options.active.value === note && note.version === ver ? editorClipboard(a, note, sel) : undefined);
      showContext(event, [
        { label: '剪切', disabled: empty, action: () => clip('cut') }, { label: '复制', disabled: empty, action: () => clip('copy') },
        { label: '粘贴', action: () => clip('paste') }, { label: '纯文本粘贴', action: () => clip('paste') },
        { label: '查找与替换', separator: true, action: () => { if (options.active.value === note) options.searchPanel(); } },
      ]);
    }
  }

  return { context, showContext, dismissContext, copyText, onContextPointer, editorClipboard, onContextMenu };
}
