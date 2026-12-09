// 试玩网络加固：限流/并发环境变量配置，静态首页预压缩（br / gzip / identity、HEAD、304）。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, gzipSync, gunzipSync } from 'node:zlib';
import { loadConfig, RATE_LIMIT_DEFAULTS } from '../src/config.mjs';
import { parseAcceptEncoding } from '../src/static.mjs';
import { startServer } from './support/harness.mjs';

test('限流与并发：试玩期默认值', () => {
  const c = loadConfig({});
  assert.equal(c.maxWsPerIp, 40);
  assert.equal(c.maxWsConnections, 300);
  assert.equal(c.maxRooms, 200);
  assert.deepEqual(c.rateLimits.ipPlayers, { capacity: 40, refillPerSec: 1 / 6 });
  assert.deepEqual(c.rateLimits.ipRuns, { capacity: 60, refillPerSec: 1 });
  assert.deepEqual(c.rateLimits.ipWs, { capacity: 60, refillPerSec: 2 });
  assert.deepEqual(c.rateLimits.ipGeneral, { capacity: 600, refillPerSec: 100 });
  // 按令牌的限流与管理失败限流保持不变
  assert.deepEqual(c.rateLimits.tokenRuns, { capacity: 8, refillPerSec: 0.1 });
  assert.deepEqual(c.rateLimits.tokenGeneral, { capacity: 120, refillPerSec: 10 });
  assert.deepEqual(c.rateLimits.ipAdminFail, { capacity: 8, refillPerSec: 1 / 30 });
  assert.deepEqual(c.rateLimits, RATE_LIMIT_DEFAULTS);
});

test('限流与并发：环境变量覆盖', () => {
  const c = loadConfig({
    MAX_WS_PER_IP: '6', RL_IP_PLAYERS_BURST: '5', RL_IP_PLAYERS_PER_SEC: '0.0166', RL_IP_RUNS_BURST: '8', RL_IP_RUNS_PER_SEC: '0.2',
    RL_IP_WS_BURST: '12', RL_IP_WS_PER_SEC: '0.5', RL_IP_GENERAL_BURST: '120', RL_IP_GENERAL_PER_SEC: '20',
    RL_TOKEN_RUNS_BURST: '3', RL_TOKEN_GENERAL_PER_SEC: '5',
  });
  assert.equal(c.maxWsPerIp, 6);
  assert.deepEqual(c.rateLimits.ipPlayers, { capacity: 5, refillPerSec: 0.0166 });
  assert.deepEqual(c.rateLimits.ipRuns, { capacity: 8, refillPerSec: 0.2 });
  assert.deepEqual(c.rateLimits.ipWs, { capacity: 12, refillPerSec: 0.5 });
  assert.deepEqual(c.rateLimits.ipGeneral, { capacity: 120, refillPerSec: 20 });
  assert.deepEqual(c.rateLimits.tokenRuns, { capacity: 3, refillPerSec: 0.1 });
  assert.deepEqual(c.rateLimits.tokenGeneral, { capacity: 120, refillPerSec: 5 });
  // 空串视为未设置；overrides 仍高于环境变量
  assert.equal(loadConfig({ MAX_WS_PER_IP: '' }).maxWsPerIp, 40);
  assert.equal(loadConfig({ MAX_WS_PER_IP: '9' }, { maxWsPerIp: 2 }).maxWsPerIp, 2);
});

test('限流与并发：上下界与非法值', () => {
  for (const [k, v] of [
    ['MAX_WS_PER_IP', '0'], ['MAX_WS_PER_IP', '1001'], ['MAX_WS_PER_IP', '1.5'], ['MAX_WS_PER_IP', 'abc'],
    ['RL_IP_RUNS_BURST', '0'], ['RL_IP_RUNS_BURST', '100001'], ['RL_IP_RUNS_BURST', '2.5'],
    ['RL_IP_RUNS_PER_SEC', '0'], ['RL_IP_RUNS_PER_SEC', '0.0005'], ['RL_IP_RUNS_PER_SEC', '100001'], ['RL_IP_RUNS_PER_SEC', 'x'],
    ['RL_IP_PLAYERS_PER_SEC', '-1'], ['RL_TOKEN_RUNS_BURST', '-3'], ['RL_IP_WS_PER_SEC', 'NaN'],
  ]) {
    assert.throws(() => loadConfig({ [k]: v }), new RegExp(k), `${k}=${v} 应被拒绝`);
  }
  // 边界值可接受
  const c = loadConfig({ MAX_WS_PER_IP: '1', RL_IP_RUNS_BURST: '100000', RL_IP_RUNS_PER_SEC: '0.001' });
  assert.equal(c.maxWsPerIp, 1);
  assert.deepEqual(c.rateLimits.ipRuns, { capacity: 100000, refillPerSec: 0.001 });
});

test('限流默认值：同一 IP 连续注册 30 个玩家不触发 429', async (t) => {
  // 不用夹具里放宽的限流：显式还原为生产默认值
  const s = await startServer({ overrides: { rateLimits: RATE_LIMIT_DEFAULTS } });
  t.after(() => s.close());
  for (let i = 0; i < 30; i++) {
    const r = await s.req('POST', '/api/players', { body: { nickname: `同学${i}` } });
    assert.equal(r.status, 201, `第 ${i} 个注册应成功`);
  }
});

test('Accept-Encoding 解析', () => {
  assert.deepEqual([...parseAcceptEncoding('gzip, deflate, br')].sort(), ['br', 'deflate', 'gzip']);
  assert.deepEqual([...parseAcceptEncoding('br;q=0, gzip;q=0.5')], ['gzip']);
  assert.deepEqual([...parseAcceptEncoding('GZIP')], ['gzip']);
  assert.equal(parseAcceptEncoding(undefined).size, 0);
});

function raw(base, method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(base + path);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('静态首页预压缩：br / gzip / identity / HEAD / 304', async (t) => {
  const s = await startServer({ env: { STATIC_INDEX: 'index.html' } });
  t.after(() => s.close());
  mkdirSync(s.staticDir, { recursive: true });
  const html = Buffer.from(`<!doctype html><title>t</title>${'科大弹幕录 '.repeat(2000)}`);
  const brFile = brotliCompressSync(html);
  writeFileSync(join(s.staticDir, 'index.html'), html);
  writeFileSync(join(s.staticDir, 'index.html.br'), brFile);
  writeFileSync(join(s.staticDir, 'index.html.gz'), gzipSync(html, { level: 9 }));

  // br 优先
  const br = await raw(s.base, 'GET', '/', { 'accept-encoding': 'gzip, deflate, br' });
  assert.equal(br.status, 200);
  assert.equal(br.headers['content-encoding'], 'br');
  assert.equal(br.headers.vary, 'Accept-Encoding');
  assert.equal(Number(br.headers['content-length']), br.body.length);
  assert.equal(br.body.length, brFile.length);
  assert.deepEqual(brotliDecompressSync(br.body), html);
  assert.match(br.headers['content-type'], /text\/html/);
  assert.equal(br.headers['cache-control'], 'no-cache');

  // 只支持 gzip（预压缩文件）
  const gz = await raw(s.base, 'GET', '/', { 'accept-encoding': 'gzip' });
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.equal(gz.headers.vary, 'Accept-Encoding');
  assert.equal(Number(gz.headers['content-length']), gz.body.length);
  assert.deepEqual(gunzipSync(gz.body), html);

  // identity：无头、identity、br;q=0 都拿原文件
  for (const h of [{}, { 'accept-encoding': 'identity' }, { 'accept-encoding': 'br;q=0, gzip;q=0' }]) {
    const id = await raw(s.base, 'GET', '/', h);
    assert.equal(id.status, 200);
    assert.equal(id.headers['content-encoding'], undefined);
    assert.equal(id.headers.vary, 'Accept-Encoding');
    assert.equal(Number(id.headers['content-length']), html.length);
    assert.deepEqual(id.body, html);
  }

  // 三种编码的 ETag 互不相同
  const idr = await raw(s.base, 'GET', '/');
  assert.equal(new Set([br.headers.etag, gz.headers.etag, idr.headers.etag]).size, 3);

  // HEAD：头与 GET 一致、无 body
  for (const [ae, enc, len] of [['br', 'br', brFile.length], ['gzip', 'gzip', gz.body.length], [undefined, undefined, html.length]]) {
    const h = await raw(s.base, 'HEAD', '/', ae ? { 'accept-encoding': ae } : {});
    assert.equal(h.status, 200);
    assert.equal(h.headers['content-encoding'], enc);
    assert.equal(Number(h.headers['content-length']), len);
    assert.equal(h.headers.vary, 'Accept-Encoding');
    assert.equal(h.body.length, 0);
  }

  // 304：同编码的 ETag 命中；别的编码的 ETag 不命中
  const r304 = await raw(s.base, 'GET', '/', { 'accept-encoding': 'br', 'if-none-match': br.headers.etag });
  assert.equal(r304.status, 304);
  assert.equal(r304.body.length, 0);
  assert.equal(r304.headers.etag, br.headers.etag);
  assert.equal(r304.headers.vary, 'Accept-Encoding');
  assert.equal((await raw(s.base, 'GET', '/', { 'accept-encoding': 'gzip', 'if-none-match': br.headers.etag })).status, 200);
  assert.equal((await raw(s.base, 'GET', '/', { 'if-none-match': gz.headers.etag })).status, 200);
  assert.equal((await raw(s.base, 'GET', '/', { 'if-none-match': idr.headers.etag })).status, 304);
  assert.equal((await raw(s.base, 'GET', '/', { 'accept-encoding': 'gzip', 'if-none-match': `W/"zzz", ${gz.headers.etag}` })).status, 304);
});

test('静态首页：无预压缩文件时 gzip 按需压缩，br 请求退回 gzip，其余类型不压缩', async (t) => {
  const s = await startServer({ env: { STATIC_INDEX: 'index.html' } });
  t.after(() => s.close());
  mkdirSync(s.staticDir, { recursive: true });
  const html = Buffer.from(`<!doctype html>${'x'.repeat(6000)}`);
  writeFileSync(join(s.staticDir, 'index.html'), html);
  writeFileSync(join(s.staticDir, 'a.wasm'), Buffer.alloc(3000, 1));
  const r = await raw(s.base, 'GET', '/', { 'accept-encoding': 'br, gzip' });
  assert.equal(r.headers['content-encoding'], 'gzip');
  assert.deepEqual(gunzipSync(r.body), html);
  assert.equal(Number(r.headers['content-length']), r.body.length);
  const h = await raw(s.base, 'HEAD', '/', { 'accept-encoding': 'gzip' });
  assert.equal(Number(h.headers['content-length']), r.body.length);
  const w = await raw(s.base, 'GET', '/a.wasm', { 'accept-encoding': 'br, gzip' });
  assert.equal(w.headers['content-encoding'], undefined);
  assert.equal(w.headers.vary, undefined);
  assert.equal(w.body.length, 3000);
});
