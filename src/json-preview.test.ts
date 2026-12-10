import { expect, test } from 'vitest';
import { findJsonPreviewRowIndex, jsonPreviewRows } from './json-preview';

test('renders a JSON tree with source lines for nested values', () => {
  const rows = jsonPreviewRows('{\n  "name": "zNote",\n  "items": [\n    1\n  ]\n}');
  expect(rows.find(row => row.label === 'name')).toMatchObject({ line: 2, value: '"zNote"' });
  expect(rows.find(row => row.value === '1')).toMatchObject({ line: 4, depth: 2 });
  expect(rows.find(row => row.label === 'name')!.from).toBeLessThan(rows.find(row => row.label === 'name')!.to);
});

test('keeps invalid JSON lines available in the preview', () => {
  expect(jsonPreviewRows('{\n  broken\n}')).toEqual([
    { line: 1, from: 0, to: 1, depth: 0, label: '', value: '{', kind: 'raw' },
    { line: 2, from: 2, to: 10, depth: 0, label: '', value: '  broken', kind: 'raw' },
    { line: 3, from: 11, to: 12, depth: 0, label: '', value: '}', kind: 'raw' },
  ]);
});

test('maps distinct values on one source line by character range', () => {
  const rows = jsonPreviewRows('{"alpha":1,"beta":2}');
  const alpha = rows.find(row => row.label === 'alpha')!;
  const beta = rows.find(row => row.label === 'beta')!;
  expect(alpha.line).toBe(1);
  expect(beta.line).toBe(1);
  expect(alpha.to).toBeLessThan(beta.from);
});

test('preserves large integer and duplicate key literals in the structure view', () => {
  const rows = jsonPreviewRows('{"id":9007199254740993,"id":2}');
  expect(rows.filter(row => row.label === 'id').map(row => row.value)).toEqual(['9007199254740993', '2']);
});

test('distinguishes empty property names from unnamed root and array nodes', () => {
  const rows = jsonPreviewRows('{"":{"":1},"items":[2]}');
  expect(rows.filter(row => row.propertyName === '')).toHaveLength(2);
  expect(rows.find(row => row.value === '2')?.propertyName).toBeUndefined();
  expect(rows[0].propertyName).toBeUndefined();
});

test('bounds container opening rows to their opening bracket while keeping full node ranges for copy', () => {
  const text = [
    '{',
    '  "meta": {',
    '    "subEvents": [',
    '      "异常徘徊",',
    '      "超时滞留"',
    '    ]',
    '  }',
    '}',
  ].join('\n');
  const rows = jsonPreviewRows(text);
  const subEvents = rows.find(row => row.label === 'subEvents')!;
  const firstItem = rows.find(row => row.value === '"异常徘徊"')!;
  expect(text.slice(subEvents.from, subEvents.to)).toBe('"subEvents": [');
  expect(subEvents.to).toBeLessThan(firstItem.from);
  expect(text.slice(subEvents.valueFrom!, subEvents.valueTo!)).toBe('[\n      "异常徘徊",\n      "超时滞留"\n    ]');
  expect(text.slice(subEvents.nodeFrom!, subEvents.nodeTo!)).toBe('"subEvents": [\n      "异常徘徊",\n      "超时滞留"\n    ]');
});

test('matches child row across indentation, value end, and trailing comma instead of parent container', () => {
  const text = [
    '{',
    '  "kind": "event",',
    '  "meta": {',
    '    "riskLevel": "medium",',
    '    "subEvents": [',
    '      "异常徘徊",',
    '      "超时滞留"',
    '    ],',
    '    "triggerMode": "small_model"',
    '  }',
    '}',
  ].join('\n');
  const rows = jsonPreviewRows(text);
  const lineAt = (pos: number) => text.slice(0, pos).split('\n').length;
  const rowValueAt = (pos: number) => {
    const row = rows[findJsonPreviewRowIndex(rows, pos, lineAt(pos))];
    return row.propertyName !== undefined ? `${row.label}: ${row.value}` : row.value;
  };

  const itemStart = text.indexOf('"异常徘徊"');
  const itemLineStart = text.lastIndexOf('\n', itemStart) + 1;
  const itemEnd = itemStart + '"异常徘徊"'.length;
  const afterComma = itemEnd + 1;
  // Indentation, inside string, right after closing quote, and right after comma all stay on "异常徘徊"
  expect(rowValueAt(itemLineStart)).toBe('"异常徘徊"');
  expect(rowValueAt(itemLineStart + 3)).toBe('"异常徘徊"');
  expect(rowValueAt(itemStart + 2)).toBe('"异常徘徊"');
  expect(rowValueAt(itemEnd)).toBe('"异常徘徊"');
  expect(rowValueAt(afterComma)).toBe('"异常徘徊"');

  // Closing bracket line stays on "]" before and after its trailing comma
  const closePos = text.indexOf('],');
  const closeLineStart = text.lastIndexOf('\n', closePos) + 1;
  expect(rowValueAt(closeLineStart)).toBe(']');
  expect(rowValueAt(closePos)).toBe(']');
  expect(rowValueAt(closePos + 1)).toBe(']');
  expect(rowValueAt(closePos + 2)).toBe(']');

  // Parent container line itself still highlights "subEvents: ["
  const parentPos = text.indexOf('"subEvents": [');
  expect(rowValueAt(parentPos)).toBe('subEvents: [');
  expect(rowValueAt(parentPos + '"subEvents": ['.length)).toBe('subEvents: [');
});

test('maps every row start and boundary accurately on single-line and multi-line property JSON', () => {
  const compact = '{"alpha":1,"beta":2,"empty":[]}';
  const compactRows = jsonPreviewRows(compact);
  // Every row's own `from` offset maps back to that exact row
  for (let i = 0; i < compactRows.length; i++) {
    expect(findJsonPreviewRowIndex(compactRows, compactRows[i].from, compactRows[i].line)).toBe(i);
  }
  const alphaIdx = compactRows.findIndex(row => row.label === 'alpha');
  const betaIdx = compactRows.findIndex(row => row.label === 'beta');
  expect(findJsonPreviewRowIndex(compactRows, compact.indexOf(',"beta"'), 1)).toBe(alphaIdx);
  expect(findJsonPreviewRowIndex(compactRows, compact.indexOf('"beta"'), 1)).toBe(betaIdx);

  // Multi-line property with opening bracket on the following line
  const splitProp = '{\n  "subEvents":\n  [\n    "异常徘徊"\n  ]\n}';
  const splitRows = jsonPreviewRows(splitProp);
  const subIdx = splitRows.findIndex(row => row.label === 'subEvents');
  expect(splitRows[subIdx].line).toBe(2);
  expect(splitRows[subIdx].endLine).toBe(3);
  expect(findJsonPreviewRowIndex(splitRows, splitProp.indexOf('['), 3)).toBe(subIdx);
  expect(findJsonPreviewRowIndex(splitRows, splitProp.indexOf('[') + 1, 3)).toBe(subIdx);
});

test('keeps matching the active line even when offsets temporarily drift before debounced reparse', () => {
  const text = '{\n  "a": "x",\n  "b": "y"\n}';
  const rows = jsonPreviewRows(text);
  const aIdx = rows.findIndex(row => row.label === 'a');
  // Simulate pasting long text on line 2 before jsonRows refreshes
  expect(findJsonPreviewRowIndex(rows, 100, 2)).toBe(aIdx);
});
