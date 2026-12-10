import type { EditorState, Text } from '@codemirror/state';
import type { CsvOptions } from './csv-options';

export interface NativeDocument { path: string | null; text: string; encoding: string; bom: boolean; lineEnding: string; revision: string | null; readOnly: boolean }
export type SavedNativeDocument = Omit<NativeDocument, 'text'>;
export type NoteFormat = 'txt' | 'markdown' | 'json' | 'csv';
export type DisplayMode = 'source' | 'live' | 'split';
export type MarkdownWidth = 'full' | 'standard' | 'compact';

export interface Note extends SavedNativeDocument {
  id: number; name: string; baseFormat: NoteFormat; format: NoteFormat; mode: DisplayMode; markdownWidth: MarkdownWidth;
  state: EditorState; savedDoc: Text; version: number; metaVersion: number; dirty: boolean; metaDirty: boolean;
  requiresSaveAs: boolean; csvOptions: CsvOptions; csvColumnWidths: number[]; scrollTop: number; scrollLeft: number;
  previewScrollTop: number; blobId?: string; persistedBlobVersion?: number; persistedSavedKey?: string | null;
}

export const LARGE_DOCUMENT_LIMIT = 1_000_000;
export const defaultMode = (f: NoteFormat): DisplayMode => (f === 'json' ? 'split' : f === 'markdown' || f === 'csv' ? 'live' : 'source');
export const formatForName = (name: string): NoteFormat =>
  /\.md$|\.markdown$/i.test(name) ? 'markdown' : /\.(jsonc?|geojson)$/i.test(name) ? 'json' : /\.csv$/i.test(name) ? 'csv' : 'txt';
export const clampLine = (doc: Text, raw: number) => Math.max(1, Math.min(doc.lines, Number.isFinite(raw) ? Math.trunc(raw) : 1));
export const clampPos = (doc: Text, raw: number) => Math.max(0, Math.min(doc.length, Number.isFinite(raw) ? Math.trunc(raw) : 0));
export const displayFormatFor = (f: NoteFormat, size: number): NoteFormat => (size > LARGE_DOCUMENT_LIMIT && (f === 'markdown' || f === 'json') ? 'txt' : f);
export const encodingOptions = ['UTF-8', 'GBK'].map((value) => ({ value, label: value }));
