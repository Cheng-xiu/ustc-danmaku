// 外网预检：一条命令确认线上服务可用于试玩。只读 + 一个 isBot 账号打一局 standard（NN 档位）上传 + 一个对决房间（访客）。
// 用法：node tools/playtest/preflight.mjs [--server http://82.47.146.198] [--no-ssh] [--tier t2] [--json out.json]
// 退出码：全部通过 0，否则 1。机器人局与真人数据严格分开：账号 AI·预检01（isBot），真人榜不受影响。
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_SERVER, GameFactory, ensureBotAccount, http, httpRetry, mib, sha256, sshOnce } from './lib.mjs';
import { playDuelRoom } from './duel.mjs';

const { values } = parseArgs({ options: {
  server: { type: 'string', default: DEFAULT_SERVER }, 'no-ssh': { type: 'boolean', default: false },
  tier: { type: 'string', default: '' }, json: { type: 'string', default: '' },
} });
const base = values.server.replace(/\/+$/, '');
const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const rows = [];
const add = (name, ok, detail) => { rows.push({ name, ok, detail }); process.stderr.write(`[${ok ? '通过' : '失败'}] ${name}：${detail}\n`); };
const guard = async (name, fn) => { try { await fn(); } catch (e) { add(name, false, `异常：${e?.message ?? e}`); } };

let meta = null;
await guard('/api/health', async () => {
  const r = await http(base, 'GET', '/api/health');
  const j = r.json ?? {};
  add('/api/health', r.status === 200 && j.ok === true && (j.verifierPending ?? 0) === 0,
    `HTTP ${r.status}，${Math.round(r.ms)} ms，运行 ${j.uptimeSec} s，RSS ${mib(j.rssBytes)} MiB，对决房间 ${j.rooms}，复算排队 ${j.verifierPending}`);
});

await guard('/api/meta', async () => {
  const r = await http(base, 'GET', '/api/meta');
  meta = r.json;
  const nn = (meta.tiers ?? []).filter((t) => t.studentModelHash !== null && t.studentModelHash !== undefined);
  const ids = nn.map((t) => t.id).sort().join(',');
  const ok = r.status === 200 && meta.patch?.version >= 7 && ids === 't1,t2,t3,t4' && (meta.models?.boss?.length ?? 0) >= 1 && !!meta.daily?.date;
  add('/api/meta', ok, `补丁 v${meta.patch?.version}「${meta.patch?.name}」；NN 档位 ${ids || '无'}；学生模型 ${meta.models?.student?.length} 个、Boss 模型 ${meta.models?.boss?.length} 个；每日一考 ${meta.daily?.date}（档位 ${meta.daily?.tier?.id}，学生 ${meta.daily?.students}）`);
});

await guard('首页', async () => {
  const r = await http(base, 'GET', '/', { raw: true, timeoutMs: 180000 });
  const hash = sha256(r.bytes);
  let local = '本机无构建产物可比';
  const p = join(repo, 'build', 'release', 'ustc-danmaku-endless.html');
  if (existsSync(p)) local = sha256(readFileSync(p)) === hash ? '与本机 build/release 一致' : '与本机 build/release 不一致（本机可能重建过，请确认是否需要重新部署）';
  add('首页', r.status === 200 && r.bytes.length > 1e6, `HTTP ${r.status}，${r.bytes.length} 字节，${Math.round(r.ms)} ms，sha256 ${hash.slice(0, 16)}…，${local}`);
  values.homeSha = hash;
});

await guard('机器人对局上传复算', async () => {
  if (!meta) throw new Error('没有 meta');
  const nnTier = values.tier || (meta.tiers.find((t) => t.id === 't2') ? 't2' : meta.tiers.find((t) => t.studentModelHash != null)?.id);
  const acct = await ensureBotAccount(base, 1, { tag: '预检', log: (m) => process.stderr.write(`  ${m}\n`) });
  const gf = await new GameFactory(base).init();
  try {
    const g = await gf.prepare({ tierId: nnTier, persona: 'control', seed: (Date.now() & 0x7fffffff) >>> 0 });
    const up = await httpRetry(base, 'POST', '/api/runs', { body: g.body, token: acct.token, timeoutMs: 120000 });
    const j = up.json ?? {};
    add('机器人对局上传复算', up.status === 200 && j.verified === true && j.kills === g.kills,
      `${acct.nickname}（isBot）standard/${nnTier}：本地 ${g.kills} 击倒 ${g.ticks} tick，服务器 HTTP ${up.status}，verified=${j.verified}，击倒 ${j.kills}，runId ${j.runId}，上传+复算 ${Math.round(up.ms)} ms${up.status === 200 ? '' : `，错误 ${up.text.slice(0, 160)}`}`);
  } finally { gf.close(); }
});

await guard('WS 对决', async () => {
  const d = await playDuelRoom(base, null, null);
  add('WS 对决', d.ok, `create ${Math.round(d.createMs)} ms / join ${Math.round(d.joinMs)} ms / ready→start ${Math.round(d.startMs)} ms / dead→result ${Math.round(d.resultMs)} ms；双方种子与补丁一致 ${d.sameConfig}；增援 ${d.reinforce}；结果 ${d.winnerA}/${d.winnerB}（${d.reason}）`);
});

if (!values['no-ssh']) {
  await guard('VPS 状态', async () => {
    const s = await sshOnce();
    if (!s) return add('VPS 状态', false, 'ssh 读取失败');
    const ok = s.danmakuState === 'active' && s.pmrecActive === 'active' && s.restarts === 0;
    add('VPS 状态', ok, `danmaku ${s.danmakuState}（PID ${s.pid}，重启 ${s.restarts}，内存 ${mib(s.memCur)} MiB，峰值 ${mib(s.memPeak)} MiB）；pmrec ${s.pmrecActive}（PID ${s.pmrecPid}，重启 ${s.pmrecRestarts}，内存 ${mib(s.pmrecMem)} MiB）；负载 ${s.load}；可用内存 ${Math.round((s.memAvailKb ?? 0) / 1024)} MiB`);
  });
}

await guard('真人数据现状', async () => {
  const j = (await http(base, 'GET', '/api/insight')).json ?? {};
  add('真人数据现状（仅信息）', true, `真人玩家 ${j.players}，真人局 ${j.humanRuns}；机器人局 ${j.botRuns}（预检账号属于机器人）`);
});

const w = Math.max(...rows.map((r) => [...r.name].length));
process.stdout.write(`\n外网预检 ${base}\n${rows.map((r) => `${r.ok ? '通过' : '失败'}  ${r.name}${' '.repeat(w - [...r.name].length)}  ${r.detail}`).join('\n')}\n`);
const failed = rows.filter((r) => !r.ok).length;
process.stdout.write(`\n合计 ${rows.length} 项，失败 ${failed} 项\n`);
if (values.json) writeFileSync(values.json, JSON.stringify({ server: base, at: new Date().toISOString(), rows }, null, 2));
process.exit(failed ? 1 : 0);
