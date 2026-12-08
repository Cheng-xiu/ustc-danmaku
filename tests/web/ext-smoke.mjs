// 扩展导出冒烟：Node 加载 Wasm → 写参数 → 装模型 → 开强化 → Boss AI/脚本输入跑一局 → 读扩展状态；
// 录回放，经编码/解码往返后用 runReplay 重放，击倒数、tick、状态、扩展统计必须完全一致。
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Checker, SCENARIOS, loadCore, outDir, readModel, runScenario, setupOf } from './ext-common.mjs';
import { FLAG_PERKS, FLAG_REINFORCE, FLAG_STUDENT_NN } from '../../packages/shared/modes.mjs';
import { diffExtState, decodeExtState } from '../../packages/shared/extState.mjs';
import {
  MODEL_SLOT_BOSS, MODEL_SLOT_STUDENT, applySetup, liveParam, loadModel, paramTable, readExtStateBytes,
  readLastInputRecord, resolveParam, clearModel,
} from '../../packages/shared/coreSetup.mjs';
import {
  ReplayError, ReplayRecorder, base64ToBytes, bytesToBase64, countBodyTicks, decodeReplay, encodeReplay, normalizeInput,
  runReplay, stepCore, readCoreSummary,
} from '../../packages/shared/replay.mjs';

const c = new Checker('ext-smoke');
const core = await loadCore();
mkdirSync(outDir, { recursive: true });

// ---- 导出与参数表
c.eq(core._demo_ext_version(), 1, 'demo_ext_version');
c.eq(core._demo_ext_state(), 0, '没有对局时 demo_ext_state 返回 NULL');
c.eq(core._demo_ext_state_size(), 0, '没有对局时状态大小为 0');
const table = paramTable(core);
c.ok(table.length >= 40, '参数表条数', String(table.length));
for (const key of ['ring.cost', 'course.corridor_width', 'mine.wave_count', 'shower.bullet_speed', 'boss.hp', 'student.speed',
  'energy.max', 'boss_bullet.radius', 'perk.energy_regen.magnitude', 'perk.first_wave', 'perk.every_waves', 'student.nn_mix_permille']) {
  c.ok(table.some((e) => e.key === key), `参数表含 ${key}`);
}
c.ok(table.every((e) => e.tuneMin >= e.hardMin && e.tuneMax <= e.hardMax && e.tuneMin <= e.tuneMax), '调参区间落在硬边界内');
c.eq(core._demo_ext_param_key(99999), 0, '越界的参数键为 NULL');
c.ok(Number.isNaN(core._demo_ext_param_info(99999, 0)), '越界的参数信息为 NaN');

// ---- 设置：非法值被拒、合法值写入
const ringCost = resolveParam(core, 'ring.cost');
core._demo_ext_setup_clear();
c.eq(core._demo_ext_setup_param(99999, 1), 0, '越界下标被拒');
c.eq(core._demo_ext_setup_param(ringCost, 1e9), 0, '超出硬边界被拒');
c.eq(core._demo_ext_setup_param(ringCost, Number.NaN), 0, 'NaN 被拒');
c.eq(core._demo_ext_setup_param(ringCost, 30), 1, '合法参数写入');
c.eq(core._demo_ext_setup_param(ringCost, 31), 1, '同一参数可覆盖');
c.eq(core._demo_ext_param_info(ringCost, 6), 25, '重置前“当前世界生效值”仍是默认值 25（待用设置尚未生效）');

// ---- 模型：装载、哈希、非法输入
const studentBytes = readModel('student_a.udnn');
const bossBytes = readModel('boss_a.udnn');
c.eq(core._demo_ext_model_buffer(2, 16), 0, '槽 2 不存在');
c.eq(core._demo_ext_model_buffer(0, 0), 0, '大小 0 被拒');
c.eq(core._demo_ext_model_buffer(0, (1 << 20) + 1), 0, '超过 1 MiB 被拒');
const stageOk = core._demo_ext_model_buffer(0, 16);
c.ok(stageOk !== 0, '合法大小返回暂存区');
core.HEAPU8.fill(0xab, stageOk, stageOk + 16);
c.eq(core._demo_ext_model_commit(0, 16), 0, '垃圾字节的模型被拒');
c.eq(core._demo_ext_model_hash(0), 0, '被拒后槽保持为空');
const hashS = loadModel(core, MODEL_SLOT_STUDENT, studentBytes);
const hashB = loadModel(core, MODEL_SLOT_BOSS, bossBytes);
c.ok(hashS !== 0 && hashB !== 0 && hashS !== hashB, '学生/Boss 模型哈希非零且不同');
c.eq(core._demo_ext_model_commit(MODEL_SLOT_STUDENT, bossBytes.length) === 1 ? 'x' : 'ok', 'ok', '角色不符的模型进错槽被拒');
c.eq(core._demo_ext_model_hash(MODEL_SLOT_STUDENT) >>> 0, hashS, '被拒的提交不改变原有模型');
let threw = false;
try { loadModel(core, MODEL_SLOT_STUDENT, studentBytes.slice(0, studentBytes.length - 4)); } catch { threw = true; }
c.ok(threw, '截断的模型被拒');
c.eq(core._demo_ext_model_hash(MODEL_SLOT_STUDENT) >>> 0, hashS, '截断提交不改变原有模型');

// ---- 待用设置在 reset 生效并保持
applySetup(core, { flags: FLAG_PERKS | FLAG_REINFORCE | FLAG_STUDENT_NN, patchVersion: 7, params: [['ring.cost', 30], ['student.nn_mix_permille', 500]] });
c.eq(core._demo_reset_sized(11, 22, 3, 960, 720), 1, '带设置的 reset');
let state = decodeExtState(readExtStateBytes(core));
c.eq(state.flags, 7, '生效 flags');
c.eq(state.studentModelHash, hashS, '状态里的学生模型哈希');
c.eq(state.bossModelHash, hashB, '状态里的 Boss 模型哈希');
c.eq(liveParam(core, 'ring.cost'), 30, 'ring.cost 在世界里生效');
c.eq(liveParam(core, 'student.nn_mix_permille'), 500, 'nn_mix 在世界里生效');
const patchedHash = state.configHash;
c.eq(core._demo_reset_sized(33, 44, 3, 960, 720), 1, '再次 reset');
c.eq(liveParam(core, 'ring.cost'), 30, '设置在下一次 reset 之后仍保持');
c.eq(decodeExtState(readExtStateBytes(core)).configHash, patchedHash, '同设置同哈希（与种子无关）');
core._demo_ext_setup_clear();
c.eq(liveParam(core, 'ring.cost'), 30, 'clear 本身不改变已在跑的世界');
c.eq(core._demo_reset_sized(33, 44, 3, 960, 720), 1, 'clear 之后 reset');
state = decodeExtState(readExtStateBytes(core));
c.eq(liveParam(core, 'ring.cost'), 25, 'clear 后恢复默认');
c.eq(state.flags, 0, 'clear 后扩展全部关闭');
c.ok(state.configHash !== patchedHash, 'clear 后配置哈希改变');
c.eq(decodeExtState(readExtStateBytes(core)).studentModelHash, hashS, '模型槽不随 clear 清空（独立于设置）');

// ---- 扩展输入锁存只消费一次；无效值被夹紧
core._demo_ext_setup_clear();
applySetup(core, { flags: FLAG_REINFORCE });
c.eq(core._demo_reset_sized(5, 5, 2, 960, 720), 1, '增援场景 reset');
core._demo_ext_input(0, 3);
c.eq(core._demo_step(0, 0, 0, 0, 0, 0), 1, 'step 消费增援输入');
c.eq(decodeExtState(readExtStateBytes(core)).reinforce.queue, 3, '增援入队 3');
c.eq(core._demo_step(0, 0, 0, 0, 0, 0), 1, '下一个 step');
c.ok(decodeExtState(readExtStateBytes(core)).reinforce.queue <= 3, '锁存只消费一次（队列不再增加）');
core._demo_ext_input(9, 200);
core._demo_step(0, 0, 0, 0, 0, 0);
c.eq(readLastInputRecord(core)[19], 8, '增援数夹紧到 8');
c.eq(readLastInputRecord(core)[18], 0, '非法强化选择记为 0');

// ---- 场景：写参数/装模型/开强化/跑一局/录回放/重放
const summaryRows = [];
for (const sc of SCENARIOS) {
  const { replay, bytes, liveState, summary } = runScenario(core, sc);
  const tag = sc.name;
  c.ok(summary.tick > 600, `${tag}: 跑了足够的 tick`, String(summary.tick));
  c.eq(replay.header.ticks, summary.tick, `${tag}: 回放 tick 数 = 对局 tick 数`);
  c.eq(countBodyTicks(replay.body), summary.tick, `${tag}: 游程总数`);
  c.eq(liveState.flags, sc.flags, `${tag}: 生效 flags`);
  if (sc.flags & FLAG_STUDENT_NN) c.ok(liveState.studentModelHash !== 0, `${tag}: 状态含学生模型哈希`);
  if (sc.flags & FLAG_REINFORCE && sc.driver.reinforce) c.ok(summary.deployed > sc.students, `${tag}: 增援让出生总数超过初始学生数`, `${summary.deployed}`);
  writeFileSync(path.join(outDir, `${tag}.udrp`), bytes);

  // 同一实例里重放（会重置并覆盖全局设置，与服务器工作线程的做法一致）
  const result = runReplay(core, replay, setupOf(sc));
  c.ok(result.ok, `${tag}: 重放与头部自报一致`, JSON.stringify(result.mismatches));
  c.eq(result.ticks, summary.tick, `${tag}: 重放 tick`);
  c.eq(result.status, summary.status, `${tag}: 重放状态`);
  c.eq(result.kills, summary.kills, `${tag}: 重放击倒数`);
  const diffs = diffExtState(liveState, result.state);
  c.eq(diffs.length, 0, `${tag}: 扩展状态（统计、强化、增援、哈希）逐项一致 ${JSON.stringify(diffs.slice(0, 3))}`);

  // 经 base64 往返
  const again = decodeReplay(base64ToBytes(bytesToBase64(bytes)));
  c.eq(again.header.ticks, replay.header.ticks, `${tag}: base64 往返`);

  const tot = (f) => liveState.patterns.reduce((s, p) => s + p[f], 0);
  summaryRows.push({ name: tag, ticks: summary.tick, status: summary.status, kills: summary.kills, gpa: summary.gpaHundredths,
    perkPicks: liveState.perkPicks, accepted: tot('accepted'), bullets: tot('bullets'), hits: tot('hits'), runs: replay.body.length / 22,
    bytes: bytes.length, cfgHash: liveState.configHash.toString(16) });
}
console.table(summaryRows);
c.ok(summaryRows.some((r) => r.perkPicks > 0), '至少一个场景发生了强化选择');
c.ok(summaryRows.some((r) => r.kills > 0), '至少一个场景有击倒');
c.ok(summaryRows.some((r) => r.accepted > 0), '至少一个场景出过招');

// ---- 重放的防篡改行为
{
  const sc = SCENARIOS[3];
  const { replay } = runScenario(core, sc);
  const bad = (fn, code, label) => {
    try { fn(); c.ok(false, `${label}: 应当抛 ReplayError(${code})`); }
    catch (error) { c.ok(error instanceof ReplayError && error.code === code, label, String(error?.code ?? error)); }
  };
  bad(() => runReplay(core, replay, { ...setupOf(sc), params: [['student.nn_mix_permille', 999]] }), 'config-hash', '参数被改 -> 配置哈希不符');
  bad(() => runReplay(core, { ...replay, header: { ...replay.header, studentModelHash: 1234 } }, setupOf(sc)), 'model-hash', '模型哈希不符');
  bad(() => runReplay(core, replay, { models: { student: readModel('student_b.udnn') }, params: sc.params }), 'model-hash', '换了别的学生模型');
  const lied = runReplay(core, { ...replay, header: { ...replay.header, clientKills: replay.header.clientKills + 5 } }, setupOf(sc));
  c.ok(!lied.ok && lied.mismatches.some((m) => m.field === 'clientKills'), '客户端自报击倒数不符会被标出');
  const truncated = encodeReplay(replay).slice(0, -3);
  bad(() => decodeReplay(truncated), 'format', '截断的回放被拒');
  const extra = new Uint8Array(encodeReplay(replay).length + 1); extra.set(encodeReplay(replay));
  bad(() => decodeReplay(extra), 'format', '多余字节被拒');
  bad(() => decodeReplay(new Uint8Array(40)), 'format', '随机字节被拒');
  bad(() => runReplay(core, { ...replay, header: { ...replay.header, seedLo: -1 } }, setupOf(sc)), 'header', '头部字段非法');
  // 过长的回放（多一个 tick）：核心若已终局会拒绝；这里用 ticks 改小验证“头部与体不符”
  bad(() => runReplay(core, { ...replay, header: { ...replay.header, ticks: replay.header.ticks + 1 } }, setupOf(sc)), 'format', 'ticks 与体不符');
}

// ---- 规范化规则
{
  const n1 = normalizeInput({ moveX: 0.3, moveY: Number.NaN, aimX: 0, aimY: 1, attacks: 0, aimValid: true, perkChoice: 7, reinforceAdd: 99 });
  c.eq(n1.moveY, 0, '非有限数记为 0'); c.eq(n1.aimValid, 0, 'attacks==0 时 aimValid=0'); c.eq(n1.aimY, 0, 'attacks==0 时 aim 清零');
  c.eq(n1.perkChoice, 0, '非法强化选择为 0'); c.eq(n1.reinforceAdd, 8, '增援数上限 8');
  c.eq(n1.moveX, Math.fround(0.3), '浮点先 fround');
  const n2 = normalizeInput({ attacks: 0x1f, aimValid: true, aimX: 0, aimY: 0 });
  c.eq(n2.attacks, 15, 'attacks 取低 4 位'); c.eq(n2.aimValid, 0, '零长度方向视为无方向');
  const n3 = normalizeInput({ attacks: 2, aimValid: true, aimX: 3, aimY: 4 });
  c.eq(n3.aimValid, 1, '有招且有方向'); c.eq(n3.aimX, 3, '方向保持原值（核心再归一化）');
}

c.finish();
