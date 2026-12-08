// AI 虚拟玩家：用与网页/服务器同一份 Wasm 打一局并录回放（契约 §4.1、§5）。
// Boss 由核心脚本 AI（demo_ext_step_ai(0)）驱动，人格由 demo_ext_setup_boss_tuning 的人格预设决定；
// 每个被接受的 step 之后读 demo_ext_last_input 的 20 字节规范化记录写进 ReplayRecorder。
// 这里产生的全部数据都是 AI 虚拟玩家数据，不是真人数据。
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  BOSS_PRESET_KIND_PERSONA, MODEL_SLOT_BOSS, MODEL_SLOT_STUDENT, applySetup, bossPresetList, clearModel,
  hasBossTuning, loadModel, readExtStateBytes, readLastInputRecord, setBossPreset,
} from '../../../packages/shared/coreSetup.mjs';
import { decodeExtState } from '../../../packages/shared/extState.mjs';
import { FLAG_PERKS, FLAG_STUDENT_NN } from '../../../packages/shared/modes.mjs';
import { ReplayRecorder, readCoreSummary } from '../../../packages/shared/replay.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, '..', '..', '..');
/** npm run build:wasm 的产物目录。 */
export const DEFAULT_WASM_DIR = join(REPO_ROOT, 'apps', 'web', 'public', 'wasm');
/** 配方参数：学生 NN 混合比例（与服务器 rules.mjs 的 MIX_KEY 相同）。 */
export const MIX_KEY = 'student.nn_mix_permille';
export const TICKS_PER_SEC = 60;

/**
 * 把 wasm 与胶水复制到新临时目录（别的任务可能同时重建 apps/web/public/wasm）。
 * @returns {{dir:string, wasmPath:string, gluePath:string, cleanup:()=>void}}
 */
export function copyWasm(srcDir = DEFAULT_WASM_DIR, destDir = null) {
  const wasm = join(srcDir, 'demo-core.wasm');
  const glue = join(srcDir, 'demo-core.mjs');
  if (!existsSync(wasm) || !existsSync(glue)) throw new Error(`找不到 ${wasm} 或 ${glue}（先运行 npm.cmd run build:wasm）`);
  const dir = destDir ?? mkdtempSync(join(tmpdir(), 'insight-wasm-'));
  copyFileSync(wasm, join(dir, 'demo-core.wasm'));
  copyFileSync(glue, join(dir, 'demo-core.mjs'));
  return {
    dir, wasmPath: join(dir, 'demo-core.wasm'), gluePath: join(dir, 'demo-core.mjs'),
    cleanup: () => { if (!destDir) rmSync(dir, { recursive: true, force: true }); },
  };
}

/** 实例化一个核心（独立线性内存与模型槽）。wasmDir 内须有 demo-core.wasm 与 demo-core.mjs（同一次构建）。 */
export async function loadCore(wasmDir) {
  const factory = (await import(pathToFileURL(join(wasmDir, 'demo-core.mjs')).href)).default;
  const core = await factory({ wasmBinary: readFileSync(join(wasmDir, 'demo-core.wasm')), print: () => {}, printErr: () => {} });
  if (!hasBossTuning(core)) throw new Error('这份 Wasm 没有 Boss 人格导出（需要任务 H2 之后的构建）');
  return core;
}

/** 核心里的人格预设列表 [{id, name, label}]（brute、control…；中文名莽夫、控场…）。 */
export const personaList = (core) => bossPresetList(core, BOSS_PRESET_KIND_PERSONA);

/**
 * 打一局。
 * @param core 核心实例
 * @param o {persona(人格 id 或 ASCII 名), seedLo, seedHi, students, fieldW, fieldH, patchVersion(6=无补丁),
 *           patchParams:[[键,值]…], tier:{id, studentModelHash|null, mixPermille}, studentModel:Uint8Array|null,
 *           maxTicks, quitTick(可选：虚拟玩家中途弃局的 tick), mode}
 * @returns {{replay, summary, ext, quit:boolean, truncated:boolean}}
 */
export function playGame(core, o) {
  const tier = o.tier ?? { id: 't0', studentModelHash: null, mixPermille: 0 };
  const nn = tier.studentModelHash !== null && tier.studentModelHash !== undefined;
  const flags = FLAG_PERKS | (nn ? FLAG_STUDENT_NN : 0);
  const recipeParams = [[MIX_KEY, tier.mixPermille]];
  const patchVersion = o.patchVersion ?? 6;
  // 契约 §3.2 / coreSetup：clear → flags → 补丁号 → 参数（补丁参数在前、配方参数在后，与服务器 rules.mjs 的 serverParams 同序）
  applySetup(core, {
    flags, patchVersion: patchVersion >= 7 ? patchVersion : 0, params: [...(o.patchParams ?? []), ...recipeParams],
  });
  // applySetup 会先 clear，所以人格在它之后写；下一次 reset 生效
  setBossPreset(core, BOSS_PRESET_KIND_PERSONA, o.persona);
  clearModel(core, MODEL_SLOT_STUDENT);
  clearModel(core, MODEL_SLOT_BOSS);
  if (nn) {
    if (!o.studentModel) throw new Error(`档位 ${tier.id} 需要学生模型字节`);
    loadModel(core, MODEL_SLOT_STUDENT, o.studentModel);
  }
  const fieldW = o.fieldW ?? 960;
  const fieldH = o.fieldH ?? 720;
  if (core._demo_reset_sized(o.seedLo >>> 0, o.seedHi >>> 0, o.students ?? 3, fieldW, fieldH) !== 1) {
    throw new Error('demo_reset_sized 失败');
  }
  const start = decodeExtState(readExtStateBytes(core));
  if (nn && start.studentModelHash !== tier.studentModelHash) {
    throw new Error(`学生模型哈希 ${start.studentModelHash} 与档位 ${tier.studentModelHash} 不符`);
  }
  const rec = new ReplayRecorder({
    mode: o.mode ?? 'standard', seedLo: o.seedLo >>> 0, seedHi: o.seedHi >>> 0, students: o.students ?? 3, fieldW, fieldH,
    flags: start.flags, patchVersion, configHash: start.configHash,
    studentModelHash: start.studentModelHash, bossModelHash: start.bossModelHash,
    params: recipeParams,
  });
  const maxTicks = o.maxTicks ?? 10800;
  const stopAt = Math.min(maxTicks, o.quitTick ?? Infinity);
  let tick = 0;
  for (; tick < stopAt; tick++) {
    if (core._demo_ext_step_ai(0) !== 1) break; // 局已结束（Boss 被击倒）时 step 被拒，不进回放
    rec.recordBytes(readLastInputRecord(core));
  }
  const summary = readCoreSummary(core);
  const ext = decodeExtState(readExtStateBytes(core));
  const dead = summary.status !== 0;
  const replay = rec.finish({ endStatus: summary.status, clientKills: summary.kills, outcome: dead ? 'dead' : 'abandon' });
  return {
    replay, summary, ext,
    quit: !dead && o.quitTick !== undefined && o.quitTick !== null && summary.tick >= o.quitTick && o.quitTick < maxTicks,
    truncated: !dead && summary.tick >= maxTicks,
  };
}
