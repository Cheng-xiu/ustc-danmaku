// 端到端：真实 Wasm 打一局 → POST /api/runs → 工作线程里同一份 Wasm 复算 → 入榜；各种篡改全部被拒。
// 这里的“对局”是测试脚本驱动的脚本 Boss（AI 虚拟玩家），不是真人数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { fileURLToPath } from 'node:url';
import { ADMIN, startServer } from './support/harness.mjs';
import { copyWasm, loadCore, playRun, readAiModel } from './support/wasm-core.mjs';
import { VerifierPool } from '../src/verifier.mjs';
import { fnv1a32 } from '../src/models.mjs';
import { MIX_KEY } from '../src/rules.mjs';

const REAL_VERIFIER = fileURLToPath(new URL('../src/verifier-wasm.mjs', import.meta.url));
const PATCH7 = { version: 7, name: '端到端补丁', params: [['boss.hp', 4], ['ring.cost', 30]] };

const copy = copyWasm();
const skip = copy ? false : '没有 apps/web/public/wasm/demo-core.wasm（先运行 npm.cmd run build:wasm）';

const toBody = (replay) => ({ header: replay.header, replay: Buffer.from(replay.body).toString('base64') });
const post = (s, body, token) => s.req('POST', '/api/runs', { body, token });

async function setup(t, overrides = {}) {
  const s = await startServer({
    overrides: {
      verifierModule: REAL_VERIFIER, wasmPath: copy.wasmPath, wasmGluePath: copy.gluePath, verifyTimeoutMs: 30000,
      ...overrides,
    },
  });
  t.after(() => s.close());
  const put = await s.req('POST', '/api/admin/patches', { body: PATCH7, token: ADMIN });
  assert.equal(put.status, 201, put.text);
  const meta = (await s.req('GET', '/api/meta')).json;
  const core = await loadCore(copy);
  return { s, meta, core };
}

/** 按每日声明打一局（默认完全合规）。 */
function dailyRun(core, meta, o = {}) {
  const d = meta.daily;
  const mix = o.mix ?? d.tier.mixPermille;
  return playRun(core, {
    mode: 'daily', seedLo: d.seedLo, seedHi: d.seedHi, students: o.students ?? d.students, flags: o.flags ?? d.flags,
    patchVersion: o.patchVersion ?? 7, params: o.params ?? [...PATCH7.params, [MIX_KEY, mix]],
    headerParams: o.headerParams ?? [[MIX_KEY, mix]], aiTicks: o.aiTicks ?? 1800, maxTicks: o.maxTicks, models: o.models,
  });
}

test.after(() => copy?.cleanup());

test('端到端：真实回放 → 复算 → 入榜（每日榜与总榜），复算统计取自 decodeExtState', { skip }, async (t) => {
  const { s, meta, core } = await setup(t);
  assert.equal(meta.patch.version, 7);
  const p = await s.newPlayer('端到端同学');
  const { replay, summary, endState } = dailyRun(core, meta);
  assert.equal(replay.header.outcome, 'dead', '挂机的 Boss 应被击倒，得到完整的一局');
  const t0 = Date.now();
  const res = await post(s, toBody(replay), p.token);
  const ms = Date.now() - t0;
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.verified, true);
  assert.equal(res.json.kills, summary.kills);
  assert.equal(res.json.ticks, summary.tick);
  assert.equal(res.json.counted, true);
  assert.deepEqual(res.json.rank, { daily: 1, all: 1 });
  for (const scope of ['all', 'daily']) {
    const board = await s.req('GET', `/api/leaderboard?mode=daily&scope=${scope}`);
    assert.equal(board.json.entries.length, 1, scope);
    assert.equal(board.json.entries[0].kills, summary.kills);
    assert.equal(board.json.entries[0].patchVersion, 7);
  }
  // 导出里的扩展统计是复算出的真实形状
  const exp = await s.req('GET', '/api/admin/export', { token: ADMIN });
  const row = JSON.parse(exp.text.trim().split('\n')[0]);
  assert.equal(row.extStats.patterns.length, 4);
  assert.equal(row.extStats.perkPicks, endState.perkPicks);
  assert.deepEqual(row.extStats.patterns.map((x) => x.accepted), endState.patterns.map((x) => x.accepted));
  assert.equal(row.extStats.global.moveTicks, endState.global.moveTicks);
  assert.equal(row.extStats.global.lastKnockdownTick, endState.global.lastKnockdownTick);
  assert.ok(typeof row.features.ringShare === 'number' && typeof row.features.rejectRate === 'number');
  assert.ok(row.rulesKey.startsWith('daily|p7|'));
  t.diagnostic(`复算 ${summary.tick} tick、${summary.kills} 击倒，上传到响应 ${ms} ms（含 worker 冷启动）`);
});

test('端到端：篡改与不合规的上传全部被拒', { skip }, async (t) => {
  const { s, meta, core } = await setup(t);
  const p = await s.newPlayer('篡改同学');
  const good = dailyRun(core, meta);
  const reasonOf = async (replay) => {
    const r = await post(s, toBody(replay), p.token);
    assert.equal(r.status, 422, r.text);
    return r.json.error.reason;
  };

  // 1. 回放体篡改一字节：把某段有移动的记录的 moveX 改掉（不改游程长度，形状仍合法）
  const body = new Uint8Array(good.replay.body);
  let at = -1;
  for (let off = 0; off < body.length; off += 22) {
    const moveX = Buffer.from(body.buffer, body.byteOffset + off + 2, 4).readFloatLE(0);
    if (moveX !== 0) { at = off + 2 + 3; break; } // f32 最高字节（符号与指数）
  }
  assert.ok(at > 0, '应找到有移动的记录');
  body[at] ^= 0x80;
  const tampered = { header: good.replay.header, body };
  assert.ok(['result_mismatch', 'ticks_mismatch', 'step_rejected'].includes(await reasonOf(tampered)));

  // 2. 头部 configHash 改错
  assert.equal(await reasonOf({ ...good.replay, header: { ...good.replay.header, configHash: (good.replay.header.configHash ^ 1) >>> 0 } }),
    'config_hash_mismatch');

  // 3. header.params 改成“简单模式”（Boss 20 血），哈希也按简单模式自洽：每日一考不接受配方以外的参数
  const easy = dailyRun(core, meta, {
    params: [...PATCH7.params, [MIX_KEY, 0], ['boss.hp', 20]], headerParams: [[MIX_KEY, 0], ['boss.hp', 20]], maxTicks: 3000,
  });
  assert.equal(await reasonOf(easy.replay), 'params_not_allowed');
  // 3b. 同样的简单模式，但不在头部声明（客户端偷偷改补丁、哈希自洽）：服务器自己算的期望哈希不符
  const sneaky = dailyRun(core, meta, {
    params: [['boss.hp', 20], ['ring.cost', 30], [MIX_KEY, 0]], headerParams: [[MIX_KEY, 0]], maxTicks: 3000,
  });
  assert.equal(await reasonOf(sneaky.replay), 'config_hash_mismatch');

  // 4. 每日一考配置不符：学生数、flags、混合比例
  assert.equal(await reasonOf(dailyRun(core, meta, { students: 4 }).replay), 'daily_mismatch');
  assert.equal(await reasonOf(dailyRun(core, meta, { flags: 3 }).replay), 'daily_mismatch');
  assert.equal(await reasonOf(dailyRun(core, meta, { mix: 500 }).replay), 'daily_mismatch');

  // 5. 模型哈希不符：头部声称一个服务器库里没有的模型
  const student = readAiModel('student_a.udnn');
  const withModel = dailyRun(core, meta, { models: { student } });
  assert.equal(withModel.replay.header.studentModelHash, fnv1a32(student));
  assert.equal(await reasonOf(withModel.replay), 'daily_mismatch', '每日一考固定 t0（脚本学生），带学生模型即不符');

  // 被拒绝的局都没有入库，榜单为空；合规的那一局仍可上传
  assert.equal((await s.req('GET', '/api/leaderboard?mode=daily&scope=all')).json.entries.length, 0);
  const ok = await post(s, toBody(good.replay), p.token);
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.counted, true);

  // 6. 同一局换一种编码、以另一名玩家身份再传（回放经 GET /api/runs/:id 公开）：
  //    拆分游程 + 在 attacks==0 的记录里塞瞄准值 + 头部 params 重复一项——复算结果不变。
  //    H3 修订后去重口径是“同一玩家”：别人搬运来的有操作局照常入库但不入榜（copied_replay）；原作者换编码重传仍 409
  const thief = await s.newPlayer('搬运同学');
  const src = good.replay.body;
  const parts = [];
  let split = false;
  let poked = false;
  for (let off = 0; off < src.length; off += 22) {
    const run = src[off] | (src[off + 1] << 8);
    const rec = src.slice(off + 2, off + 22);
    if (!poked && rec[16] === 0) { rec[8] = 0x3f; rec[11] = 0x3f; poked = true; } // aimX ≈ 0.75，attacks=0 时无效
    if (!split && run >= 2) {
      split = true;
      parts.push([1, rec], [run - 1, rec]);
    } else parts.push([run, rec]);
  }
  assert.ok(split && poked);
  const recoded = new Uint8Array(parts.length * 22);
  parts.forEach(([n, rec], i) => { recoded[i * 22] = n & 0xff; recoded[i * 22 + 1] = n >> 8; recoded.set(rec, i * 22 + 2); });
  const stolen = { header: { ...good.replay.header, params: [[MIX_KEY, 0], [MIX_KEY, 0]] }, body: recoded };
  const copied = await post(s, toBody(stolen), thief.token);
  assert.equal(copied.status, 200, copied.text);
  assert.equal(copied.json.counted, false);
  assert.equal(copied.json.countedReason, 'copied_replay');
  assert.deepEqual(copied.json.rank, { daily: null, all: null });
  assert.equal((await s.req('GET', '/api/leaderboard?mode=daily&scope=all')).json.entries.length, 1);
  assert.equal((await post(s, toBody(stolen), thief.token)).status, 409, '同一玩家重复上传仍拒绝');
  const dup = await post(s, toBody(stolen), p.token);
  assert.equal(dup.status, 409, dup.text);
  assert.equal(dup.json.error.code, 'duplicate_run');
  assert.equal(dup.json.error.runId, ok.json.runId);
});

test('端到端：standard 模式学生 NN（按哈希取服务器库里的模型复算）；未知模型与错模型被拒', { skip }, async (t) => {
  const { s, core } = await setup(t);
  const p = await s.newPlayer('NN 同学');
  const studentA = readAiModel('student_a.udnn');
  const studentB = readAiModel('student_b.udnn');
  for (const m of [studentA, studentB]) {
    const up = await s.req('POST', '/api/admin/models?role=student&gen=0&name=test', { raw: m, token: ADMIN });
    assert.equal(up.status, 201, up.text);
  }
  const run = (models, seedLo) => playRun(core, {
    mode: 'standard', seedLo, seedHi: 1, students: 3, fieldW: 1120, fieldH: 617.1428833, flags: 5, patchVersion: 7,
    params: [...PATCH7.params, [MIX_KEY, 500]], headerParams: [[MIX_KEY, 500]], aiTicks: 2400, maxTicks: 30000, models,
  });
  const good = run({ student: studentA }, 99);
  const ok = await post(s, toBody(good.replay), p.token);
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.kills, good.summary.kills);
  assert.equal(ok.json.counted, false);
  assert.equal(ok.json.countedReason, 'no_leaderboard');

  // 头部声称一个库里没有的模型
  const unknown = { ...good.replay, header: { ...good.replay.header, studentModelHash: 12345 } };
  const r1 = await post(s, toBody(unknown), p.token);
  assert.equal(r1.json.error.reason, 'unknown_model');
  // 用模型 B 打的局，头部却写模型 A：服务器装入 A 复算，结果对不上
  const swapped = run({ student: studentB }, 100);
  const lie = { ...swapped.replay, header: { ...swapped.replay.header, studentModelHash: fnv1a32(studentA) } };
  const r2 = await post(s, toBody(lie), p.token);
  assert.equal(r2.status, 422, r2.text);
  t.diagnostic(`模型对调的拒绝原因：${r2.json.error.reason}`);
  // standard 只接受配方参数
  const extra = { ...good.replay, header: { ...good.replay.header, params: [[MIX_KEY, 500], ['boss.hp', 20]] } };
  assert.equal((await post(s, toBody(extra), p.token)).json.error.reason, 'params_not_allowed');
});

test('复算器单元：期望哈希拒绝自洽作弊头部；装入的模型哈希不符即拒；大量复算后 worker 仍正常', { skip }, async (t) => {
  const core = await loadCore(copy);
  const pool = new VerifierPool({
    modulePath: REAL_VERIFIER, workerData: { wasmPath: copy.wasmPath, gluePath: copy.gluePath }, timeoutMs: 30000,
  });
  t.after(() => pool.close());
  const serverParams = [...PATCH7.params];
  // 客户端头部 params 写“简单模式”，配置哈希也按它自洽
  const cheat = playRun(core, {
    mode: 'tutorial', seedLo: 5, seedHi: 6, students: 2, flags: 0, patchVersion: 7,
    params: [...serverParams, ['boss.hp', 20]], headerParams: [['boss.hp', 20]], aiTicks: 600, maxTicks: 600,
  });
  const job = (replay, extra = {}) => ({ header: replay.header, replayBytes: replay.body, serverParams, models: {}, ...extra });
  const rejected = await pool.verify(job(cheat.replay));
  assert.deepEqual(rejected, { ok: false, reason: 'config_hash_mismatch' });
  // 同一局，服务器认可这些参数时（serverParams 含 boss.hp 20）可以复算通过
  const fair = await pool.verify(job(cheat.replay, { serverParams: [...serverParams, ['boss.hp', 20]] }));
  assert.equal(fair.ok, true);
  assert.equal(fair.ticks, 600);

  // 模型：头部写 A 的哈希，服务器给的字节却是 B → model_hash_mismatch；没给字节 → unknown_model
  const a = readAiModel('student_a.udnn');
  const b = readAiModel('student_b.udnn');
  const nn = playRun(core, {
    mode: 'standard', seedLo: 8, seedHi: 0, students: 3, flags: 5, patchVersion: 7,
    params: [...serverParams, [MIX_KEY, 1000]], headerParams: [[MIX_KEY, 1000]], aiTicks: 900, maxTicks: 900,
    models: { student: a },
  });
  const nnParams = [...serverParams, [MIX_KEY, 1000]];
  assert.equal((await pool.verify(job(nn.replay, { serverParams: nnParams, models: { student: b } }))).reason, 'model_hash_mismatch');
  assert.equal((await pool.verify(job(nn.replay, { serverParams: nnParams, models: {} }))).reason, 'unknown_model');
  const nnOk = await pool.verify(job(nn.replay, { serverParams: nnParams, models: { student: a } }));
  assert.equal(nnOk.ok, true, JSON.stringify(nnOk));
  assert.equal(nnOk.studentModelHash, fnv1a32(a));
  // 上一个任务装过模型，下一个不带模型的任务不受残留影响（复算器先清槽）
  const after = await pool.verify(job(cheat.replay, { serverParams: [...serverParams, ['boss.hp', 20]] }));
  assert.equal(after.ok, true);
  assert.equal(after.studentModelHash, 0);
});
