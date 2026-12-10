import DOMPurify from 'dompurify';
import { LruCache } from './lru';
import { diagramDefinition, type DiagramKind } from './preview';

let sequence = 0, renderQueue: Promise<void> = Promise.resolve(), lastPalette = '';
const svgCache = new LruCache<string>(200);
const requests = new WeakMap<HTMLElement, { kind: DiagramKind; code: string; dark: boolean; task: Promise<void> }>();
const EXTERNAL_URL_RE = /url\(\s*(?:"(?!#)|'(?!#)|(?!["']?#))/i;
const DANGEROUS_CSS_RE = /@(?:import|font-face|charset|namespace)|expression\s*\(|javascript:/i;

function diagramColors(host: HTMLElement, dark: boolean) {
  const app = host.closest('.app'), styles = app && typeof getComputedStyle === 'function' ? getComputedStyle(app) : undefined;
  const fg = dark ? '#ffffff' : '#000000', bg = dark ? '#000000' : '#ffffff';
  const tok = (k: string, fb: string) => styles?.getPropertyValue(k).trim() || fb;
  return { text: tok('--text', fg), fill: tok('--code-bg', bg), accent: tok('--accent', fg), background: tok('--bg', bg) };
}
const remapUrls = (value: string, idMap: Map<string, string>) =>
  value.replace(/url\(\s*(['"]?)#([^)'"\s]+)\1\s*\)/gi, (_, q: string, id: string) => (idMap.has(id) ? `url(${q}#${idMap.get(id)}${q})` : 'none'));
const sanitizeStyle = (style: string, idMap: Map<string, string>) =>
  remapUrls(style, idMap).split(';').map((d) => d.trim()).filter((d) => d && !EXTERNAL_URL_RE.test(d) && !DANGEROUS_CSS_RE.test(d)).join('; ');
const matchesScope = (sel: string, id: string) => sel === `#${id}` || (sel.startsWith(`#${id}`) && ' >:.[ '.includes(sel[id.length + 1] ?? ''));

function sanitizeScopedCss(css: string, scopeId: string, origId: string | null, idMap: Map<string, string>): string {
  const out: string[] = [];
  for (const m of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
    const rawSel = m[1].trim(), rawBody = m[2].trim();
    if (!rawSel || !rawBody || DANGEROUS_CSS_RE.test(rawBody) || EXTERNAL_URL_RE.test(rawBody)) continue;
    const safe: string[] = [];
    for (const s of rawSel.split(',').map((v) => v.trim()).filter(Boolean)) {
      if (origId && matchesScope(s, origId)) safe.push(s.replace(`#${origId}`, `#${scopeId}`));
      else if (matchesScope(s, scopeId)) safe.push(s);
      else { safe.length = 0; break; }
    }
    const body = safe.length ? sanitizeStyle(rawBody, idMap) : '';
    if (body) out.push(`${safe.join(', ')} { ${body} }`);
  }
  return out.join('\n');
}

export function sanitizeDiagramSvg(svg: string, scopeId: string): string {
  const clean = DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true }, FORBID_TAGS: ['foreignObject', 'image', 'script', 'a'], FORBID_ATTR: ['href', 'xlink:href'] });
  if (!clean.includes('<svg')) return '';
  if (typeof document === 'undefined') return clean;
  const wrap = document.createElement('div'); wrap.innerHTML = clean;
  const root = wrap.querySelector('svg'); if (!root) return '';
  const origId = root.getAttribute('id'); root.setAttribute('id', scopeId);
  const idMap = new Map<string, string>();
  for (const el of Array.from(root.querySelectorAll('[id]'))) {
    const oldId = el.getAttribute('id');
    if (oldId) { const nextId = `${scopeId}__${oldId.replace(/[^a-zA-Z0-9_-]/g, '_')}`; idMap.set(oldId, nextId); el.setAttribute('id', nextId); }
  }
  for (const el of [root, ...Array.from(root.querySelectorAll('*'))]) {
    for (const attr of Array.from(el.attributes)) {
      if (attr.name === 'style') { const next = sanitizeStyle(attr.value, idMap); if (next) el.setAttribute('style', next); else el.removeAttribute('style'); }
      else if (attr.value.includes('url(')) { if (EXTERNAL_URL_RE.test(attr.value)) el.removeAttribute(attr.name); else el.setAttribute(attr.name, remapUrls(attr.value, idMap)); }
    }
  }
  for (const s of Array.from(root.querySelectorAll('style'))) { const scoped = sanitizeScopedCss(s.textContent ?? '', scopeId, origId, idMap); if (scoped) s.textContent = scoped; else s.remove(); }
  return root.outerHTML;
}

export function renderDiagramInto(host: HTMLElement, kind: DiagramKind, code: string, dark: boolean): Promise<void> {
  const req = { kind, code, dark, task: Promise.resolve() }; requests.set(host, req);
  const current = () => host.isConnected && requests.get(host) === req;
  host.classList.remove('diagram-error');
  if (code.length > 20_000) { host.classList.add('diagram-error'); return Promise.resolve(); }
  const c = diagramColors(host, dark), paletteKey = `${dark ? '1' : '0'}:${c.text}:${c.fill}:${c.accent}:${c.background}`, cacheKey = `${kind}:${paletteKey}:${code}`;
  const apply = (html: string) => { host.innerHTML = html; host.classList.add('diagram-ready'); };
  const hit = svgCache.get(cacheKey); if (hit !== undefined) { apply(hit); return Promise.resolve(); }

  const task = renderQueue.catch(() => {}).then(async () => {
    if (!current()) return;
    const hit2 = svgCache.get(cacheKey); if (hit2 !== undefined) { apply(hit2); return; }
    const scopeId = `znote-diagram-${++sequence}`; let svg: string;
    if (kind === 'flow') {
      const flowchart = (await import('flowchart.js')).default; if (!current()) return;
      const box = document.createElement('div'); box.setAttribute('inert', '');
      box.style.cssText = 'position:fixed;left:-99999px;top:-99999px;visibility:hidden;pointer-events:none';
      host.append(box);
      try { flowchart.parse(code).drawSVG(box, { 'line-color': c.accent, 'element-color': c.accent, 'font-color': c.text, fill: c.fill }); svg = box.querySelector('svg')?.outerHTML ?? ''; }
      finally { box.remove(); }
    } else {
      const mermaid = (await import('mermaid')).default; if (!current()) return;
      if (lastPalette !== paletteKey) {
        mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true, htmlLabels: false, theme: 'base', themeVariables: { primaryColor: c.fill, primaryTextColor: c.text, primaryBorderColor: c.accent, lineColor: c.accent, background: c.background }, layout: 'dagre', maxTextSize: 20_000, flowchart: { htmlLabels: false, useMaxWidth: true } });
        lastPalette = paletteKey;
      }
      svg = (await mermaid.render(scopeId, diagramDefinition(kind, code))).svg;
    }
    if (!current()) return;
    const clean = sanitizeDiagramSvg(svg, scopeId);
    if (!clean.includes('<svg')) throw new Error('Diagram SVG was rejected');
    svgCache.set(cacheKey, clean); apply(clean);
  }).catch(() => { if (current()) host.classList.add('diagram-error'); });
  renderQueue = req.task = task; return task;
}

export function hydrateDiagrams(root: HTMLElement, dark: boolean) {
  const tasks: Promise<void>[] = [];
  for (const host of root.querySelectorAll<HTMLElement>('.diagram-preview')) {
    const kind = host.dataset.diagramKind;
    if (kind !== 'mermaid' && kind !== 'flowchart' && kind !== 'flow') continue;
    const prev = requests.get(host), code = host.querySelector('.diagram-source')?.textContent ?? prev?.code ?? '';
    tasks.push(prev?.kind === kind && prev.code === code && prev.dark === dark ? prev.task : renderDiagramInto(host, kind, code, dark));
  }
  return Promise.all(tasks);
}
