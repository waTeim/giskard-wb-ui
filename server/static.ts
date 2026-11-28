import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.map': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.map', '.svg', '.txt']);

/**
 * The built SPA. /assets/* is fingerprinted and cached forever; any other path that is not a
 * file gets index.html (client-side routes), never cached.
 */
export function createStatic(dir: string) {
  const root = resolve(dir);
  const gzCache = new Map<string, { mtime: number; body: Buffer }>();

  async function file(path: string): Promise<{ path: string; size: number; mtime: number } | null> {
    try {
      const s = await stat(path);
      return s.isFile() ? { path, size: s.size, mtime: s.mtimeMs } : null;
    } catch {
      return null;
    }
  }

  return async function serve(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain' }).end('Method not allowed\n');
      return;
    }
    let decoded: string;
    try { decoded = decodeURIComponent(pathname); } catch { res.writeHead(400).end(); return; }
    const candidate = resolve(join(root, decoded));
    const inside = candidate === root || candidate.startsWith(root + sep);
    let f = inside ? await file(candidate) : null;
    const isAsset = pathname.startsWith('/assets/');
    if (!f && isAsset) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found\n'); return; }
    f ??= await file(join(root, 'index.html'));
    if (!f) { res.writeHead(500, { 'Content-Type': 'text/plain' }).end('index.html is missing\n'); return; }

    const ext = extname(f.path);
    res.setHeader('Content-Type', TYPES[ext] ?? 'application/octet-stream');
    res.setHeader('Cache-Control', isAsset ? 'public, max-age=31536000, immutable' : 'no-cache');
    res.setHeader('Last-Modified', new Date(f.mtime).toUTCString());
    res.setHeader('Vary', 'Accept-Encoding');

    if (COMPRESSIBLE.has(ext) && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? '')) && f.size > 1024) {
      let c = gzCache.get(f.path);
      if (!c || c.mtime !== f.mtime) {
        c = { mtime: f.mtime, body: gzipSync(await readFile(f.path)) };
        gzCache.set(f.path, c);
      }
      res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Length': c.body.length });
      res.end(req.method === 'HEAD' ? undefined : c.body);
      return;
    }
    res.writeHead(200, { 'Content-Length': f.size });
    if (req.method === 'HEAD') { res.end(); return; }
    createReadStream(f.path).on('error', () => res.destroy()).pipe(res);
  };
}
