import { ChangeSet, EditorSelection, EditorState, Prec, type Extension } from '@codemirror/state';
import { EditorView, keymap, type Command } from '@codemirror/view';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { markdown } from '@codemirror/lang-markdown';
import { json } from '@codemirror/lang-json';
import { languages } from '@codemirror/language-data';
import { displayFormatFor, type NoteFormat } from '../document';

const codeColors = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword], color: 'var(--syntax-keyword)' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--syntax-string)' },
  { tag: [tags.number, tags.bool, tags.atom], color: 'var(--syntax-number)' },
  { tag: [tags.comment, tags.meta], color: 'var(--syntax-comment)', fontStyle: 'italic' },
  { tag: [tags.typeName, tags.className, tags.propertyName], color: 'var(--syntax-type)' },
  { tag: [tags.heading, tags.strong], color: 'var(--heading)', fontWeight: 'bold' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.link, color: 'var(--accent)' },
]);
const appearanceCache = new Map<boolean, Extension>();
export function editorAppearance(night: boolean): Extension {
  let ext = appearanceCache.get(night);
  if (!ext) appearanceCache.set(night, (ext = [EditorView.theme({}, { dark: night }), syntaxHighlighting(codeColors)]));
  return ext;
}

const languageCache = new Map<NoteFormat, Extension>();
export function languageFor(format: NoteFormat, size: number): Extension {
  const display = displayFormatFor(format, size);
  if (display !== 'json' && display !== 'markdown') return [];
  let ext = languageCache.get(display);
  if (!ext) {
    if (display === 'json') ext = json();
    else {
      const support = markdown({ codeLanguages: languages });
      ext = [
        support,
        support.language.data.of({ closeBrackets: { brackets: ['(', '[', '{', "'", '"', '`', '```'] } }),
        completeMarkdownTriple,
        Prec.highest(keymap.of([{ key: 'Enter', run: splitMarkdownFence }])),
      ];
    }
    languageCache.set(display, ext);
  }
  return ext;
}

const completeMarkdownTriple = EditorState.transactionFilter.of((tr) => {
  if (!tr.isUserEvent('input.type') || tr.startState.readOnly) return tr;
  const pairs = new Set<number>();
  tr.changes.iterChanges((from, to, _fB, _tB, ins) => { if (from === to && ins.toString() === '``') pairs.add(from); });
  const adds: { from: number; insert: string }[] = [];
  tr.startState.selection.ranges.forEach((r, i) => {
    if (!r.empty || !pairs.has(r.head) || r.head < 2) return;
    if (!tr.startState.languageDataAt<{ brackets?: string[] }>('closeBrackets', r.head)[0]?.brackets?.includes('```')) return;
    const before = tr.startState.sliceDoc(Math.max(0, r.head - 3), r.head);
    if (!before.endsWith('``') || before.endsWith('```')) return;
    const head = tr.changes.mapPos(r.head, -1) + 1;
    if (tr.newSelection.ranges[i]?.head === head) adds.push({ from: head, insert: '``' });
  });
  if (!adds.length) return tr;
  const changes = ChangeSet.of(adds, tr.newDoc.length);
  return [tr, { changes, selection: tr.newSelection.map(changes, -1), sequential: true }];
});

export const splitMarkdownFence: Command = ({ state, dispatch }) => {
  if (state.readOnly) return false;
  const matches = state.selection.ranges.map((r) => {
    if (!r.empty) return null;
    const line = state.doc.lineAt(r.head);
    const m = /^( {0,3})```[^`]*$/.exec(state.sliceDoc(line.from, r.head));
    return m && state.sliceDoc(r.head, line.to) === '```' ? m[1] : null;
  });
  if (matches.some((m) => m === null)) return false;
  let i = 0;
  dispatch(state.update(state.changeByRange((r) => {
    const indent = matches[i++]!, insert = state.lineBreak + indent + state.lineBreak + indent;
    return { changes: { from: r.head, insert }, range: EditorSelection.cursor(r.head + 1 + indent.length) };
  }), { scrollIntoView: true, userEvent: 'input.type' }));
  return true;
};

export const editorPhrases = {
  Find: '查找', Replace: '替换', next: '下一个', previous: '上一个', all: '全选匹配', replace: '替换',
  'replace all': '全部替换', 'match case': '区分大小写', regexp: '正则表达式', 'by word': '全词匹配', close: '关闭',
  'Go to line': '跳转到行', go: '跳转', 'current match': '当前匹配', 'on line': '所在行',
  'replaced $ matches': '已替换 $ 处匹配', 'replaced match on line $': '已替换第 $ 行匹配',
};
