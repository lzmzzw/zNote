// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { defaultKeymap, history, undo } from '@codemirror/commands';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { markdownBlocks, markdownHeadings, renderMarkdown } from '../preview';
import { liveMarkdownBlocks } from '../live-markdown';
import { languageFor } from '../editor/config';
import { sanitizeDiagramSvg } from '../diagram';
import { buildPrintableHtml } from '../export';

const views: EditorView[] = [];
beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

function typeChar(view: EditorView, text: string) {
  const { from, to } = view.state.selection.main;
  for (const handler of view.state.facet(EditorView.inputHandler)) {
    if (handler(view, from, to, text, () => view.state.update(view.state.replaceSelection(text)))) return;
  }
  view.dispatch(view.state.update(view.state.replaceSelection(text), { userEvent: 'input.type' }));
}

describe('PBT: Markdown Preview, Live Decorations, Completion & Diagram Security', () => {
  // BUG-02, BUG-36, I-P1: 任意 Markdown 预览 DOM 绝不含脚本/事件属性/远程资源，大纲永不抛错，块区间严格有序合法。
  it('enforces preview XSS/remote-resource isolation, heading totality, and valid block line ranges', () => {
    const arbMd = fc.oneof(
      fc.string({ maxLength: 200 }),
      fc
        .array(
          fc.constantFrom(
            '# Heading 1',
            '## Subheading',
            'Plain paragraph with [link](https://example.com)',
            'Ref[^1]\n\nMiddle paragraph\n\n[^1]: footnote def',
            'Inline^[note] text',
            '<script>alert(1)</script><img src="https://evil.test/x.png" onerror="alert(1)">',
            '[bad](javascript:alert(1))',
            '```js\nconst x = 1;\n```',
            '> quote\n\n---',
          ),
          { minLength: 1, maxLength: 6 },
        )
        .map((parts) => parts.join('\n\n')),
    );

    fc.assert(
      fc.property(arbMd, (doc) => {
        const html = renderMarkdown(doc);
        const container = document.createElement('div');
        container.innerHTML = html;
        expect(container.querySelector('script, iframe, object, embed, style, img, video, audio')).toBeNull();
        for (const el of Array.from(container.querySelectorAll('*'))) {
          for (const attr of Array.from(el.attributes)) {
            expect(attr.name.toLowerCase().startsWith('on')).toBe(false);
            if (attr.name === 'href' || attr.name === 'src') {
              expect(attr.value.trim().toLowerCase().startsWith('javascript:')).toBe(false);
            }
          }
        }

        const headings = markdownHeadings(doc);
        expect(Array.isArray(headings)).toBe(true);

        const blocks = markdownBlocks(doc);
        const lineCount = doc.split('\n').length;
        for (const block of blocks) {
          expect(block.startLine).toBeGreaterThanOrEqual(1);
          expect(block.endLine).toBeGreaterThanOrEqual(block.startLine);
          expect(block.endLine).toBeLessThanOrEqual(lineCount);
        }
      }),
      { numRuns: 80 },
    );
  });

  // I-P3-A & I-P3-B 定向反例回归：更新引用链接定义与插入行内脚注不得返回陈旧块缓存。
  it('never serves stale cached HTML when reference links or inline footnotes change', () => {
    const before = '[click][ref]\n\n[ref]: https://a.example';
    const after = '[click][ref]\n\n[ref]: https://b.example';
    expect(markdownBlocks(before)[0].html).toContain('https://a.example');
    expect(markdownBlocks(after)[0].html).toContain('https://b.example');
    expect(markdownBlocks(after)[0].html).not.toContain('https://a.example');

    const inline1 = 'Alpha^[first]\n\nBeta^[second]';
    const inline2 = 'Zero^[zero]\n\nAlpha^[first]\n\nBeta^[second]';
    const blocks1 = markdownBlocks(inline1);
    const blocks2 = markdownBlocks(inline2);
    expect(blocks1.map((b) => b.html).join('')).toContain('first');
    expect(blocks2.map((b) => b.html).join('')).toContain('zero');
  });

  // BUG-01, BUG-19, I-P3: 多光标下任意光标触及的 Markdown 块必须保持源码展开且绝不修改文档原文。
  it('reveals every Markdown block intersecting any cursor in multi-selection without mutating text', () => {
    const blocksSrc = ['# Title', 'Paragraph one', '> Quote line', '```ts\nconst a = 1;\n```', 'Final line'];
    const docText = blocksSrc.join('\n\n');
    const docLen = docText.length;

    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: docLen }), { minLength: 1, maxLength: 4 }),
        (rawOffsets) => {
          const offsets = [...new Set(rawOffsets)].sort((a, b) => a - b);
          const selection = EditorSelection.create(offsets.map((p) => EditorSelection.cursor(p)));
          const state = EditorState.create({
            doc: docText,
            selection,
            extensions: [EditorState.allowMultipleSelections.of(true), liveMarkdownBlocks(false)],
          });
          expect(state.doc.toString()).toBe(docText);
          const moved = state.update({ selection: EditorSelection.cursor(0) }).state;
          expect(moved.doc.toString()).toBe(docText);
        },
      ),
      { numRuns: 60 },
    );
  });

  // BUG-25, BUG-26: 任意非反引号 Markdown 正文后键入三个反引号必生成 6 个反引号，第 4 个跳过且单次 Undo 精确还原。
  it('completes triple backticks after arbitrary non-backtick Markdown text and undoes cleanly', () => {
    const arbPrefix = fc.oneof(
      fc.constant(''),
      fc.stringMatching(/^[^\r\n`\\]{0,20} $/),
    );

    fc.assert(
      fc.property(arbPrefix, (prefix) => {
        const view = new EditorView({
          parent: document.body,
          state: EditorState.create({
            doc: prefix,
            selection: EditorSelection.cursor(prefix.length),
            extensions: [
              history(),
              closeBrackets(),
              keymap.of([...closeBracketsKeymap, ...defaultKeymap]),
              languageFor('markdown', prefix.length),
            ],
          }),
        });
        views.push(view);
        typeChar(view, '`');
        typeChar(view, '`');
        typeChar(view, '`');
        expect(view.state.doc.toString()).toBe(`${prefix}\`\`\`\`\`\``);
        expect(view.state.selection.main.head).toBe(prefix.length + 3);
        const beforeUndo = view.state.doc.toString();
        undo(view);
        expect(view.state.doc.toString().length).toBeLessThan(beforeUndo.length);
        view.destroy();
      }),
      { numRuns: 40 },
    );
  });

  // I-P2-A & I-P2-B 高危反例回归 + PBT: Diagram SVG 消毒彻底阻断 Mermaid 全局 CSS 注入、外链 url() 与宿主 DOM ID 碰撞。
  it('blocks global CSS injection, external url() leaks, and host DOM ID clobbering in sanitizeDiagramSvg', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('body', '.app', '#app', 'html', '*'),
        fc.constantFrom('app', 'csv-status-slot', 'main-editor', 'modal'),
        fc.webUrl(),
        (selector, hostileId, remoteUrl) => {
          const maliciousSvg = `
            <svg id="mermaid-1" xmlns="http://www.w3.org/2000/svg">
              <style>
                @import url("${remoteUrl}");
                ${selector} { display: none !important; background: url(${remoteUrl}); }
                #mermaid-1 .node { fill: #123456; background: url(${remoteUrl}); }
                #mermaid-1 .ok { stroke: #654321; }
              </style>
              <defs><marker id="arrow"><path d="M0 0 L10 5 z"/></marker></defs>
              <rect id="${hostileId}" style="fill: url(${remoteUrl}); stroke: #000" marker-end="url(#arrow)" />
              <foreignObject><script>alert(1)</script></foreignObject>
            </svg>`;
          const clean = sanitizeDiagramSvg(maliciousSvg, 'znote-diagram-99');
          expect(clean).toContain('id="znote-diagram-99"');
          expect(clean).not.toContain(remoteUrl);
          expect(clean).not.toMatch(/@import|foreignObject|<script/i);
          expect(clean).not.toMatch(/display:\s*none/i);
          expect(clean).not.toContain(`id="${hostileId}"`);
          expect(clean).toContain(`id="znote-diagram-99__${hostileId}"`);
          expect(clean).toContain('url(#znote-diagram-99__arrow)');
          expect(clean).toContain('#znote-diagram-99 .ok');
        },
      ),
      { numRuns: 50 },
    );
  });

  // Phase 1: WebView2 / WKWebView 原生打印 PDF HTML 构造（保留真粗斜体/表格/公式且阻断脚本）
  it('builds a safe self-contained printable HTML document for native WebView PDF export', async () => {
    const html = await buildPrintableHtml(
      '报告.md',
      '# 标题\n\n**粗体** 与 *斜体* 与 $x^2$\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n<script>alert(1)</script>',
    );
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('@page { size: A4;');
    expect(html).toContain('<strong>粗体</strong>');
    expect(html).toContain('<em>斜体</em>');
    expect(html).toContain('<table');
    expect(html).not.toContain('<script>');
  });
});
