import type { EditorState, Text } from '@codemirror/state';
import type { CsvOptions } from './csv-options';

export interface NativeDocument {
  path: string | null;
  text: string;
  encoding: string;
  bom: boolean;
  lineEnding: string;
  revision: string | null;
  readOnly: boolean;
}
export type SavedNativeDocument = Omit<NativeDocument, 'text'>;

export type NoteFormat = 'txt' | 'markdown' | 'json' | 'csv';
export type DisplayMode = 'source' | 'live' | 'split';
export type MarkdownWidth = 'full' | 'standard' | 'compact';

export function defaultMode(format: NoteFormat): DisplayMode {
  return format === 'json' ? 'split' : format === 'markdown' || format === 'csv' ? 'live' : 'source';
}

export function formatForName(name: string): NoteFormat {
  return /\.md$|\.markdown$/i.test(name)
    ? 'markdown'
    : /\.(jsonc?|geojson)$/i.test(name)
      ? 'json'
      : /\.csv$/i.test(name)
        ? 'csv'
        : 'txt';
}

export interface Note extends SavedNativeDocument {
  id: number;
  name: string;
  format: NoteFormat;
  mode: DisplayMode;
  markdownWidth: MarkdownWidth;
  state: EditorState;
  savedDoc: Text;
  version: number;
  metaVersion: number;
  dirty: boolean;
  metaDirty: boolean;
  requiresSaveAs: boolean;
  csvOptions: CsvOptions;
  csvColumnWidths: number[];
  scrollTop: number;
  scrollLeft: number;
  previewScrollTop: number;
}

export function clampLine(doc: Text, raw: number): number {
  const num = Number.isFinite(raw) ? Math.trunc(raw) : 1;
  return Math.max(1, Math.min(doc.lines, num));
}

export function clampPos(doc: Text, raw: number): number {
  const num = Number.isFinite(raw) ? Math.trunc(raw) : 0;
  return Math.max(0, Math.min(doc.length, num));
}

export const LARGE_DOCUMENT_LIMIT = 1_000_000;
export function displayFormatFor(format: NoteFormat, size: number): NoteFormat {
  return size > LARGE_DOCUMENT_LIMIT && (format === 'markdown' || format === 'json') ? 'txt' : format;
}
export const encodingOptions = ['UTF-8', 'GBK'].map((value) => ({ value, label: value }));
