import MarkdownIt from 'markdown-it';
import taskLists from 'markdown-it-task-lists';
import footnote from 'markdown-it-footnote';
import math from 'markdown-it-math/no-default-renderer';
import type Token from 'markdown-it/lib/token.mjs';
import type { ExternalHyperlink, INumberingOptions, Paragraph, Table, TextRun } from 'docx';
import { renderMarkdown } from './preview';
import { hydrateDiagrams } from './diagram';

// eslint-disable-next-line no-control-regex
const INVALID_XML_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;
export const stripInvalidXmlChars = (text: string) => text.replace(INVALID_XML_CHARS, '');
export type ExportFormat = 'docx' | 'pdf';
type Run = { text: string; bold?: boolean; italics?: boolean; code?: boolean; strike?: boolean; link?: string; linkTarget?: boolean };
type ListInfo = { id: number; ordered: boolean; start: number; depth: number };
type Context = { quote?: boolean; quoteDepth?: number; list?: string; listInfo?: ListInfo; listDepth?: number };
type Block =
  | ({ kind: 'text'; runs: Run[]; heading?: number; code?: boolean; rule?: boolean } & Context)
  | ({ kind: 'table'; rows: Run[][][]; alignments: ('left' | 'center' | 'right')[] } & Context);

const markdown = new MarkdownIt({ html: false, linkify: true, breaks: true }).use(taskLists);
footnote(markdown as unknown as Parameters<typeof footnote>[0]);
math(markdown as unknown as Parameters<typeof math>[0], { inlineRenderer: (s) => s, blockRenderer: (s) => s });

function inline(tokens: Token[] = []): Run[] {
  const runs: Run[] = [];
  let bold = 0, italics = 0, strike = 0, link = '';
  for (const t of tokens) {
    if (t.type === 'strong_open') bold++;
    else if (t.type === 'strong_close') bold--;
    else if (t.type === 'em_open') italics++;
    else if (t.type === 'em_close') italics--;
    else if (t.type === 's_open') strike++;
    else if (t.type === 's_close') strike--;
    else if (t.type === 'link_open') link = t.attrGet('href') ?? '';
    else if (t.type === 'link_close') { if (link) runs.push({ text: ` (${link})`, linkTarget: true }); link = ''; }
    else if (t.type === 'footnote_ref') runs.push({ text: typeof t.meta?.id === 'number' ? `[${t.meta.id + 1}]` : '[^]', bold: bold > 0, italics: italics > 0, code: false });
    else if (t.type === 'math_inline') runs.push({ text: t.content, bold: bold > 0, italics: italics > 0, code: true });
    else if (t.type === 'html_inline' && t.content.includes('task-list-item-checkbox'))
      runs.push({ text: /checked/i.test(t.content) ? '☑ ' : '☐ ', bold: false, italics: false, code: false });
    else if (t.type === 'text' || t.type === 'code_inline' || t.type === 'image' || t.type === 'html_inline')
      runs.push({ text: t.type === 'image' ? `[图片：${t.content}]` : t.content, bold: bold > 0, italics: italics > 0, code: t.type === 'code_inline', ...(strike ? { strike: true } : {}), ...(link ? { link } : {}) });
    else if (t.type === 'softbreak' || t.type === 'hardbreak') runs.push({ text: '\n', ...(link ? { link } : {}) });
  }
  return runs;
}

export function parseExport(text: string): Block[] {
  const blocks: Block[] = [], lists: (ListInfo & { number: number })[] = [], items: { marked: boolean }[] = [];
  let nextList = 0, quote = 0, heading = 0, footnotePrefix = '';
  let table: Run[][][] | undefined, row: Run[][] | undefined, tableCtx: Context = {}, alignments: ('left' | 'center' | 'right')[] = [];
  const ctx = (): Context => {
    const cur = lists.at(-1), item = items.at(-1), mark = cur && item && !item.marked;
    if (mark) item.marked = true;
    return { quote: quote > 0, quoteDepth: quote, ...(cur ? { listDepth: lists.length } : {}), ...(mark ? { list: `${'  '.repeat(lists.length - 1)}${cur.ordered ? `${cur.number}.` : '•'} `, listInfo: { ...cur } } : {}) };
  };
  for (const t of markdown.parse(text, {})) {
    switch (t.type) {
      case 'heading_open': heading = Number(t.tag.slice(1)); break;
      case 'heading_close': heading = 0; break;
      case 'blockquote_open': quote++; break;
      case 'blockquote_close': quote--; break;
      case 'bullet_list_open': case 'ordered_list_open': { const start = Number(t.attrGet('start') ?? 1); lists.push({ id: nextList++, ordered: t.type === 'ordered_list_open', start, number: start - 1, depth: lists.length }); break; }
      case 'bullet_list_close': case 'ordered_list_close': lists.pop(); break;
      case 'list_item_open': if (lists.length) lists[lists.length - 1].number++; items.push({ marked: false }); break;
      case 'list_item_close': items.pop(); break;
      case 'table_open': table = []; alignments = []; tableCtx = ctx(); break;
      case 'th_open': case 'td_open': if (table?.length === 0) alignments.push((t.attrGet('style')?.match(/text-align:(left|center|right)/)?.[1] as 'left' | 'center' | 'right') ?? 'left'); break;
      case 'tr_open': row = []; break;
      case 'tr_close': table?.push(row ?? []); row = undefined; break;
      case 'table_close': if (table?.length) blocks.push({ kind: 'table', rows: table, alignments, ...tableCtx }); table = undefined; break;
      case 'footnote_block_open': blocks.push({ kind: 'text', runs: [{ text: '────────────────────────' }], rule: true }); break;
      case 'footnote_open': footnotePrefix = typeof t.meta?.id === 'number' ? `[${t.meta.id + 1}] ` : ''; break;
      case 'footnote_close': footnotePrefix = ''; break;
      case 'math_block': case 'html_block': blocks.push({ kind: 'text', runs: [{ text: t.content.trimEnd() }], code: true, ...ctx() }); break;
      case 'inline': {
        const runs = inline(t.children ?? []);
        if (row) row.push(runs);
        else { if (footnotePrefix) { runs.unshift({ text: footnotePrefix, bold: true }); footnotePrefix = ''; } blocks.push({ kind: 'text', runs, heading: heading || undefined, ...ctx() }); }
        break;
      }
      case 'fence': case 'code_block': blocks.push({ kind: 'text', runs: [{ text: t.content.replace(/\n$/, '') }], code: true, ...ctx() }); break;
      case 'hr': blocks.push({ kind: 'text', runs: [{ text: '────────────────────────' }], rule: true, ...ctx() }); break;
    }
  }
  return blocks;
}

async function makeDocx(blocks: Block[]): Promise<Uint8Array> {
  const {
    AlignmentType, BorderStyle, CarriageReturn, Document, ExternalHyperlink, HeadingLevel, LevelFormat,
    Packer, Paragraph, ShadingType, Tab, Table, TableCell, TableLayoutType, TableRow, TextRun, UnderlineType, WidthType,
  } = await import('docx');
  const HEADINGS = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3, HeadingLevel.HEADING_4, HeadingLevel.HEADING_5, HeadingLevel.HEADING_6];
  const wordRuns = (runs: Run[], code = false, hdr = false): (TextRun | ExternalHyperlink)[] =>
    runs.filter((r) => !r.linkTarget).map((r) => {
      const mono = code || r.code;
      const tr = new TextRun({
        children: stripInvalidXmlChars(r.text).split(/(\n|\t)/).map((p) => (p === '\n' ? new CarriageReturn() : p === '\t' ? new Tab() : p)),
        bold: r.bold || hdr || undefined, italics: r.italics, strike: r.strike,
        font: { ascii: mono ? 'Consolas' : 'Microsoft YaHei', hAnsi: mono ? 'Consolas' : 'Microsoft YaHei', eastAsia: 'Microsoft YaHei' },
        ...(mono ? { size: 19, shading: { type: ShadingType.CLEAR, fill: 'F3F4F6' }, noProof: true } : {}),
        ...(r.link ? { color: '0563C1', underline: { type: UnderlineType.SINGLE } } : {}),
      });
      return r.link ? new ExternalHyperlink({ link: r.link, children: [tr] }) : tr;
    });
  const numbering = new Map<number, ListInfo>();
  for (const b of blocks) if (b.listInfo) numbering.set(b.listInfo.id, b.listInfo);
  const config: INumberingOptions['config'] = [...numbering.values()].map((l) => ({
    reference: `list-${l.id}`,
    levels: [{ level: 0, format: l.ordered ? LevelFormat.DECIMAL : LevelFormat.BULLET, text: l.ordered ? '%1.' : ['•', '◦', '▪'][l.depth % 3], start: l.start, alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: (l.depth + 1) * 420, hanging: 300 } } } }],
  }));
  const border = { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' };
  const borders = { top: border, bottom: border, left: border, right: border, insideHorizontal: border, insideVertical: border };
  const tabStops = Array.from({ length: 20 }, (_, i) => ({ type: 'left' as const, position: (i + 1) * 480 }));
  const children: (Paragraph | Table)[] = [];
  for (const b of blocks) {
    const left = Math.min((b.listDepth ?? 0) * 420 + (b.quoteDepth ?? 0) * 360, 3600);
    if (b.kind === 'table') {
      if (b.listInfo) children.push(new Paragraph({ numbering: { reference: `list-${b.listInfo.id}`, level: 0 } }));
      const w = 9638 - left, cols = Math.max(1, b.rows[0]?.length ?? 0), cw = Math.floor(w / cols);
      children.push(
        new Table({
          width: { size: w, type: WidthType.DXA }, columnWidths: Array(cols).fill(cw), layout: TableLayoutType.FIXED,
          indent: { size: left, type: WidthType.DXA }, borders, margins: { top: 100, bottom: 100, left: 120, right: 120 },
          rows: b.rows.map((r, ri) => new TableRow({
            tableHeader: ri === 0,
            children: r.map((cell, ci) => new TableCell({
              width: { size: cw, type: WidthType.DXA }, ...(ri === 0 ? { shading: { type: ShadingType.CLEAR, fill: 'E8EDF3' } } : {}),
              children: [new Paragraph({ alignment: b.alignments[ci] ?? 'left', children: wordRuns(cell, false, ri === 0), spacing: { after: 0, line: 276 } })],
            })),
          })),
        }),
        new Paragraph({ spacing: { after: 100 }, children: [] }),
      );
      continue;
    }
    children.push(new Paragraph({
      alignment: AlignmentType.LEFT, heading: b.heading ? HEADINGS[b.heading - 1] : undefined,
      numbering: b.listInfo ? { reference: `list-${b.listInfo.id}`, level: 0 } : undefined,
      indent: { left: left + (b.code ? 160 : 0), right: b.code ? 160 : 0, ...(b.listInfo ? { hanging: 300 } : {}) },
      children: b.rule ? [] : wordRuns(b.runs, b.code),
      spacing: { before: b.heading ? 240 : b.code ? 100 : 0, after: b.code ? 120 : 160, line: b.code ? 260 : 320 },
      keepNext: !!b.heading, widowControl: true,
      ...(b.code ? { wordWrap: true, shading: { type: ShadingType.CLEAR, fill: 'F3F4F6' }, tabStops } : {}),
      ...(b.quote || b.rule ? { border: { ...(b.quote ? { left: { style: BorderStyle.SINGLE, size: 18, color: '94A3B8', space: 8 } } : {}), ...(b.rule ? { bottom: border } : {}) } } : {}),
    }));
  }
  const doc = new Document({
    styles: { default: { document: { run: { font: 'Microsoft YaHei', size: 22, color: '202124' } }, ...Object.fromEntries([36, 32, 28, 26, 24, 22].map((size, i) => [`heading${i + 1}`, { run: { size, bold: true, color: '000000' }, paragraph: { keepNext: true } }])) } },
    numbering: { config },
    sections: [{ properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1134, bottom: 1134, left: 1134, right: 1134 } } }, children }],
  });
  return new Uint8Array(await (await Packer.toBlob(doc)).arrayBuffer());
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const PRINT_CSS = `@page { size: A4; margin: 18mm; } html,body{margin:0;padding:0;background:#fff;color:#1f2328;font:14px/1.7 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei UI","Microsoft YaHei",sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact}.znote-print{max-width:100%}.znote-print h1,.znote-print h2,.znote-print h3,.znote-print h4,.znote-print h5,.znote-print h6{color:#000;font-weight:700;line-height:1.35;break-after:avoid;margin:1.2em 0 .5em}.znote-print h1{font-size:1.8em;border-bottom:1px solid #d0d7de;padding-bottom:.25em}.znote-print h2{font-size:1.45em}.znote-print h3{font-size:1.2em}.znote-print p,.znote-print ul,.znote-print ol,.znote-print blockquote{margin:.6em 0}.znote-print code{font-family:Consolas,"SF Mono",Menlo,monospace;font-size:.9em;background:#f3f4f6;padding:.15em .35em;border-radius:4px}.znote-print pre{background:#f3f4f6;padding:12px 14px;border-radius:6px;overflow-x:auto;white-space:pre-wrap;word-break:break-word;break-inside:avoid}.znote-print pre code{background:transparent;padding:0}.znote-print blockquote{border-left:3px solid #cbd5e1;padding:2px 12px;color:#4b5563}.znote-print table{width:100%;border-collapse:collapse;margin:.8em 0;break-inside:auto}.znote-print thead{display:table-header-group}.znote-print tr{break-inside:avoid}.znote-print th,.znote-print td{border:1px solid #cbd5e1;padding:6px 10px;text-align:left}.znote-print th{background:#e8edf3;font-weight:600}.znote-print hr{border:0;border-top:1px solid #d0d7de;margin:1.2em 0}.znote-print a{color:#0563c1;text-decoration:underline}.znote-print .diagram-preview svg{max-width:100%;height:auto;break-inside:avoid}`;

export async function buildPrintableHtml(title: string, text: string): Promise<string> {
  let body = renderMarkdown(text);
  if (typeof document !== 'undefined') {
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:-99999px;top:-99999px;visibility:hidden;pointer-events:none';
    host.innerHTML = body;
    document.body.append(host);
    try { await hydrateDiagrams(host, false); body = host.innerHTML; } finally { host.remove(); }
  }
  const extraCss = typeof document !== 'undefined'
    ? Array.from(document.querySelectorAll<HTMLStyleElement>('style')).filter((el) => /katex|hljs/.test(el.textContent ?? '')).map((el) => `<style>${el.textContent ?? ''}</style>`).join('\n')
    : '';
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>${PRINT_CSS}</style>${extraCss}</head><body><article class="znote-print">${body}</article></body></html>`;
}

export async function printMarkdownAsPdf(title: string, text: string): Promise<void> {
  const html = await buildPrintableHtml(title, text), iframe = document.createElement('iframe');
  iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
  iframe.setAttribute('aria-hidden', 'true');
  document.body.append(iframe);
  const cleanup = () => iframe.remove();
  try {
    const win = iframe.contentWindow, doc = iframe.contentDocument;
    if (!win || !doc) throw new Error('无法创建打印视图');
    doc.open(); doc.write(html); doc.close();
    await new Promise((r) => setTimeout(r, 30));
    win.addEventListener('afterprint', cleanup, { once: true });
    win.focus(); win.print();
    setTimeout(cleanup, 60_000);
  } catch (err) { cleanup(); throw err; }
}

export async function exportMarkdown(text: string, format: 'docx' = 'docx'): Promise<Uint8Array> {
  if (format !== 'docx') throw new Error('PDF 导出请使用 WebView 原生打印通道');
  return makeDocx(parseExport(text));
}
