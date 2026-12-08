// 静态站点：同源托管构建好的网页（根路径返回单文件 HTML）。带路径穿越防护、ETag 与 gzip 缓存。
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { HttpError } from './http.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.txt']);
const GZIP_MAX_BYTES = 8 * 1024 * 1024;
const CACHE_MAX_ENTRIES = 6;

export class StaticSite {
  constructor({ dir, index }) {
    this.root = resolve(dir);
    this.index = index;
    /** @type {Map<string,{key:string,gz:Buffer}>} */
    this.gzCache = new Map();
  }

  /** 把 URL 路径解析为根目录内的绝对路径；越界返回 null。 */
  resolvePath(pathname) {
    let rel;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      return null;
    }
    if (rel.includes('\0')) return null;
    if (rel === '/' || rel === '') rel = `/${this.index}`;
    const abs = resolve(join(this.root, rel));
    if (abs !== this.root && !abs.startsWith(this.root + sep)) return null;
    return abs;
  }

  async serve(req, res, pathname) {
    try {
      await this._serve(req, res, pathname);
    } catch (e) {
      // 浏览器会自动请求 /favicon.ico；静态目录里没有图标时回 204（无内容、可缓存），不在控制台留 404
      if (pathname === '/favicon.ico' && e instanceof HttpError && e.status === 404) {
        res.writeHead(204, { 'cache-control': 'public, max-age=86400' });
        res.end();
        return;
      }
      throw e;
    }
  }

  async _serve(req, res, pathname) {
    const abs = this.resolvePath(pathname);
    if (!abs) throw new HttpError(404, 'not_found', '资源不存在');
    let st;
    try {
      st = await stat(abs);
    } catch {
      throw new HttpError(404, 'not_found', '资源不存在');
    }
    if (!st.isFile()) throw new HttpError(404, 'not_found', '资源不存在');
    const ext = extname(abs).toLowerCase();
    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const headers = {
      'content-type': MIME[ext] ?? 'application/octet-stream',
      etag,
      'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
      'x-content-type-options': 'nosniff',
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    const wantsGzip = COMPRESSIBLE.has(ext) && st.size <= GZIP_MAX_BYTES
      && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
    if (wantsGzip) {
      let entry = this.gzCache.get(abs);
      if (!entry || entry.key !== etag) {
        entry = { key: etag, gz: gzipSync(await readFile(abs), { level: 6 }) };
        this.gzCache.delete(abs);
        this.gzCache.set(abs, entry);
        while (this.gzCache.size > CACHE_MAX_ENTRIES) this.gzCache.delete(this.gzCache.keys().next().value);
      }
      res.writeHead(200, { ...headers, 'content-encoding': 'gzip', vary: 'Accept-Encoding', 'content-length': entry.gz.length });
      res.end(req.method === 'HEAD' ? undefined : entry.gz);
      return;
    }
    res.writeHead(200, { ...headers, 'content-length': st.size });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    createReadStream(abs).on('error', () => res.destroy()).pipe(res);
  }
}
