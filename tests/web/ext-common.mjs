// tests/web/ext-*.mjs 共用的小工具：加载 Wasm、读模型、计数断言。没有副作用，被通配符执行也无害。
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

export const root = fileURLToPath(new URL('../../', import.meta.url));
export const wasmDir = path.join(root, 'apps/web/public/wasm');
export const dataDir = path.join(root, 'tests/data/ai');
export const outDir = path.join(root, 'build', 'ext-validation');

/** 新开一个独立的核心实例（每个实例有自己的线性内存与全局模型槽）。 */
export async function loadCore(options = {}) {
  const factory = (await import(pathToFileURL(path.join(wasmDir, 'demo-core.mjs')).href)).default;
  return factory(options);
}

/** 用另一份 .wasm 文件（例如改动前的基线）与当前胶水代码实例化（经 locateFile 指向该文件）。 */
export async function loadCoreFromBinary(wasmPath) {
  return loadCore({ locateFile: (name) => (name.endsWith('.wasm') ? wasmPath : name) });
}

export const readModel = (name) => new Uint8Array(readFileSync(path.join(dataDir, name)));

export class Checker {
  constructor(title) { this.title = title; this.checks = 0; this.failures = []; }
  ok(condition, label, detail = '') {
    this.checks++;
    if (!condition) { this.failures.push(`${label}${detail ? `：${detail}` : ''}`); console.error(`FAIL ${label}${detail ? `：${detail}` : ''}`); }
  }
  eq(actual, expected, label) {
    this.ok(Object.is(actual, expected) || actual === expected, label, `实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`);
  }
  finish() {
    console.log(`${this.title}: ${this.checks} checks, ${this.failures.length} failures`);
    if (this.failures.length) process.exit(1);
  }
}

/** 一套固定的“玩家式”输入：分段走位、周期性出招与手动瞄准，可选强化选择/增援。 */
export function scriptedInput(tick, { perks = false, reinforce = false } = {}) {
  const segment = Math.floor(tick / 90) % 4;
  const dirs = [[1, 0], [0.70710677, 0.70710677], [0, 1], [-0.70710677, 0.70710677],
    [-1, 0], [-0.70710677, -0.70710677], [0, -1], [0.70710677, -0.70710677]];
  const [aimX, aimY] = dirs[Math.floor(tick / 150) % 8];
  const fire = tick % 130 === 7;
  return {
    moveX: segment === 0 ? 1 : segment === 2 ? -1 : 0,
    moveY: segment === 1 ? -1 : segment === 3 ? 1 : 0,
    aimX, aimY,
    attacks: fire ? 1 << (Math.floor(tick / 130) % 4) : 0,
    aimValid: Math.floor(tick / 130) % 2 === 0,
    perkChoice: perks && tick % 45 === 0 ? 1 + (Math.floor(tick / 45) % 3) : 0,
    reinforceAdd: reinforce && tick % 400 === 399 ? 1 : 0,
  };
}

// ---------------------------------------------------------------- 场景：写参数 → 装模型 → 开强化 → 跑一局 → 录回放
import {
  applySetup, loadModel, readExtStateBytes, readLastInputRecord, MODEL_SLOT_BOSS, MODEL_SLOT_STUDENT, clearModel,
} from '../../packages/shared/coreSetup.mjs';
import { decodeExtState } from '../../packages/shared/extState.mjs';
import {
  ReplayRecorder, decodeReplay, encodeReplay, normalizeInput, readCoreSummary, stepCore,
} from '../../packages/shared/replay.mjs';

/** 回放“重放所需的外部设置”：服务器会从自己的补丁库与模型库取这两样。 */
export function setupOf(scenario) {
  return {
    params: scenario.params ?? [],
    models: scenario.models?.student ? { student: readModel(scenario.models.student) } : {},
  };
}

export const SCENARIOS = [
  { name: 'ai-script-boss', seed: [20261209, 0], students: 3, field: [960, 720], flags: 7, patchVersion: 7,
    params: [['ring.cost', 30], ['student.nn_mix_permille', 500], ['boss.hp', 12]],
    models: { student: 'student_a.udnn', boss: 'boss_a.udnn' }, driver: { type: 'ai', kind: 0 }, maxTicks: 14000 },
  { name: 'ai-nn-boss-oddfield', seed: [7, 9], students: 8, field: [1120, 617.1428833], flags: 1, patchVersion: 8,
    params: [['perk.first_wave', 1], ['perk.every_waves', 1], ['student.speed', 150]],
    models: { student: 'student_b.udnn', boss: 'boss_b.udnn' }, driver: { type: 'ai', kind: 1 }, maxTicks: 9000 },
  { name: 'js-driven-reinforce', seed: [123456, 7], students: 5, field: [960, 720], flags: 3, patchVersion: 7,
    params: [['boss.hp', 6]], models: {}, driver: { type: 'script', perks: true, reinforce: true }, maxTicks: 6000 },
  { name: 'js-driven-nn-students', seed: [42, 0], students: 3, field: [960, 720], flags: 4, patchVersion: 0,
    params: [['student.nn_mix_permille', 1000]], models: { student: 'student_a.udnn' },
    driver: { type: 'script', perks: false, reinforce: false }, maxTicks: 3600 },
  // 经济系统 v2（规格 §11 T11）：四招递增费非零 + 封顶 0.8E，强化开，脚本 Boss。只追加在末尾，不改前 4 项下标。
  { name: 'econ-escalation', seed: [20261210, 3], students: 3, field: [960, 720], flags: 1, patchVersion: 8,
    params: [['ring.cost', 35], ['course.cost', 54], ['mine.cost', 13], ['shower.cost', 82],
      ['econ.ring.escalation_permille', 30], ['econ.course.escalation_permille', 40],
      ['econ.mine.escalation_permille', 60], ['econ.shower.escalation_permille', 20],
      ['econ.cost_cap_margin_permille', 200]],
    models: {}, driver: { type: 'ai', kind: 0 }, maxTicks: 14000 },
];

/** 在核心里实际跑一局并录制；返回 {replay（经编码/解码往返）, liveState, summary, bytes}。 */
export function runScenario(core, sc) {
  applySetup(core, { flags: sc.flags, patchVersion: sc.patchVersion, params: sc.params });
  if (sc.models?.student) loadModel(core, MODEL_SLOT_STUDENT, readModel(sc.models.student)); else clearModel(core, MODEL_SLOT_STUDENT);
  if (sc.models?.boss) loadModel(core, MODEL_SLOT_BOSS, readModel(sc.models.boss)); else clearModel(core, MODEL_SLOT_BOSS);
  if (core._demo_reset_sized(sc.seed[0], sc.seed[1], sc.students, sc.field[0], sc.field[1]) !== 1) throw new Error(`reset 失败：${sc.name}`);
  const start = decodeExtState(readExtStateBytes(core));
  const recorder = new ReplayRecorder({
    mode: 'standard', seedLo: sc.seed[0], seedHi: sc.seed[1], students: sc.students,
    fieldW: sc.field[0], fieldH: sc.field[1], flags: start.flags, patchVersion: sc.patchVersion,
    configHash: start.configHash, studentModelHash: start.studentModelHash, bossModelHash: start.bossModelHash,
  });
  for (let tick = 0; tick < sc.maxTicks; tick++) {
    if (sc.driver.type === 'ai') {
      if (core._demo_ext_step_ai(sc.driver.kind) !== 1) break;
      recorder.recordBytes(readLastInputRecord(core));
    } else {
      const normalized = normalizeInput(scriptedInput(tick, sc.driver));
      if (stepCore(core, normalized) !== 1) break; // 被拒的 step 不进回放
      recorder.push(normalized);
    }
  }
  const summary = readCoreSummary(core);
  const liveState = decodeExtState(readExtStateBytes(core));
  const replay = recorder.finish({ endStatus: summary.status, clientKills: summary.kills, outcome: summary.status === 0 ? 'abandon' : 'dead' });
  const bytes = encodeReplay(replay);
  return { replay: decodeReplay(bytes), bytes, liveState, summary };
}
