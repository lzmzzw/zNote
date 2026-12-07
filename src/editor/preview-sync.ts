import type { EditorView } from '@codemirror/view';
import { clampLine } from '../document';

interface SourceAnchor {
  element: HTMLElement;
  hasRange: boolean;
  from: number;
  to: number;
  start: number;
  end: number;
  span: number;
}

export function createPreviewSync(getEditor: () => EditorView | undefined, getPreview: () => HTMLElement | undefined) {
  let pendingSourceScroll: number | null = null;
  let pendingPreviewScroll: number | null = null;
  let cachedScrollAnchors: { source: number; preview: number }[] | null = null;
  let cachedItems: SourceAnchor[] | null = null;
  let cachedHost: HTMLElement | undefined;
  let lastSelected: HTMLElement | null = null;

  function sourceItems(previewHost: HTMLElement): SourceAnchor[] {
    if (cachedItems && cachedHost === previewHost && (!cachedItems.length || cachedItems[0].element.isConnected)) {
      return cachedItems;
    }
    const items: SourceAnchor[] = [];
    for (const element of previewHost.querySelectorAll<HTMLElement>('[data-source-start]')) {
      const hasRange = element.dataset.sourceFrom !== undefined;
      const start = Number(element.dataset.sourceStart);
      const end = Number(element.dataset.sourceEnd ?? start);
      const from = hasRange ? Number(element.dataset.sourceFrom) : start;
      const to = hasRange ? Number(element.dataset.sourceTo ?? from) : end;
      items.push({
        element,
        hasRange,
        from,
        to,
        start,
        end,
        span: to - from,
      });
    }
    cachedItems = items;
    cachedHost = previewHost;
    return items;
  }

  function scrollAnchors() {
    const view = getEditor();
    const previewHost = getPreview();
    if (!view || !previewHost) return [{ source: 0, preview: 0 }];
    const sourceMax = Math.max(0, view.scrollDOM.scrollHeight - view.scrollDOM.clientHeight);
    const previewMax = Math.max(0, previewHost.scrollHeight - previewHost.clientHeight);
    if (cachedScrollAnchors?.at(-1)?.source === sourceMax && cachedScrollAnchors?.at(-1)?.preview === previewMax)
      return cachedScrollAnchors;
    const previewRect = previewHost.getBoundingClientRect();
    const anchors = [{ source: 0, preview: 0 }];
    for (const item of sourceItems(previewHost)) {
      const line = clampLine(view.state.doc, item.start);
      const source = view.lineBlockAt(view.state.doc.line(line).from).top;
      const preview = item.element.getBoundingClientRect().top - previewRect.top + previewHost.scrollTop;
      const last = anchors[anchors.length - 1];
      if (source > last.source && preview > last.preview && source < sourceMax && preview < previewMax)
        anchors.push({ source, preview });
    }
    anchors.push({ source: sourceMax, preview: previewMax });
    cachedScrollAnchors = anchors;
    return cachedScrollAnchors;
  }

  function mapScroll(value: number, from: 'source' | 'preview') {
    const to = from === 'source' ? 'preview' : 'source';
    const anchors = scrollAnchors();
    for (let index = 1; index < anchors.length; index++) {
      const before = anchors[index - 1];
      const after = anchors[index];
      if (value <= after[from] || index === anchors.length - 1) {
        const span = after[from] - before[from];
        return before[to] + (span ? (value - before[from]) / span : 0) * (after[to] - before[to]);
      }
    }
    return 0;
  }

  function sourceToPreview() {
    const view = getEditor();
    const previewHost = getPreview();
    if (!view || !previewHost) return;
    if (pendingSourceScroll !== null && Math.abs(view.scrollDOM.scrollTop - pendingSourceScroll) < 1) {
      pendingSourceScroll = null;
      return;
    }
    pendingSourceScroll = null;
    previewHost.scrollTop = mapScroll(view.scrollDOM.scrollTop, 'source');
    pendingPreviewScroll = previewHost.scrollTop;
  }

  function previewToSource() {
    const view = getEditor();
    const previewHost = getPreview();
    if (!view || !previewHost) return;
    if (pendingPreviewScroll !== null && Math.abs(previewHost.scrollTop - pendingPreviewScroll) < 1) {
      pendingPreviewScroll = null;
      return;
    }
    pendingPreviewScroll = null;
    view.scrollDOM.scrollTop = mapScroll(previewHost.scrollTop, 'preview');
    pendingSourceScroll = view.scrollDOM.scrollTop;
  }

  function highlight() {
    const view = getEditor();
    const previewHost = getPreview();
    if (!view || !previewHost) return;
    const position = view.state.selection.main.head;
    const line = view.state.doc.lineAt(position).number;
    if (lastSelected && lastSelected.isConnected) lastSelected.classList.remove('preview-selected');
    else previewHost.querySelector('.preview-selected')?.classList.remove('preview-selected');
    lastSelected = null;

    let selected: HTMLElement | null = null;
    let bestDistance = Infinity;
    let bestSpan = Infinity;
    for (const item of sourceItems(previewHost)) {
      const itemDistance = item.hasRange
        ? position < item.from
          ? item.from - position
          : position >= item.to
            ? position - item.to + 1
            : 0
        : line < item.start
          ? item.start - line
          : line > item.end
            ? line - item.end
            : 0;
      if (itemDistance < bestDistance || (itemDistance === bestDistance && item.span < bestSpan)) {
        selected = item.element;
        bestDistance = itemDistance;
        bestSpan = item.span;
      }
    }
    if (selected) {
      selected.classList.add('preview-selected');
      lastSelected = selected;
    }
  }

  function invalidate() {
    cachedScrollAnchors = null;
    cachedItems = null;
  }

  function reset() {
    invalidate();
    lastSelected = null;
    pendingSourceScroll = null;
    pendingPreviewScroll = null;
  }

  return {
    reset,
    invalidate,
    sourceToPreview,
    previewToSource,
    highlight,
  };
}
