// 回放边界与篡改：规范化的 JS/C 双端一致、attacks==0 但 aim 非零的编码、逐字节篡改、
// 过期锁存不泄漏、服务器期望配置哈希。只用 Wasm 与 packages/shared，不改任何状态文件。
import { Checker, SCENARIOS, loadCore, runScenario, setupOf } from './ext-common.mjs';
import { applySetup, paramTable, readLastInputRecord } from '../../packages/shared/coreSetup.mjs';
import {
  ReplayError, ReplayRecorder, decodeReplay, encodeRecord, encodeReplay, normalizeInput, runReplay, stepCore,
  readCoreSummary,
} from '../../packages/shared/replay.mjs';

const c = new Checker('ext-edges');
const core = await loadCore();
const hex = (b) => Buffer.from(b).toString('hex');

// ---- 1. attacks==0 但 aim 非零：规范化后与“无方向”编码逐字节相同
{
  const a = encodeRecord(normalizeInput({ moveX: 1, attacks: 0, aimValid: true, aimX: 0.6, aimY: -0.8 }));
  const b = encodeRecord(normalizeInput({ moveX: 1, attacks: 0, aimValid: false, aimX: 0, aimY: 0 }));
  c.eq(hex(a), hex(b), 'attacks==0 且 aim 非零 与 无方向 编码一致');
  c.eq(a[17], 0, 'aimValid 字节为 0');
  c.eq(hex(a.subarray(8, 16)), '0000000000000000', 'aim 八字节全 0');
  // attacks!=0 但 aimValid=false：aim 也清零
  const d = encodeRecord(normalizeInput({ attacks: 4, aimValid: false, aimX: 1, aimY: 0 }));
  c.eq(hex(d.subarray(8, 16)), '0000000000000000', 'aimValid=false 时 aim 清零');
  c.eq(d[16], 4, 'attacks 字节保留'); c.eq(d[17], 0, 'aimValid=false 时标志为 0');
}

// ---- 2. JS 规范化 vs 桥接记录：同一批原始输入，两端的 20 字节必须一致（含非法/边界值）
{
  applySetup(core, { flags: 0 });
  c.eq(core._demo_reset_sized(1, 2, 3, 960, 720), 1, 'reset');
  const raws = [
    { moveX: 0.25, moveY: -0.5, attacks: 0, aimValid: true, aimX: 3, aimY: 4 },
    { moveX: 1, attacks: 1, aimValid: true, aimX: 3, aimY: 4 },
    { attacks: 2, aimValid: true, aimX: 1e-7, aimY: 0 },
    { attacks: 2, aimValid: true, aimX: 1e-6, aimY: 0 },
    { attacks: 8, aimValid: true, aimX: 1e30, aimY: -1e30 },
    { attacks: 4, aimValid: false, aimX: 1, aimY: 0 },
    { attacks: 0x1f, aimValid: true, aimX: 0, aimY: 1 },
    { moveX: Number.NaN, moveY: Infinity, attacks: 0 },
    { moveX: 0.1, moveY: 0.2, attacks: 1, aimValid: true, aimX: 0.1, aimY: 0.7 },
  ];
  raws.forEach((raw, i) => {
    const n = normalizeInput(raw);
    const accepted = stepCore(core, n);
    c.eq(accepted, 1, `边界输入 ${i} 被核心接受`);
    c.eq(hex(readLastInputRecord(core)), hex(encodeRecord(n)), `边界输入 ${i}: 桥接记录 = JS 规范化编码`);
  });
}

// ---- 3. 被拒绝的 step 留下的锁存不会泄漏到下一 tick
{
  applySetup(core, { flags: 2 }); // 增援
  c.eq(core._demo_reset_sized(5, 5, 2, 960, 720), 1, '增援 reset');
  core._demo_ext_input(0, 5);
  c.eq(core._demo_step(0, 0, 0, 0, 0, 16), 0, '非法 attack_mask 被拒');
  stepCore(core, normalizeInput({}));
  c.eq(readLastInputRecord(core)[19], 0, '后续 stepCore 用自己的记录覆盖了过期锁存');
}

// ---- 4. 逐字节篡改回放体：结果必须不同或被拒
{
  const sc = SCENARIOS[2];
  const { replay, bytes } = runScenario(core, sc);
  const setup = setupOf(sc);
  const base = runReplay(core, replay, setup);
  c.ok(base.ok, '未篡改的回放通过');
  const probe = (label, body) => {
    let verdict;
    try {
      const r = runReplay(core, { header: replay.header, body }, setup);
      const same = r.kills === base.kills && r.ticks === base.ticks && r.status === base.status &&
        r.state.patterns.every((p, i) => JSON.stringify(p) === JSON.stringify(base.state.patterns[i])) &&
        r.state.global.moveTicks === base.state.global.moveTicks && Object.is(r.state.global.bossDistance, base.state.global.bossDistance);
      verdict = same ? 'same' : 'diff';
    } catch (error) { verdict = error instanceof ReplayError ? `rejected:${error.code}` : `crash:${error}`; }
    return { label, verdict };
  };
  // 改移动量的一个字节（指数位）、改攻击位、改 perk 字节：必须可检出
  const body = replay.body;
  // 记录布局：游程头 2 字节，然后 f32 moveX(2..5) moveY(6..9) aimX aimY，attacks 在 18，perk 在 20。
  // 取中点之后第一个 moveX 非零的游程（moveX 为 0 时翻符号位得到 -0，行为不变，不能当篡改）
  let mid = Math.floor(body.length / 22 / 2) * 22;
  while (mid < body.length - 22 && (body[mid + 2] | body[mid + 3] | body[mid + 4] | (body[mid + 5] & 0x7f)) === 0) mid += 22;
  const targets = [
    ['首段 moveX 符号位', 5, (v) => v ^ 0x80],
    ['中段 moveX 符号位', mid + 5, (v) => v ^ 0x80],
    ['首段 attacks', 2 + 16, (v) => v ^ 1],
    ['中段 attacks', mid + 2 + 16, (v) => v ^ 2],
  ];
  for (const [label, off, fn] of targets) {
    const t = new Uint8Array(body); t[off] = fn(t[off]);
    const r = probe(label, t);
    c.ok(r.verdict !== 'same' && !r.verdict.startsWith('crash'), `篡改 ${label}`, r.verdict);
  }
  // 改重复次数（让总 tick 数与头部不符）：decode 层必须拒
  const t2 = new Uint8Array(body); t2[0] = (t2[0] + 1) & 0xff;
  const r2 = probe('游程次数 +1', t2);
  c.eq(r2.verdict, 'rejected:format', '游程次数被改 -> format 拒绝');
  // 头部篡改：改种子 / 改 flags / 改学生数，要么被拒要么结果不同
  for (const [label, patch] of [['seedLo+1', { seedLo: replay.header.seedLo + 1 }], ['students-1', { students: replay.header.students - 1 }],
    ['fieldW+1', { fieldW: replay.header.fieldW + 1 }]]) {
    let verdict;
    try {
      const r = runReplay(core, { header: { ...replay.header, ...patch }, body }, setup);
      verdict = r.ok && r.kills === base.kills && r.ticks === base.ticks && r.state.global.moveTicks === base.state.global.moveTicks ? 'same' : 'diff';
    } catch (error) { verdict = error instanceof ReplayError ? 'rejected:' + error.code : 'crash:' + error; }
    c.ok(verdict !== 'same' && !verdict.startsWith('crash'), '篡改头部 ' + label, verdict);
  }
  // 说明：翻转浮点尾数最低位这类亚 ulp 改动可能不改变核心的 f32 结果，属于预期，不在检出要求之内。
}

// ---- 5. 服务器期望配置哈希：头部自洽的“改规则”回放被拒
{
  const sc = SCENARIOS[2];
  const { replay } = runScenario(core, sc);
  const expected = replay.header.configHash;
  c.ok(runReplay(core, replay, { ...setupOf(sc), expectedConfigHash: expected }).ok, '期望哈希一致时通过');
  // 客户端在头部塞一个让游戏变简单的 params，并按自己的结果写 configHash
  const hpEntry = paramTable(core).find((e) => e.key === 'boss.hp');
  const cheatHp = hpEntry.tuneMax !== 6 ? hpEntry.tuneMax : hpEntry.tuneMin;
  const cheat = { ...replay.header, params: [['boss.hp', cheatHp]] };
  const probeCore = (header) => runReplay(core, { header, body: replay.body }, { params: sc.params });
  let cheatHash = null;
  try { probeCore(cheat); } catch (error) { cheatHash = Number(/复算 (\d+)/.exec(error.message)?.[1]); }
  c.ok(cheatHash && cheatHash !== expected, '作弊参数改变了复算哈希');
  let code = '';
  try { runReplay(core, { header: { ...cheat, configHash: cheatHash }, body: replay.body }, { params: sc.params, expectedConfigHash: expected }); }
  catch (error) { code = error.code; }
  c.eq(code, 'config-hash', '头部自洽但与服务器期望哈希不符 -> 被拒');
}

// ---- 6. 录制顺序：被拒绝的 step 不进回放
{
  applySetup(core, { flags: 0 });
  core._demo_reset_sized(9, 9, 1, 960, 720);
  const rec = new ReplayRecorder({ mode: 'classic', seedLo: 9, seedHi: 9, students: 1, fieldW: 960, fieldH: 720, flags: 0,
    patchVersion: 0, configHash: 0, studentModelHash: 0, bossModelHash: 0 });
  for (let i = 0; i < 5; i++) { const n = normalizeInput({ moveX: 1 }); if (stepCore(core, n) === 1) rec.push(n); }
  const s = readCoreSummary(core);
  const out = rec.finish({ endStatus: s.status, clientKills: s.kills, outcome: 'abandon' });
  c.eq(out.header.ticks, 5, '5 次接受的 step 记 5 tick');
  c.eq(out.body.length, 22, '相同记录合并为一段游程');
}

c.finish();
