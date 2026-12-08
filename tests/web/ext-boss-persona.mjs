// Boss AI 强度/人格导出（任务 H2）：demo_ext_setup_boss_tuning 等 Wasm 导出与 packages/shared 包装，
// 以及 8 个人格的行为统计（AI 虚拟玩家数据：脚本学生、默认配置、强化开、960×720；不是真人数据）。
// 环境变量：PERSONA_GAMES（每个人格局数，默认 16）、PERSONA_TICKS（每局上限 tick，默认 7200 = 2 分钟）、
// PERSONA_JSON（可选，把统计表写到该路径）。
import { writeFileSync } from 'node:fs';
import { Checker, loadCore } from './ext-common.mjs';
import { decodeExtState } from '../../packages/shared/extState.mjs';
import {
  BOSS_PERSONA_LABELS, BOSS_PRESET_KIND_PERSONA, BOSS_PRESET_KIND_STRENGTH, applySetup, bossPresetList, hasBossTuning,
  isBossTuned, readBossTuning, readExtStateBytes, setBossPreset, setBossTuning,
} from '../../packages/shared/coreSetup.mjs';

const GAMES = Number(process.env.PERSONA_GAMES ?? 16);
const TICKS = Number(process.env.PERSONA_TICKS ?? 7200);
const c = new Checker('ext-boss-persona');
const core = await loadCore();
c.ok(hasBossTuning(core), '核心带 Boss 强度/人格导出');

// ---- 导出与包装
const strength = bossPresetList(core, BOSS_PRESET_KIND_STRENGTH);
const personas = bossPresetList(core, BOSS_PRESET_KIND_PERSONA);
c.eq(strength.map((p) => p.name).join(','), 'script,skilled,casual,novice', '强度预设名');
c.eq(personas.map((p) => p.name).join(','), 'brute,control,accountant,wellness,ring_fan,mine_fan,masher,balanced', '人格名');
c.eq(personas.map((p) => p.label).join(','), BOSS_PERSONA_LABELS.join(','), '人格中文名');
c.eq(core._demo_ext_setup_boss_tuning(BOSS_PRESET_KIND_PERSONA, 8), 0, '越界人格被拒绝');
c.eq(core._demo_ext_setup_boss_tuning(2, 0), 0, '未知预设种类被拒绝');

function snapshot() {
  const ptr = core._demo_snapshot(); const size = core._demo_snapshot_size();
  return Buffer.from(core.HEAPU8.slice(ptr, ptr + size));
}
function runAi(seed, ticks, field = [960, 720], students = 3) {
  if (core._demo_reset_sized(seed, 0, students, field[0], field[1]) !== 1) throw new Error('reset 失败');
  let t = 0;
  for (; t < ticks; t++) if (core._demo_ext_step_ai(0) !== 1) break;
  return { ticks: t, snap: snapshot(), state: decodeExtState(readExtStateBytes(core)) };
}

// 从未设置 == 预设 script（默认 tuning）== clear 之后：逐字节相同的对局（旧 boss_ai_choose 路径）
const neverSet = await loadCore();
neverSet._demo_reset_sized(4242, 0, 3, 960, 720);
for (let t = 0; t < 2400; t++) neverSet._demo_ext_step_ai(0);
const neverSnap = Buffer.from(neverSet.HEAPU8.slice(neverSet._demo_snapshot(), neverSet._demo_snapshot() + neverSet._demo_snapshot_size()));
applySetup(core, {});
setBossPreset(core, BOSS_PRESET_KIND_STRENGTH, 'script');
const scripted = runAi(4242, 2400);
c.ok(scripted.snap.equals(neverSnap), '预设 script 与从未设置逐字节相同');
c.eq(isBossTuned(core), false, '预设 script 不算非默认调参');

// 人格在下一次 reset 才生效
applySetup(core, {});
setBossPreset(core, BOSS_PRESET_KIND_PERSONA, 'ring_fan');
c.eq(readBossTuning(core, 'pending').skillBiasRing, 4, '待用：桃李控 skillBiasRing = 4');
c.eq(isBossTuned(core), false, 'reset 之前仍是旧调参');
const ringFan = runAi(4242, 2400);
c.eq(isBossTuned(core), true, 'reset 之后生效');
c.eq(readBossTuning(core, 'active').skillBiasRing, 4, '生效：桃李控 skillBiasRing = 4');
c.ok(!ringFan.snap.equals(neverSnap), '桃李控与原脚本对局不同');
// 同设置再开一局：逐字节可复现
const ringFan2 = runAi(4242, 2400);
c.ok(ringFan2.snap.equals(ringFan.snap), '同种子同人格逐字节可复现');
// 逐字段覆盖
setBossTuning(core, { perkPref: 3, energyGate: 0.5 });
const pend = readBossTuning(core, 'pending');
c.ok(pend.perkPref === 3 && pend.energyGate === 0.5 && pend.skillBiasRing === 4, '逐字段覆盖在预设之上');
let threw = false;
try { setBossTuning(core, { nope: 1 }); } catch { threw = true; }
c.ok(threw, '未知字段抛错');
// clear 回到原脚本
applySetup(core, {});
const cleared = runAi(4242, 2400);
c.eq(isBossTuned(core), false, 'clear 之后回到原脚本');
c.ok(cleared.snap.equals(neverSnap), 'clear 之后与从未设置逐字节相同');

// ---- 人格行为统计（每个人格 GAMES 局，世界种子 7000001..）
const OFFENSE = [3, 4, 6, 7, 8], SURVIVAL = [2, 9, 10], ECONOMY = [0, 1, 5, 11];
const rows = [];
const started = Date.now();
for (const persona of [{ id: -1, name: 'script', label: '原脚本' }, ...personas]) {
  const acc = { energy: [0, 0, 0, 0], dist: 0, samples: 0, move: 0, ticks: 0, perks: Array(12).fill(0), hits: 0, deaths: 0, kills: 0, accepted: 0 };
  for (let g = 0; g < GAMES; g++) {
    applySetup(core, { flags: 1 });
    if (persona.id >= 0) setBossPreset(core, BOSS_PRESET_KIND_PERSONA, persona.id);
    const r = runAi(7000001 + g, TICKS);
    const s = r.state;
    s.patterns.forEach((p, i) => { acc.energy[i] += p.energySpent; acc.kills += p.kills; acc.accepted += p.accepted; });
    acc.dist += s.global.nearestDistSum; acc.samples += s.global.nearestSamples;
    acc.move += s.global.moveTicks; acc.ticks += s.tick;
    s.perkLevels.forEach((lv, i) => { acc.perks[i] += lv; });
    acc.hits += s.global.bossHitsTaken;
    if (r.snap.readUInt32LE(4 * 4) !== 0) acc.deaths++;
  }
  const totalE = acc.energy.reduce((a, b) => a + b, 0) || 1;
  const totalP = acc.perks.reduce((a, b) => a + b, 0) || 1;
  const share = (ids) => ids.reduce((a, i) => a + acc.perks[i], 0) / totalP;
  rows.push({
    persona: persona.name, label: persona.label,
    ring: +(acc.energy[0] / totalE).toFixed(3), course: +(acc.energy[1] / totalE).toFixed(3),
    mine: +(acc.energy[2] / totalE).toFixed(3), shower: +(acc.energy[3] / totalE).toFixed(3),
    nearestDist: +(acc.dist / Math.max(1, acc.samples)).toFixed(1), moveShare: +(acc.move / Math.max(1, acc.ticks)).toFixed(3),
    perkOffense: +share(OFFENSE).toFixed(3), perkSurvival: +share(SURVIVAL).toFixed(3), perkEconomy: +share(ECONOMY).toFixed(3),
    perkPicks: +(totalP / GAMES).toFixed(2), attacksPerMin: +(acc.accepted / (acc.ticks / 3600)).toFixed(2),
    killsPerGame: +(acc.kills / GAMES).toFixed(2), bossHitsPerGame: +(acc.hits / GAMES).toFixed(2), bossDeaths: acc.deaths,
  });
}
console.log(`persona stats: ${GAMES} games x <=${TICKS} ticks each, ${((Date.now() - started) / 1000).toFixed(1)} s`);
console.table(rows);
if (process.env.PERSONA_JSON) writeFileSync(process.env.PERSONA_JSON, JSON.stringify({ games: GAMES, ticks: TICKS, rows }, null, 2));

// 可区分性（只在默认 16 局时断言；改小局数只用于快速冒烟）
if (GAMES >= 16) {
  const by = Object.fromEntries(rows.map((r) => [r.persona, r]));
  c.ok(by.ring_fan.ring > 0.8, `桃李控：桃李苑能量占比 ${by.ring_fan.ring} > 0.8`);
  c.ok(by.mine_fan.mine > 0.8, `金矿控：金矿能量占比 ${by.mine_fan.mine} > 0.8`);
  c.ok(by.control.course + by.control.shower > 0.7, `控场：课表+淋浴占比 ${by.control.course + by.control.shower} > 0.7`);
  c.ok(by.accountant.shower > 0.4 && by.accountant.shower > 2 * by.balanced.shower, `精算：淋浴占比 ${by.accountant.shower} 明显高于均衡 ${by.balanced.shower}`);
  c.ok(by.wellness.nearestDist > by.brute.nearestDist + 80, `养生最近学生距离 ${by.wellness.nearestDist} 比莽夫 ${by.brute.nearestDist} 远 80 px 以上`);
  c.ok(by.masher.moveShare > by.balanced.moveShare + 0.1, `乱按移动占比 ${by.masher.moveShare} 比均衡 ${by.balanced.moveShare} 高 0.1 以上`);
  c.ok(by.brute.attacksPerMin > 1.5 * by.wellness.attacksPerMin, `莽夫出招频率 ${by.brute.attacksPerMin} 是养生 ${by.wellness.attacksPerMin} 的 1.5 倍以上`);
  c.ok(by.brute.perkOffense > 0.5, `莽夫：进攻强化占比 ${by.brute.perkOffense} > 0.5`);
  c.ok(by.wellness.perkSurvival > by.brute.perkSurvival + 0.25, `养生：生存强化占比 ${by.wellness.perkSurvival} 比莽夫 ${by.brute.perkSurvival} 高 0.25 以上`);
  c.ok(by.accountant.perkEconomy > 0.5, `精算：经济强化占比 ${by.accountant.perkEconomy} > 0.5`);
}
c.finish();
