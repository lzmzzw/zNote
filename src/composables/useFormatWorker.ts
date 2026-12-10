import type { Ref, ShallowRef } from 'vue';
import type { EditorView } from '@codemirror/view';
import { isolateHistory } from '@codemirror/commands';
import { displayFormatFor, type Note, type NoteFormat } from '../document';

type FormatOperation = 'format' | 'escape' | 'unescape';
interface Pending { id: number; note: Note; version: number; format: NoteFormat; from: number; to: number; operation: FormatOperation }

const VERB = { format: '已格式化', escape: '已转义', unescape: '已去除转义' };
const PROGRESS = { format: '正在格式化…', escape: '正在转义…', unescape: '正在去除转义…' };

export function useFormatWorker(options: {
  notes: ShallowRef<Note[]>; active: Ref<Note | undefined>; closingWindow: Ref<boolean>; modifierLabel: string;
  getView: () => EditorView | undefined; notify: (msg: string, opts?: { error?: boolean }) => void;
  touch: () => void; scheduleRecovery: (delay?: number) => void;
}) {
  let worker: Worker | undefined, formatId = 0, pending: Pending | undefined;

  function ensureWorker(): Worker {
    if (worker) return worker;
    const w = new Worker(new URL('../format.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = ({ data }: MessageEvent<{ id: number; text?: string; error?: string }>) => {
      const p = pending;
      if (options.closingWindow.value || !p || data.id !== p.id) return;
      pending = undefined;
      if (p.note.version !== p.version || p.note.format !== p.format || !options.notes.value.includes(p.note))
        return options.notify('内容已变化，已忽略过期文本转换结果');
      if (data.error) return options.notify(`文本转换失败：${data.error}`, { error: true });
      if (data.text === p.note.state.doc.sliceString(p.from, p.to)) return options.notify('内容无需修改');
      const spec = { changes: { from: p.from, to: p.to, insert: data.text! }, userEvent: 'input.format', annotations: isolateHistory.of('full') };
      if (p.note === options.active.value) options.getView()?.dispatch(spec);
      else {
        p.note.state = p.note.state.update(spec).state;
        const nextFmt = displayFormatFor(p.note.baseFormat, p.note.state.doc.length);
        if (nextFmt !== p.note.format) { p.note.format = nextFmt; p.note.mode = 'source'; }
        p.note.version++;
        p.note.dirty = p.note.metaDirty || !p.note.state.doc.eq(p.note.savedDoc);
        options.touch();
        options.scheduleRecovery();
      }
      options.notify(`${VERB[p.operation]} · ${options.modifierLabel} + Z 可撤销`);
    };
    w.onerror = (e) => {
      const had = !!pending;
      pending = undefined;
      if (worker === w) { w.terminate(); worker = undefined; }
      if (had) options.notify(`文本转换失败：${e.message || '后台工作线程异常'}`, { error: true });
    };
    return (worker = w);
  }

  function submit(note: Note, operation: FormatOperation) {
    const id = ++formatId;
    pending = { id, note, version: note.version, format: note.format, from: 0, to: note.state.doc.length, operation };
    options.notify(PROGRESS[operation]);
    ensureWorker().postMessage({ id, kind: operation === 'format' ? 'json' : operation, text: note.state.doc.toString(), strict: !/\.jsonc$/i.test(note.name) });
  }
  function dispose() { pending = undefined; worker?.terminate(); worker = undefined; }
  return { submit, dispose };
}
