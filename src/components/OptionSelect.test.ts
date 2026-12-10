// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp, nextTick, type App } from 'vue';
import OptionSelect from './OptionSelect.vue';

let app: App;
let root: HTMLDivElement;
const changed = vi.fn();
const options = [
  { value: 'mixed', label: 'Mixed', disabled: true },
  { value: 'lf', label: 'LF' },
  { value: 'crlf', label: 'CRLF' },
];

beforeEach(() => {
  changed.mockClear();
  root = document.createElement('div');
  document.body.append(root);
  app = createApp(OptionSelect, { modelValue: 'mixed', options, label: '换行格式', 'onUpdate:modelValue': changed });
  app.mount(root);
});
afterEach(() => {
  app.unmount();
  root.remove();
});

it('renders a native select with accessible label, disabled options, and emits updates on change', async () => {
  const select = root.querySelector<HTMLSelectElement>('select')!;
  expect(select).not.toBeNull();
  expect(select.getAttribute('aria-label')).toBe('换行格式');
  expect(select.value).toBe('mixed');
  expect(select.options[0].disabled).toBe(true);
  expect(select.options[1].disabled).toBe(false);

  select.value = 'lf';
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await nextTick();
  expect(changed).toHaveBeenCalledWith('lf');
});
