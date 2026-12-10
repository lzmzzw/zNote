import { parseTree, type Node as JsonNode, type ParseError } from 'jsonc-parser';

export interface JsonPreviewRow {
  line: number; from: number; to: number; depth: number; label: string; value: string; kind: string;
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
      rows.push({ ...base, line: lineAt(propFrom), from: propFrom, to: nodeTo, label: propertyName ?? '', propertyName, value: node.type === 'object' ? '{' : '[', kind: 'container' });
      for (const child of node.children ?? []) {
        if (child.type === 'property' && child.children?.[1]) visit(child.children[1], depth + 1, String(child.children[0].value), child.offset);
        else visit(child, depth + 1);
      }
      const close = nodeTo - 1;
      rows.push({ ...base, line: lineAt(close), from: close, to: nodeTo, label: '', value: node.type === 'object' ? '}' : ']', kind: 'container' });
    } else {
      rows.push({ ...base, line: lineAt(propFrom), from: propFrom, to: nodeTo, label: propertyName ?? '', propertyName, value: text.slice(node.offset, nodeTo), kind: node.type });
    }
  }
  visit(root, 0);
  return { rows, valid: true };
}

export const jsonPreviewRows = (text: string) => buildJsonPreview(text).rows;
