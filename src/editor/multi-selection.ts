import { EditorSelection, EditorState, Prec, countColumn, findColumn, type Extension } from '@codemirror/state';
import { EditorView, keymap, type Command } from '@codemirror/view';
import { copyLineDown, deleteLine, moveLineDown, moveLineUp } from '@codemirror/commands';

export function rectangleSelection(state: EditorState, anchor: number, head: number): EditorSelection {
  const first = state.doc.lineAt(anchor), last = state.doc.lineAt(head);
  const a = countColumn(first.text, state.tabSize, anchor - first.from);
  const h = countColumn(last.text, state.tabSize, head - last.from);
  const ranges = [];
  for (let n = Math.min(first.number, last.number); n <= Math.max(first.number, last.number); n++) {
    const line = state.doc.line(n);
    ranges.push(EditorSelection.range(line.from + findColumn(line.text, a, state.tabSize), line.from + findColumn(line.text, h, state.tabSize)));
  }
  return EditorSelection.create(ranges, last.number < first.number ? 0 : ranges.length - 1);
}

export function moveMultipleHorizontally(forward: boolean, extend = false): Command {
  return (view) => {
    if (view.state.selection.ranges.length < 2) return false;
    const ranges = view.state.selection.ranges.map((r) => {
      if (!extend && !r.empty) return EditorSelection.cursor(forward ? r.to : r.from);
      const line = view.state.doc.lineAt(r.head);
      const head = Math.max(line.from, Math.min(line.to, view.moveByChar(EditorSelection.cursor(r.head), forward).head));
      return extend ? EditorSelection.range(r.anchor, head) : EditorSelection.cursor(head);
    });
    view.dispatch({ selection: EditorSelection.create(ranges, view.state.selection.mainIndex), scrollIntoView: true, userEvent: 'select' });
    return true;
  };
}

export function multipleSelection(): Extension {
  return [
    EditorState.allowMultipleSelections.of(true),
    EditorView.clickAddsSelectionRange.of((e) => e.ctrlKey),
    EditorView.mouseSelectionStyle.of((view, e) => {
      if (e.button !== 0 || !e.altKey || !e.shiftKey || (e.target instanceof Element && e.target.closest('.live-rendered'))) return null;
      let anchor = view.state.selection.main.anchor;
      return {
        get: (p) => rectangleSelection(view.state, anchor, view.posAtCoords({ x: p.clientX, y: p.clientY }, false) ?? anchor),
        update: (u) => { anchor = u.changes.mapPos(anchor); },
      };
    }),
    Prec.high(keymap.of([
      { key: 'Ctrl-d', run: copyLineDown }, { key: 'Ctrl-l', run: deleteLine },
      { key: 'Ctrl-Shift-ArrowUp', run: moveLineUp }, { key: 'Ctrl-Shift-ArrowDown', run: moveLineDown },
      { key: 'ArrowLeft', run: moveMultipleHorizontally(false), shift: moveMultipleHorizontally(false, true) },
      { key: 'ArrowRight', run: moveMultipleHorizontally(true), shift: moveMultipleHorizontally(true, true) },
      { key: 'Escape', run: (v) => v.state.selection.ranges.length >= 2 && (v.dispatch({ selection: EditorSelection.single(v.state.selection.main.head), userEvent: 'select' }), true) },
    ])),
  ];
}
