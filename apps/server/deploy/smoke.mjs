// 外网冒烟（本机运行，对已部署的服务器）：健康/元数据、首页单文件、AI 虚拟玩家每日一考上传与复算、
// 机器人榜可见且真人榜不变、对决 WebSocket 全流程、管理接口鉴权。
// 产生的数据全部是 AI 虚拟玩家（isBot）数据，昵称带 [AI]（服务器不收方括号时退回 “AI·”），不进真人榜与推荐计数。
//
// 用法（仓库根，Git Bash）：
//   node apps/server/deploy/smoke.mjs --server http://82.47.146.198 --html build/release-server/<已部署stamp>/web/index.html \
//        --token-file "$HOME/.danmaku/admin_token" [--max-ticks 21600] [--persona brute] [--tag A]
// --html 应指向已部署 release 的 web/index.html（build/release 下的单文件可能已被别的任务重建，比对会误报）。
// 管理令牌只从文件读取，不打印；输出 JSON 摘要（不含令牌与玩家令牌）。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { bytesToBase64 } from '../../../packages/shared/replay.mjs';
import { DEFAULT_WASM_DIR, copyWasm, loadCore, playGame } from '../../../tools/insight/bots/play.mjs';
import { Api, registerBot } from '../../../tools/insight/bots/run-bots.mjs';

const { values: o } = parseArgs({
  options: {
    server: { type: 'string', default: 'http://82.47.146.198' },
    html: { type: 'string', default: 'build/release/ustc-danmaku-endless.html' },
    'token-file': { type: 'string', default: '' },
    'max-ticks': { type: 'string', default: '21600' },
    persona: { type: 'string', default: 'brute' },
    tag: { type: 'string', default: 'A' },
    'wasm-dir': { type: 'string', default: DEFAULT_WASM_DIR },
    'skip-daily': { type: 'boolean', default: false },
  },
});
const base = o.server.replace(/\/+$/, '');
const api = new Api(base, { log: (m) => process.stderr.write(`[smoke] ${m}\n`) });
const sha = (b) => createHash('sha256').update(b).digest('hex');
const report = { server: base, checks: {}, note: '全部为 AI 虚拟玩家（isBot）数据，不是真人数据' };
const check = (name, ok, detail = {}) => {
  report.checks[name] = { ok: Boolean(ok), ...detail };
  process.stderr.write(`[smoke] ${ok ? 'OK  ' : 'FAIL'} ${name} ${JSON.stringify(detail)}\n`);
};

// 1. 健康与元数据
const health = await api.request('GET', '/api/health');
check('health', health.status === 200 && health.json?.ok === true, { status: health.status, rssBytes: health.json?.rssBytes });
const meta = await api.request('GET', '/api/meta');
check('meta', meta.status === 200 && meta.json?.daily, { status: meta.status, daily: meta.json?.daily?.date, patch: meta.json?.patch?.version ?? null });

// 2. 首页 = 本机单文件
const local = readFileSync(o.html);
const page = await api.request('GET', '/', { raw: true });
check('index_html', page.status === 200 && page.bytes.length === local.length && sha(page.bytes) === sha(local), {
  status: page.status, bytes: page.bytes.length, localBytes: local.length, sha256Match: sha(page.bytes) === sha(local),
});

// 3. 真人榜快照（之后对比，确认机器人数据不影响真人榜）
const humanBoards = async () => ({
  dailyAll: (await api.request('GET', '/api/leaderboard?mode=daily&scope=all&limit=100')).json?.entries,
  dailyToday: (await api.request('GET', '/api/leaderboard?mode=daily&scope=daily&limit=100')).json?.entries,
  duel: (await api.request('GET', '/api/leaderboard?mode=duel&limit=100')).json?.entries,
});
const humanBefore = await humanBoards();

// 4. 两个机器人账号
const botA = await registerBot(api, '[AI]', `烟测${o.tag}1`);
const botB = await registerBot(api, '[AI]', `烟测${o.tag}2`);
report.bots = [botA.nickname, botB.nickname];
check('register_bots', botA.playerId && botB.playerId, { nicknames: report.bots, fallbackPrefix: botA.nicknameFallback });

// 5. 每日一考：同一份 Wasm 打一局 → 上传 → 服务器复算入库
if (!o['skip-daily']) {
  const d = meta.json.daily;
  const copy = copyWasm(o['wasm-dir']);
  try {
    const core = await loadCore(copy.dir);
    let patchParams = [];
    if (d.patchVersion >= 7) patchParams = (await api.request('GET', '/api/patches')).json.find((p) => p.version === d.patchVersion).params;
    if (d.tier.studentModelHash !== null) throw new Error('当日档位需要学生模型，本冒烟脚本只覆盖脚本学生档位');
    const s0 = performance.now();
    const played = playGame(core, {
      persona: o.persona, seedLo: d.seedLo, seedHi: d.seedHi, students: d.students, fieldW: d.fieldW, fieldH: d.fieldH,
      patchVersion: d.patchVersion, patchParams, tier: d.tier, studentModel: null, maxTicks: Number(o['max-ticks']), mode: 'daily',
    });
    const simMs = performance.now() - s0;
    const body = { header: played.replay.header, replay: bytesToBase64(played.replay.body), botMeta: { persona: o.persona } };
    const u0 = performance.now();
    const up = await api.request('POST', '/api/runs', { body, token: botA.token });
    const uploadMs = performance.now() - u0;
    check('daily_upload_verified', up.status === 200 && up.json?.verified === true && up.json?.kills === played.summary.kills, {
      status: up.status, runId: up.json?.runId, ticks: played.summary.tick, kills: played.summary.kills, serverKills: up.json?.kills,
      outcome: played.replay.header.outcome, counted: up.json?.counted, countedReason: up.json?.countedReason,
      replayBytes: played.replay.body.length, localSimMs: Math.round(simMs), uploadRoundTripMs: Math.round(uploadMs),
      error: up.status === 200 ? undefined : up.json?.error,
    });
    if (up.json?.counted) {
      const board = (await api.request('GET', '/api/leaderboard?mode=daily&scope=daily&isBot=1&limit=100')).json?.entries ?? [];
      const mine = board.find((e) => e.nickname === botA.nickname);
      check('bot_board_daily_visible', Boolean(mine), { entries: board.length, rank: mine?.rank ?? null });
    } else {
      check('bot_board_daily_visible', false, { reason: `该局未入榜（${up.json?.countedReason}），可加大 --max-ticks 让 Boss 倒下` });
    }
    const replay = up.json?.runId ? await api.request('GET', `/api/runs/${up.json.runId}`) : null;
    check('replay_download', replay?.status === 200 && replay.json?.replay?.length > 0, { status: replay?.status });
  } finally {
    copy.cleanup();
  }
}

// 6. 对决 WebSocket 全流程（两个机器人）
const wsUrl = `${base.replace(/^http/, 'ws')}/ws`;
function connect(token) {
  const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token)}`);
  const inbox = [];
  const waiters = [];
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    inbox.push(msg);
    for (const w of [...waiters]) if (w.pred(msg)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
  });
  const opened = new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  const waitFor = (type, ms = 10000) => {
    const hit = inbox.find((m) => m.type === type && !m._seen);
    if (hit) { hit._seen = true; return Promise.resolve(hit); }
    return new Promise((resolve, reject) => {
      const w = { pred: (m) => m.type === type, resolve: (m) => { clearTimeout(t); m._seen = true; resolve(m); } };
      const t = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); reject(new Error(`等待 ${type} 超时；已收：${inbox.map((m) => m.type).join(',')}`)); }, ms);
      waiters.push(w);
    });
  };
  return { ws, opened, waitFor, send: (m) => ws.send(JSON.stringify(m)), inbox };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const duel = { steps: [] };
const a = connect(botA.token);
const b = connect(botB.token);
try {
  await Promise.all([a.opened, b.opened]);
  a.send({ type: 'create' });
  const room = await a.waitFor('room');
  duel.steps.push('create');
  b.send({ type: 'join', code: room.code });
  await b.waitFor('room');
  duel.steps.push('join');
  a.send({ type: 'ready' });
  await b.waitFor('peerReady');
  b.send({ type: 'ready' });
  const [sa, sb] = await Promise.all([a.waitFor('start'), b.waitFor('start')]);
  duel.steps.push('ready', 'start');
  duel.sameSeed = sa.seedLo === sb.seedLo && sa.seedHi === sb.seedHi;
  a.send({ type: 'progress', tick: 600, hp: 900, kills: 2, wave: 1, energy: 10 });
  const peer = await b.waitFor('peer');
  duel.steps.push(`progress→peer(kills=${peer.kills})`);
  a.send({ type: 'waveClear', wave: 1 });
  const rf = await b.waitFor('reinforce');
  duel.steps.push(`waveClear→reinforce(count=${rf.count})`);
  await sleep(250);
  b.send({ type: 'dead', kills: 1, ticks: 700 });
  const [ra, rb] = await Promise.all([a.waitFor('result'), b.waitFor('result')]);
  duel.steps.push(`dead→result(${ra.winner}/${rb.winner},${ra.reason})`);
  check('duel_ws_flow', ra.winner === 'you' && rb.winner === 'peer' && duel.sameSeed, duel);
} catch (e) {
  check('duel_ws_flow', false, { ...duel, error: String(e?.message ?? e) });
} finally {
  a.ws.close(); b.ws.close();
}
await sleep(500);
const duelBots = (await api.request('GET', '/api/leaderboard?mode=duel&isBot=1&limit=100')).json?.entries ?? [];
check('bot_board_duel_visible', duelBots.some((e) => e.nickname === botA.nickname) && duelBots.some((e) => e.nickname === botB.nickname), { entries: duelBots.length });

// 7. 真人榜不受影响
const humanAfter = await humanBoards();
check('human_boards_unchanged', JSON.stringify(humanBefore) === JSON.stringify(humanAfter), {
  dailyAll: humanAfter.dailyAll?.length, dailyToday: humanAfter.dailyToday?.length, duel: humanAfter.duel?.length,
});

// 8. 管理接口鉴权（令牌只从文件读，不打印）
const noTok = await fetch(`${base}/api/admin/export?since=0`);
await noTok.arrayBuffer();
const badTok = await fetch(`${base}/api/admin/export?since=0`, { headers: { authorization: 'Bearer wrong-token' } });
await badTok.arrayBuffer();
const detail = { noToken: noTok.status, wrongToken: badTok.status };
if (o['token-file']) {
  const token = readFileSync(o['token-file'], 'utf8').trim();
  const ok = await fetch(`${base}/api/admin/export?since=0`, { headers: { authorization: `Bearer ${token}` } });
  const text = await ok.text();
  const rows = text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  Object.assign(detail, { withToken: ok.status, exportRows: rows.length, exportBotRows: rows.filter((r) => r.isBot === true || r.player?.isBot === true).length });
}
check('admin_auth', detail.noToken === 403 && detail.wrongToken === 403 && (!o['token-file'] || detail.withToken === 200), detail);

const failed = Object.entries(report.checks).filter(([, v]) => !v.ok).map(([k]) => k);
report.ok = failed.length === 0;
report.failed = failed;
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (!report.ok) process.exitCode = 1;
