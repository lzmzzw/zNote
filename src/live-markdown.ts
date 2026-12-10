import { EditorSelection, StateEffect, StateField, type EditorState, type Extension } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import { hydrateDiagrams } from './diagram';
import { clampLine } from './document';
import { markdownBlocks, type MarkdownBlock } from './preview';
import { rectangleSelection } from './editor/multi-selection';

const normKey = (html: string) => html.replace(/data-source-(?:start|end)="\d+"/g, '');

class MarkdownBlockWidget extends WidgetType {
  private readonly htmlKey: string;
  constructor(readonly block: MarkdownBlock, readonly dark: boolean) { super(); this.htmlKey = normKey(block.html); }
  eq(other: MarkdownBlockWidget) { return this.dark === other.dark && this.htmlKey === other.htmlKey && this.block.startLine === other.block.startLine; }
  updateDOM(dom: HTMLElement) {
    if (dom.dataset.htmlKey !== this.htmlKey || dom.dataset.dark !== (this.dark ? '1' : '0')) return false;
    const delta = this.block.startLine - Number(dom.dataset.blockStart);
    dom.dataset.blockStart = String(this.block.startLine); dom.dataset.blockEnd = String(this.block.endLine);
    if (delta !== 0 && Number.isFinite(delta)) {
      for (const n of dom.querySelectorAll<HTMLElement>('[data-source-start]')) {
        n.dataset.sourceStart = String(Number(n.dataset.sourceStart) + delta);
        if (n.dataset.sourceEnd) n.dataset.sourceEnd = String(Number(n.dataset.sourceEnd) + delta);
      }
    }
    return true;
  }
  toDOM(view: EditorView) {
    const el = document.createElement('div');
    el.className = 'preview live-rendered'; el.tabIndex = 0;
    Object.assign(el.dataset, { blockStart: String(this.block.startLine), blockEnd: String(this.block.endLine), htmlKey: this.htmlKey, dark: this.dark ? '1' : '0' });
    el.setAttribute('role', 'button'); el.setAttribute('aria-label', '编辑 Markdown 块'); el.innerHTML = this.block.html;
    for (const a of el.querySelectorAll<HTMLAnchorElement>('a[href]')) { a.title = a.getAttribute('href') ?? ''; a.removeAttribute('href'); a.tabIndex = -1; }
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      view.dispatch({ selection: { anchor: view.state.doc.line(clampLine(view.state.doc, Number(el.dataset.blockStart))).from }, scrollIntoView: true });
      view.focus();
    });
    hydrateDiagrams(el, this.dark);
    return el;
  }
  ignoreEvent(e: Event) { return e.type !== 'mousedown' || (e as MouseEvent).button !== 0; }
}

const revealBlock = StateEffect.define<number>(), liveExtensions = new Map<boolean, Extension>();

function revealedIndices(state: EditorState, blocks: MarkdownBlock[], revealedLine?: number): Set<number> {
  const sel = state.selection.ranges.map((r) => ({ s: state.doc.lineAt(r.from).number, e: state.doc.lineAt(r.to).number })), set = new Set<number>();
  for (let i = 0; i < blocks.length; i++) {
    const s = clampLine(state.doc, blocks[i].startLine), e = Math.max(s, clampLine(state.doc, blocks[i].endLine));
    if (s === revealedLine || sel.some((r) => e >= r.s && s <= r.e)) set.add(i);
  }
  return set;
}
function decorate(state: EditorState, blocks: MarkdownBlock[], dark: boolean, revealed: Set<number>): DecorationSet {
  const ranges = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i], s = clampLine(state.doc, b.startLine), e = Math.max(s, clampLine(state.doc, b.endLine));
    if (revealed.has(i)) {
      const h = /^<h([1-6])\b/.exec(b.html);
      if (h) ranges.push(Decoration.line({ class: `live-heading live-h${h[1]}` }).range(state.doc.line(s).from));
    } else ranges.push(Decoration.replace({ widget: new MarkdownBlockWidget(b, dark), block: true }).range(state.doc.line(s).from, state.doc.line(e).to));
  }
  return Decoration.set(ranges, true);
}

export function liveMarkdownBlocks(dark: boolean): Extension {
  const cached = liveExtensions.get(dark); if (cached) return cached;
  const field = StateField.define<{ blocks: MarkdownBlock[]; revealedKey: string; decorations: DecorationSet }>({
    create(state) {
      const blocks = markdownBlocks(state.doc.toString()), rev = revealedIndices(state, blocks);
      return { blocks, revealedKey: [...rev].join(','), decorations: decorate(state, blocks, dark, rev) };
    },
    update(val, tr) {
      const revLine = tr.effects.find((e) => e.is(revealBlock))?.value;
      if (!tr.docChanged && !tr.selection && revLine === undefined) return val;
      const blocks = tr.docChanged ? markdownBlocks(tr.state.doc.toString()) : val.blocks;
      const rev = revealedIndices(tr.state, blocks, revLine), revealedKey = [...rev].join(',');
      if (!tr.docChanged && revealedKey === val.revealedKey) return val;
      return { blocks, revealedKey, decorations: decorate(tr.state, blocks, dark, rev) };
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.decorations),
  });
  const ext: Extension = [
    field,
    EditorView.mouseSelectionStyle.of((view, e) => {
      if (e.button !== 0 || !(e.target instanceof Element)) return null;
      const block = e.target.closest<HTMLElement>('.live-rendered'); if (!block) return null;
      const src = e.target.closest<HTMLElement>('[data-source-start]') ?? block, bounds = src.getBoundingClientRect();
      let from = view.state.doc.line(clampLine(view.state.doc, Number(src.dataset.sourceStart ?? block.dataset.blockStart))).from, orig = view.state.selection;
      view.dispatch({ effects: revealBlock.of(clampLine(view.state.doc, Number(block.dataset.blockStart))) });
      if (e.detail > 1) return null;
      const posAt = (p: MouseEvent) => { const l = view.coordsAtPos(from); return l ? (view.posAtCoords({ x: p.clientX + l.left - bounds.left, y: p.clientY + l.top - bounds.top }) ?? from) : from; };
      let anchor = posAt(e);
      return {
        get: (p, extend, multiple) => {
          const head = posAt(p);
          if (e.altKey && e.shiftKey) return rectangleSelection(view.state, orig.main.anchor, head);
          const range = extend ? orig.main.extend(head) : EditorSelection.range(anchor, head);
          return multiple ? orig.addRange(range) : EditorSelection.create([range]);
        },
        update: (u) => { from = u.changes.mapPos(from); anchor = u.changes.mapPos(anchor); orig = orig.map(u.changes); },
      };
    }),
  ];
  liveExtensions.set(dark, ext); return ext;
}
