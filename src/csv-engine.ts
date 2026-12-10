import type { CsvOptions } from './csv-options';
import { spreadsheetText } from './context-menu';

export interface CsvState { status: 'parsing' | 'ready' | 'error'; progress: number; rowCount: number; columnCount: number; error: string | null }
export interface CsvWindowRequest { rowStart: number; rowCount: number; colStart: number; colCount: number }
export interface CsvWindow extends CsvWindowRequest { rows: string[][]; rowLines: { start: number; end: number }[]; columnCount: number }
export interface CsvCopyRequest { kind: 'cell' | 'row' | 'column'; row?: number; column?: number }

class RecordIndex {
  private blocks: Uint32Array[] = [];
  length = 0;
  append(start: number, end: number, lineStart: number, lineEnd: number) {
    const bi = this.length >> 12, off = (this.length & 4095) * 4;
    const b = this.blocks[bi] ?? (this.blocks[bi] = new Uint32Array(4096 * 4));
    b[off] = start; b[off + 1] = end; b[off + 2] = lineStart; b[off + 3] = lineEnd;
    this.length++;
  }
  get(row: number) { const off = (row & 4095) * 4; return this.blocks[row >> 12].subarray(off, off + 4); }
}

function parseFields(text: string, start: number, end: number, delim: string, esc: string, targetCol = -1): string[] {
  while (end > start && (text.charCodeAt(end - 1) === 10 || text.charCodeAt(end - 1) === 13)) end--;
  const dLen = delim.length, d0 = delim.charCodeAt(0), escCode = esc.charCodeAt(0), dbl = escCode === 34;
  const fields: string[] = [];
  let i = start, col = 0, inQ = false, fStart = start;
  const decode = (a: number, b: number) => {
    if (b <= a) return '';
    if (text.charCodeAt(a) === 34) {
      const inner = text.slice(a + 1, b > a + 1 && text.charCodeAt(b - 1) === 34 ? b - 1 : b);
      return dbl ? inner.replace(/""/g, '"') : inner.replaceAll(`${esc}"`, '"');
    }
    return text.slice(a, b);
  };
  while (i < end) {
    const ch = text.charCodeAt(i);
    if (inQ) {
      if (dbl && ch === 34) { if (i + 1 < end && text.charCodeAt(i + 1) === 34) i += 2; else { inQ = false; i++; } }
      else if (!dbl && ch === escCode && i + 1 < end && text.charCodeAt(i + 1) === 34) i += 2;
      else if (ch === 34) { inQ = false; i++; }
      else i++;
    } else if (ch === 34 && i === fStart) { inQ = true; i++; }
    else if (ch === d0 && (dLen === 1 || text.startsWith(delim, i))) {
      if (targetCol >= 0) { if (col === targetCol) return [decode(fStart, i)]; }
      else fields.push(decode(fStart, i));
      col++; i += dLen; fStart = i;
    } else i++;
  }
  if (targetCol >= 0) return [col === targetCol ? decode(fStart, end) : ''];
  fields.push(decode(fStart, end));
  return fields;
}

function detectDelimiter(text: string, options: CsvOptions): string {
  const configured = options.delimiter === 'custom' ? options.customDelimiter : options.delimiter;
  if (configured) return configured;
  const sample = text.slice(0, 8192).split(/\r\n|\r|\n/).filter(Boolean).slice(0, 10);
  if (!sample.length) return ',';
  let best = ',', bestScore = -1;
  for (const cand of [',', '\t', '|', ';']) {
    const counts = sample.map((line) => parseFields(line, 0, line.length, cand, options.escapeChar).length);
    const max = Math.max(...counts);
    if (max <= 1) continue;
    const min = Math.min(...counts);
    const score = max * 10 - (max - min) * 5;
    if (score > bestScore) { bestScore = score; best = cand; }
  }
  return best;
}

export class CsvEngine {
  private index = new RecordIndex();
  private delimiter = ',';
  private columns = 0;
  private cache = new Map<number, string[]>();
  private cacheChars = 0;
  constructor(private text: string, private options: CsvOptions) {}

  build(onState: (state: CsvState) => void): Promise<void> {
    const text = this.text, len = text.length;
    this.delimiter = detectDelimiter(text, this.options);
    const delim = this.delimiter, dLen = delim.length, d0 = delim.charCodeAt(0);
    const escCode = this.options.escapeChar.charCodeAt(0), dbl = escCode === 34, skipEmpty = this.options.skipEmptyLines;
    let pos = 0, line = 1, records = 0, error: string | null = null;
    const state = (status: CsvState['status']): CsvState => ({
      status, progress: len ? Math.min(1, pos / len) : 1, rowCount: this.index.length, columnCount: this.columns, error,
    });
    onState(state('parsing'));
    if (len === 0) { onState(state('ready')); return Promise.resolve(); }

    return new Promise((resolve) => {
      const stepChunk = () => {
        const t0 = performance.now();
        while (pos < len) {
          const recStart = pos, lineStart = line;
          let inQ = false, atStart = true, fields = 1, nonSpace = false;
          while (pos < len) {
            const ch = text.charCodeAt(pos);
            if (inQ) {
              if (dbl && ch === 34) { if (pos + 1 < len && text.charCodeAt(pos + 1) === 34) { nonSpace = true; pos += 2; } else { inQ = false; pos++; } }
              else if (!dbl && ch === escCode && pos + 1 < len && text.charCodeAt(pos + 1) === 34) { nonSpace = true; pos += 2; }
              else if (ch === 34) { inQ = false; pos++; }
              else if (ch === 13) { line++; pos += pos + 1 < len && text.charCodeAt(pos + 1) === 10 ? 2 : 1; }
              else if (ch === 10) { line++; pos++; }
              else { if (ch > 32) nonSpace = true; pos++; }
            } else if (atStart && ch === 34) { inQ = true; atStart = false; pos++; }
            else if (ch === 13) { pos += pos + 1 < len && text.charCodeAt(pos + 1) === 10 ? 2 : 1; line++; break; }
            else if (ch === 10) { pos++; line++; break; }
            else if (ch === d0 && (dLen === 1 || text.startsWith(delim, pos))) { fields++; pos += dLen; atStart = true; }
            else { atStart = false; if (ch > 32) nonSpace = true; pos++; }
          }
          if (inQ && !error) error = `第 ${lineStart} 行：引号未闭合`;
          const trailing = pos > recStart && (text.charCodeAt(pos - 1) === 10 || text.charCodeAt(pos - 1) === 13);
          const lineEnd = Math.max(lineStart, trailing ? line - 1 : line);
          if (!(skipEmpty && !nonSpace)) { this.index.append(recStart, pos, lineStart, lineEnd); if (fields > this.columns) this.columns = fields; }
          if (pos === len && trailing && !skipEmpty) { this.index.append(len, len, line, line); if (1 > this.columns) this.columns = 1; }
          if (++records % 2048 === 0 && pos < len && (records <= 8192 || performance.now() - t0 >= 16)) {
            onState(state('parsing')); setTimeout(stepChunk, 0); return;
          }
        }
        onState(state('ready')); resolve();
      };
      stepChunk();
    });
  }

  private row(row: number): string[] {
    if (row < 0 || row >= this.index.length) return [];
    const hit = this.cache.get(row);
    if (hit) return hit;
    const [start, end] = this.index.get(row);
    const values = parseFields(this.text, start, end, this.delimiter, this.options.escapeChar);
    const chars = values.reduce((s, v) => s + v.length + 16, 0);
    if (chars <= 262144) {
      while (this.cache.size >= 128 || this.cacheChars + chars > 262144) {
        const oldest = this.cache.keys().next().value;
        if (oldest === undefined) break;
        this.cacheChars -= this.cache.get(oldest)!.reduce((s, v) => s + v.length + 16, 0);
        this.cache.delete(oldest);
      }
      this.cache.set(row, values);
      this.cacheChars += chars;
    }
    return values;
  }

  window(req: CsvWindowRequest): CsvWindow {
    const rowStart = Math.max(0, Math.floor(req.rowStart)), colStart = Math.max(0, Math.floor(req.colStart));
    const rowCount = Math.min(200, Math.max(0, Math.floor(req.rowCount)), Math.max(0, this.index.length - rowStart));
    const colCount = Math.min(100, Math.max(0, Math.floor(req.colCount)), Math.max(0, this.columns - colStart));
    const rows: string[][] = [], rowLines: CsvWindow['rowLines'] = [];
    for (let r = rowStart; r < rowStart + rowCount; r++) {
      const vals = this.row(r);
      rows.push(Array.from({ length: colCount }, (_, c) => { const v = vals[colStart + c] ?? ''; return v.length > 4096 ? v.slice(0, 4096) + '...' : v; }));
      const p = this.index.get(r);
      rowLines.push({ start: p[2], end: p[3] });
    }
    return { rowStart, colStart, rowCount, colCount, rows, rowLines, columnCount: this.columns };
  }

  rowAtLine(line: number): number {
    if (!this.index.length) return -1;
    let lo = 0, hi = this.index.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (this.index.get(mid)[2] <= line) lo = mid; else hi = mid - 1; }
    return lo;
  }

  async copy(req: CsvCopyRequest): Promise<string> {
    if (req.kind === 'cell') return this.row(req.row ?? -1)[req.column ?? -1] ?? '';
    if (req.kind === 'row') return spreadsheetText([this.row(req.row ?? -1)]);
    const col = req.column ?? -1;
    if (col < 0) return '';
    const total = this.index.length, chunks = new Array<string>(total);
    let t0 = performance.now();
    for (let i = 0; i < total; i++) {
      const [s, e] = this.index.get(i);
      chunks[i] = spreadsheetText([[parseFields(this.text, s, e, this.delimiter, this.options.escapeChar, col)[0]]]);
      if ((i & 4095) === 4095 && performance.now() - t0 >= 16) { await new Promise((r) => setTimeout(r, 0)); t0 = performance.now(); }
    }
    return chunks.join('\r\n');
  }
}
