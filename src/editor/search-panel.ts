import type { EditorView } from '@codemirror/view';

const svg = (paths: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const ICONS = {
  close: svg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'),
  prev: svg('<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>'),
  next: svg('<path d="M12 5v14"/><path d="m19 12-7 7-7-7"/>'),
};

export function resetSearchPanelPosition(editor: EditorView) {
  const panels = editor.dom.querySelector<HTMLElement>('.cm-panels-top');
  if (!panels) return;
  panels.classList.remove('znote-search-floating');
  panels.style.left = panels.style.top = panels.style.right = '';
}

export function decorateSearchPanel(editor: EditorView) {
  const panel = editor.dom.querySelector<HTMLElement>('.cm-search');
  const panels = panel?.parentElement;
  if (!panel || !panels || panel.querySelector('.search-panel-header')) return;
  const q = <T extends HTMLElement = HTMLElement>(sel: string) => panel.querySelector<T>(sel);
  const close = q('[name="close"]'), searchField = q('[name="search"]'), prev = q('[name="prev"]'), next = q('[name="next"]');
  const replaceField = q<HTMLInputElement>('input[name="replace"]'), replaceBtn = q<HTMLButtonElement>('button[name="replace"]');
  const replaceAllBtn = q<HTMLButtonElement>('button[name="replaceAll"]'), selectAllBtn = q('[name="select"]');
  if (!close || !searchField || !prev || !next || !replaceField || !replaceBtn || !replaceAllBtn || !selectAllBtn) return;

  panels.classList.add('znote-search-floating');
  const setIcon = (el: HTMLElement, icon: string, label: string) => { el.innerHTML = icon; el.setAttribute('aria-label', label); el.title = label; };
  const div = (cls: string, ...children: Node[]) => { const el = document.createElement('div'); el.className = cls; el.append(...children); return el; };

  const title = document.createElement('strong');
  title.textContent = '查找与替换';
  setIcon(close, ICONS.close, '关闭查找与替换');
  setIcon(prev, ICONS.prev, '上一个');
  setIcon(next, ICONS.next, '下一个');
  const header = div('search-panel-header', title, close);
  header.title = '拖动查找与替换';
  panel.replaceChildren(
    header,
    div('search-panel-row', searchField, prev, next),
    div('search-panel-row', replaceField, replaceBtn, replaceAllBtn),
    div('search-panel-options', ...panel.querySelectorAll('label'), selectAllBtn),
  );

  header.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || (e.target instanceof Element && e.target.closest('button'))) return;
    e.preventDefault();
    const box = editor.dom.getBoundingClientRect(), b = panels.getBoundingClientRect();
    const ox = e.clientX - b.left, oy = e.clientY - b.top;
    header.setPointerCapture(e.pointerId);
    const ac = new AbortController();
    header.addEventListener('pointermove', (ev) => {
      panels.style.right = 'auto';
      panels.style.left = `${Math.max(0, Math.min(box.width - b.width, ev.clientX - box.left - ox))}px`;
      panels.style.top = `${Math.max(0, Math.min(box.height - b.height, ev.clientY - box.top - oy))}px`;
    }, { signal: ac.signal });
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) header.addEventListener(ev, () => ac.abort(), { signal: ac.signal });
  });
}
