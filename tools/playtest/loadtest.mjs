// 试玩高峰压测（只用 isBot 账号，昵称 AI·压测NN / AI·对决NN；事后只出现在机器人榜，真人榜不受影响）。
// 用法：
//   node tools/playtest/loadtest.mjs --label trial  --uploaders 2  --rooms 1 --static 4  --rounds 1   （先 2 人规模试跑）
//   node tools/playtest/loadtest.mjs --label full   --uploaders 10 --rooms 5 --static 30 --rounds 2 --duel-accounts   （20 人规模）
// 每轮同时：U 个账号各上传一局（服务器复算）+ R 个对决房间（2R 条 WS）+ S 次首页并发请求；
// 全程 ssh 只读采样 danmaku 的 CPU（相对 60% 配额）/内存、pmrec 状态，并每秒读 /api/health 的 verifierPending。
// 只写建议，不改服务器配置。输出 JSON 到 tools/playtest/runs/<label>-<时间>.json 并打印摘要。
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_SERVER, GameFactory, ensureBotAccount, http, mib, quantile, sleep, startSampler } from './lib.mjs';
import { playDuelRoom } from './duel.mjs';

const { values: o } = parseArgs({ options: {
  server: { type: 'string', default: DEFAULT_SERVER }, label: { type: 'string', default: 'run' },
  uploaders: { type: 'string', default: '2' }, rooms: { type: 'string', default: '1' }, static: { type: 'string', default: '4' },
  'static-full': { type: 'string', default: '3' }, rounds: { type: 'string', default: '1' }, 'duel-accounts': { type: 'boolean', default: false },
  'room-wave': { type: 'string', default: '3' }, 'max-ticks': { type: 'string', default: '10800' }, gap: { type: 'string', default: '15' },
} });
const base = o.server.replace(/\/+$/, '');
const U = Number(o.uploaders), R = Number(o.rooms), S = Number(o.static), SF = Number(o['static-full']), ROUNDS = Number(o.rounds);
const MAXTICKS = Number(o['max-ticks']);
const log = (m) => process.stderr.write(`[${new Date().toISOString().slice(11, 19)}] ${m}\n`);
const outDir = join(dirname(fileURLToPath(import.meta.url)), 'runs');
mkdirSync(outDir, { recursive: true });

// ---- 账号（复用缓存；注册受“每 IP 每分钟 1 个”限制，会自动等待）
log(`准备账号：上传 ${U} 个${o['duel-accounts'] ? `，对决 ${2 * R} 个` : '，对决用访客'}`);
const uploaders = [];
for (let i = 1; i <= U; i++) uploaders.push(await ensureBotAccount(base, i, { log, tag: '压测' }));
const duelists = [];
if (o['duel-accounts']) for (let i = 1; i <= 2 * R; i++) duelists.push(await ensureBotAccount(base, i, { log, tag: '对决' }));

// ---- 先在本地备好所有要上传的对局（脚本 AI，真实 Wasm；不占用服务器）
const gf = await new GameFactory(base).init();
const tierIds = gf.meta.tiers.map((t) => t.id);
const games = [];
for (let r = 0; r < ROUNDS; r++) {
  for (let u = 0; u < U; u++) {
    const tierId = tierIds[(u + r) % tierIds.length];
    const persona = gf.personas[(u * 3 + r) % gf.personas.length];
    const seed = ((Date.now() ^ (u * 7919 + r * 104729 + 12345)) & 0x7fffffff) >>> 0;
    games[r * U + u] = await gf.prepare({ tierId, persona, seed, maxTicks: MAXTICKS });
  }
  log(`第 ${r + 1} 轮对局已备好`);
}
gf.close();

// ---- 采样器与健康轮询
const sampler = startSampler();
const health = [];
let polling = true;
const poll = (async () => {
  while (polling) {
    try { const r = await http(base, 'GET', '/api/health', { timeoutMs: 10000 }); health.push({ t: Date.now(), ms: r.ms, pending: r.json?.verifierPending ?? null, rooms: r.json?.rooms ?? null, status: r.status }); } catch { health.push({ t: Date.now(), ms: null, pending: null, status: 0 }); }
    await sleep(1000);
  }
})();
await sleep(14000);
const baselineN = sampler.samples.length;
log(`基线采样 ${baselineN} 次，开始加载`);
const t0Load = Date.now();

const uploads = [];
const duels = [];
const statics = [];
const errors = [];

async function uploadOne(round, u) {
  const g = games[round * U + u];
  let throttled = 0;
  const tStart = performance.now();
  for (;;) {
    let r;
    try { r = await http(base, 'POST', '/api/runs', { body: g.body, token: uploaders[u].token, timeoutMs: 180000 }); } catch (e) { errors.push(`上传异常 ${e?.message}`); uploads.push({ round, u, status: 0 }); return; }
    if (r.status === 429) {
      throttled++;
      await sleep(Math.min(60, Number(r.headers.get('retry-after')) || 2) * 1000);
      continue;
    }
    uploads.push({
      round, u, tier: g.tier.id, status: r.status, verified: r.json?.verified ?? false, kills: r.json?.kills, localKills: g.kills,
      acceptedMs: r.ms, totalMs: performance.now() - tStart, throttled, ticks: g.ticks,
    });
    return;
  }
}
async function staticOne() {
  const t = performance.now();
  try {
    const res = await fetch(`${base}/`, { signal: AbortSignal.timeout(300000) });
    const ttfb = performance.now() - t;
    const reader = res.body.getReader();
    return { status: res.status, ttfbMs: ttfb, reader, startedAt: t };
  } catch (e) { errors.push(`静态请求异常 ${e?.message}`); return { status: 0 }; }
}
async function staticBatch() {
  const reqs = await Promise.all(Array.from({ length: S }, () => staticOne()));
  // 前 SF 个读完整页，其余读 256 KiB 后取消（避免本机下行带宽被占满而扭曲上传延迟的测量）
  await Promise.all(reqs.map(async (q, i) => {
    if (q.status !== 200) { statics.push({ status: q.status }); return; }
    let got = 0;
    const full = i < SF;
    for (;;) {
      const { done, value } = await q.reader.read();
      if (done) break;
      got += value.length;
      if (!full && got >= 262144) { await q.reader.cancel(); break; }
    }
    statics.push({ status: 200, ttfbMs: q.ttfbMs, totalMs: performance.now() - q.startedAt, bytes: got, full });
  }));
}
async function duelOne(room) {
  const a = o['duel-accounts'] ? duelists[2 * room].token : null;
  const b = o['duel-accounts'] ? duelists[2 * room + 1].token : null;
  try { duels.push({ room, ...(await playDuelRoom(base, a, b)) }); } catch (e) { errors.push(`对决异常 ${e?.message}`); duels.push({ room, ok: false }); }
}

// 服务器对同一 IP 同时最多 6 条 WS（config.maxWsPerIp），所以一台机器压测时最多同时 3 个房间；超出的房间分批进行。
async function duelWaves() {
  const wave = Math.max(1, Number(o['room-wave']));
  for (let k = 0; k < R; k += wave) {
    await Promise.all(Array.from({ length: Math.min(wave, R - k) }, (_, j) => duelOne(k + j)));
    if (k + wave < R) await sleep(2500); // 等服务器处理完上一批的关闭，免得同 IP 的 WS 计数还没释放
  }
}

for (let round = 0; round < ROUNDS; round++) {
  log(`第 ${round + 1}/${ROUNDS} 轮：上传 ${U}、对决房间 ${R}、静态 ${round === 0 ? S : 0}`);
  await Promise.all([
    ...uploaders.map((_, u) => uploadOne(round, u)),
    duelWaves(),
    ...(round === 0 && S > 0 ? [staticBatch()] : []),
  ]);
  if (round < ROUNDS - 1) await sleep(Number(o.gap) * 1000);
}
const t1Load = Date.now();
log('加载结束，冷却采样 20 秒');
await sleep(20000);
polling = false;
await poll;
const samples = sampler.stop();

// ---- 汇总
const during = samples.filter((s) => s.ts * 1000 >= t0Load && s.ts * 1000 <= t1Load + 4000);
const base0 = samples.slice(0, baselineN);
const cpu = (arr) => arr.map((s) => s.cpuPctQuota).filter((x) => Number.isFinite(x));
const cpuD = cpu(during);
let run = 0, maxRun = 0;
for (const c of cpuD) { run = c >= 95 ? run + 1 : 0; maxRun = Math.max(maxRun, run); }
const pend = health.filter((h) => h.t >= t0Load && h.t <= t1Load + 4000).map((h) => h.pending).filter((x) => x !== null);
const ok = uploads.filter((u) => u.status === 200);
const lat = ok.map((u) => u.acceptedMs);
const tot = ok.map((u) => u.totalMs);
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const r1 = (x) => (x === null || x === undefined ? null : Math.round(x * 10) / 10);
const pm0 = samples[0], pmN = samples[samples.length - 1];
const summary = {
  label: o.label, server: base, at: new Date(t0Load).toISOString(), loadSeconds: r1((t1Load - t0Load) / 1000),
  scale: { uploaders: U, rooms: R, staticRequests: S, staticFull: SF, rounds: ROUNDS, duelAccounts: o['duel-accounts'] },
  dataNote: '全部为 isBot 压测账号（AI·压测NN / AI·对决NN），不是真人数据',
  uploads: {
    attempted: U * ROUNDS, ok: ok.length, verified: ok.filter((u) => u.verified && u.kills === u.localKills).length,
    failedStatuses: uploads.filter((u) => u.status !== 200).map((u) => u.status), throttled429: uploads.reduce((a, u) => a + (u.throttled ?? 0), 0),
    acceptedMs: { p50: r1(quantile(lat, 0.5)), p90: r1(quantile(lat, 0.9)), p99: r1(quantile(lat, 0.99)), max: r1(Math.max(0, ...lat)) },
    totalWithThrottleMs: { p50: r1(quantile(tot, 0.5)), p90: r1(quantile(tot, 0.9)), max: r1(Math.max(0, ...tot)) },
  },
  duels: { attempted: R * ROUNDS, ok: duels.filter((d) => d.ok).length,
    stepMs: { create: r1(mean(duels.map((d) => d.createMs).filter(Number.isFinite))), join: r1(mean(duels.map((d) => d.joinMs).filter(Number.isFinite))), start: r1(mean(duels.map((d) => d.startMs).filter(Number.isFinite))), result: r1(mean(duels.map((d) => d.resultMs).filter(Number.isFinite))) } },
  static: { attempted: S, ok: statics.filter((s) => s.status === 200).length,
    ttfbMs: { p50: r1(quantile(statics.map((s) => s.ttfbMs).filter(Number.isFinite), 0.5)), p90: r1(quantile(statics.map((s) => s.ttfbMs).filter(Number.isFinite), 0.9)), max: r1(Math.max(0, ...statics.map((s) => s.ttfbMs).filter(Number.isFinite))) },
    fullDownloadMs: r1(mean(statics.filter((s) => s.full).map((s) => s.totalMs))) },
  danmaku: {
    cpuPctOfQuota: { baselineMean: r1(mean(cpu(base0))), duringMean: r1(mean(cpuD)), duringMax: r1(Math.max(0, ...cpuD)), samplesAtOrAbove95: cpuD.filter((c) => c >= 95).length, longestRunAtOrAbove95Samples: maxRun, samples: cpuD.length },
    memMiB: { before: mib(pm0.memCur), maxDuring: mib(Math.max(...during.map((s) => s.memCur ?? 0))), peakReported: mib(pmN.memPeak) },
    restarts: { before: pm0.restarts, after: pmN.restarts }, pid: { before: pm0.pid, after: pmN.pid },
    verifierPending: { max: Math.max(0, ...pend), samples: pend.length },
    healthMs: { p50: r1(quantile(health.map((h) => h.ms).filter(Number.isFinite), 0.5)), max: r1(Math.max(0, ...health.map((h) => h.ms).filter(Number.isFinite))) },
  },
  pmrec: {
    active: samples.every((s) => s.pmrecActive === 'active'), pid: { before: pm0.pmrecPid, after: pmN.pmrecPid }, restarts: { before: pm0.pmrecRestarts, after: pmN.pmrecRestarts },
    memMiB: { before: mib(pm0.pmrecMem), after: mib(pmN.pmrecMem) },
    cpuPctOfOneCore: { baselineMean: r1(mean(base0.map((s) => s.pmrecCpuPct).filter(Number.isFinite))), duringMean: r1(mean(during.map((s) => s.pmrecCpuPct).filter(Number.isFinite))) },
  },
  load1: { max: Math.max(...samples.map((s) => Number((s.load ?? '0').split(' ')[0]) || 0)) },
  errors,
};
// 瓶颈判定（只写建议）
const notes = [];
if (summary.danmaku.cpuPctOfQuota.longestRunAtOrAbove95Samples >= 5) notes.push('danmaku 的 CPU 连续 ≥10 秒顶满配额（60%）：见建议 1。');
if (Math.max(summary.uploads.acceptedMs.max ?? 0, summary.uploads.totalWithThrottleMs.max ?? 0) > 120000 || summary.danmaku.verifierPending.max * 5000 > 120000) notes.push('复算排队/等待可能超过 2 分钟：见建议 1、2。');
if (summary.uploads.throttled429 > 0) notes.push(`上传被每 IP 限流 ${summary.uploads.throttled429} 次（429）：同一出口 IP（例如宿舍 NAT）下的多名玩家共享 8 次突发 + 0.2 次/秒的额度，见建议 3。`);
if (!summary.pmrec.active || summary.pmrec.pid.before !== summary.pmrec.pid.after || summary.pmrec.restarts.before !== summary.pmrec.restarts.after) notes.push('pmrec 状态有变化，立即停止压测并检查。');
summary.bottlenecks = notes;
summary.suggestions = [
  '1. 复算排队或 CPU 顶满：VERIFY_MAX_QUEUE（默认 16）保持不变，让服务器在过载时返回 503 verifier_busy 而不是无限排队（网页会提示稍后重试）；若仍不够，才考虑把 danmaku.service 的 CPUQuota 从 60% 提到 80%（会挤占 pmrec，需用户批准，本任务不改）。',
  '2. 单局复算时限 VERIFY_TIMEOUT_MS 默认 20 秒；36000 tick 以上的长局最慢，试玩前不建议提高 MAX_TICKS。',
  '3. 同一 IP 的上传限流（ipRuns：突发 8、0.2 次/秒；ipPlayers：突发 5、每分钟 1 个注册）：全班在同一个 NAT 后注册昵称会被限流，建议同学错开注册（每分钟约 1 人，前 5 人可同时），或试玩当天由用户批准临时调大 config.mjs 的 rateLimits.ipPlayers/ipRuns（需要重新部署，本任务不改）。',
];
const file = join(outDir, `${o.label}-${new Date(t0Load).toISOString().replace(/[:.]/g, '-')}.json`);
writeFileSync(file, JSON.stringify({ summary, uploads, duels, statics, samples, health }, null, 1));
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n结果文件：${file}\n`);
process.exit(errors.length || summary.uploads.ok !== summary.uploads.attempted || summary.duels.ok !== summary.duels.attempted ? 1 : 0);
