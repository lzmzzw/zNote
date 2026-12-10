import type { EditorView } from '@codemirror/view';
import { clampLine } from '../document';

export interface SourceAnchor { el: HTMLElement; hasRange: boolean; from: number; to: number; start: number; end: number; span: number }

export function findBestAnchorIndex(items: readonly Omit<SourceAnchor, 'el'>[], pos: number, line: number): number {
  if (!items.length) return -1;
  if (items[0].hasRange) {
    let loPos = 0, hi = items.length - 1;
    while (loPos < hi) {
      const mid = (loPos + hi + 1) >> 1;
      if (items[mid].from <= pos) loPos = mid;
      else hi = mid - 1;
    }
    let best = -1, bestLineDist = Infinity, bestCharDist = Infinity, bestEdge = Infinity;
    const check = (start: number, end: number) => {
      for (let i = Math.max(0, start), last = Math.min(items.length - 1, end); i <= last; i++) {
        const it = items[i];
        const lineDist = line < it.start ? it.start - line : line > it.end ? line - it.end : 0;
        const charDist = pos < it.from ? it.from - pos : pos > it.to ? pos - it.to : 0;
        const edge = it.from < it.to && pos === it.to ? 1 : 0;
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
      hi = items.length - 1;
      while (loLine < hi) {
        const mid = (loLine + hi + 1) >> 1;
        if (items[mid].start <= line) loLine = mid;
        else hi = mid - 1;
      }
      check(loLine - 1, loLine + 1);
    }
    return best;
  }
  let lo = 0, hi = items.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (items[mid].start <= line) lo = mid;
    else hi = mid - 1;
  }
  let best = -1, bestDist = Infinity, bestSpan = Infinity;
  for (let i = Math.max(0, lo - 16), end = Math.min(items.length - 1, lo + 4); i <= end; i++) {
    const it = items[i];
    const dist = line < it.start ? it.start - line : line > it.end ? line - it.end : 0;
    if (dist < bestDist || (dist === bestDist && it.span < bestSpan)) { best = i; bestDist = dist; bestSpan = it.span; }
  }
  return best;
}

export function createPreviewSync(getEditor: () => EditorView | undefined, getPreview: () => HTMLElement | undefined) {
  let pendingSrc: number | null = null, pendingPrev: number | null = null;
  let cachedAnchors: { source: number; preview: number }[] | null = null;
  let cachedItems: SourceAnchor[] | null = null, cachedHost: HTMLElement | undefined;
  let lastSelected: HTMLElement | null = null;

  function sourceItems(host: HTMLElement): SourceAnchor[] {
    if (
      cachedItems &&
      cachedHost === host &&
      (!cachedItems.length || (cachedItems[0].el.isConnected && cachedItems[cachedItems.length - 1].el.isConnected))
    ) return cachedItems;
    cachedHost = host;
    return (cachedItems = Array.from(host.querySelectorAll<HTMLElement>('[data-source-start]'), (el) => {
      const hasRange = el.dataset.sourceFrom !== undefined;
      const start = Number(el.dataset.sourceStart), end = Number(el.dataset.sourceEnd ?? start);
      const from = hasRange ? Number(el.dataset.sourceFrom) : start;
      const to = hasRange ? Number(el.dataset.sourceTo ?? from) : end;
      return { el, hasRange, from, to, start, end, span: to - from };
    }));
  }

  function mapScroll(value: number, from: 'source' | 'preview') {
    const view = getEditor(), host = getPreview();
    if (!view || !host) return 0;
    const srcMax = Math.max(0, view.scrollDOM.scrollHeight - view.scrollDOM.clientHeight);
    const prevMax = Math.max(0, host.scrollHeight - host.clientHeight);
    if (cachedAnchors?.at(-1)?.source !== srcMax || cachedAnchors?.at(-1)?.preview !== prevMax) {
      const rect = host.getBoundingClientRect();
      const anchors = [{ source: 0, preview: 0 }];
      for (const item of sourceItems(host)) {
        const source = view.lineBlockAt(view.state.doc.line(clampLine(view.state.doc, item.start)).from).top;
        const preview = item.el.getBoundingClientRect().top - rect.top + host.scrollTop;
        const last = anchors[anchors.length - 1];
        if (source > last.source && preview > last.preview && source < srcMax && preview < prevMax) anchors.push({ source, preview });
      }
      anchors.push({ source: srcMax, preview: prevMax });
      cachedAnchors = anchors;
    }
    const to = from === 'source' ? 'preview' : 'source';
    for (let i = 1; i < cachedAnchors.length; i++) {
      const a = cachedAnchors[i - 1], b = cachedAnchors[i];
      if (value <= b[from] || i === cachedAnchors.length - 1) {
        const span = b[from] - a[from];
        return a[to] + (span ? (value - a[from]) / span : 0) * (b[to] - a[to]);
      }
    }
    return 0;
  }

  function sourceToPreview() {
    const view = getEditor(), host = getPreview();
    if (!view || !host) return;
    if (pendingSrc !== null && Math.abs(view.scrollDOM.scrollTop - pendingSrc) < 1) { pendingSrc = null; return; }
    pendingSrc = null;
    host.scrollTop = mapScroll(view.scrollDOM.scrollTop, 'source');
    pendingPrev = host.scrollTop;
  }

  function previewToSource() {
    const view = getEditor(), host = getPreview();
    if (!view || !host) return;
    if (pendingPrev !== null && Math.abs(host.scrollTop - pendingPrev) < 1) { pendingPrev = null; return; }
    pendingPrev = null;
    view.scrollDOM.scrollTop = mapScroll(host.scrollTop, 'preview');
    pendingSrc = view.scrollDOM.scrollTop;
  }

  function highlight() {
    const view = getEditor(), host = getPreview();
    if (!view || !host) return;
    const pos = view.state.selection.main.head, line = view.state.doc.lineAt(pos).number;
    if (lastSelected?.isConnected) lastSelected.classList.remove('preview-selected');
    else host.querySelector('.preview-selected')?.classList.remove('preview-selected');
    lastSelected = null;
    const items = sourceItems(host);
    const bestIndex = findBestAnchorIndex(items, pos, line);
    const best = bestIndex >= 0 ? items[bestIndex].el : null;
    if (best) { best.classList.add('preview-selected'); lastSelected = best; }
  }

  const invalidate = () => { cachedAnchors = null; cachedItems = null; };
  const reset = () => { invalidate(); lastSelected = null; pendingSrc = pendingPrev = null; };
  return { reset, invalidate, sourceToPreview, previewToSource, highlight };
}
