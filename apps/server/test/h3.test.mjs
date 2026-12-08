// 任务 H3 的服务器小修：favicon、按玩家去重（含旧库迁移）、推荐原因文案、0 击倒排序、导出字段、虚拟玩家 botMeta。
// 这里的“玩家”与对局全部是测试脚本构造的（假复算器），不是真人数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Buffer } from 'node:buffer';
import { DatabaseSync } from 'node:sqlite';
import {
  ADMIN, makeDailyRun, makeRun, startServer,
} from './support/harness.mjs';
import { Store, DuplicateRunError } from '../src/store.mjs';
import { encodeReplayBody, isIdleInput } from '../src/replay-format.mjs';
import { validateBotMeta } from '../src/validate.mjs';
import { runRecipe, DEFAULT_TIERS } from '../src/tiers.mjs';
import { PERSONA_FEATURES } from '../src/features.mjs';

const post = (s, body, token) => s.req('POST', '/api/runs', { body, token });

/** 直接写库用的最小一局（模拟旧版本入库的行：没有配方、画像、会话快照与 botMeta）。 */
const rawRun = (o) => ({
  mode: 'daily', seedLo: 0, seedHi: 0, patchVersion: 6, flags: 1, configHash: 0, studentModelHash: 0, bossModelHash: 0,
  outcome: 'dead', endStatus: 2, kills: 1, clientKills: 1, ticks: 60, gpaHundredths: 0, isBot: false,
  header: { v: 1 }, replay: new Uint8Array(1), createdAt: 9, ...o,
});

/** 全程不操作的一局（每个 tick 输入全零）。 */
function idleDaily({ ticks = 900, kills = 0 } = {}) {
  const r = makeDailyRun({ ticks, kills });
  const bytes = encodeReplayBody([{ count: ticks }]);
  return { header: r.header, replay: Buffer.from(bytes).toString('base64') };
}

const exportLines = async (s) => {
  const exp = await s.req('GET', '/api/admin/export', { token: ADMIN });
  assert.equal(exp.status, 200);
  return exp.text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
};

test('H3-1 favicon：静态目录没有图标时 204（GET/HEAD），有图标时照常返回', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const g = await s.req('GET', '/favicon.ico');
  assert.equal(g.status, 204);
  assert.equal(g.buf.length, 0);
  assert.match(g.headers.get('cache-control'), /max-age/);
  assert.equal((await s.req('HEAD', '/favicon.ico')).status, 204);
  assert.equal((await s.req('GET', '/other.ico')).status, 404, '其他缺失资源仍是 404');
  mkdirSync(s.staticDir, { recursive: true });
  writeFileSync(join(s.staticDir, 'favicon.ico'), Buffer.from([0, 0, 1, 0]));
  const has = await s.req('GET', '/favicon.ico');
  assert.equal(has.status, 200);
  assert.equal(has.headers.get('content-type'), 'image/x-icon');
});

test('H3-2 去重按玩家：不同玩家同一每日考题全程不操作都能入库并入榜；同一玩家重复上传仍 409；有操作的搬运局不入榜', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const [a, b] = [await s.newPlayer('挂机甲'), await s.newPlayer('挂机乙')];
  const idle = idleDaily();
  assert.ok(isIdleInput([{ count: 5, moveX: -0, moveY: 0, attacks: 16, perkChoice: 7, reinforceAdd: 0 }]),
    '规范化后无效的字段（attacks 高位、越界的强化选择、-0）不算操作');
  const ra = await post(s, idle, a.token);
  assert.equal(ra.status, 200, ra.text);
  const rb = await post(s, idle, b.token);
  assert.equal(rb.status, 200, rb.text);
  assert.equal(ra.json.counted, true);
  assert.equal(rb.json.counted, true, '全程不操作的局人人相同，不算搬运');
  const again = await post(s, idle, a.token);
  assert.equal(again.status, 409);
  assert.equal(again.json.error.code, 'duplicate_run');
  assert.equal(again.json.error.runId, ra.json.runId);
  const board = await s.req('GET', '/api/leaderboard?mode=daily&scope=all');
  assert.deepEqual(board.json.entries.map((e) => e.nickname).sort(), ['挂机乙', '挂机甲']);

  // 有操作的局被另一名玩家原样搬运：入库（200）但不入榜
  const c = await s.newPlayer('原作者');
  const thief = await s.newPlayer('搬运工');
  const real = makeDailyRun({ kills: 12, ticks: 1500 });
  const rc = await post(s, { header: real.header, replay: real.replay }, c.token);
  assert.equal(rc.json.counted, true);
  const stolen = await post(s, { header: real.header, replay: real.replay }, thief.token);
  assert.equal(stolen.status, 200, stolen.text);
  assert.equal(stolen.json.counted, false);
  assert.equal(stolen.json.countedReason, 'copied_replay');
  assert.deepEqual(stolen.json.rank, { daily: null, all: null });
  const board2 = await s.req('GET', '/api/leaderboard?mode=daily&scope=all');
  assert.ok(!board2.json.entries.some((e) => e.nickname === '搬运工'));
  assert.equal((await post(s, { header: real.header, replay: real.replay }, thief.token)).status, 409);
  // 非排行榜模式：不同玩家同指纹都可入库
  const std = makeRun({ seedLo: 77 });
  assert.equal((await post(s, { header: std.header, replay: std.replay }, a.token)).status, 200);
  const sb = await post(s, { header: std.header, replay: std.replay }, b.token);
  assert.equal(sb.status, 200);
  assert.equal(sb.json.countedReason, 'no_leaderboard');
});

/** 第 2 波的旧 runs 表定义（fingerprint 列级 UNIQUE，没有 rules_key 等后补列）。 */
const OLD_SCHEMA = `
CREATE TABLE players(
  id TEXT PRIMARY KEY, nickname TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  is_bot INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL,
  profile_json TEXT, session_json TEXT);
CREATE TABLE runs(
  id INTEGER PRIMARY KEY AUTOINCREMENT, player_id TEXT NOT NULL REFERENCES players(id),
  mode TEXT NOT NULL, daily_date TEXT, seed_lo INTEGER, seed_hi INTEGER, patch_version INTEGER, flags INTEGER,
  config_hash INTEGER, student_model_hash INTEGER, boss_model_hash INTEGER, outcome TEXT NOT NULL,
  end_status INTEGER, kills INTEGER NOT NULL, client_kills INTEGER, ticks INTEGER NOT NULL,
  gpa_hundredths INTEGER NOT NULL, counted INTEGER NOT NULL DEFAULT 0, is_bot INTEGER NOT NULL DEFAULT 0,
  fingerprint TEXT NOT NULL UNIQUE, header_json TEXT NOT NULL, replay BLOB NOT NULL,
  ext_stats_json TEXT, features_json TEXT, created_at INTEGER NOT NULL);
CREATE INDEX runs_board ON runs(mode, counted, is_bot, daily_date, kills DESC, ticks);
`;

test('H3-2 迁移：旧库 fingerprint 全局唯一 → 重建为 (player_id, fingerprint) 唯一，数据、id 与自增序列保留，幂等', () => {
  const dir = mkdtempSync(join(tmpdir(), 'danmaku-mig-'));
  try {
    const path = join(dir, 'old.db');
    const old = new DatabaseSync(path);
    old.exec(OLD_SCHEMA);
    old.prepare("INSERT INTO players(id,nickname,token_hash,created_at,last_seen) VALUES('p1','甲','h1',1,1),('p2','乙','h2',1,1)").run();
    const ins = old.prepare(`INSERT INTO runs(player_id,mode,outcome,kills,ticks,gpa_hundredths,fingerprint,header_json,replay,created_at)
      VALUES(?, 'daily', 'dead', ?, 600, 0, ?, '{"v":1}', x'00', 5)`);
    ins.run('p1', 3, 'fpA');
    ins.run('p1', 4, 'fpB');
    ins.run('p2', 5, 'fpC');
    old.exec('DELETE FROM runs WHERE id=3'); // 自增序列应保持在 3，新局 id 从 4 开始
    old.close();

    const store = new Store(path);
    const cols = store.db.prepare('PRAGMA table_info(runs)').all().map((c) => c.name);
    for (const c of ['rules_key', 'bot_meta_json', 'recipe_json', 'persona_json', 'session_json']) assert.ok(cols.includes(c), c);
    const uniques = store.db.prepare('PRAGMA index_list(runs)').all().filter((i) => i.unique).map((i) => i.name);
    assert.ok(uniques.includes('runs_player_fp'));
    assert.equal(store._fingerprintGloballyUnique(), false);
    const rows = store.db.prepare('SELECT id, player_id, kills, fingerprint, header_json FROM runs ORDER BY id').all();
    assert.deepEqual(rows.map((r) => [r.id, r.player_id, r.kills, r.fingerprint]), [[1, 'p1', 3, 'fpA'], [2, 'p1', 4, 'fpB']]);
    const newId = store.insertRun(rawRun({ playerId: 'p2', fingerprint: 'fpA' }));
    assert.equal(newId, 4, '别的玩家同指纹可以入库；id 沿用旧自增序列');
    assert.throws(() => store.insertRun(rawRun({ playerId: 'p1', fingerprint: 'fpA' })),
      (e) => e instanceof DuplicateRunError && e.runId === 1);
    assert.equal(store.runByFingerprint('fpA', 'p1'), 1);
    assert.equal(store.runByFingerprint('fpA', 'p2'), 4);
    assert.equal(store.fingerprintUsedByOther('fpA', 'p1'), true);
    assert.equal(store.fingerprintUsedByOther('fpB', 'p1'), false);
    assert.ok(store.db.prepare('PRAGMA index_list(runs)').all().some((i) => i.name === 'runs_board'), '索引已重建');
    store.close();
    // 再次打开：不再重建，数据不变
    const again = new Store(path);
    assert.equal(again.db.prepare('SELECT COUNT(*) AS n FROM runs').get().n, 3);
    assert.equal(again.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H3-3 推荐原因：写“主菜单的学生档位”，不写“设置”', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const p = await s.newPlayer();
  const r = await s.req('GET', '/api/recommend', { token: p.token });
  assert.match(r.json.reason, /可在主菜单的学生档位里手动更改/);
  assert.doesNotMatch(r.json.reason, /设置/);
  const run = makeRun();
  const up = await post(s, { header: run.header, replay: run.replay }, p.token);
  assert.doesNotMatch(up.json.recommendation.reason, /设置/);
});

test('H3-4 排序：击倒数降序；同击倒数 >0 时 tick 升序，0 击倒时 tick 降序（存活越久越靠前）；个人最佳同口径', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const pl = {};
  for (const n of ['零短', '零长', '一慢', '一快']) pl[n] = await s.newPlayer(n);
  const submit = async (who, kills, ticks) => {
    const r = makeDailyRun({ kills, ticks });
    const out = await post(s, { header: r.header, replay: r.replay }, pl[who].token);
    assert.equal(out.status, 200, out.text);
    return out.json;
  };
  await submit('零短', 0, 600);
  await submit('零长', 0, 1800);
  await submit('一慢', 1, 3000);
  await submit('一快', 1, 2000);
  const board = await s.req('GET', '/api/leaderboard?mode=daily&scope=all');
  assert.deepEqual(board.json.entries.map((e) => e.nickname), ['一快', '一慢', '零长', '零短']);
  // 个人最佳：0 击倒时更久的一局更好
  const first = await submit('零短', 0, 1200);
  assert.equal(first.personalBest.ticks, 1200);
  assert.equal(first.personalBest.isNew, true);
  const shorter = await submit('零短', 0, 300);
  assert.equal(shorter.personalBest.ticks, 1200);
  assert.equal(shorter.personalBest.isNew, false);
  const me = await s.req('GET', '/api/leaderboard?mode=daily&scope=all', { token: pl['零短'].token });
  assert.equal(me.json.me.ticks, 1200);
  assert.equal(me.json.me.rank, 4, '1200 tick 仍短于“零长”的 1800 tick');
});

test('H3-5 导出字段：复算统计（decodeExtState 字段）、行为特征、玩家、isBot、配方、会话、画像、botMeta、上传时间', async (t) => {
  const clock = { t: Date.UTC(2026, 11, 9, 4, 0, 0) };
  const s = await startServer({ deps: { now: () => clock.t } });
  t.after(() => s.close());
  const human = await s.newPlayer('真人甲');
  const run = makeRun({ seedLo: 501, kills: 6, ticks: 1200 });
  assert.equal((await post(s, { header: run.header, replay: run.replay }, human.token)).status, 200);
  const [row] = await exportLines(s);
  for (const k of ['runId', 'playerId', 'nickname', 'isBot', 'createdAt', 'mode', 'dailyDate', 'outcome', 'endStatus', 'kills',
    'clientKills', 'ticks', 'gpaHundredths', 'counted', 'rulesKey', 'patchVersion', 'header', 'extStats', 'features', 'botMeta',
    'recipe', 'persona', 'session', 'recommendation']) {
    assert.ok(k in row, `导出缺字段 ${k}`);
  }
  assert.equal(row.playerId, human.playerId);
  assert.equal(row.nickname, '真人甲');
  assert.equal(row.isBot, false);
  assert.equal(row.createdAt, clock.t);
  assert.equal(row.botMeta, null);
  for (const k of ['version', 'tick', 'flags', 'configHash', 'studentModelHash', 'bossModelHash', 'perkOffer', 'perkPicks',
    'perkLevels', 'reinforce', 'patterns', 'global']) {
    assert.ok(k in row.extStats, `extStats 缺 ${k}`);
  }
  assert.equal(row.extStats.version, 1);
  assert.deepEqual(row.extStats.perkOffer, { open: false, ids: [], remainingTicks: 0 });
  assert.equal(row.extStats.patterns.length, 4);
  for (const k of PERSONA_FEATURES) assert.ok(k in row.features, `features 缺 ${k}`);
  assert.deepEqual(row.recipe, { tier: 't0', tierSource: 'matched', mix: null, studentModelHash: 0, studentNN: false, source: 'upload' });
  assert.equal(typeof row.persona.name, 'string');
  assert.equal(row.session.runs, 1);
  assert.equal(row.session.clock, 'server');
  assert.equal(row.session.source, 'run');
  assert.equal(row.session.restartedWithin60s, null);
  assert.ok('restart60Rate' in row.session && 'abandonRate' in row.session && 'streak' in row.session);

  // 本次修订前入库的局（没有配方/画像/会话快照）：配方按头部补算并标注来源
  const legacy = s.app.store.insertRun(rawRun({
    playerId: human.playerId, mode: 'standard', header: { ...run.header, params: [['student.nn_mix_permille', 0]] },
    createdAt: clock.t, fingerprint: 'legacy-fp',
  }));
  const legacyRow = (await exportLines(s)).find((l) => l.runId === legacy);
  assert.equal(legacyRow.recipe.source, 'derived');
  assert.equal(legacyRow.recipe.mix, 0);
  assert.equal(legacyRow.session.source, 'player_latest');
  assert.equal(legacyRow.persona, null);
});

test('H3-5 配方：每日一考取当日声明的档位；开 NN 时按（模型哈希, mix）匹配档位', () => {
  const tiers = DEFAULT_TIERS.map((x) => ({ ...x }));
  tiers[2] = { ...tiers[2], studentModelHash: 1234 };
  const h = (flags, studentModelHash = 0) => ({ flags, studentModelHash });
  assert.equal(runRecipe({ header: h(5, 1234), params: [['student.nn_mix_permille', 500]], tiers }).tier, 't2');
  assert.equal(runRecipe({ header: h(5, 1234), params: [['student.nn_mix_permille', 300]], tiers }).tier, null);
  assert.equal(runRecipe({ header: h(1), params: [], tiers }).tier, 't0');
  const d = runRecipe({ header: h(1), params: [['student.nn_mix_permille', 0]], tiers, dailyTier: { id: 't0' } });
  assert.deepEqual(d, { tier: 't0', tierSource: 'daily_decl', mix: 0, studentModelHash: 0, studentNN: false });
});

test('H3-6 botMeta：只接受 isBot 玩家；simulatedAt 只影响会话特征，不影响复算、入榜与真人统计', async (t) => {
  const clock = { t: Date.UTC(2026, 11, 9, 4, 0, 0) };
  const s = await startServer({ deps: { now: () => clock.t } });
  t.after(() => s.close());
  const human = await s.newPlayer('真人乙');
  const bot = await s.newPlayer('虚拟丙', { isBot: true });
  const r1 = makeRun({ seedLo: 601, ticks: 600 });
  const withMeta = (r, botMeta) => ({ header: r.header, replay: r.replay, botMeta });

  const hm = await post(s, withMeta(r1, { persona: '莽夫', simulatedAt: clock.t }), human.token);
  assert.equal(hm.status, 400);
  assert.equal(hm.json.error.code, 'bot_meta_not_allowed');
  for (const bad of [[], 'x', { persona: '' }, { persona: 'a'.repeat(33) }, { simulatedAt: 1.5 }, { simulatedAt: 1 }, { extra: 1 }]) {
    const r = await post(s, withMeta(r1, bad), bot.token);
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(r.json.error.code, 'bad_bot_meta', JSON.stringify(bad));
  }
  assert.throws(() => validateBotMeta({ persona: 'a\u0007' }, true), /botMeta/);
  assert.equal(validateBotMeta(undefined, false), null);

  // 虚拟时钟：第 1 局在 T 结束，第 2 局（10 秒）在 T+40s 结束 → 开始于 T+30s，30 秒内再开；服务器时间却过去了 1 小时
  const T = Date.UTC(2026, 0, 1, 8, 0, 0);
  const b1 = await post(s, withMeta(r1, { persona: '养生型AI', simulatedAt: T }), bot.token);
  assert.equal(b1.status, 200, b1.text);
  clock.t += 3600000;
  const r2 = makeRun({ seedLo: 602, ticks: 600 });
  const b2 = await post(s, withMeta(r2, { persona: '养生型AI', simulatedAt: T + 40000 }), bot.token);
  assert.equal(b2.status, 200, b2.text);
  assert.equal(b2.json.session.restart60Rate, 1, '会话特征按虚拟时钟计算');
  assert.equal(b2.json.kills, 5, '复算结果不受 botMeta 影响');
  // 虚拟时钟不能倒退
  const r3 = makeRun({ seedLo: 603, ticks: 600 });
  const back = await post(s, withMeta(r3, { simulatedAt: T }), bot.token);
  assert.equal(back.status, 400);
  assert.equal(back.json.error.code, 'bad_bot_meta');
  // 不带 botMeta 的虚拟玩家上传照常（服务器时间）
  assert.equal((await post(s, { header: r3.header, replay: r3.replay }, bot.token)).status, 200);

  // 真人同样节奏（服务器时间相隔 1 小时）→ 不算 60 秒内再开
  const h1 = await post(s, { header: r1.header, replay: r1.replay }, human.token);
  assert.equal(h1.status, 200);
  clock.t += 3600000;
  const h2 = await post(s, { header: r2.header, replay: r2.replay }, human.token);
  assert.equal(h2.json.session.restart60Rate, 0);

  const lines = await exportLines(s);
  const botLines = lines.filter((l) => l.isBot);
  assert.equal(botLines.length, 3);
  assert.deepEqual(botLines[0].botMeta, { persona: '养生型AI', simulatedAt: T });
  assert.equal(botLines[0].createdAt, Date.UTC(2026, 11, 9, 4, 0, 0), '上传时间仍是服务器时间');
  assert.equal(botLines[1].session.clock, 'simulated');
  assert.equal(botLines[1].session.lastGapMs, 30000);
  assert.equal(botLines[1].session.restartedWithin60s, true);
  assert.equal(botLines[2].botMeta, null);
  assert.equal(botLines[2].session.clock, 'server');
  assert.ok(lines.filter((l) => !l.isBot).every((l) => l.botMeta === null));
  // 真人统计不含虚拟玩家
  const ins = await s.req('GET', '/api/insight');
  assert.equal(ins.json.humanRuns, 2);
  assert.equal(ins.json.botRuns, 3);
  assert.equal(s.app.store.banditAll().length, 0, '虚拟玩家不进汤普森计数');
});
