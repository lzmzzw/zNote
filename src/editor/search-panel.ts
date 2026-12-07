import type { EditorView } from '@codemirror/view';

const ICONS = {
  close:
    '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>',
  prev:
    '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 7-7 7 7"/><path d="M12 19V5"/></svg>',
  next:
    '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14"/><path d="m19 12-7 7-7-7"/></svg>',
  check:
    '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
};

export function resetSearchPanelPosition(editor: EditorView) {
  const panels = editor.dom.querySelector<HTMLElement>('.cm-panels-top');
  if (panels) {
    panels.classList.remove('znote-search-floating');
    panels.style.left = '';
    panels.style.top = '';
    panels.style.right = '';
  }
}

export function decorateSearchPanel(editor: EditorView) {
  const panel = editor.dom.querySelector<HTMLElement>('.cm-search');
  const panels = panel?.parentElement;
  if (!panel || !panels || panel.querySelector('.search-panel-header')) return;
  const item = (name: string) => panel.querySelector<HTMLElement>(`[name="${name}"]`);
  const button = (name: string) => panel.querySelector<HTMLButtonElement>(`button[name="${name}"]`);
  const close = item('close');
  const searchField = item('search');
  const previous = item('prev');
  const next = item('next');
  const replaceField = panel.querySelector<HTMLInputElement>('input[name="replace"]');
  const replaceBtn = button('replace');
  const replaceAllBtn = button('replaceAll');
  const selectAllBtn = item('select');
  if (!close || !searchField || !previous || !next || !replaceField || !replaceBtn || !replaceAllBtn || !selectAllBtn)
    return;

  panels.classList.add('znote-search-floating');
  const setIcon = (target: HTMLElement, svg: string, label: string) => {
    target.innerHTML = svg;
    target.setAttribute('aria-label', label);
    target.title = label;
  };
  const header = document.createElement('div');
  header.className = 'search-panel-header';
  header.title = '拖动查找与替换';
  const title = document.createElement('strong');
  title.textContent = '查找与替换';
  header.append(title);
  setIcon(close, ICONS.close, '关闭查找与替换');
  header.append(close);

  const findRow = document.createElement('div');
  findRow.className = 'search-panel-row';
  setIcon(previous, ICONS.prev, '上一个');
  setIcon(next, ICONS.next, '下一个');
  findRow.append(searchField, previous, next);

  const replaceRow = document.createElement('div');
  replaceRow.className = 'search-panel-row';
  replaceRow.append(replaceField, replaceBtn, replaceAllBtn);

  const options = document.createElement('div');
  options.className = 'search-panel-options';
  for (const checkbox of panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
    const control = document.createElement('span');
    control.className = 'theme-checkbox';
    checkbox.replaceWith(control);
    control.append(checkbox);
    const mark = document.createElement('span');
    mark.className = 'checkbox-mark';
    mark.innerHTML = ICONS.check;
    control.append(mark);
  }
  options.append(...panel.querySelectorAll('label'), selectAllBtn);
  panel.replaceChildren(header, findRow, replaceRow, options);

  header.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || (event.target instanceof Element && event.target.closest('button'))) return;
    event.preventDefault();
    const container = editor.dom.getBoundingClientRect();
    const bounds = panels.getBoundingClientRect();
    const offsetX = event.clientX - bounds.left;
    const offsetY = event.clientY - bounds.top;
    header.setPointerCapture(event.pointerId);
    const move = (moveEvent: PointerEvent) => {
      panels.style.right = 'auto';
      panels.style.left = `${Math.max(0, Math.min(container.width - bounds.width, moveEvent.clientX - container.left - offsetX))}px`;
      panels.style.top = `${Math.max(0, Math.min(container.height - bounds.height, moveEvent.clientY - container.top - offsetY))}px`;
    };
    const stop = () => {
      header.removeEventListener('pointermove', move);
      header.removeEventListener('pointerup', stop);
      header.removeEventListener('pointercancel', stop);
      header.removeEventListener('lostpointercapture', stop);
    };
    header.addEventListener('pointermove', move);
    header.addEventListener('pointerup', stop);
    header.addEventListener('pointercancel', stop);
    header.addEventListener('lostpointercapture', stop);
  });
}
