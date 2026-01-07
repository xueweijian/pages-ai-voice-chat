import crypto from 'node:crypto';

export function base64UrlEscape(str: string): string {
  return str.replace(/\+/g, '*').replace(/\//g, '-').replace(/=/g, '_');
}

export function randomId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `voice_${Math.random().toString(16).slice(2, 10)}`;
}

export function toBuffer(message: unknown): Buffer {
  if (Buffer.isBuffer(message)) return message;
  if (message instanceof ArrayBuffer) return Buffer.from(message);
  if (ArrayBuffer.isView(message)) return Buffer.from(message.buffer, message.byteOffset, message.byteLength);
  return Buffer.from(message as any);
}

export function extractText(result: any): string | null {
  if (!result || typeof result !== 'object') return null;
  return result.voice_text_str || result.voice_text || result.text || null;
}
