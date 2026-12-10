import MarkdownIt from 'markdown-it';
import taskLists from 'markdown-it-task-lists';
import footnote from 'markdown-it-footnote';
import math from 'markdown-it-math/no-default-renderer';
import katex from 'katex';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/core';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import json from 'highlight.js/lib/languages/json';
import css from 'highlight.js/lib/languages/css';
import xml from 'highlight.js/lib/languages/xml';
import python from 'highlight.js/lib/languages/python';
import bash from 'highlight.js/lib/languages/bash';
import sql from 'highlight.js/lib/languages/sql';
import { LruCache } from './lru';

for (const [name, lang] of Object.entries({ javascript, typescript, json, css, xml, python, bash, sql })) hljs.registerLanguage(name, lang);
const ALIASES: Record<string, string> = { js: 'javascript', ts: 'typescript', html: 'xml', sh: 'bash', shell: 'bash', jsonc: 'json' };
const KATEX = { throwOnError: false, trust: false, maxExpand: 1000, maxSize: 100 };
const SANITIZE = { FORBID_TAGS: ['img', 'iframe', 'video', 'audio', 'source', 'object', 'embed', 'style'], FORBID_ATTR: ['src', 'srcset'] };
const blockCache = new LruCache<{ baseStart: number; html: string }>(1500);

const markdown = new MarkdownIt({
  html: false, linkify: true, breaks: true,
  highlight(code, language) {
    const lower = language?.toLowerCase(), name = lower ? (ALIASES[lower] ?? lower) : '';
    return name && hljs.getLanguage(name) ? hljs.highlight(code, { language: name, ignoreIllegals: true }).value : '';
  },
}).use(taskLists);
footnote(markdown as unknown as Parameters<typeof footnote>[0]);
math(markdown as unknown as Parameters<typeof math>[0], {
  inlineRenderer: (s) => katex.renderToString(s, KATEX),
  blockRenderer: (s) => katex.renderToString(s, { ...KATEX, displayMode: true }),
});
markdown.renderer.rules.image = (tokens, i) => `<span class="image-placeholder">[图片：${markdown.utils.escapeHtml(tokens[i].content)}]</span>`;

export type DiagramKind = 'mermaid' | 'flowchart' | 'flow';
export interface MarkdownBlock { startLine: number; endLine: number; html: string; diagram?: { kind: DiagramKind; code: string } }
export interface MarkdownHeading { title: string; line: number; level: number }

export function diagramKind(info: string, code = ''): DiagramKind | null {
  const lang = info.trim().split(/\s+/)[0]?.toLowerCase();
  return lang === 'flow' ? 'flow' : lang === 'flowchart' ? (/^\s*\w+=>/m.test(code) ? 'flow' : 'flowchart') : lang === 'mermaid' ? 'mermaid' : null;
}
export function diagramDefinition(kind: DiagramKind, code: string): string {
  if (kind !== 'flowchart' || /^\s*(flowchart|graph)\b/.test(code)) return code;
  const trimmed = code.trimStart();
  return `flowchart ${/^(TB|TD|BT|RL|LR)\b/.test(trimmed) ? '' : 'TD\n'}${trimmed}`;
}

for (const kind of ['fence', 'code_block'] as const) {
  const orig = markdown.renderer.rules[kind]!;
  markdown.renderer.rules[kind] = (tokens, i, opts, env, renderer) => {
    const map = tokens[i].map, diagram = kind === 'fence' ? diagramKind(tokens[i].info, tokens[i].content) : null;
    const body = diagram ? `<div class="diagram-preview" data-diagram-kind="${diagram}"><pre class="diagram-source">${markdown.utils.escapeHtml(tokens[i].content)}</pre></div>` : orig(tokens, i, opts, env, renderer);
    return map ? `<div data-source-start="${map[0] + 1}" data-source-end="${map[1]}">${body}</div>` : body;
  };
}

const safeHtml = (html: string) => DOMPurify.sanitize(html, SANITIZE);
function prepareTokens(tokens: ReturnType<MarkdownIt['parse']>) {
  for (const t of tokens) if (t.map && (t.nesting === 1 || t.type === 'hr')) { t.attrSet('data-source-start', String(t.map[0] + 1)); t.attrSet('data-source-end', String(t.map[1])); }
}
function cachedBlockHtml(key: string, startLine: number, render: () => string): string {
  const hit = blockCache.get(key);
  if (hit !== undefined) {
    const delta = startLine - hit.baseStart;
    return delta === 0 ? hit.html : hit.html.replace(/data-source-(start|end)="(\d+)"/g, (_, a: string, n: string) => `data-source-${a}="${Number(n) + delta}"`);
  }
  const html = safeHtml(render());
  blockCache.set(key, { baseStart: startLine, html });
  return html;
}
function extractHeadings(tokens: ReturnType<MarkdownIt['parse']>): MarkdownHeading[] {
  const out: MarkdownHeading[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'heading_open' || !t.map) continue;
    const title = (tokens[i + 1]?.children ?? []).map((c) => (c.type === 'text' || c.type === 'code_inline' || c.type === 'image' ? c.content : c.type === 'softbreak' || c.type === 'hardbreak' ? ' ' : '')).join('').trim();
    out.push({ title, line: t.map[0] + 1, level: Number(t.tag.slice(1)) });
  }
  return out;
}
function buildBlocks(tokens: ReturnType<MarkdownIt['parse']>, lines: string[], bypassCache: boolean): MarkdownBlock[] {
  prepareTokens(tokens);
  const blocks: MarkdownBlock[] = [];
  for (let i = 0; i < tokens.length; ) {
    const first = tokens[i];
    if (first.type === 'footnote_block_open') {
      let end = i + 1; while (end < tokens.length && tokens[end].type !== 'footnote_block_close') end++;
      for (let item = i + 1; item < end; ) {
        if (tokens[item].type !== 'footnote_open') { item++; continue; }
        let close = item + 1; while (close < end && tokens[close].type !== 'footnote_close') close++;
        const group = [first, ...tokens.slice(item, close + 1), tokens[end]];
        const mapped = group.flatMap((t) => (t.map ? [t.map] : []));
        const html = safeHtml(markdown.renderer.render(group, markdown.options, {}));
        const startLine = Math.min(...mapped.map((m) => m[0] + 1)), endLine = Math.max(...mapped.map((m) => m[1]));
        if (mapped.length && !blocks.some((b) => b.startLine <= endLine && b.endLine >= startLine)) blocks.push({ startLine, endLine, html });
        else if (blocks.length) blocks[blocks.length - 1].html += html;
        item = close + 1;
      }
      i = end + 1; continue;
    }
    if (first.level !== 0 || first.nesting < 0 || !first.map) { i++; continue; }
    let end = i + 1;
    if (first.nesting === 1) { while (end < tokens.length && !(tokens[end].level === 0 && tokens[end].nesting === -1)) end++; end++; }
    const kind = first.type === 'fence' ? diagramKind(first.info, first.content) : null, startLine = first.map[0] + 1;
    let endLine = first.map[1]; while (endLine > startLine && !lines[endLine - 1]?.trim()) endLine--;
    const renderSlice = () => markdown.renderer.render(tokens.slice(i, end), markdown.options, {});
    const html = bypassCache ? safeHtml(renderSlice()) : cachedBlockHtml(`${first.type}:${lines.slice(first.map[0], first.map[1]).join('\n')}`, startLine, renderSlice);
    blocks.push({ startLine, endLine, html, ...(kind ? { diagram: { kind, code: first.content } } : {}) });
    i = end;
  }
  return blocks;
}

export function parseMarkdownDocument(text: string): { blocks: MarkdownBlock[]; headings: MarkdownHeading[] } {
  const env: { references?: Record<string, unknown>; footnotes?: unknown } = {}, tokens = markdown.parse(text, env);
  return { blocks: buildBlocks(tokens, text.split('\n'), Boolean(env.footnotes || (env.references && Object.keys(env.references).length))), headings: extractHeadings(tokens) };
}
export function renderMarkdown(text: string): string {
  const env: { references?: Record<string, unknown>; footnotes?: unknown } = {}, tokens = markdown.parse(text, env);
  if (env.footnotes || (env.references && Object.keys(env.references).length)) { prepareTokens(tokens); return safeHtml(markdown.renderer.render(tokens, markdown.options, {})); }
  return buildBlocks(tokens, text.split('\n'), false).map((b) => b.html).join('\n');
}
export const markdownHeadings = (text: string) => extractHeadings(markdown.parse(text, {}));
export const markdownBlocks = (text: string) => parseMarkdownDocument(text).blocks;
