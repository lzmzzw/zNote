import { EditorState, type EditorStateConfig } from '@codemirror/state';
import { historyField } from '@codemirror/commands';
import type { DisplayMode, MarkdownWidth, NoteFormat } from './document';
import { defaultCsvOptions, type CsvOptions } from './csv-options';

export interface SessionNote {
  path: string | null; name: string; encoding: string; bom: boolean; lineEnding: string; revision: string | null;
  format: NoteFormat; mode: DisplayMode; markdownWidth: MarkdownWidth; saved: string | null;
  dirty: boolean; metaDirty: boolean; requiresSaveAs: boolean; editor: ReturnType<EditorState['toJSON']>;
  csvOptions: CsvOptions; csvColumnWidths: number[]; scrollTop: number; scrollLeft: number;
  previewScrollTop: number; collapsedHeadings: string[]; editorBlobId?: string | null; savedBlobId?: string | null;
}
export interface Session { version: 1; activeIndex: number; outlineCollapsed: boolean; notes: SessionNote[] }

export const serializeEditor = (state: EditorState) => state.toJSON({ history: historyField });
export const restoreEditor = (editor: SessionNote['editor'], config: EditorStateConfig) =>
  EditorState.fromJSON(editor, config, { history: historyField });

const ENCODINGS = new Set(['UTF-8', 'GBK', 'UTF-16LE', 'UTF-16BE']);
const EOLS = new Set(['LF', 'CRLF', 'CR', 'Mixed']);
const FORMATS = new Set(['txt', 'markdown', 'json', 'csv']);
const MODES = new Set(['source', 'live', 'split']);
const WIDTHS = new Set(['full', 'standard', 'compact']);
const DELIMS = new Set(['', ',', '\t', ';', '|', 'custom']);
const BLOB_ID = /^[a-zA-Z0-9_-]{1,64}$/;
const optStr = (v: unknown) => v === null || typeof v === 'string';
const optBlob = (v: unknown) => v == null || (typeof v === 'string' && BLOB_ID.test(v));

export function parseSession(data: unknown): Session | null {
  if (data == null) return null;
  let candidate: unknown = data;
  if (Array.isArray(candidate)) {
    candidate = {
      version: 1, activeIndex: candidate.length - 1, outlineCollapsed: false,
      notes: candidate.map((raw) => {
        if (!raw || typeof raw !== 'object') throw new Error('标签状态无效');
        const doc = raw as Record<string, unknown>;
        return {
          ...doc, path: null, revision: null, format: doc.format ?? 'txt', mode: 'source', markdownWidth: 'standard',
          saved: '', dirty: true, metaDirty: true, requiresSaveAs: false,
          editor: { doc: doc.text, selection: { ranges: [{ anchor: 0, head: 0 }], main: 0 } },
          csvOptions: defaultCsvOptions(), csvColumnWidths: [], scrollTop: 0, scrollLeft: 0, previewScrollTop: 0, collapsedHeadings: [],
        };
      }),
    };
  }
  if (!candidate || typeof candidate !== 'object') throw new Error('会话格式无效');
  const s = candidate as Session;
  if (s.version !== 1 || !Array.isArray(s.notes) || !Number.isInteger(s.activeIndex) || typeof s.outlineCollapsed !== 'boolean')
    throw new Error('会话格式无效');

  const notes: SessionNote[] = s.notes.map((raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('标签状态无效');
    const n: SessionNote = { ...raw, markdownWidth: raw.markdownWidth ?? 'standard', csvColumnWidths: raw.csvColumnWidths ?? [] };
    const o = n.csvOptions;
    const ok = typeof n.name === 'string' && optStr(n.path) && optStr(n.revision) && typeof n.editor?.doc === 'string' && optStr(n.saved)
      && typeof n.bom === 'boolean' && ENCODINGS.has(n.encoding) && EOLS.has(n.lineEnding) && FORMATS.has(n.format)
      && MODES.has(n.mode) && WIDTHS.has(n.markdownWidth)
      && [n.dirty, n.metaDirty, n.requiresSaveAs].every((v) => typeof v === 'boolean')
      && [n.scrollTop, n.scrollLeft, n.previewScrollTop].every((v) => Number.isFinite(v) && v >= 0)
      && Array.isArray(n.collapsedHeadings) && n.collapsedHeadings.every((v) => typeof v === 'string')
      && !!o && DELIMS.has(o.delimiter) && (o.escapeChar === '"' || o.escapeChar === '\\')
      && typeof o.customDelimiter === 'string' && typeof o.firstRowHeader === 'boolean' && typeof o.skipEmptyLines === 'boolean'
      && Array.isArray(n.csvColumnWidths) && n.csvColumnWidths.every((w) => Number.isFinite(w) && w >= 80 && w <= 1200)
      && optBlob(n.editorBlobId) && optBlob(n.savedBlobId);
    if (!ok) throw new Error('标签状态无效');
    return n;
  });
  return { version: 1, activeIndex: s.activeIndex, outlineCollapsed: s.outlineCollapsed, notes };
}
