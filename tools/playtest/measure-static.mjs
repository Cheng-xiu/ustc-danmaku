// 首页下载测量：分别以 br / gzip / identity 下载首页，记录线上字节数（Content-Encoding 之后的传输字节）、解压后字节数与耗时，
// 再带 If-None-Match 重新验证（期望 304）。部署前后各跑一次，输出 JSON 到 tools/playtest/runs/static-<label>-<时间>.json。
// 用法：node tools/playtest/measure-static.mjs [--server http://82.47.146.198] [--label before|after|local] [--repeat 1] [--timeout 180]
// 只发 GET，不带令牌，不写服务器数据。用 node:http 原始接收，避免 fetch 自动解压/改写 Accept-Encoding 而测不到真实传输量。
import http from 'node:http';
import https from 'node:https';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { DEFAULT_SERVER, sha256 } from './lib.mjs';

const { values: o } = parseArgs({ options: {
  server: { type: 'string', default: DEFAULT_SERVER }, label: { type: 'string', default: 'run' },
  repeat: { type: 'string', default: '1' }, timeout: { type: 'string', default: '180' },
} });
const base = new URL(o.server);
const lib = base.protocol === 'https:' ? https : http;

function get(method, headers) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const req = lib.request({
      protocol: base.protocol, hostname: base.hostname, port: base.port || undefined, path: '/', method, headers, agent: false,
      timeout: Number(o.timeout) * 1000,
    }, (res) => {
      const ttfbMs = performance.now() - t0;
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ res, body: Buffer.concat(chunks), ttfbMs, totalMs: performance.now() - t0 }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('超时')));
    req.on('error', reject);
    req.end();
  });
}

function decode(enc, body) {
  if (enc === 'br') return brotliDecompressSync(body);
  if (enc === 'gzip') return gunzipSync(body);
  return body;
}

const round1 = (x) => Math.round(x * 10) / 10;
const results = [];
for (let i = 0; i < Number(o.repeat); i++) {
  const row = { round: i + 1, encodings: {}, revalidate: {} };
  let refHash = null;
  for (const ae of ['br', 'gzip', 'identity']) {
    try {
      const { res, body, ttfbMs, totalMs } = await get('GET', { 'accept-encoding': ae });
      const enc = res.headers['content-encoding'] ?? 'identity';
      const plain = decode(enc, body);
      const hash = sha256(plain);
      refHash ??= hash;
      row.encodings[ae] = {
        status: res.statusCode, contentEncoding: enc, wireBytes: body.length, contentLength: Number(res.headers['content-length'] ?? NaN),
        decodedBytes: plain.length, sha256: hash, sameContent: hash === refHash, etag: res.headers.etag, vary: res.headers.vary ?? null,
        ttfbMs: round1(ttfbMs), totalMs: round1(totalMs), kbPerSec: round1(body.length / 1024 / (totalMs / 1000)),
      };
      // 带 If-None-Match 重新验证（同一编码）
      const r = await get('GET', { 'accept-encoding': ae, 'if-none-match': res.headers.etag });
      row.revalidate[ae] = { status: r.res.statusCode, bytes: r.body.length, totalMs: round1(r.totalMs) };
    } catch (e) {
      row.encodings[ae] = { error: String(e?.message ?? e) };
    }
  }
  results.push(row);
}

const summary = { label: o.label, server: o.server, at: new Date().toISOString(), results };
const outDir = join(dirname(fileURLToPath(import.meta.url)), 'runs');
mkdirSync(outDir, { recursive: true });
const file = join(outDir, `static-${o.label}-${summary.at.replace(/[:.]/g, '-')}.json`);
writeFileSync(file, JSON.stringify(summary, null, 1));
for (const row of results) {
  for (const [ae, r] of Object.entries(row.encodings)) {
    process.stdout.write(r.error ? `${ae}: 失败 ${r.error}\n`
      : `${ae.padEnd(8)} -> ${r.contentEncoding.padEnd(8)} 传输 ${String(r.wireBytes).padStart(8)} B  解压后 ${r.decodedBytes} B  ${String(r.totalMs).padStart(8)} ms  304 重新验证 ${row.revalidate[ae]?.status} ${row.revalidate[ae]?.totalMs} ms  内容一致 ${r.sameContent}\n`);
  }
}
process.stdout.write(`结果文件：${file}\n`);
const bad = results.some((row) => Object.values(row.encodings).some((r) => r.error || r.status !== 200 || !r.sameContent)
  || Object.values(row.revalidate).some((r) => r.status !== 304));
process.exit(bad ? 1 : 0);
