import { parseTree, type Node as JsonNode, type ParseError } from 'jsonc-parser';

export interface JsonPreviewRow {
  line: number; endLine?: number; from: number; to: number; depth: number; label: string; value: string; kind: string;
  propertyName?: string; valueFrom?: number; valueTo?: number; nodeFrom?: number; nodeTo?: number;
}

export function buildJsonPreview(text: string, strict = false): { rows: JsonPreviewRow[]; valid: boolean } {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, { allowTrailingComma: !strict, disallowComments: strict });
  const starts = [0];
  for (const m of text.matchAll(/\r\n|\r|\n/g)) starts.push(m.index + m[0].length);
  const lineAt = (off: number) => {
    let lo = 0, hi = starts.length;
    while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (starts[mid] <= off) lo = mid; else hi = mid; }
    return lo + 1;
  };
  if (!root || errors.length) {
    return {
      valid: false,
      rows: text.split(/\r\n|\r|\n/).map((value, i) => ({
        line: i + 1, from: starts[i], to: starts[i] + value.length, depth: 0, label: '', value, kind: 'raw',
      })),
    };
  }
  const rows: JsonPreviewRow[] = [];
  function visit(node: JsonNode, depth: number, propertyName?: string, propFrom = node.offset) {
    const nodeTo = node.offset + node.length;
    const base = { depth, valueFrom: node.offset, valueTo: nodeTo, nodeFrom: propFrom, nodeTo };
    if (node.type === 'object' || node.type === 'array') {
      const openTo = Math.min(nodeTo, node.offset + 1);
      const startLine = lineAt(propFrom), endLine = lineAt(Math.max(propFrom, openTo - 1));
      rows.push({
        ...base, line: startLine, ...(endLine !== startLine ? { endLine } : {}),
        from: propFrom, to: openTo, label: propertyName ?? '', propertyName, value: node.type === 'object' ? '{' : '[', kind: 'container',
      });
      for (const child of node.children ?? []) {
        if (child.type === 'property' && child.children?.[1]) visit(child.children[1], depth + 1, String(child.children[0].value), child.offset);
        else visit(child, depth + 1);
      }
      const close = Math.max(node.offset, nodeTo - 1);
      rows.push({ ...base, line: lineAt(close), from: close, to: nodeTo, label: '', value: node.type === 'object' ? '}' : ']', kind: 'container' });
    } else {
      const startLine = lineAt(propFrom), endLine = lineAt(Math.max(propFrom, nodeTo - 1));
      rows.push({
        ...base, line: startLine, ...(endLine !== startLine ? { endLine } : {}),
        from: propFrom, to: nodeTo, label: propertyName ?? '', propertyName, value: text.slice(node.offset, nodeTo), kind: node.type,
      });
    }
  }
  visit(root, 0);
  return { rows, valid: true };
}

export function findJsonPreviewRowIndex(rows: readonly JsonPreviewRow[], pos: number, line: number): number {
  if (!rows.length) return -1;
  let loPos = 0, hi = rows.length - 1;
  while (loPos < hi) {
    const mid = (loPos + hi + 1) >> 1;
    if (rows[mid].from <= pos) loPos = mid;
    else hi = mid - 1;
  }
  let best = -1, bestLineDist = Infinity, bestCharDist = Infinity, bestEdge = Infinity;
  const check = (start: number, end: number) => {
    for (let i = Math.max(0, start), last = Math.min(rows.length - 1, end); i <= last; i++) {
      const r = rows[i], endLine = r.endLine ?? r.line;
      const lineDist = line < r.line ? r.line - line : line > endLine ? line - endLine : 0;
      const charDist = pos < r.from ? r.from - pos : pos > r.to ? pos - r.to : 0;
      const edge = r.from < r.to && pos === r.to ? 1 : 0;
      if (
        lineDist < bestLineDist ||
        (lineDist === bestLineDist && (charDist < bestCharDist || (charDist === bestCharDist && edge < bestEdge)))
      ) {
        best = i; bestLineDist = lineDist; bestCharDist = charDist; bestEdge = edge;
      }
    }
  };
  check(loPos - 1, loPos + 1);
  if (bestLineDist > 0) {
    let loLine = 0;
    hi = rows.length - 1;
    while (loLine < hi) {
      const mid = (loLine + hi + 1) >> 1;
      if (rows[mid].line <= line) loLine = mid;
      else hi = mid - 1;
    }
    check(loLine - 1, loLine + 1);
  }
  return best;
}

export const jsonPreviewRows = (text: string) => buildJsonPreview(text).rows;
