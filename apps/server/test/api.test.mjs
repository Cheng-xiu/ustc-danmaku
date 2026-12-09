import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Buffer } from 'node:buffer';
import {
  ADMIN, makeDailyRun, makeRun, makeUdnn, startServer,
} from './support/harness.mjs';
import { HOOKS } from './support/fake-verifier.mjs';
import { dailyDate, dailySeed, gpaHundredths } from '../src/gpa.mjs';
import { fnv1a32 } from '../src/models.mjs';

const post = (s, body, token) => s.req('POST', '/api/runs', { body, token });

test('health / meta / 404 / 405 / CORS', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const h = await s.req('GET', '/api/health');
  assert.equal(h.status, 200);
  assert.equal(h.json.ok, true);
  assert.ok(h.json.rssBytes > 0);
  const m = await s.req('GET', '/api/meta');
  assert.equal(m.status, 200);
  assert.equal(m.json.patch, null);
  assert.deepEqual(m.json.models, { student: [], boss: [] });
  assert.equal(m.json.daily.date, dailyDate(Date.now()));
  const seed = dailySeed(m.json.daily.date);
  assert.equal(m.json.daily.seedLo, seed.seedLo);
  assert.equal(m.json.daily.seedHi, seed.seedHi);
  // 每日一考白名单声明（契约 §7）：固定 flags、学生数、档位（含模型哈希与 mix）
  assert.equal(m.json.daily.flags, 1);
  assert.equal(m.json.daily.students, 3);
  assert.deepEqual(m.json.daily.tier, { id: 't0', name: '第0届·旁听生', studentModelHash: null, mixPermille: 0 });
  assert.equal(m.json.daily.fieldW, 960);
  assert.equal(m.json.daily.fieldH, 720);
  // 契约 §6.1 档位表：t0..t4，未训练的档位 studentModelHash 为 null
  assert.deepEqual(m.json.tiers.map((x) => x.id), ['t0', 't1', 't2', 't3', 't4']);
  assert.deepEqual(m.json.tiers.map((x) => x.name), ['第0届·旁听生', '大一新生', '普通班', '学霸班', '卷王班']);
  assert.ok(m.json.tiers.every((x) => x.studentModelHash === null && Number.isInteger(x.mixPermille)));
  assert.ok(Math.abs(m.json.serverTime - Date.now()) < 5000);
  const nf = await s.req('GET', '/api/nope');
  assert.equal(nf.status, 404);
  assert.equal(nf.json.error.code, 'not_found');
  const mna = await s.req('DELETE', '/api/meta');
  assert.equal(mna.status, 405);
  assert.equal(mna.headers.get('allow'), 'GET');
  const pre = await s.req('OPTIONS', '/api/runs');
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), '*');
  assert.match(pre.headers.get('access-control-allow-headers'), /authorization/);
});

test('静态站点：根路径返回单文件 HTML、ETag、gzip、路径穿越与 404', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  mkdirSync(s.staticDir, { recursive: true });
  const html = `<!doctype html><title>t</title>${'x'.repeat(5000)}`;
  writeFileSync(join(s.staticDir, 'ustc-danmaku-endless.html'), html);
  writeFileSync(join(s.staticDir, 'a.js'), 'console.log(1)');
  writeFileSync(join(s.dir, 'secret.txt'), 'secret');
  const r = await s.req('GET', '/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
  assert.equal(r.text, html);
  const etag = r.headers.get('etag');
  const r304 = await s.req('GET', '/', { headers: { 'if-none-match': etag } });
  assert.equal(r304.status, 304);
  const gz = await fetch(`${s.base}/`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(gz.headers.get('content-encoding'), 'gzip');
  assert.equal(await gz.text(), html); // fetch 已自动解压；content-encoding 头证明走了 gzip 路径
  assert.equal((await s.req('GET', '/a.js')).status, 200);
  assert.equal((await s.req('GET', '/missing.js')).status, 404);
  for (const p of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/a.js%00.png']) {
    const raw = await s.req('GET', p);
    assert.ok(raw.status === 404 || raw.status === 400, `${p} -> ${raw.status}`);
    assert.ok(!raw.text.includes('secret'));
  }
  assert.equal((await s.req('POST', '/', { body: {} })).status, 405);
});

test('玩家注册：昵称校验、JSON 错误、体积上限、isBot', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const ok = await s.req('POST', '/api/players', { body: { nickname: '小明' } });
  assert.equal(ok.status, 201);
  assert.match(ok.json.playerId, /^p_[0-9a-f]{16}$/);
  assert.match(ok.json.token, /^dk_/);
  assert.equal(ok.json.nickname, '小明');
  for (const nickname of ['', 'x'.repeat(40), '<b>']) {
    const r = await s.req('POST', '/api/players', { body: { nickname } });
    assert.equal(r.status, 400);
    assert.equal(r.json.error.code, 'bad_nickname');
  }
  assert.equal((await s.req('POST', '/api/players', { raw: '{bad', headers: { 'content-type': 'application/json' } })).json.error.code, 'bad_json');
  assert.equal((await s.req('POST', '/api/players', { raw: '[]' })).json.error.code, 'bad_json');
  const big = await s.req('POST', '/api/players', { raw: JSON.stringify({ nickname: 'a', pad: 'x'.repeat(70000) }) });
  assert.equal(big.status, 413);
  assert.equal(big.json.error.code, 'body_too_large');
  assert.equal((await s.req('POST', '/api/players', { body: { nickname: 'x', isBot: 'yes' } })).status, 400);
  assert.equal((await s.req('POST', '/api/players', { body: { nickname: 'bot1', isBot: true } })).status, 201);
});

test('POST /api/runs：鉴权与头部/回放校验', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const run = makeRun();
  const body = { header: run.header, replay: run.replay };
  assert.equal((await post(s, body)).status, 401);
  assert.equal((await post(s, body, 'dk_badtoken_badtoken')).status, 401);
  const p = await s.newPlayer();
  const bad = async (patch, code, status = 400) => {
    const r = await post(s, { header: { ...run.header, ...patch }, replay: run.replay }, p.token);
    assert.equal(r.status, status, JSON.stringify(patch) + r.text);
    assert.equal(r.json.error.code, code);
  };
  await bad({ mode: 'nope' }, 'bad_header');
  await bad({ outcome: 'win' }, 'bad_header');
  await bad({ ticks: 599 }, 'verify_rejected', 422); // 与回放 tick 数不符
  await bad({ patchVersion: 99 }, 'verify_rejected', 422); // 库里没有这个补丁
  await bad({ studentModelHash: 12345 }, 'verify_rejected', 422); // 库里没有这个模型
  assert.equal((await post(s, { header: run.header, replay: '!!!' }, p.token)).json.error.code, 'bad_replay');
  assert.equal((await post(s, { header: run.header, replay: Buffer.from('abc').toString('base64') }, p.token)).json.error.reason, 'bad_replay');
  const huge = Buffer.alloc(s.config.replayMaxBytes + 1).toString('base64');
  const r413 = await post(s, { header: run.header, replay: huge }, p.token);
  assert.equal(r413.status, 413);
  const daily = makeRun({ mode: 'daily', seedLo: 1, seedHi: 2 });
  const rd = await post(s, { header: daily.header, replay: daily.replay }, p.token);
  assert.equal(rd.json.error.reason, 'bad_daily_seed');
  const dailyField = makeDailyRun({ fieldW: 1000 });
  assert.equal((await post(s, { header: dailyField.header, replay: dailyField.replay }, p.token)).json.error.reason, 'bad_daily_field');
  assert.ok(s.app.store.counters()['rejected:bad_replay'] >= 1);
});

test('POST /api/runs：假复算器的拒绝路径（配置哈希、击倒数不符、崩溃、超时后恢复）', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const p = await s.newPlayer();
  const send = (opts) => {
    const r = makeRun(opts);
    return post(s, { header: r.header, replay: r.replay }, p.token);
  };
  const cfg = await send({ seedLo: HOOKS.CONFIG_MISMATCH });
  assert.equal(cfg.status, 422);
  assert.equal(cfg.json.error.reason, 'config_hash_mismatch');
  const kills = await send({ seedLo: HOOKS.KILLS_MISMATCH, kills: 7 });
  assert.equal(kills.status, 422);
  assert.equal(kills.json.error.reason, 'result_mismatch');
  const thrown = await send({ seedLo: HOOKS.THROW });
  assert.equal(thrown.status, 422);
  assert.equal(thrown.json.error.reason, 'sim_error');
  const hang = await send({ seedLo: HOOKS.HANG });
  assert.equal(hang.status, 504);
  assert.equal(hang.json.error.code, 'verify_timeout');
  const after = await send({ seedLo: 4242 }); // 超时后 worker 重启，后续任务仍可复算
  assert.equal(after.status, 200);
  assert.equal(after.json.verified, true);
  // 被拒绝的局没有入库
  const board = await s.req('GET', '/api/leaderboard?mode=daily');
  assert.equal(board.json.entries.length, 0);
  assert.equal(s.app.store.insightCounts().humanRuns, 1);
});

test('复算器不可用时返回 503，而不是信任客户端', async (t) => {
  const s = await startServer({ overrides: { verifierModule: '/nonexistent/verifier.mjs' } });
  t.after(() => s.close());
  const p = await s.newPlayer();
  const r = makeRun();
  const res = await post(s, { header: r.header, replay: r.replay }, p.token);
  assert.equal(res.status, 503);
  assert.equal(res.json.error.code, 'verifier_unavailable');
  assert.ok(res.headers.get('retry-after'));
});

test('上传一局：响应字段、重复上传、弃局不入榜、回放可取回', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const p = await s.newPlayer('小红');
  const run = makeDailyRun({ kills: 20, ticks: 1200 });
  const res = await post(s, { header: run.header, replay: run.replay }, p.token);
  assert.equal(res.status, 200, res.text);
  const j = res.json;
  assert.equal(j.verified, true);
  assert.equal(j.kills, 20);
  assert.equal(j.gpaHundredths, gpaHundredths(20));
  assert.equal(j.ticks, 1200);
  assert.deepEqual(j.rank, { daily: 1, all: 1 });
  assert.equal(j.personalBest.isNew, true);
  assert.equal(j.personalBest.runId, j.runId);
  assert.ok(j.persona && typeof j.persona.name === 'string' && j.persona.id >= 0);
  assert.ok(j.recommendation.reason.includes('系统推荐'));
  assert.equal(j.recommendation.tier, 't0', '没有学生模型时只推荐 t0');

  const dup = await post(s, { header: run.header, replay: run.replay }, p.token);
  assert.equal(dup.status, 409);
  assert.equal(dup.json.error.code, 'duplicate_run');
  assert.equal(dup.json.error.runId, j.runId);

  const g = await s.req('GET', `/api/runs/${j.runId}`);
  assert.equal(g.status, 200);
  assert.equal(g.json.replay, run.replay);
  assert.equal(g.json.header.clientKills, 20);
  assert.equal(g.json.header.mode, 'daily');
  assert.equal((await s.req('GET', '/api/runs/99999')).status, 404);
  assert.equal((await s.req('GET', '/api/runs/abc')).status, 404);

  // 弃局：入库（行为数据）但不入榜
  const ab = makeDailyRun({ kills: 99, ticks: 300, outcome: 'abandon', seedLo: dailySeed(dailyDate(Date.now())).seedLo });
  const ra = await post(s, { header: ab.header, replay: ab.replay }, p.token);
  assert.equal(ra.status, 200, ra.text);
  assert.deepEqual(ra.json.rank, { daily: null, all: null });
  const board = await s.req('GET', '/api/leaderboard?mode=daily&scope=all');
  assert.equal(board.json.entries.length, 1);
  assert.equal(board.json.entries[0].kills, 20);
  assert.equal(s.app.store.insightCounts().humanAbandons, 1);
  // 个人最佳不被弃局覆盖
  assert.equal(ra.json.personalBest.runId, j.runId);
  assert.equal(ra.json.personalBest.isNew, false);
});

test('排行榜：击倒数降序、tick 升序、每人取最佳、机器人另榜、me、scope=daily', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const [a, b, c] = [await s.newPlayer('甲'), await s.newPlayer('乙'), await s.newPlayer('丙')];
  const bot = await s.newPlayer('机器人', { isBot: true });
  const submit = async (pl, kills, ticks, seedHi) => {
    const r = makeDailyRun({ kills, ticks });
    r.header.seedHi = seedHi ?? r.header.seedHi;
    const out = await post(s, { header: r.header, replay: r.replay }, pl.token);
    assert.equal(out.status, 200, out.text);
    return out.json;
  };
  await submit(a, 10, 900);
  await submit(b, 10, 600); // 同击倒数，用时更短 → 排在甲前面
  await submit(c, 30, 1500);
  await submit(a, 5, 100); // 甲的较差成绩不应替换最佳
  await submit(bot, 99, 300);
  const board = await s.req('GET', '/api/leaderboard?mode=daily&scope=all&limit=10', { token: a.token });
  assert.equal(board.status, 200);
  assert.deepEqual(board.json.entries.map((e) => e.nickname), ['丙', '乙', '甲']);
  assert.deepEqual(board.json.entries.map((e) => e.rank), [1, 2, 3]);
  assert.equal(board.json.entries[0].gpaHundredths, gpaHundredths(30));
  assert.equal(board.json.entries.every((e) => e.isBot === false), true);
  assert.equal(board.json.me.rank, 3);
  assert.equal(board.json.me.kills, 10);
  const lim = await s.req('GET', '/api/leaderboard?limit=2');
  assert.equal(lim.json.entries.length, 2);
  const bots = await s.req('GET', '/api/leaderboard?mode=daily&isBot=1');
  assert.deepEqual(bots.json.entries.map((e) => e.nickname), ['机器人']);
  assert.equal(bots.json.entries[0].isBot, true);
  const today = dailyDate(Date.now());
  const day = await s.req('GET', `/api/leaderboard?mode=daily&scope=daily&date=${today}`);
  assert.equal(day.json.entries.length, 3);
  const other = await s.req('GET', '/api/leaderboard?mode=daily&scope=daily&date=2020-01-01');
  assert.equal(other.json.entries.length, 0);
  for (const q of ['mode=classic', 'mode=zzz', 'scope=weekly', 'scope=daily&date=bad', 'limit=0', 'limit=1000']) {
    assert.equal((await s.req('GET', `/api/leaderboard?${q}`)).status, 400, q);
  }
  // 玩家的“我的排名”在榜单之外也能取到
  const miss = await s.req('GET', '/api/leaderboard?limit=1', { token: a.token });
  assert.equal(miss.json.entries.length, 1);
  assert.equal(miss.json.me.rank, 3);
  const duel = await s.req('GET', '/api/leaderboard?mode=duel');
  assert.equal(duel.status, 200);
  assert.deepEqual(duel.json.entries, []);
});

test('补丁：管理接口上传、鉴权、版本规则、参数表校验、公开读取与 diff', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const body = { version: 7, name: '补丁7', notes: '测试', params: [['ring.cost', 30], ['boss.hp', 12]], evidence: { n: 1 }, source: 'balance' };
  assert.equal((await s.req('POST', '/api/admin/patches', { body })).status, 403);
  assert.equal((await s.req('POST', '/api/admin/patches', { body, token: 'wrong-token-wrong' })).status, 403);
  const ok = await s.req('POST', '/api/admin/patches', { body, token: ADMIN });
  assert.equal(ok.status, 201, ok.text);
  assert.equal((await s.req('POST', '/api/admin/patches', { body, token: ADMIN })).json.error.code, 'patch_exists');
  for (const bad of [{ version: 6 }, { version: 1.5 }, { name: '' }, { params: [] }, { params: [['a', 'x']] }]) {
    const r = await s.req('POST', '/api/admin/patches', { body: { ...body, version: 8, ...bad }, token: ADMIN });
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  const list = await s.req('GET', '/api/patches');
  assert.equal(list.json.length, 1);
  assert.equal(list.json[0].version, 7);
  assert.deepEqual(list.json[0].params, [['ring.cost', 30], ['boss.hp', 12]]);
  assert.deepEqual(list.json[0].diff.map((d) => d.key), ['ring.cost', 'boss.hp']);
  assert.deepEqual(list.json[0].evidence, { n: 1 });
  assert.equal((await s.req('GET', '/api/meta')).json.patch.version, 7);
  // 提交使用该补丁的一局
  const p = await s.newPlayer();
  const r = makeRun({ patchVersion: 7 });
  assert.equal((await post(s, { header: r.header, replay: r.replay }, p.token)).status, 200);
});

test('补丁：提供参数表后校验键名与硬边界，diff 给出默认值', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'danmaku-pt-'));
  const table = join(dir, 'param-table.json');
  writeFileSync(table, JSON.stringify([
    { key: 'ring.cost', default: 25, hard_min: 5, hard_max: 80 },
    { key: 'boss.hp', default: 10, hard_min: 1, hard_max: 99 },
  ]));
  const s = await startServer({ overrides: { paramTablePath: table } });
  t.after(async () => { await s.close(); rmSync(dir, { recursive: true, force: true }); });
  const put = (params, version = 7) => s.req('POST', '/api/admin/patches', { body: { version, name: 'p', params }, token: ADMIN });
  assert.equal((await put([['nope.key', 1]])).status, 400);
  assert.equal((await put([['ring.cost', 81]])).status, 400);
  assert.equal((await put([['boss.hp', 0]])).status, 400);
  const ok = await put([['ring.cost', 30], ['boss.hp', 10]]);
  assert.equal(ok.status, 201);
  assert.equal(ok.json.validatedAgainstParamTable, true);
  const diff = (await s.req('GET', '/api/patches')).json[0].diff;
  assert.deepEqual(diff, [{ key: 'ring.cost', from: 25, to: 30 }], '与默认值相同的参数不进 diff');
});

test('模型：上传校验、去重、meta 列出、字节原样取回', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const model = makeUdnn({ role: 0 });
  const q = '/api/admin/models?role=student&gen=3&name=g3';
  assert.equal((await s.req('POST', q, { raw: model })).status, 403);
  const up = await s.req('POST', q, { raw: model, token: ADMIN });
  assert.equal(up.status, 201, up.text);
  assert.equal(up.json.hash, fnv1a32(model));
  const dup = await s.req('POST', q, { raw: model, token: ADMIN });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.duplicate, true);
  assert.equal(dup.json.id, up.json.id);
  assert.equal((await s.req('POST', '/api/admin/models?role=boss', { raw: model, token: ADMIN })).json.error.code, 'bad_model');
  assert.equal((await s.req('POST', '/api/admin/models?role=nope', { raw: model, token: ADMIN })).status, 400);
  assert.equal((await s.req('POST', q, { raw: Buffer.from('not a model at all, definitely'), token: ADMIN })).json.error.code, 'bad_model');
  const tooBig = await s.req('POST', q, { raw: Buffer.alloc(s.config.modelMaxBytes + 1), token: ADMIN });
  assert.equal(tooBig.status, 413);
  const meta = await s.req('GET', '/api/meta');
  assert.equal(meta.json.models.student.length, 1);
  assert.equal(meta.json.models.student[0].gen, 3);
  assert.equal(meta.json.models.student[0].hash, fnv1a32(model));
  assert.equal(meta.json.models.boss.length, 0);
  const got = await s.req('GET', `/api/models/${up.json.id}`);
  assert.equal(got.status, 200);
  assert.deepEqual(new Uint8Array(got.buf), model);
  assert.equal((await s.req('GET', '/api/models/999')).status, 404);
  assert.equal((await s.req('GET', `/api/models/${up.json.id}`, { headers: { 'if-none-match': got.headers.get('etag') } })).status, 304);
  // 使用该模型的回放可被接受；伪造的哈希被拒
  const p = await s.newPlayer();
  const r = makeRun({ flags: 5, studentModelHash: fnv1a32(model), params: [['student.nn_mix_permille', 300]] });
  const ok = await post(s, { header: r.header, replay: r.replay }, p.token);
  assert.equal(ok.status, 200, ok.text);
  const r2 = makeRun({ flags: 5, studentModelHash: (fnv1a32(model) ^ 1) >>> 0, seedLo: 9 });
  assert.equal((await post(s, { header: r2.header, replay: r2.replay }, p.token)).json.error.reason, 'unknown_model');
});

test('管理接口：未设置 ADMIN_TOKEN 时全部 403；错误令牌反复尝试后被限流', async (t) => {
  const s = await startServer({ env: { ADMIN_TOKEN: '' } });
  t.after(() => s.close());
  for (const [m, path] of [['POST', '/api/admin/patches'], ['POST', '/api/admin/models?role=student'], ['GET', '/api/admin/export'], ['POST', '/api/admin/insight'], ['POST', '/api/admin/tiers']]) {
    const r = await s.req(m, path, { body: m === 'POST' ? {} : undefined, token: ADMIN });
    assert.equal(r.status, 403, path);
    assert.equal(r.json.error.code, 'admin_disabled');
  }
  const s2 = await startServer({ overrides: { rateLimits: { ipAdminFail: { capacity: 3, refillPerSec: 0.001 } } } });
  t.after(() => s2.close());
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await s2.req('GET', '/api/admin/export', { token: 'guess-guess-guess' })).status);
  assert.deepEqual(codes, [403, 403, 403, 429, 429, 429]);
  // 被限流期间即使令牌正确也不放行（防止暴力猜测后一击命中）
  assert.equal((await s2.req('GET', '/api/admin/export', { token: ADMIN })).status, 429);
});

test('限流：IP 通用桶、runs 桶，429 带 Retry-After', async (t) => {
  const s = await startServer({ overrides: { rateLimits: { ipGeneral: { capacity: 5, refillPerSec: 0.001 } } } });
  t.after(() => s.close());
  const codes = [];
  for (let i = 0; i < 8; i++) codes.push((await s.req('GET', '/api/health')).status);
  assert.deepEqual(codes, [200, 200, 200, 200, 200, 429, 429, 429]);
  const r = await s.req('GET', '/api/health');
  assert.equal(r.json.error.code, 'rate_limited');
  assert.ok(Number(r.headers.get('retry-after')) >= 1);

  const s2 = await startServer({ overrides: { rateLimits: { ipPlayers: { capacity: 2, refillPerSec: 0.001 } } } });
  t.after(() => s2.close());
  assert.equal((await s2.req('POST', '/api/players', { body: { nickname: 'a' } })).status, 201);
  assert.equal((await s2.req('POST', '/api/players', { body: { nickname: 'b' } })).status, 201);
  assert.equal((await s2.req('POST', '/api/players', { body: { nickname: 'c' } })).status, 429);

  const s3 = await startServer({ overrides: { rateLimits: { tokenRuns: { capacity: 2, refillPerSec: 0.001 } } } });
  t.after(() => s3.close());
  const p = await s3.newPlayer();
  const sts = [];
  for (let i = 0; i < 4; i++) {
    const run = makeRun({ seedLo: 100 + i });
    sts.push((await post(s3, { header: run.header, replay: run.replay }, p.token)).status);
  }
  assert.deepEqual(sts, [200, 200, 429, 429]);
});

test('洞察与导出：真人与机器人分开计数；NDJSON 导出；管理端下发画像包', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const human = await s.newPlayer('真人');
  const bot = await s.newPlayer('虚拟玩家', { isBot: true });
  for (let i = 0; i < 2; i++) {
    const r = makeRun({ kills: 4 + i, seedLo: 10 + i });
    assert.equal((await post(s, { header: r.header, replay: r.replay }, human.token)).status, 200);
  }
  const rb = makeRun({ kills: 9, seedLo: 20 });
  assert.equal((await post(s, { header: rb.header, replay: rb.replay }, bot.token)).status, 200);
  const rab = makeRun({ outcome: 'abandon', ticks: 100, kills: 0, seedLo: 21 });
  assert.equal((await post(s, { header: rab.header, replay: rab.replay }, human.token)).status, 200);

  const ins = await s.req('GET', '/api/insight');
  assert.equal(ins.status, 200);
  assert.equal(ins.json.players, 1);
  assert.equal(ins.json.humanRuns, 3);
  assert.equal(ins.json.botRuns, 1);
  assert.equal(ins.json.humanAbandons, 1);
  assert.equal(ins.json.bots.players, 1);
  assert.equal(ins.json.bots.runs, 1);
  assert.ok(ins.json.patternShare.skills.ring >= 0);
  assert.equal(Object.values(ins.json.personaShare).reduce((a, b) => a + b, 0), 1);
  assert.equal(ins.json.personaSource, 'default');

  assert.equal((await s.req('GET', '/api/admin/export')).status, 403);
  const exp = await s.req('GET', '/api/admin/export', { token: ADMIN });
  assert.equal(exp.status, 200);
  assert.match(exp.headers.get('content-type'), /ndjson/);
  const lines = exp.text.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 4);
  assert.equal(lines.filter((l) => l.isBot).length, 1);
  assert.ok(lines[0].header && lines[0].extStats && lines[0].features && lines[0].session);
  assert.equal(lines[0].features.ticks, 600);
  assert.equal((await s.req('GET', `/api/admin/export?since=${Date.now() + 100000}`, { token: ADMIN })).text.trim(), '');
  assert.equal((await s.req('GET', '/api/admin/export?since=zzz', { token: ADMIN })).status, 400);

  const bundle = {
    centroids: { featureNames: ['killsPerMin', 'moveShare'], mean: [5, 0.5], std: [2, 0.2], centers: [[12, 0.9], [2, 0.2]] },
    personaNames: ['猛攻', '佛系'], patternWeights: { ring: 1.5 },
  };
  assert.equal((await s.req('POST', '/api/admin/insight', { body: bundle })).status, 403);
  assert.equal((await s.req('POST', '/api/admin/insight', { body: { ...bundle, personaNames: ['a'] }, token: ADMIN })).status, 400);
  const up = await s.req('POST', '/api/admin/insight', { body: bundle, token: ADMIN });
  assert.equal(up.status, 200, up.text);
  const ins2 = await s.req('GET', '/api/insight');
  assert.equal(ins2.json.personaSource, 'lab');
  assert.deepEqual(ins2.json.patternWeights, { ring: 1.5 });
  assert.deepEqual(Object.keys(ins2.json.personaShare).every((k) => ['猛攻', '佛系'].includes(k)), true);
});

test('在线推荐：需要令牌；同一推荐在有效期内稳定；原因为中文并标注默认画像；有模型后才出现 NN 混合臂', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  assert.equal((await s.req('GET', '/api/recommend')).status, 401);
  const p = await s.newPlayer();
  const r1 = await s.req('GET', '/api/recommend', { token: p.token });
  assert.equal(r1.status, 200);
  assert.ok(['tier', 'mix', 'reason', 'arm'].every((k) => k in r1.json));
  assert.equal(r1.json.mix, 0, '服务器没有学生模型时只推荐混合比例 0');
  assert.match(r1.json.reason, /系统推荐/);
  assert.match(r1.json.reason, /内置默认/);
  assert.match(r1.json.reason, /手动更改/);
  const r2 = await s.req('GET', '/api/recommend', { token: p.token });
  assert.equal(r2.json.arm, r1.json.arm);

  const model = makeUdnn({ role: 0 });
  await s.req('POST', '/api/admin/models?role=student&gen=1', { raw: model, token: ADMIN });
  // 只上传模型、不把它挂到档位上：仍只推荐 t0
  const q0 = await s.newPlayer('挂档前');
  assert.equal((await s.req('GET', '/api/recommend', { token: q0.token })).json.tier, 't0');
  // 档位表：校验、鉴权、引用不存在的模型被拒
  const setTiers = (tiers, token = ADMIN) => s.req('POST', '/api/admin/tiers', { body: { tiers }, token });
  assert.equal((await setTiers([{ id: 't2', studentModelHash: fnv1a32(model) }], null)).status, 403);
  assert.equal((await setTiers([{ id: 't9' }])).json.error.code, 'bad_tiers');
  assert.equal((await setTiers([{ id: 't0', studentModelHash: fnv1a32(model) }])).json.error.code, 'bad_tiers');
  assert.equal((await setTiers([{ id: 't1', name: '改名' }])).json.error.code, 'bad_tiers');
  assert.equal((await setTiers([{ id: 't2', studentModelHash: 12345 }])).json.error.code, 'unknown_model');
  const set = await setTiers([{ id: 't2', studentModelHash: fnv1a32(model), mixPermille: 500 }]);
  assert.equal(set.status, 200, set.text);
  const meta = await s.req('GET', '/api/meta');
  assert.equal(meta.json.tiers.find((x) => x.id === 't2').studentModelHash, fnv1a32(model));
  assert.equal(meta.json.tiers.find((x) => x.id === 't3').studentModelHash, null, '未挂模型的档位仍为“尚未训练”');
  const mixes = new Set();
  const tiersSeen = new Set();
  for (let i = 0; i < 40; i++) {
    const q = await s.newPlayer(`玩家${i}`);
    const rec = (await s.req('GET', '/api/recommend', { token: q.token })).json;
    mixes.add(rec.mix);
    tiersSeen.add(rec.tier);
    if (i === 0) assert.match(rec.reason, /第一次玩先从旁听生开始/);
  }
  // 冷启动（没有已复算的 standard 局）一律推荐 t0，即使 t2 已有模型
  assert.deepEqual([...mixes], [0]);
  assert.deepEqual([...tiersSeen], ['t0']);
  await s.req('POST', '/api/admin/insight', {
    token: ADMIN,
    body: { centroids: [new Array(13).fill(1)], personaNames: ['唯一画像'] },
  });
  const q = await s.newPlayer('校准后');
  const r3 = await s.req('GET', '/api/recommend', { token: q.token });
  assert.doesNotMatch(r3.json.reason, /内置默认/);
});

test('新手保护：冷启动只推 t0；打过 t0 局后最多升到 t1，不跳档', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const setTiers = (tiers) => s.req('POST', '/api/admin/tiers', { body: { tiers }, token: ADMIN });
  const hashes = {};
  for (const [id, fill] of [['t1', 0.1], ['t2', 0.2], ['t3', 0.3]]) {
    const bytes = makeUdnn({ role: 0, fill });
    await s.req('POST', `/api/admin/models?role=student&gen=${id.slice(1)}`, { raw: bytes, token: ADMIN });
    hashes[id] = fnv1a32(bytes);
  }
  const set = await setTiers(['t1', 't2', 't3'].map((id) => ({ id, studentModelHash: hashes[id] })));
  assert.equal(set.status, 200, set.text);
  const seen = new Set();
  for (let i = 0; i < 40; i++) {
    const q = await s.newPlayer(`冷启动${i}`);
    seen.add((await s.req('GET', '/api/recommend', { token: q.token })).json.tier);
  }
  assert.deepEqual([...seen], ['t0'], '没有已复算 standard 局的玩家恒推 t0');
  const after = new Set();
  for (let i = 0; i < 40; i++) {
    const q = await s.newPlayer(`老手${i}`);
    const run = makeRun({ ticks: 7200, kills: 6, seedLo: 500 + i }); // t0 脚本学生局
    assert.equal((await post(s, { header: run.header, replay: run.replay }, q.token)).status, 200);
    const rec = (await s.req('GET', '/api/recommend', { token: q.token })).json;
    after.add(rec.tier);
    assert.doesNotMatch(rec.reason, /第一次玩先从旁听生/);
    assert.match(rec.reason, /手动更改/);
  }
  assert.ok([...after].every((x) => x === 't0' || x === 't1'), `上一局 t0 时最多推 t1：${[...after]}`);
  assert.ok(after.has('t1'), '先验倾斜但不封死：应能探索到 t1');
});

test('第三环闭环：推荐挂到 standard 局，下一局 60 秒内再开 → 回报结算并更新汤普森计数', async (t) => {
  const clock = { t: Date.now() };
  const s = await startServer({ deps: { now: () => clock.t } });
  t.after(() => s.close());
  const p = await s.newPlayer();
  const rec1 = await s.req('GET', '/api/recommend', { token: p.token });
  const run1 = makeRun({ ticks: 3600, kills: 8, seedLo: 31 }); // 60 秒，死亡时刻落在 [90,300] 之外的前端
  const out1 = await post(s, { header: run1.header, replay: run1.replay }, p.token);
  assert.equal(out1.status, 200, out1.text);
  assert.ok(out1.json.recommendation.arm);
  // 此时第一条推荐已挂接到第 1 局，尚未结算
  assert.equal(s.app.store.banditAll().length, 0);
  assert.equal(s.app.store.recAttached(p.playerId).arm, rec1.json.arm);
  clock.t += 20000;
  const run2 = makeRun({ ticks: 6000, kills: 30, seedLo: 32 }); // 100 秒；开始于 t1+20s-100s... 上传时刻 − 局长 ≤ 上一局结束 + 60s
  const out2 = await post(s, { header: run2.header, replay: run2.replay }, p.token);
  assert.equal(out2.status, 200, out2.text);
  const rows = s.app.store.banditAll();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].persona, 'new');
  assert.equal(rows[0].arm, rec1.json.arm);
  assert.equal(rows[0].pulls, 1);
  // 回报 = 0.6 × (60/90) + 0.4（再开局）= 0.8
  assert.ok(Math.abs(rows[0].obs_a - 0.8) < 1e-9, `obs_a=${rows[0].obs_a}`);
  assert.ok(Math.abs(rows[0].obs_b - 0.2) < 1e-9);
  // 第 2 局挂接的是第 1 局响应里发的新推荐；很久没有下一局 → 过期结算为“没继续”
  clock.t += 30 * 60000;
  await s.req('GET', '/api/recommend', { token: p.token });
  const after = s.app.store.banditAll();
  assert.equal(after.reduce((a, r) => a + r.pulls, 0), 2);
  const second = after.find((r) => r.persona !== 'new');
  assert.ok(second, '第二条推荐的臂应有计数');
  assert.ok(Math.abs(second.obs_a - 0.6) < 1e-9, `obs_a=${second.obs_a}`); // 100 秒落在 [90,300] 内 → 0.6，未继续无加成
});

test('弃局回报为 0；非 standard 模式不挂接推荐', async (t) => {
  const clock = { t: Date.now() };
  const s = await startServer({ deps: { now: () => clock.t } });
  t.after(() => s.close());
  const p = await s.newPlayer();
  const rec = await s.req('GET', '/api/recommend', { token: p.token });
  const dailyRun = makeDailyRun({ kills: 3, seedLo: dailySeed(dailyDate(clock.t)).seedLo });
  assert.equal((await post(s, { header: dailyRun.header, replay: dailyRun.replay }, p.token)).status, 200);
  assert.equal(s.app.store.recAttached(p.playerId), null);
  assert.equal(s.app.store.recOpen(p.playerId).arm, rec.json.arm, 'daily 局不消耗推荐');
  const ab = makeRun({ outcome: 'abandon', ticks: 3000, kills: 1, seedLo: 77 });
  assert.equal((await post(s, { header: ab.header, replay: ab.replay }, p.token)).status, 200);
  clock.t += 15 * 60000;
  await s.req('GET', '/api/recommend', { token: p.token });
  const row = s.app.store.banditAll().find((r) => r.arm === rec.json.arm);
  assert.equal(row.obs_a, 0);
  assert.equal(row.obs_b, 1);
});

test('优雅退出：close 可重复调用且释放端口与数据库', async () => {
  const s = await startServer();
  await s.newPlayer();
  await s.app.close();
  await s.app.close();
  await assert.rejects(fetch(`${s.base}/api/health`));
  const { rmSync } = await import('node:fs');
  rmSync(s.dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 验证代理补充（缺陷回归）

test('畸形请求路径返回 400/404，而不是 500', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const raw = async (target) => {
    // fetch 会规范化 URL，这里用原始 HTTP 请求发送畸形目标
    const { connect } = await import('node:net');
    return new Promise((resolve, reject) => {
      const sock = connect(s.app.address().port, '127.0.0.1');
      let data = '';
      sock.on('data', (d) => { data += d; });
      sock.on('close', () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1])));
      sock.on('error', reject);
      sock.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    });
  };
  assert.equal(await raw('//'), 404);
  assert.equal(await raw('http://'), 400);
  assert.equal(await raw('/api/runs/%E0%A4%A'), 400);
  assert.equal(await raw('/api/models/%ZZ'), 400);
  assert.equal(await raw('/%ZZ'), 404);
  assert.equal(await raw('//api/health'), 404);
  assert.equal(await raw('/api/health'), 200);
});

test('每日榜只收“当前补丁”的局：旧补丁的局入库但不入榜并说明原因', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const p = await s.newPlayer('补丁同学');
  // 无补丁时当前版本为 6
  const r6 = makeDailyRun({ kills: 4, patchVersion: 6 });
  const a = await post(s, { header: r6.header, replay: r6.replay }, p.token);
  assert.equal(a.json.counted, true);
  assert.equal(a.json.rank.daily, 1);
  // 发布补丁 7 之后，补丁 6 的局不再入榜
  const put = await s.req('POST', '/api/admin/patches', { body: { version: 7, name: 'p7', params: [['boss.hp', 10]] }, token: ADMIN });
  assert.equal(put.status, 201);
  const stale = makeDailyRun({ kills: 40, ticks: 700, patchVersion: 6 });
  const b = await post(s, { header: stale.header, replay: stale.replay }, p.token);
  assert.equal(b.status, 200);
  assert.equal(b.json.counted, false);
  assert.equal(b.json.countedReason, 'patch_outdated');
  assert.deepEqual(b.json.rank, { daily: null, all: null });
  const cur = makeDailyRun({ kills: 6, ticks: 800, patchVersion: 7 });
  const c = await post(s, { header: cur.header, replay: cur.replay }, p.token);
  assert.equal(c.json.counted, true);
  const board = await s.req('GET', '/api/leaderboard?mode=daily&scope=all');
  assert.equal(board.json.entries.length, 1);
  assert.equal(board.json.entries[0].kills, 6, '40 击倒的旧补丁局不得入榜');
});

test('机器人的局不更新汤普森计数（默认），真人的局照常更新', async (t) => {
  const clock = { t: Date.now() };
  const s = await startServer({ deps: { now: () => clock.t } });
  t.after(() => s.close());
  const bot = await s.newPlayer('虚拟玩家甲', { isBot: true });
  await s.req('GET', '/api/recommend', { token: bot.token });
  const b1 = makeRun({ ticks: 3600, kills: 8, seedLo: 41 });
  assert.equal((await post(s, { header: b1.header, replay: b1.replay }, bot.token)).status, 200);
  clock.t += 20000;
  const b2 = makeRun({ ticks: 6000, kills: 9, seedLo: 42 });
  assert.equal((await post(s, { header: b2.header, replay: b2.replay }, bot.token)).status, 200);
  clock.t += 30 * 60000;
  await s.req('GET', '/api/recommend', { token: bot.token });
  assert.equal(s.app.store.banditAll().length, 0, '机器人不应让真人推荐的后验变化');
  assert.equal(s.app.store.recAttached(bot.playerId), null);
});
