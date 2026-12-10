import { invoke } from '@tauri-apps/api/core';
import type { NativeDocument, SavedNativeDocument } from './document';

const dec = new TextDecoder('utf-8');
const enc = new TextEncoder();

export interface NativeSaveArgs {
  path: string | null; name: string; text: string; encoding: string;
  bom: boolean; lineEnding: string; revision: string | null; saveAs: boolean;
}

function toBytes(raw: unknown): Uint8Array | null {
  if (raw == null) return null;
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw instanceof ArrayBuffer || Object.prototype.toString.call(raw) === '[object ArrayBuffer]') return new Uint8Array(raw as ArrayBuffer);
  return null;
}

export function decodeBinaryDocument(raw: ArrayBufferLike | Uint8Array | NativeDocument | null | undefined): NativeDocument | null {
  if (raw == null) return null;
  const bytes = toBytes(raw);
  if (!bytes) return raw as NativeDocument;
  if (!bytes.byteLength) return null;
  if (bytes.byteLength < 4) throw new Error('无效二进制文档帧');
  const metaLen = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(bytes.byteLength - 4, true);
  const textLen = bytes.byteLength - 4 - metaLen;
  if (textLen < 0) throw new Error('二进制文档帧元数据长度越界');
  return { ...(JSON.parse(dec.decode(bytes.subarray(textLen, textLen + metaLen))) as SavedNativeDocument), text: dec.decode(bytes.subarray(0, textLen)) };
}

export function encodeBinaryDocument(doc: NativeDocument): Uint8Array {
  const { text, ...meta } = doc;
  const tb = enc.encode(text), mb = enc.encode(JSON.stringify(meta));
  const frame = new Uint8Array(tb.byteLength + mb.byteLength + 4);
  frame.set(tb, 0); frame.set(mb, tb.byteLength);
  new DataView(frame.buffer).setUint32(tb.byteLength + mb.byteLength, mb.byteLength, true);
  return frame;
}

export const invokeNativeOpen = async () => decodeBinaryDocument(await invoke<ArrayBuffer | NativeDocument | null>('native_open'));
export const invokeNativeSave = ({ text, ...meta }: NativeSaveArgs) =>
  invoke<SavedNativeDocument | null>('native_save', enc.encode(text), { headers: { 'x-znote-meta': encodeURIComponent(JSON.stringify(meta)) } });
export const writeRecoveryBlob = async (blobId: string, payload: string, sync: boolean) => {
  await invoke('recovery_write_blob', enc.encode(payload), { headers: { 'x-znote-blob-id': blobId, 'x-znote-sync': sync ? '1' : '0' } });
};
export async function readRecoveryBlob(blobId: string): Promise<string | null> {
  const raw = await invoke<ArrayBuffer | Uint8Array | string | null>('recovery_read_blob', { id: blobId });
  if (raw == null) return null;
  if (typeof raw === 'string') return raw.length ? raw : null;
  const bytes = toBytes(raw);
  return bytes && bytes.byteLength ? dec.decode(bytes) : null;
}
