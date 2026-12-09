import test from 'node:test';
import assert from 'node:assert/strict';
import { gpaHundredths, dailyDate, dailySeed, isValidDate, previousDate, nextDayStart } from '../src/gpa.mjs';
import { validateNickname, validateHeader, decodeBase64Strict, queryInt } from '../src/validate.mjs';
import { canonicalBodyBytes, decodeReplayBody, encodeReplayBody, inputStats } from '../src/replay-format.mjs';
import { TokenBucketLimiter } from '../src/ratelimit.mjs';
import {
  computeRunFeatures, decodeExtWords, normalizeExtStats, updateProfile, updateSession, sessionFeatures, PERSONA_FEATURES,
} from '../src/features.mjs';
import { fnv1a32, validateUdnn, validatePatchParams } from '../src/models.mjs';
import { BetaBandit, createPrng, sampleBeta } from '../src/bandit.mjs';
import {
  bandScore, nearestPersona, synthesizeReward, validateInsightBody, Recommender, EASY_PRIORS,
} from '../src/recommend.mjs';
import { DEFAULT_TIERS } from '../src/tiers.mjs';
import { crossCheck, runFingerprint } from '../src/app.mjs';
import { makeReplayBytes, makeRun, makeUdnn } from './support/harness.mjs';

test('GPA 公式 floor(430n/(n+20))', () => {
  assert.equal(gpaHundredths(0), 0);
  assert.equal(gpaHundredths(1), 20); // 430/21 = 20.47
  assert.equal(gpaHundredths(20), 215);
  assert.equal(gpaHundredths(1000), 421); // 430000/1020 = 421.56
  assert.ok(gpaHundredths(1e9) <= 430);
});

test('每日种子：确定、按 UTC+8 日界、相邻日期不同', () => {
  const d = Date.UTC(2026, 11, 8, 15, 59, 59); // UTC 15:59 = 北京 23:59
  assert.equal(dailyDate(d), '2026-12-08');
  assert.equal(dailyDate(d + 1000), '2026-12-09'); // 北京 00:00
  assert.deepEqual(dailySeed('2026-12-08'), dailySeed('2026-12-08'));
  assert.notDeepEqual(dailySeed('2026-12-08'), dailySeed('2026-12-09'));
  const s = dailySeed('2026-12-08');
  assert.ok(Number.isInteger(s.seedLo) && s.seedLo >= 0 && s.seedLo <= 0xffffffff);
  assert.equal(previousDate('2026-03-01'), '2026-02-28');
  assert.equal(nextDayStart(d), d + 1000);
  assert.ok(isValidDate('2026-02-28') && !isValidDate('2026-02-30') && !isValidDate('x'));
});

test('昵称校验：长度、字符集、规范化', () => {
  assert.equal(validateNickname('  科大 小明 '), '科大 小明');
  assert.equal(validateNickname('Ａｌｉｃｅ'), 'Alice'); // NFKC
  for (const bad of ['', '   ', 'a'.repeat(17), '<script>', 'a\nb', 'a  b', 5, null, '😀']) {
    assert.throws(() => validateNickname(bad), (e) => e.code === 'bad_nickname', String(bad));
  }
  assert.equal(validateNickname('一二三四五六七八九十一二三四五六'), '一二三四五六七八九十一二三四五六');
});

test('回放头校验：合法通过，各类非法被拒', () => {
  const lim = { maxTicks: 72000 };
  const good = makeRun().header;
  const h = validateHeader({ ...good, junk: 'x' }, lim);
  assert.equal('junk' in h, false);
  assert.equal(validateHeader({ ...good, patchVersion: 0 }, lim).patchVersion, 6);
  const cases = [
    { v: 2 }, { mode: 'nope' }, { seedLo: -1 }, { seedHi: 2 ** 32 }, { students: 9 }, { fieldW: 10 },
    { flags: 8 }, { patchVersion: 3 }, { configHash: 1.5 }, { ticks: 72001 }, { endStatus: 4 },
    { clientKills: -1 }, { outcome: 'win' }, { outcome: 'abandon', endStatus: 2 }, { outcome: 'dead', endStatus: 0 },
    { flags: 4, studentModelHash: 0 },
  ];
  for (const c of cases) {
    assert.throws(() => validateHeader({ ...good, ...c }, lim), (e) => e.code === 'bad_header', JSON.stringify(c));
  }
  assert.throws(() => validateHeader(null, lim), (e) => e.code === 'bad_header');
});

test('base64 严格解码与大小上限', () => {
  const bytes = decodeBase64Strict(Buffer.from([1, 2, 3, 4, 5]).toString('base64'), 100);
  assert.deepEqual([...bytes], [1, 2, 3, 4, 5]);
  assert.throws(() => decodeBase64Strict('abc', 100), (e) => e.code === 'bad_replay');
  assert.throws(() => decodeBase64Strict('ab cd', 100), (e) => e.code === 'bad_replay');
  assert.throws(() => decodeBase64Strict('', 100), (e) => e.code === 'bad_replay');
  assert.throws(() => decodeBase64Strict(Buffer.alloc(200).toString('base64'), 100), (e) => e.code === 'replay_too_large');
});

test('queryInt', () => {
  const u = new URL('http://x/?a=5&b=zz&c=999');
  assert.equal(queryInt(u, 'a', { def: 1, min: 0, max: 10 }), 5);
  assert.equal(queryInt(u, 'missing', { def: 7, min: 0, max: 10 }), 7);
  assert.throws(() => queryInt(u, 'b', { def: 1, min: 0, max: 10 }), (e) => e.code === 'bad_query');
  assert.throws(() => queryInt(u, 'c', { def: 1, min: 0, max: 10 }), (e) => e.code === 'bad_query');
});

test('回放 body：编码/解码往返与畸形输入', () => {
  const runs = [{ count: 3, moveX: 1, moveY: -1, aimX: 0.5, aimY: 0, attacks: 2, aimValid: 1, perkChoice: 1, reinforceAdd: 0 },
    { count: 7, moveX: 0, moveY: 0 }];
  const back = decodeReplayBody(encodeReplayBody(runs));
  assert.equal(back.ok, true);
  assert.equal(back.ticks, 10);
  assert.equal(back.runs[0].attacks, 2);
  assert.equal(back.runs[0].perkChoice, 1);
  assert.equal(decodeReplayBody(new Uint8Array(21)).ok, false);
  assert.equal(decodeReplayBody(new Uint8Array(0)).ok, false);
  assert.equal(decodeReplayBody(new Uint8Array(22)).ok, false); // count=0
  const nan = encodeReplayBody([{ count: 1, moveX: NaN }]);
  assert.equal(decodeReplayBody(nan).ok, false);
  const st = inputStats(back.runs);
  assert.deepEqual([st.ticks, st.moveTicks, st.attackRequests, st.perkChoices], [10, 3, 3, [1]].map((x) => x));
});

test('去重指纹：游程切分、无效字段与可自由改写的头部字段不影响指纹；局本身不同则指纹不同', () => {
  const header = {
    v: 1, mode: 'daily', seedLo: 1, seedHi: 2, students: 3, fieldW: 960, fieldH: 720, flags: 1, patchVersion: 7,
    configHash: 99, studentModelHash: 0, bossModelHash: 0, ticks: 10, endStatus: 2, clientKills: 4, outcome: 'dead',
  };
  const runs = [{ count: 3, moveX: 1, moveY: -1, aimX: 0.5, aimY: 0, attacks: 2, aimValid: 1, perkChoice: 1, reinforceAdd: 0 },
    { count: 7, moveX: 0, moveY: 0 }];
  const fp = (h, r) => runFingerprint(h, decodeReplayBody(encodeReplayBody(r)).runs);
  const base = fp(header, runs);
  // 同一串逐 tick 输入换一种写法：拆游程、attacks==0 时塞瞄准值与 aimValid、-0、越界的 perkChoice
  const recoded = [runs[0], { count: 2, moveX: -0, moveY: 0, aimX: 0.7, aimY: 0.1, aimValid: 1 }, { count: 5, moveX: 0, moveY: -0, perkChoice: 9 }];
  assert.equal(fp(header, recoded), base);
  assert.equal(fp({ ...header, params: [['student.nn_mix_permille', 0]], mode: 'standard', clientKills: 9, outcome: 'abandon' }, runs), base);
  // 不同的局
  assert.notEqual(fp({ ...header, seedLo: 2 }, runs), base);
  assert.notEqual(fp({ ...header, configHash: 98 }, runs), base);
  assert.notEqual(fp(header, [{ ...runs[0], moveX: 0.5 }, runs[1]]), base);
  assert.notEqual(fp(header, [{ ...runs[0], count: 2 }, { ...runs[0], count: 1, attacks: 1 }, runs[1]]), base);
  // 规范化体：相邻相同记录合并
  assert.equal(canonicalBodyBytes(decodeReplayBody(encodeReplayBody(recoded)).runs).length, 2 * 24);
});

test('令牌桶：突发、耗尽、按时间回填、淘汰', () => {
  let t = 0;
  const lim = new TokenBucketLimiter({ capacity: 3, refillPerSec: 1, now: () => t, maxKeys: 4 });
  assert.ok(lim.take('a').ok && lim.take('a').ok && lim.take('a').ok);
  const r = lim.take('a');
  assert.equal(r.ok, false);
  assert.equal(r.retryAfterSec, 1);
  assert.equal(lim.blocked('a'), true);
  assert.ok(lim.take('b').ok, '不同键互不影响');
  t += 1500;
  assert.equal(lim.blocked('a'), false);
  assert.ok(lim.take('a').ok);
  t += 100000;
  assert.ok(lim.take('a').ok && lim.take('a').ok && lim.take('a').ok && !lim.take('a').ok, '回填不超过容量');
  for (let i = 0; i < 20; i++) lim.take(`k${i}`);
  assert.ok(lim.size <= 5, `键数应受限，实际 ${lim.size}`);
});

function fullExt(overrides = {}) {
  return {
    tick: 3600, perkPicks: 2, perkLevels: [0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0],
    patterns: [
      { accepted: 4, rejectedNoEnergy: 1, rejectedBusy: 0, rejectedGeometry: 0, bullets: 1, hits: 1, kills: 1, energySpent: 100 },
      { accepted: 1, rejectedNoEnergy: 0, rejectedBusy: 1, rejectedGeometry: 0, bullets: 1, hits: 1, kills: 1, energySpent: 50 },
      { accepted: 0, rejectedNoEnergy: 0, rejectedBusy: 0, rejectedGeometry: 0, bullets: 0, hits: 0, kills: 0, energySpent: 0 },
      { accepted: 1, rejectedNoEnergy: 0, rejectedBusy: 0, rejectedGeometry: 2, bullets: 1, hits: 1, kills: 1, energySpent: 50 },
    ],
    global: { moveTicks: 1800, energyFullIdleTicks: 360, bossHitsTaken: 3, nearestDistSum: 600000, nearestSamples: 3000 },
    ...overrides,
  };
}

test('每局特征：四招占比、拒绝率、距离、移动、空转、击倒/分钟、死亡时刻、强化偏好', () => {
  const ext = normalizeExtStats(fullExt());
  const f = computeRunFeatures({ ext, ticks: 3600, kills: 12, outcome: 'dead' });
  assert.equal(f.ringShare, 0.5);
  assert.equal(f.courseShare, 0.25);
  assert.equal(f.mineShare, 0);
  assert.equal(f.showerShare, 0.25);
  assert.equal(f.rejectRate, 4 / 10); // 拒绝 4（1+1+2），接受 6
  assert.equal(f.meanNearestDist, 200);
  assert.equal(f.moveShare, 0.5);
  assert.equal(f.idleFullShare, 0.1);
  assert.equal(f.killsPerMin, 12); // 3600 tick = 1 分钟
  assert.equal(f.deathSec, 60);
  assert.equal(f.perkAttack, 1); // 强化 4 与 6 都是进攻类
  assert.equal(f.perkSurvive, 0);
  assert.equal(f.abandoned, false);
  const ab = computeRunFeatures({ ext, ticks: 1800, kills: 3, outcome: 'abandon' });
  assert.equal(ab.deathSec, null);
  assert.equal(ab.abandoned, true);
});

test('每局特征：无扩展统计时退回输入序列；零分母不产生 NaN', () => {
  const dec = decodeReplayBody(makeReplayBytes(100));
  const f = computeRunFeatures({ ext: null, ticks: 100, kills: 0, outcome: 'dead', runs: dec.runs });
  assert.equal(f.moveShare, 0.51); // 前 50 tick 移动 + 带出招的第 51 tick
  assert.equal(f.ringShare, null);
  const z = computeRunFeatures({ ext: normalizeExtStats({ patterns: [], global: {} }), ticks: 0, kills: 0, outcome: 'dead' });
  for (const k of PERSONA_FEATURES) assert.ok(z[k] === null || Number.isFinite(z[k]), k);
});

test('normalizeExtStats：真实 decodeExtState 形状、snake_case/skills 旧别名与 §4.3 原始 384 字节缓冲', () => {
  const snake = normalizeExtStats({
    skills: [{ accepted: 2, rejected_no_energy: 3, energy_spent: 40, rejected_no_target: 1 }, {}, {}, {}],
    global: { move_ticks: 9, nearest_dist_sum: 10, nearest_samples: 2 },
  });
  assert.equal(snake.patterns[0].rejectedNoEnergy, 3);
  assert.equal(snake.patterns[0].rejectedNoTarget, 1);
  assert.equal(snake.global.moveTicks, 9);
  assert.equal(snake.global.firstBossHitTick, -1, '缺失记为 -1（无）');
  const buf = new ArrayBuffer(384);
  const dv = new DataView(buf);
  dv.setUint32(0, 0x55445831, true);
  dv.setUint32(1 * 4, 1, true); // 版本
  dv.setUint32(2 * 4, 384, true); // 字节数
  dv.setUint32(3 * 4, 600, true);
  dv.setUint32((32 + 8) * 4, 4, true); // 第 1 招 rejected_no_target
  dv.setUint32(86 * 4, 0xffffffff, true); // first_boss_hit_tick 无
  dv.setUint32(87 * 4, 321, true);
  dv.setUint32((32 + 7) * 4, 25, true); // 第 1 招 energy_spent
  dv.setUint32((32 + 12) * 4, 3, true); // 第 2 招 accepted
  dv.setUint32((18 + 4) * 4, 2, true); // 强化 4 等级 2
  dv.setUint32(80 * 4, 77, true); // move_ticks
  dv.setFloat32(84 * 4, 1234.5, true); // nearest_dist_sum
  dv.setUint32(85 * 4, 10, true);
  const raw = decodeExtWords(new Uint8Array(buf));
  assert.equal(raw.tick, 600);
  assert.equal(raw.patterns[0].energySpent, 25);
  assert.equal(raw.patterns[1].accepted, 3);
  assert.equal(raw.perkLevels[4], 2);
  assert.equal(raw.global.moveTicks, 77);
  assert.equal(raw.global.nearestDistSum, 1234.5);
  const norm = normalizeExtStats(new Uint8Array(buf));
  assert.equal(norm.global.nearestSamples, 10);
  assert.equal(norm.patterns[0].rejectedNoTarget, 4);
  assert.equal(norm.global.firstBossHitTick, -1);
  assert.equal(norm.global.lastKnockdownTick, 321);
  // 解码后的对象再规范化一次结果不变（服务器存的就是这个形状）
  assert.deepEqual(normalizeExtStats(norm), norm);
  assert.equal(decodeExtWords(new Uint8Array(100)), null);
  dv.setUint32(1 * 4, 2, true);
  assert.equal(decodeExtWords(new Uint8Array(buf)), null, '版本不符拒绝');
  assert.equal(normalizeExtStats(null), null);
});

test('滑动均值与会话特征（60 秒内再开局、弃局、连续局数）', () => {
  let p = null;
  p = updateProfile(p, { ringShare: 1, killsPerMin: 10 });
  p = updateProfile(p, { ringShare: 0, killsPerMin: null });
  assert.equal(p.n, 2);
  assert.equal(p.mean.ringShare, 0.5);
  assert.equal(p.mean.killsPerMin, 10, 'null 不更新');
  for (let i = 0; i < 30; i++) p = updateProfile(p, { ringShare: 0 });
  assert.ok(p.mean.ringShare < 0.01, '近期权重使均值贴近新行为');

  let s = null;
  // 第 1 局 60 秒，上传于 t=100s
  s = updateSession(s, { endAtMs: 100000, ticks: 3600, outcome: 'dead' });
  // 第 2 局 30 秒，上传于 t=160s → 开始于 130s，间隔 30s ≤ 60s
  s = updateSession(s, { endAtMs: 160000, ticks: 1800, outcome: 'abandon' });
  // 第 3 局 10 秒，上传于 t=1000s → 开始于 990s，间隔远大于 60s，但 ≤30 分钟 → 连续局数继续
  s = updateSession(s, { endAtMs: 1000000, ticks: 600, outcome: 'dead' });
  assert.equal(s.runs, 3);
  assert.equal(s.restarts60, 1);
  assert.equal(s.abandons, 1);
  assert.equal(s.streak, 3);
  // 第 4 局间隔超过 30 分钟 → 连续局数重置
  s = updateSession(s, { endAtMs: 1000000 + 3600000, ticks: 600, outcome: 'dead' });
  assert.equal(s.streak, 1);
  assert.equal(s.maxStreak, 3);
  const f = sessionFeatures(s);
  assert.equal(f.restart60Rate, 1 / 3);
  assert.equal(f.abandonRate, 0.25);
  assert.deepEqual(sessionFeatures(null), { restart60Rate: 0, abandonRate: 0, streak: 0, runs: 0 });
});

test('模型：FNV-1a 与 UDNN1 校验', () => {
  assert.equal(fnv1a32(new Uint8Array(0)), 0x811c9dc5);
  assert.equal(fnv1a32(new TextEncoder().encode('a')), 0xe40c292c); // 官方测试向量
  assert.equal(fnv1a32(new TextEncoder().encode('foobar')), 0xbf9cf968);
  const ok = makeUdnn({ role: 0 });
  assert.equal(validateUdnn(ok, 'student', 1 << 20).obsDim, 4);
  assert.throws(() => validateUdnn(ok, 'boss', 1 << 20), (e) => e.code === 'bad_model');
  assert.throws(() => validateUdnn(ok.slice(0, ok.length - 4), 'student', 1 << 20), (e) => e.code === 'bad_model');
  const badMagic = ok.slice();
  badMagic[0] = 0;
  assert.throws(() => validateUdnn(badMagic, 'student', 1 << 20), (e) => e.code === 'bad_model');
  const nan = ok.slice();
  new DataView(nan.buffer).setUint32(nan.length - 4, 0x7fc00000, true);
  assert.throws(() => validateUdnn(nan, 'student', 1 << 20), (e) => e.code === 'bad_model');
  assert.throws(() => validateUdnn(ok, 'student', 50), (e) => e.status === 413);
});

test('补丁参数校验：类型、重复、参数表边界', () => {
  const table = new Map([['ring.cost', { hardMin: 5, hardMax: 80, def: 25 }]]);
  assert.deepEqual(validatePatchParams([['ring.cost', 30]], table), [['ring.cost', 30]]);
  assert.throws(() => validatePatchParams([['ring.cost', 81]], table), (e) => e.code === 'bad_patch');
  assert.throws(() => validatePatchParams([['nope', 1]], table), (e) => e.code === 'bad_patch');
  assert.throws(() => validatePatchParams([['a', 1], ['a', 2]], null), (e) => e.code === 'bad_patch');
  assert.throws(() => validatePatchParams([['a', NaN]], null), (e) => e.code === 'bad_patch');
  assert.throws(() => validatePatchParams([], null), (e) => e.code === 'bad_patch');
  assert.deepEqual(validatePatchParams([['anything', 1]], null), [['anything', 1]]);
});

test('crossCheck：击倒数、tick、状态、配置哈希与模型哈希不符均拒绝', () => {
  const header = makeRun({ kills: 5, ticks: 600 }).header;
  const good = { ok: true, kills: 5, ticks: 600, endStatus: 2 };
  assert.equal(crossCheck(header, good, null), null);
  assert.equal(crossCheck(header, { ...good, kills: 4 }, null), 'result_mismatch');
  assert.equal(crossCheck(header, { ...good, ticks: 599 }, null), 'ticks_mismatch');
  assert.equal(crossCheck(header, { ...good, endStatus: 1 }, null), 'result_mismatch');
  assert.equal(crossCheck(header, { ...good, configHash: header.configHash }, null), null);
  assert.equal(crossCheck(header, { ...good, configHash: header.configHash + 1 }, null), 'config_hash_mismatch');
  // 扩展状态里的 configHash 是终局值（选强化后会变），不参与比较
  assert.equal(crossCheck(header, good, { configHash: header.configHash + 1 }), null);
  assert.equal(crossCheck(header, good, { studentModelHash: 5 }), 'model_hash_mismatch');
  assert.equal(crossCheck(header, { ...good, bossModelHash: 7 }, null), 'model_hash_mismatch');
});

// ---------------------------------------------------------------- 汤普森采样

test('Beta 采样：均值与方差接近理论值，PRNG 可复现', () => {
  const rng = createPrng(1);
  let sum = 0;
  const n = 20000;
  for (let i = 0; i < n; i++) sum += sampleBeta(2, 5, rng);
  assert.ok(Math.abs(sum / n - 2 / 7) < 0.01, `均值 ${sum / n}`);
  const a = createPrng(42);
  const b = createPrng(42);
  for (let i = 0; i < 5; i++) assert.equal(a(), b());
  // 小形状参数也能采样
  const v = sampleBeta(0.3, 0.3, createPrng(3));
  assert.ok(v >= 0 && v <= 1);
});

test('汤普森采样收敛：对已知偏好的模拟用户，遗憾下降并显著优于随机', () => {
  const p = [0.2, 0.35, 0.3, 0.8, 0.4, 0.25, 0.5, 0.15, 0.3]; // 9 个臂，臂 3 最优
  const best = Math.max(...p);
  const T = 2000;
  const regretFirst = [];
  const regretLast = [];
  const chosenBest = [];
  for (let seed = 1; seed <= 10; seed++) {
    const rng = createPrng(seed);
    const env = createPrng(1000 + seed);
    const bandit = new BetaBandit(p.length);
    let rFirst = 0;
    let rLast = 0;
    let bestLast = 0;
    for (let t = 0; t < T; t++) {
      const arm = bandit.select(rng);
      const reward = env() < p[arm] ? 1 : 0;
      bandit.update(arm, reward);
      const regret = best - p[arm];
      if (t < 200) rFirst += regret;
      if (t >= T - 200) { rLast += regret; if (arm === 3) bestLast += 1; }
    }
    regretFirst.push(rFirst);
    regretLast.push(rLast);
    chosenBest.push(bestLast / 200);
  }
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const randomRegret200 = 200 * (best - mean(p));
  assert.ok(mean(regretLast) < mean(regretFirst) * 0.5, `末段遗憾 ${mean(regretLast)} 应远小于首段 ${mean(regretFirst)}`);
  assert.ok(mean(regretLast) < randomRegret200 * 0.25, `末段遗憾应远小于随机策略的 ${randomRegret200}`);
  assert.ok(mean(chosenBest) > 0.8, `末段选中最优臂比例 ${mean(chosenBest)}`);
});

test('汤普森采样支持小数回报（隐式信号合成）', () => {
  const b = new BetaBandit(2);
  b.update(0, 0.25);
  b.update(0, 5); // 夹到 1
  b.update(1, -3); // 夹到 0
  assert.deepEqual(b.alpha, [1 + 0.25 + 1, 1]);
  assert.deepEqual(b.beta, [1 + 0.75, 2]);
});

test('回报合成：弃局为 0、目标区间满分、区间外衰减、继续游玩加分', () => {
  const band = [90, 300];
  assert.equal(bandScore(120, band), 1);
  assert.equal(bandScore(45, band), 0.5);
  assert.equal(bandScore(600, band), 0);
  assert.equal(bandScore(450, band), 0.5);
  assert.equal(synthesizeReward({ abandoned: true, deathSec: 120, continued: true }, band), 0);
  assert.ok(Math.abs(synthesizeReward({ abandoned: false, deathSec: 120, continued: false }, band) - 0.6) < 1e-12);
  assert.ok(Math.abs(synthesizeReward({ abandoned: false, deathSec: 120, continued: true }, band) - 1) < 1e-12);
});

test('最近质心画像：能还原与质心一致的画像，未下发时默认可用', () => {
  const insight = {
    centroids: {
      featureNames: ['killsPerMin', 'moveShare'], mean: [5, 0.5], std: [2, 0.2],
      centers: [[12, 0.9], [2, 0.2]],
    },
    personaNames: ['猛攻', '佛系'],
  };
  assert.equal(nearestPersona({ n: 5, mean: { killsPerMin: 11, moveShare: 0.8 } }, insight).name, '猛攻');
  const calm = nearestPersona({ n: 1, mean: { killsPerMin: 1, moveShare: 0.3 } }, insight);
  assert.equal(calm.name, '佛系');
  assert.equal(calm.provisional, true);
  const sum = Object.values(calm.scores).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 0.01);
  assert.equal(nearestPersona(null, insight).key, 'new');
  assert.equal(nearestPersona({ n: 3, mean: {} }, insight).key, 'new');
});

test('画像包校验', () => {
  const ok = {
    centroids: { featureNames: ['killsPerMin'], mean: [5], std: [2], centers: [[10], [1]] },
    personaNames: ['甲', '乙'], banditPriors: { 甲: { '0:0': [2, 3] } }, patternWeights: { ring: 1.2 },
  };
  assert.equal(validateInsightBody(ok).personaNames.length, 2);
  const bad = (patch) => assert.throws(() => validateInsightBody({ ...ok, ...patch }), (e) => e.code === 'bad_insight', JSON.stringify(patch));
  bad({ centroids: { featureNames: ['bogus'], centers: [[1]] } });
  bad({ centroids: { featureNames: ['killsPerMin'], centers: [[1, 2]] } });
  bad({ centroids: { featureNames: ['killsPerMin'], std: [0], centers: [[1]] } });
  bad({ personaNames: ['甲'] });
  bad({ personaNames: ['甲', '甲'] });
  bad({ banditPriors: { 甲: { a: [0, 1] } } });
  bad({ patternWeights: { x: 'y' } });
  assert.equal(validateInsightBody({ centroids: [new Array(PERSONA_FEATURES.length).fill(1)] }).personaNames[0], '画像1');
});

test('推荐可选臂：冷启动只有 t0；其余相对上一局最多升一档；默认先验向易档倾斜', () => {
  const tiers = DEFAULT_TIERS.map((t, i) => ({ ...t, studentModelHash: i === 0 ? null : 1000 + i }));
  const make = (last) => new Recommender({
    store: { lastStandardRun: () => last, kvGet: () => null, banditRows: () => [] },
    config: {}, rng: createPrng(1), now: () => 0, getTiers: () => tiers,
  });
  const ids = (last) => make(last).armsFor('p').map((a) => a.tier);
  assert.deepEqual(ids(null), ['t0']);
  assert.deepEqual(ids({ tier: 't0' }), ['t0', 't1']);
  assert.deepEqual(ids({ tier: null }), ['t0', 't1'], '配方未匹配档位按 t0 处理');
  assert.deepEqual(ids({ tier: 't2' }), ['t0', 't1', 't2', 't3']);
  assert.deepEqual(ids({ tier: 't4' }), ['t0', 't1', 't2', 't3', 't4']);
  const post = make(null)._posteriors('new', make(null).arms());
  assert.ok(post[0].alpha > post[2].alpha && post[1].alpha > post[3].alpha, 't0/t1 先验成功数更高');
  assert.ok(EASY_PRIORS.t0[0] >= EASY_PRIORS.t1[0] && EASY_PRIORS.t1[0] >= EASY_PRIORS.t2[0]);
});
