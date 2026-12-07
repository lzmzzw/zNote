import { escapeJsonText, formatJsonc, unescapeJsonText } from './format';

self.onmessage = ({ data }: MessageEvent<{ id: number; kind: 'json' | 'escape' | 'unescape'; text: string; strict?: boolean }>) => {
  try {
    const text =
      data.kind === 'escape'
        ? escapeJsonText(data.text)
        : data.kind === 'unescape'
          ? unescapeJsonText(data.text, data.strict)
          : formatJsonc(data.text, data.strict);
    self.postMessage({ id: data.id, text });
  } catch (error) {
    self.postMessage({ id: data.id, error: String(error) });
  }
};
