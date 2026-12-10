// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { EditorState, Text } from '@codemirror/state';
import { history, undo, undoDepth, redoDepth } from '@codemirror/commands';
import {
  clampLine,
  clampPos,
  defaultMode,
  displayFormatFor,
  formatForName,
  LARGE_DOCUMENT_LIMIT,
  type NoteFormat,
} from '../document';
import { needsSave, nextUntitledName } from '../note-file';
import { parseSession, restoreEditor, serializeEditor, type Session } from '../session';
import { decodeBinaryDocument, encodeBinaryDocument } from '../ipc';

import { defaultCsvOptions } from '../csv-options';

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

const arbFormat = fc.constantFrom<NoteFormat>('txt', 'markdown', 'json', 'csv');

describe('PBT: Document Lifecycle, CRLF Dirty Equivalence & Session Recovery', () => {
  // BUG-08, BUG-13, BUG-35: 任意 CRLF/CR/LF 文本打开、恢复后保持干净态，parseSession 永不变异输入且幂等。
  it('keeps CRLF/CR/LF documents clean across open, immutable session restore, and edit+undo', () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ maxLength: 24 }), { maxLength: 16 }),
        fc.constantFrom('\n', '\r\n', '\r'),
        fc.string({ minLength: 1, maxLength: 12 }),
        (lines, sep, insert) => {
          const raw = lines.join(sep);
          const eol = sep === '\r\n' ? 'CRLF' : sep === '\r' ? 'CR' : 'LF';
          const state = EditorState.create({ doc: raw, extensions: [history()] });
          const savedDoc = state.doc;

          expect(state.doc.eq(savedDoc)).toBe(true);
          expect(needsSave('C:/docs/file.txt', !state.doc.eq(savedDoc))).toBe(false);

          const session: Session = {
            version: 1,
            activeIndex: 0,
            outlineCollapsed: false,
            notes: [
              {
                path: 'C:/docs/file.txt',
                name: 'file.txt',
                encoding: 'UTF-8',
                bom: false,
                lineEnding: eol,
                revision: 'rev-1',
                format: 'txt',
                mode: 'source',
                markdownWidth: 'standard',
                saved: null,
                dirty: false,
                metaDirty: false,
                requiresSaveAs: false,
                editor: serializeEditor(state),
                csvOptions: defaultCsvOptions(),
                csvColumnWidths: [],
                scrollTop: 0,
                scrollLeft: 0,
                previewScrollTop: 0,
                collapsedHeadings: [],
              },
            ],
          };

          const frozen = deepFreeze(JSON.parse(JSON.stringify(session)));
          const parsed = parseSession(frozen)!;
          // 幂等性
          expect(parseSession(deepFreeze(JSON.parse(JSON.stringify(parsed))))).toEqual(parsed);

          const restored = restoreEditor(parsed.notes[0].editor, { extensions: [history()] });
          const restoredSaved =
            parsed.notes[0].saved === null ? restored.doc : Text.of(parsed.notes[0].saved.split(/\r\n|\r|\n/));
          expect(restored.doc.eq(restoredSaved)).toBe(true);

          const edited = restored.update({ changes: { from: 0, insert } }).state;
          expect(edited.doc.eq(restoredSaved)).toBe(false);
          expect(needsSave('C:/docs/file.txt', !edited.doc.eq(restoredSaved))).toBe(true);

          let undone = edited;
          undo({ state: undone, dispatch: (tr) => { undone = tr.state; } });
          expect(undone.doc.eq(restoredSaved)).toBe(true);
          expect(undoDepth(undone)).toBe(0);
          expect(redoDepth(undone)).toBeGreaterThanOrEqual(1);
        },
      ),
      { numRuns: 80 },
    );
  });

  // BUG-14 & CE 5.1: 大文件降级幂等性、阈值划分，以及保留 baseFormat 后缩回阈值内可逆恢复。
  it('enforces displayFormatFor idempotence, boundary partition, and reversible baseFormat recovery', () => {
    fc.assert(
      fc.property(
        arbFormat,
        fc.oneof(
          fc.integer({ min: 0, max: 2_000_000 }),
          fc.integer({ min: LARGE_DOCUMENT_LIMIT - 5, max: LARGE_DOCUMENT_LIMIT + 5 }),
        ),
        (baseFormat, size) => {
          const displayed = displayFormatFor(baseFormat, size);
          expect(displayFormatFor(displayed, size)).toBe(displayed);
          if (size > LARGE_DOCUMENT_LIMIT && (baseFormat === 'markdown' || baseFormat === 'json')) {
            expect(displayed).toBe('txt');
            // 缩回阈值内时用 baseFormat 重算必恢复原格式（CE 5.1）
            expect(displayFormatFor(baseFormat, LARGE_DOCUMENT_LIMIT)).toBe(baseFormat);
          } else {
            expect(displayed).toBe(baseFormat);
          }
          expect(['source', 'live', 'split']).toContain(defaultMode(displayed));
        },
      ),
      { numRuns: 100 },
    );
  });

  // BUG-32: clampLine / clampPos 对任意非法数值（NaN/Infinity/负数/越界小数）均为全函数且永不抛 RangeError。
  it('clamps arbitrary raw line numbers and positions safely within CodeMirror Text bounds', () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ maxLength: 16 }), { minLength: 1, maxLength: 24 }),
        fc.oneof(fc.double(), fc.integer(), fc.constant(NaN), fc.constant(Infinity), fc.constant(-Infinity)),
        (lines, raw) => {
          const doc = Text.of(lines);
          const line = clampLine(doc, raw);
          const pos = clampPos(doc, raw);
          expect(Number.isInteger(line) && line >= 1 && line <= doc.lines).toBe(true);
          expect(Number.isInteger(pos) && pos >= 0 && pos <= doc.length).toBe(true);
          expect(() => doc.line(line)).not.toThrow();
        },
      ),
      { numRuns: 120 },
    );
  });

  // BUG-35: parseSession 对任意 JSON 值（含 [null]、[42]、嵌套畸形对象）永不抛 TypeError 且永不变异输入。
  it('parseSession never mutates arbitrary JSON inputs and never throws TypeError on malformed payloads', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (raw) => {
        const frozen = deepFreeze(structuredClone(raw));
        try {
          const result = parseSession(frozen);
          if (result !== null) {
            expect(result.version).toBe(1);
            expect(Array.isArray(result.notes)).toBe(true);
          }
        } catch (err) {
          expect(err).toBeInstanceOf(Error);
          expect(err).not.toBeInstanceOf(TypeError);
        }
      }),
      { numRuns: 150 },
    );
  });

  // BUG-08, BUG-27: needsSave 契约、formatForName 确定性与 nextUntitledName 永不与已有安全序号冲突。
  it('preserves needsSave and nextUntitledName uniqueness across arbitrary tab sets', () => {
    fc.assert(
      fc.property(
        fc.option(fc.string({ minLength: 1, maxLength: 40 }), { nil: null }),
        fc.boolean(),
        fc.array(fc.integer({ min: 1, max: 1000 }).map((n) => `未命名${n}.txt`), { maxLength: 30 }),
        (path, dirty, existingNames) => {
          expect(needsSave(path, dirty)).toBe(path === null || dirty);
          const next = nextUntitledName(existingNames);
          expect(existingNames).not.toContain(next);
          expect(formatForName(next)).toBe('txt');
        },
      ),
      { numRuns: 100 },
    );
  });

  // BUG-10: 关闭标签相邻激活转移模型测试。
  it('models adjacent-tab selection on close across arbitrary tab counts and indices', () => {
    const closeTabModel = (tabs: number[], activeIdx: number, closeIdx: number) => {
      const next = tabs.filter((_, i) => i !== closeIdx);
      if (!next.length) return { tabs: [Math.max(...tabs) + 1], activeIdx: 0 };
      if (closeIdx !== activeIdx) {
        return { tabs: next, activeIdx: closeIdx < activeIdx ? activeIdx - 1 : activeIdx };
      }
      return { tabs: next, activeIdx: Math.max(0, closeIdx - 1) };
    };

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 20 }).chain((n) =>
          fc.tuple(
            fc.constant(Array.from({ length: n }, (_, i) => i + 1)),
            fc.integer({ min: 0, max: n - 1 }),
            fc.integer({ min: 0, max: n - 1 }),
          ),
        ),
        ([tabs, activeIdx, closeIdx]) => {
          const res = closeTabModel(tabs, activeIdx, closeIdx);
          expect(res.tabs.length).toBeGreaterThanOrEqual(1);
          expect(res.activeIdx).toBeGreaterThanOrEqual(0);
          expect(res.activeIdx).toBeLessThan(res.tabs.length);
          if (tabs.length > 1 && closeIdx === activeIdx) {
            const expectedId = closeIdx > 0 ? tabs[closeIdx - 1] : tabs[1];
            expect(res.tabs[res.activeIdx]).toBe(expectedId);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  // Phase 1: 零拷贝二进制 IPC 帧往返属性测试（覆盖任意 UTF-8/Unicode/CRLF 正文与元数据）
  it('roundtrips arbitrary documents losslessly through encodeBinaryDocument / decodeBinaryDocument', () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 500 }),
        fc.string({ minLength: 1, maxLength: 60 }),
        fc.boolean(),
        fc.boolean(),
        (text, path, bom, readOnly) => {
          const doc = {
            path,
            text,
            encoding: 'UTF-8',
            bom,
            lineEnding: 'LF',
            revision: 'blake3-rev',
            readOnly,
          };
          const frame = encodeBinaryDocument(doc);
          expect(decodeBinaryDocument(frame)).toEqual(doc);
          expect(decodeBinaryDocument(frame.buffer)).toEqual(doc);
          expect(decodeBinaryDocument(new Uint8Array(0))).toBeNull();
        },
      ),
      { numRuns: 80 },
    );
  });
});
