// 同一出口 IP 并发测试（针对本机或任意服务器，不采样 VPS）：
//   1) 同一 IP 连续注册 N 个机器人账号（不重试，统计 429）；
//   2) 同时开 R 个对决房间（2R 条 WS，不分批）；
//   3) 可选：同时上传 U 局（本地脚本 AI 打完的短局，服务器复算）。
// 用法：node tools/playtest/ipload.mjs --server http://127.0.0.1:18080 [--accounts 20] [--rooms 10] [--uploads 0] [--max-ticks 1800]
// 账号昵称 AI·网络NN（isBot）；不写令牌缓存，不连 ssh。有任何 429 / 失败时退出码 1。
import { parseArgs } from 'node:util';
import { GameFactory, http, sleep } from './lib.mjs';
import { playDuelRoom } from './duel.mjs';

const { values: o } = parseArgs({ options: {
  server: { type: 'string' }, accounts: { type: 'string', default: '20' }, rooms: { type: 'string', default: '10' },
  uploads: { type: 'string', default: '0' }, 'max-ticks': { type: 'string', default: '1800' },
} });
if (!o.server) throw new Error('必须指定 --server（本脚本默认不指向 VPS）');
const base = o.server.replace(/\/+$/, '');
const A = Number(o.accounts), R = Number(o.rooms), U = Number(o.uploads);
const log = (m) => process.stderr.write(`${m}\n`);

// 1. 注册
const accounts = [];
const regStatus = {};
const t0 = performance.now();
for (let i = 1; i <= A; i++) {
  const r = await http(base, 'POST', '/api/players', { body: { nickname: `AI·网络${String(i).padStart(2, '0')}`, isBot: true } });
  regStatus[r.status] = (regStatus[r.status] ?? 0) + 1;
  if (r.status === 201) accounts.push(r.json);
}
const regMs = performance.now() - t0;
log(`注册 ${A} 个：${JSON.stringify(regStatus)}，${Math.round(regMs)} ms`);

// 2/3. 对决房间（全部同时）与上传同时进行
let games = [];
let gf = null;
if (U > 0) {
  gf = await new GameFactory(base).init();
  for (let u = 0; u < U; u++) games.push(await gf.prepare({ tierId: gf.meta.tiers[u % gf.meta.tiers.length].id, persona: gf.personas[u % gf.personas.length], seed: 1000 + u, maxTicks: Number(o['max-ticks']) }));
  gf.close();
}
const duels = [];
const uploads = [];
await Promise.all([
  ...Array.from({ length: R }, async (_, k) => {
    const a = accounts[(2 * k) % Math.max(1, accounts.length)]?.token ?? null;
    const b = accounts[(2 * k + 1) % Math.max(1, accounts.length)]?.token ?? null;
    try { duels.push({ room: k, ...(await playDuelRoom(base, a, b)) }); } catch (e) { duels.push({ room: k, ok: false, error: String(e?.message ?? e) }); }
  }),
  ...games.map(async (g, u) => {
    const r = await http(base, 'POST', '/api/runs', { body: g.body, token: accounts[u % accounts.length]?.token, timeoutMs: 120000 });
    uploads.push({ u, status: r.status, verified: r.json?.verified ?? false });
  }),
]);
const rooms429 = duels.filter((d) => !d.ok).length;
const summary = {
  server: base, registered: { attempted: A, byStatus: regStatus, ms: Math.round(regMs) },
  duels: { attempted: R, ok: duels.filter((d) => d.ok).length, failed: duels.filter((d) => !d.ok).map((d) => d.error ?? 'not ok') },
  uploads: { attempted: U, byStatus: uploads.reduce((m, x) => ({ ...m, [x.status]: (m[x.status] ?? 0) + 1 }), {}), verified: uploads.filter((x) => x.verified).length },
};
await sleep(100);
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
process.exit(regStatus[201] === A && rooms429 === 0 && uploads.every((x) => x.status === 200) ? 0 : 1);
