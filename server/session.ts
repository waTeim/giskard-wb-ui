import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

/** 32-byte AES key for one cookie purpose. */
export const deriveKey = (secret: string, purpose: string): Buffer =>
  Buffer.from(hkdfSync('sha256', secret, 'giskard-wb-ui', purpose, 32));

/** Compress, then encrypt with AES-256-GCM. The cookie name is bound in as associated data. */
export function seal(key: Buffer, name: string, value: unknown): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(name));
  const body = Buffer.concat([c.update(deflateRawSync(Buffer.from(JSON.stringify(value)))), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url');
}

/** null when the value was tampered with, sealed with another key, or for another cookie. */
export function unseal<T>(key: Buffer, name: string, token: string | undefined): T | null {
  if (!token) return null;
  try {
    const b = Buffer.from(token, 'base64url');
    if (b.length < 29) return null;
    const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
    d.setAAD(Buffer.from(name));
    d.setAuthTag(b.subarray(12, 28));
    return JSON.parse(inflateRawSync(Buffer.concat([d.update(b.subarray(28)), d.final()])).toString('utf8')) as T;
  } catch {
    return null;
  }
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const m = new Map<string, string>();
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) m.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return m;
}

export interface CookieOptions { secure: boolean; maxAge?: number }

export const serializeCookie = (name: string, value: string, o: CookieOptions): string =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Lax${o.secure ? '; Secure' : ''}${o.maxAge !== undefined ? `; Max-Age=${Math.max(0, Math.floor(o.maxAge))}` : ''}`;

/** Browsers cap one cookie at about 4 KB, so large values are split over name.0, name.1, ... */
export const CHUNK_SIZE = 3800;
export const MAX_CHUNKS = 6;

const chunkNames = (name: string, cookies: Map<string, string>): string[] =>
  [...cookies.keys()].filter(k => k.startsWith(`${name}.`) && /^\d+$/.test(k.slice(name.length + 1)));

export function readChunked(name: string, cookies: Map<string, string>): string | undefined {
  if (!cookies.has(`${name}.0`)) return undefined;
  let out = '';
  for (let i = 0; i < MAX_CHUNKS && cookies.has(`${name}.${i}`); i++) out += cookies.get(`${name}.${i}`);
  return out;
}

/** Set-Cookie headers writing `value` in chunks and clearing chunks left over from a longer value. */
export function writeChunked(name: string, value: string, existing: Map<string, string>, o: CookieOptions): string[] {
  const parts: string[] = [];
  for (let i = 0; i < value.length; i += CHUNK_SIZE) parts.push(value.slice(i, i + CHUNK_SIZE));
  if (parts.length > MAX_CHUNKS) throw new Error(`session cookie too large (${value.length} bytes)`);
  const out = parts.map((p, i) => serializeCookie(`${name}.${i}`, p, o));
  for (const k of chunkNames(name, existing)) {
    if (Number(k.slice(name.length + 1)) >= parts.length) out.push(serializeCookie(k, '', { secure: o.secure, maxAge: 0 }));
  }
  return out;
}

export const clearChunked = (name: string, existing: Map<string, string>, secure: boolean): string[] =>
  chunkNames(name, existing).map(k => serializeCookie(k, '', { secure, maxAge: 0 }));
