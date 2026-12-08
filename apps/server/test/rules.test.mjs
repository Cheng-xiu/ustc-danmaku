import test from 'node:test';
import assert from 'node:assert/strict';
import { dailyDeclaration, dailyRulesKey, resolveRunRules, MIX_KEY } from '../src/rules.mjs';
import { DEFAULT_TIERS, validateTiers, effectiveTiers } from '../src/tiers.mjs';
import { dailySeed, previousDate } from '../src/gpa.mjs';
import { makeRun } from './support/harness.mjs';

const today = '2026-12-09';
const patch7 = { version: 7, params: [['boss.hp', 4]] };
const t2 = { id: 't2', name: '普通班', studentModelHash: 777, mixPermille: 500 };
const declFor = (tier) => (date) => dailyDeclaration({ date, tier, students: 3, patchVersion: 7 });
const resolve = (header, { patch = patch7, tier = DEFAULT_TIERS[0], current = 7 } = {}) => resolveRunRules({
  header, patch, currentPatchVersion: current, today, declFor: declFor(tier),
});
const daily = (opts = {}) => {
  const seed = dailySeed(opts.date ?? today);
  return makeRun({ mode: 'daily', seedLo: seed.seedLo, seedHi: seed.seedHi, patchVersion: 7, ...opts }).header;
};

test('规则：classic 只收 cfg6 原规则', () => {
  const ok = resolve(makeRun({ mode: 'classic' }).header, { patch: null });
  assert.deepEqual(ok, { ok: true, serverParams: [], rulesKey: null, dailyDate: null });
  assert.equal(resolve(makeRun({ mode: 'classic', flags: 1 }).header, { patch: null }).reason, 'bad_flags');
  assert.equal(resolve(makeRun({ mode: 'classic', patchVersion: 7 }).header).reason, 'bad_patch_for_mode');
  assert.equal(resolve(makeRun({ mode: 'classic', params: [[MIX_KEY, 0]] }).header, { patch: null }).reason, 'params_not_allowed');
});

test('规则：standard 必开强化、不开增援，只接受配方参数（混合比例）', () => {
  const r = resolve(makeRun({ mode: 'standard', patchVersion: 7, params: [[MIX_KEY, 300]] }).header);
  assert.deepEqual(r.serverParams, [['boss.hp', 4], [MIX_KEY, 300]]);
  assert.equal(resolve(makeRun({ mode: 'standard', flags: 0 }).header).reason, 'bad_flags');
  assert.equal(resolve(makeRun({ mode: 'standard', flags: 3 }).header).reason, 'bad_flags');
  assert.equal(resolve(makeRun({ mode: 'standard', flags: 5, studentModelHash: 0 }).header).reason, 'bad_flags');
  for (const params of [[['boss.hp', 20]], [[61, 300]], [[MIX_KEY, 1001]], [[MIX_KEY, 1.5]], [[MIX_KEY, 1], [MIX_KEY, 2]]]) {
    assert.equal(resolve(makeRun({ mode: 'standard', params }).header).reason, 'params_not_allowed', JSON.stringify(params));
  }
});

test('规则：每日一考白名单（种子、场地、flags、学生数、学生模型、混合比例）与规则键', () => {
  const r = resolve(daily());
  assert.equal(r.ok, true);
  assert.equal(r.dailyDate, today);
  assert.deepEqual(r.serverParams, [['boss.hp', 4], [MIX_KEY, 0]], '配方参数由服务器按声明写入');
  assert.equal(r.rulesKey, dailyRulesKey(declFor(DEFAULT_TIERS[0])(today)));
  // 前一日的种子（跨零点宽限）
  assert.equal(resolve(daily({ date: previousDate(today) })).dailyDate, previousDate(today));
  assert.equal(resolve(daily({ seedLo: 1 })).reason, 'bad_daily_seed');
  assert.equal(resolve(daily({ fieldW: 961 })).reason, 'bad_daily_field');
  assert.equal(resolve(daily({ flags: 3 })).reason, 'daily_mismatch');
  const h4 = { ...daily(), students: 4 };
  assert.equal(resolve(h4).reason, 'daily_mismatch');
  assert.equal(resolve(daily({ studentModelHash: 777 })).reason, 'daily_mismatch');
  assert.equal(resolve(daily({ params: [[MIX_KEY, 500]] })).reason, 'daily_mismatch');
  assert.equal(resolve(daily({ params: [['boss.hp', 20]] })).reason, 'params_not_allowed');
  // 旧补丁：可复算入库，但没有规则键（不入榜）
  assert.equal(resolve(daily({ patchVersion: 6 }), { patch: null }).rulesKey, null);
  // 档位带模型时：声明 flags 含学生 NN 位，必须带该模型与混合比例
  const dt = declFor(t2)(today);
  assert.equal(dt.flags, 5);
  const nn = resolve(daily({ flags: 5, studentModelHash: 777, params: [[MIX_KEY, 500]] }), { tier: t2 });
  assert.equal(nn.ok, true);
  assert.deepEqual(nn.serverParams.at(-1), [MIX_KEY, 500]);
  assert.notEqual(nn.rulesKey, r.rulesKey, '不同档位是不同规则');
  assert.equal(resolve(daily({ flags: 1 }), { tier: t2 }).reason, 'daily_mismatch');
});

test('规则：duel 固定场地与强化+增援；tutorial/gallery 不入榜、按服务器补丁打底再附加头部参数', () => {
  assert.equal(resolve(makeRun({ mode: 'duel' }).header).ok, true);
  assert.equal(resolve(makeRun({ mode: 'duel', fieldW: 1000 }).header).reason, 'bad_duel_field');
  assert.equal(resolve(makeRun({ mode: 'duel', flags: 1 }).header).reason, 'bad_flags');
  const tut = resolve(makeRun({ mode: 'tutorial', patchVersion: 7, params: [['student.speed', 60]] }).header);
  assert.deepEqual(tut.serverParams, [['boss.hp', 4], ['student.speed', 60]]);
  assert.equal(tut.rulesKey, null);
});

test('档位表：校验固定 id/名称、t0 不带模型、未上传模型的档位对外为“尚未训练”', () => {
  const all = validateTiers([{ id: 't3', studentModelHash: 9, mixPermille: 800 }]);
  assert.deepEqual(all.map((t) => t.id), ['t0', 't1', 't2', 't3', 't4']);
  assert.deepEqual(all[3], { id: 't3', name: '学霸班', studentModelHash: 9, mixPermille: 800 });
  for (const bad of [[], [{ id: 'x' }], [{ id: 't1' }, { id: 't1' }], [{ id: 't0', mixPermille: 5 }],
    [{ id: 't2', mixPermille: 2000 }], [{ id: 't2', studentModelHash: 0 }], [{ id: 't2', name: '别名' }]]) {
    assert.throws(() => validateTiers(bad), (e) => e.code === 'bad_tiers', JSON.stringify(bad));
  }
  const store = { kvGet: () => null, modelByHash: (role, hash) => (hash === 9 ? { id: 1 } : null) };
  const eff = effectiveTiers({ store, fileTiers: validateTiers([{ id: 't3', studentModelHash: 9 }, { id: 't4', studentModelHash: 10 }]) });
  assert.equal(eff[3].studentModelHash, 9);
  assert.equal(eff[4].studentModelHash, null, '模型 10 不在库里');
});
