// 复算性能与内存实测：服务器空载 RSS、连续复算 N 局时的 RSS 与单局耗时。
//
//   node scripts/bench-verify.mjs [局数=20]
//
// 父进程：复制 demo-core.wasm 到临时目录，用同一份 Wasm 真实打 N 局（脚本 Boss，AI 虚拟玩家数据）并录回放；
// 子进程：只跑服务器（createApp + 真实复算器，放宽限流），父进程经 HTTP 上传并轮询 /api/health 的 rssBytes。
// 这样测到的 RSS 只含服务器与复算 worker，不含造回放用的核心。
import { fork } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ADMIN = 'bench-admin-token';

if (process.argv[2] === '--server') {
  const { loadConfig } = await import('../src/config.mjs');
  const { createApp } = await import('../src/app.mjs');
  const relaxed = { capacity: 1e6, refillPerSec: 1e6 };
  const config = loadConfig({ ...process.env, ADMIN_TOKEN: ADMIN }, {
    port: 0, host: '127.0.0.1',
    rateLimits: { ipGeneral: relaxed, tokenGeneral: relaxed, ipRuns: relaxed, tokenRuns: relaxed, ipPlayers: relaxed },
  });
  const app = createApp(config, { log: () => {} });
  const addr = await app.listen();
  process.send({ port: addr.port });
  process.on('message', async (m) => { if (m === 'stop') { await app.close(); process.exit(0); } });
} else {
  const n = Number(process.argv[2] ?? 20);
  const { copyWasm, loadCore, playRun } = await import('../test/support/wasm-core.mjs');
  const { MIX_KEY } = await import('../src/rules.mjs');
  const { Buffer } = await import('node:buffer');
  const copy = copyWasm();
  if (!copy) { console.error('没有 apps/web/public/wasm/demo-core.wasm，先 npm.cmd run build:wasm'); process.exit(2); }
  const dataDir = mkdtempSync(join(tmpdir(), 'danmaku-bench-'));
  const patch = { version: 7, name: 'bench', params: [['boss.hp', 6]] };

  // 造回放：一半为 36000 tick（10 分钟）的长局（脚本 Boss 全程，弃局上传），一半为打到被击倒的完整局
  const core = await loadCore(copy);
  const runs = [];
  const tGen = performance.now();
  for (let i = 0; i < n; i++) {
    const long = i % 2 === 0;
    const { replay } = playRun(core, {
      mode: 'standard', seedLo: 1000 + i, seedHi: 7, students: 3, flags: 1, patchVersion: 7,
      params: [...patch.params, [MIX_KEY, 0]], headerParams: [[MIX_KEY, 0]],
      aiTicks: long ? 36000 : 1800, maxTicks: long ? 36000 : 40000,
    });
    runs.push(replay);
  }
  const genMs = performance.now() - tGen;

  const child = fork(SELF, ['--server'], {
    env: { ...process.env, DATA_DIR: dataDir, WASM_PATH: copy.wasmPath, STATIC_DIR: dataDir },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const { port } = await new Promise((r) => child.once('message', r));
  const base = `http://127.0.0.1:${port}`;
  const j = async (method, path, body, token, raw) => {
    const headers = token ? { authorization: `Bearer ${token}` } : {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(base + path, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const rss = async () => (await j('GET', '/api/health')).json.rssBytes / 1048576;
  await new Promise((r) => setTimeout(r, 500));
  const idle = await rss();
  await j('POST', '/api/admin/patches', patch, ADMIN);
  const player = (await j('POST', '/api/players', { nickname: 'bench' })).json;

  const times = [];
  const rssSamples = [];
  let peak = idle;
  for (const [i, replay] of runs.entries()) {
    const t0 = performance.now();
    const res = await j('POST', '/api/runs', { header: replay.header, replay: Buffer.from(replay.body).toString('base64') }, player.token);
    const ms = performance.now() - t0;
    if (res.status !== 200) { console.error('上传失败', i, res.status, JSON.stringify(res.json)); process.exitCode = 1; }
    times.push({ ticks: replay.header.ticks, ms, bodyBytes: replay.body.length });
    const r = await rss();
    rssSamples.push(r);
    peak = Math.max(peak, r);
  }
  await new Promise((r) => setTimeout(r, 300));
  const after = await rss();
  child.send('stop');
  await new Promise((r) => child.once('exit', r));
  rmSync(dataDir, { recursive: true, force: true });
  copy.cleanup();

  const fmt = (v) => Math.round(v * 10) / 10;
  const long = times.filter((x) => x.ticks === 36000);
  const short = times.filter((x) => x.ticks !== 36000);
  const avg = (a, k) => (a.length ? a.reduce((s, x) => s + x[k], 0) / a.length : 0);
  console.log(JSON.stringify({
    runs: n,
    generateMs: Math.round(genMs),
    rssMiB: { idle: fmt(idle), afterAll: fmt(after), peakSampled: fmt(peak), samples: rssSamples.map(fmt) },
    uploadMs: {
      firstIncludingWorkerStart: fmt(times[0].ms),
      long36000TicksAvg: fmt(avg(long.slice(1), 'ms')),
      shortAvg: fmt(avg(short, 'ms')),
      shortAvgTicks: Math.round(avg(short, 'ticks')),
      max: fmt(Math.max(...times.map((x) => x.ms))),
    },
    bodyBytes: { long: long[0]?.bodyBytes, shortAvg: Math.round(avg(short, 'bodyBytes')) },
  }, null, 2));
}
