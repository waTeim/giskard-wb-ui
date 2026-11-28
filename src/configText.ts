import { isMap, parse, parseDocument, stringify } from 'yaml';

export type TextFormat = 'json' | 'yaml';

/** The limit for all inline config layers of a run together. */
export const INLINE_LIMIT = 256 * 1024;
export const byteSize = (s: string): number => new Blob([s]).size;

/** JSON must parse to an object; YAML must parse to a mapping. */
export function textError(format: TextFormat, text: string): string | null {
  if (format === 'json') {
    try {
      const v = JSON.parse(text);
      return v && typeof v === 'object' && !Array.isArray(v) ? null : 'JSON config must be an object';
    } catch (e) { return (e as Error).message; }
  }
  const doc = parseDocument(text);
  if (doc.errors.length) return doc.errors[0].message;
  if (doc.contents == null) return 'YAML is empty: add at least one key';
  return isMap(doc.contents) ? null : 'YAML config must be a mapping';
}

export const toText = (format: TextFormat, value: object | string): string =>
  format === 'json' ? JSON.stringify(value, null, 2) : String(value);

/** The value to send: a parsed object for JSON, the text itself for YAML. Call only on valid text. */
export const fromText = (format: TextFormat, text: string): object | string =>
  format === 'json' ? (JSON.parse(text) as object) : text;

/** Convert between JSON and YAML when the text is valid; otherwise keep it as is. */
export function convertText(from: TextFormat, to: TextFormat, text: string): string {
  if (from === to || textError(from, text)) return text;
  try { return to === 'yaml' ? stringify(JSON.parse(text)) : JSON.stringify(parse(text), null, 2); } catch { return text; }
}
