const MAX_SCROLL_EXTENT = 8_000_000;
const columnStarts = new WeakMap<readonly number[], number[]>();

export function rowViewport(count: number, height: number, offset: number, viewport: number, overscan = 5) {
  const total = count * height, extent = Math.min(MAX_SCROLL_EXTENT, total);
  const maxScroll = Math.max(0, extent - viewport), clamped = Math.max(0, Math.min(maxScroll, offset));
  const logicalTop = total <= MAX_SCROLL_EXTENT ? clamped : maxScroll > 0 ? (clamped / maxScroll) * Math.max(0, total - viewport) : 0;
  const first = count === 0 ? 0 : Math.min(count - 1, Math.floor(logicalTop / height));
  const start = Math.max(0, Math.min(count, first - overscan));
  const end = Math.min(count, Math.ceil((logicalTop + viewport) / height) + overscan);
  const origin = total <= MAX_SCROLL_EXTENT ? start * height : clamped - (logicalTop - start * height);
  return { start, end, first, origin, extent };
}

export function columnViewport(count: number, widths: readonly number[], offset: number, viewport: number) {
  const custom = widths.length === count;
  let starts = custom ? columnStarts.get(widths) : undefined;
  if (!starts) {
    starts = [0];
    if (custom) { for (const w of widths) starts.push(starts[starts.length - 1] + w); columnStarts.set(widths, starts); }
  }
  const position = (c: number) => (custom ? starts[c] : c * 160);
  const total = position(count), extent = Math.min(MAX_SCROLL_EXTENT, total);
  const logical = extent === total ? offset : (offset / Math.max(1, extent - viewport)) * Math.max(0, total - viewport);
  const colAt = (v: number) => {
    if (!custom) return Math.max(0, Math.min(count, Math.floor(v / 160)));
    let lo = 0, hi = count;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (position(mid) <= v) lo = mid; else hi = mid - 1; }
    return lo;
  };
  const start = Math.max(0, colAt(logical) - 2), end = Math.min(count, colAt(logical + viewport) + 3);
  return { start, end, origin: offset - (logical - position(start)), extent, position };
}

export function rowScrollOffset(row: number, count: number, height: number, viewport: number) {
  const total = count * height, extent = Math.min(MAX_SCROLL_EXTENT, total);
  if (total <= MAX_SCROLL_EXTENT) return Math.max(0, row) * height;
  const maxLogical = Math.max(0, total - viewport), maxScroll = Math.max(0, extent - viewport);
  return maxLogical > 0 ? (Math.min(maxLogical, Math.max(0, row * height)) / maxLogical) * maxScroll : 0;
}
