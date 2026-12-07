import type { Ref, ShallowRef } from 'vue';
import type { EditorView } from '@codemirror/view';
import { isolateHistory } from '@codemirror/commands';
import type { Note, NoteFormat } from '../document';

type FormatOperation = 'format' | 'escape' | 'unescape';

interface PendingFormat {
  id: number;
  note: Note;
  version: number;
  format: NoteFormat;
  from: number;
  to: number;
  operation: FormatOperation;
}

export function useFormatWorker(options: {
  notes: ShallowRef<Note[]>;
  active: Ref<Note | undefined>;
  closingWindow: Ref<boolean>;
  modifierLabel: string;
  getView: () => EditorView | undefined;
  notify: (message: string, opts?: { error?: boolean }) => void;
  touch: () => void;
  scheduleRecovery: (delay?: number) => void;
}) {
  let worker: Worker | undefined;
  let formatId = 0;
  let pendingFormat: PendingFormat | undefined;

  function ensureWorker(): Worker {
    if (worker) return worker;
    const instance = new Worker(new URL('../format.worker.ts', import.meta.url), { type: 'module' });
    instance.onmessage = ({ data }: MessageEvent<{ id: number; text?: string; error?: string }>) => {
      const pending = pendingFormat;
      if (options.closingWindow.value || !pending || data.id !== pending.id) return;
      pendingFormat = undefined;
      if (
        pending.note.version !== pending.version ||
        pending.note.format !== pending.format ||
        !options.notes.value.includes(pending.note)
      ) {
        options.notify('内容已变化，已忽略过期文本转换结果');
        return;
      }
      if (data.error) {
        options.notify(`文本转换失败：${data.error}`, { error: true });
        return;
      }
      const currentSlice = pending.note.state.doc.sliceString(pending.from, pending.to);
      if (data.text === currentSlice) {
        options.notify('内容无需修改');
        return;
      }
      const changes = { from: pending.from, to: pending.to, insert: data.text! };
      if (pending.note === options.active.value) {
        options.getView()?.dispatch({ changes, userEvent: 'input.format', annotations: isolateHistory.of('full') });
      } else {
        pending.note.state = pending.note.state.update({
          changes,
          userEvent: 'input.format',
          annotations: isolateHistory.of('full'),
        }).state;
        pending.note.version++;
        pending.note.dirty = true;
        options.touch();
        options.scheduleRecovery();
      }
      const verb = { format: '已格式化', escape: '已转义', unescape: '已去除转义' }[pending.operation];
      options.notify(`${verb} · ${options.modifierLabel} + Z 可撤销`);
    };
    instance.onerror = (event) => {
      const hadPending = !!pendingFormat;
      pendingFormat = undefined;
      if (worker === instance) {
        instance.terminate();
        worker = undefined;
      }
      if (hadPending) {
        options.notify(`文本转换失败：${event.message || '后台工作线程异常'}`, { error: true });
      }
    };
    worker = instance;
    return instance;
  }

  function submit(note: Note, operation: FormatOperation) {
    const id = ++formatId;
    pendingFormat = {
      id,
      note,
      version: note.version,
      format: note.format,
      from: 0,
      to: note.state.doc.length,
      operation,
    };
    const progressText =
      operation === 'escape' ? '正在转义…' : operation === 'unescape' ? '正在去除转义…' : '正在格式化…';
    options.notify(progressText);
    const kind = operation === 'format' ? 'json' : operation;
    ensureWorker().postMessage({
      id,
      kind,
      text: note.state.doc.toString(),
      strict: !/\.jsonc$/i.test(note.name),
    });
  }

  function dispose() {
    pendingFormat = undefined;
    worker?.terminate();
    worker = undefined;
  }

  return { submit, dispose };
}
