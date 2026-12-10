import type { CsvOptions } from './csv-options';
import type { CsvCopyRequest, CsvState, CsvWindow, CsvWindowRequest } from './csv-engine';
import type { CsvWorkerRequest } from './csv.worker';

export interface CsvWorkerLike {
  onmessage: ((e: MessageEvent) => void) | null;
  onerror: ((e: ErrorEvent) => void) | null;
  postMessage(msg: CsvWorkerRequest): void;
  terminate(): void;
}

export class CsvWorkerClient {
  private worker: CsvWorkerLike | null = null;
  private id = '';
  private seq = 0;
  private pending = new Map<number, { resolve: (r: unknown) => void; reject: (e: Error) => void }>();
  constructor(private factory: () => CsvWorkerLike = () => new Worker(new URL('./csv.worker.ts', import.meta.url), { type: 'module' })) {}

  start(id: string, text: string, options: CsvOptions, onState: (s: CsvState) => void) {
    this.dispose();
    this.id = id;
    const w = (this.worker = this.factory());
    w.onmessage = ({ data: m }) => {
      if (w !== this.worker || m.id !== this.id) return;
      if (m.type === 'state') return onState(m.state);
      const p = this.pending.get(m.requestId);
      this.pending.delete(m.requestId);
      if (m.type === 'error') { p?.reject(new Error(m.error)); if (!p) onState({ status: 'error', progress: 0, rowCount: 0, columnCount: 0, error: m.error }); }
      else p?.resolve(m.result);
    };
    w.onerror = (e) => { if (w === this.worker) { onState({ status: 'error', progress: 0, rowCount: 0, columnCount: 0, error: e.message }); this.dispose(); } };
    w.postMessage({ type: 'parse', id, text, options });
  }
  private req<T>(id: string, type: 'window' | 'copy' | 'locate', request: CsvWindowRequest | CsvCopyRequest | { line: number }): Promise<T> {
    if (!this.worker || id !== this.id) return Promise.reject(new DOMException('CSV task is no longer active', 'AbortError'));
    const requestId = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(requestId, { resolve: (r) => resolve(r as T), reject });
      this.worker!.postMessage({ type, id, requestId, request } as CsvWorkerRequest);
    });
  }
  getWindow = (id: string, request: CsvWindowRequest) => this.req<CsvWindow>(id, 'window', request);
  rowAtLine = (id: string, line: number) => this.req<number>(id, 'locate', { line });
  copy = (id: string, request: CsvCopyRequest) => this.req<string>(id, 'copy', request);
  dispose() {
    this.worker?.terminate(); this.worker = null;
    for (const p of this.pending.values()) p.reject(new DOMException('CSV task cancelled', 'AbortError'));
    this.pending.clear();
  }
}
