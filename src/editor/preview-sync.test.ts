import { expect, test } from 'vitest';
import { findBestAnchorIndex } from './preview-sync';

test('prefers innermost nested block for line-based Markdown anchors', () => {
  const anchors = [
    { hasRange: false, from: 1, to: 10, start: 1, end: 10, span: 9 },
    { hasRange: false, from: 2, to: 3, start: 2, end: 3, span: 1 },
    { hasRange: false, from: 4, to: 6, start: 4, end: 6, span: 2 },
  ];
  expect(findBestAnchorIndex(anchors, 0, 2)).toBe(1);
  expect(findBestAnchorIndex(anchors, 0, 5)).toBe(2);
  expect(findBestAnchorIndex(anchors, 0, 8)).toBe(0);
});

test('matches range-based anchors by line first then character offset without jumping to previous line', () => {
  const anchors = [
    { hasRange: true, from: 0, to: 16, start: 1, end: 1, span: 16 },
    { hasRange: true, from: 23, to: 29, start: 2, end: 2, span: 6 },
    { hasRange: true, from: 37, to: 43, start: 3, end: 3, span: 6 },
  ];
  // Cursor in leading indentation of line 2 (closer in raw chars to line 1 end than line 2 token start)
  expect(findBestAnchorIndex(anchors, 17, 2)).toBe(1);
  // Cursor after trailing comma of line 2
  expect(findBestAnchorIndex(anchors, 30, 2)).toBe(1);
});
