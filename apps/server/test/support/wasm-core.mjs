// 端到端测试夹具：把构建产物 demo-core.wasm 与胶水复制到临时目录后加载（别的任务可能同时在重建 wasm），
// 在测试进程里用同一份 Wasm 真实地打一局并录回放（脚本 Boss 由 demo_ext_step_ai 驱动，配合 demo_ext_last_input 录制）。
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  applySetup, clearModel, loadModel, readExtStateBytes, readLastInputRecord, MODEL_SLOT_BOSS, MODEL_SLOT_STUDENT,
} from '../../../../packages/shared/coreSetup.mjs';
import { decodeExtState } from '../../../../packages/shared/extState.mjs';
import { ReplayRecorder, normalizeInput, readCoreSummary, stepCore } from '../../../../packages/shared/replay.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = join(here, '..', '..', '..', '..');
/** npm run build 的 build:wasm 产物位置（scripts/build-wasm.ps1 默认 OutDir）。 */
export const BUILT_WASM_DIR = join(repoRoot, 'apps', 'web', 'public', 'wasm');
export const AI_DATA_DIR = join(repoRoot, 'tests', 'data', 'ai');

/** 复制 wasm 与胶水到新临时目录；构建产物不存在时返回 null（调用方跳过测试并说明）。 */
export function copyWasm() {
  const wasm = join(BUILT_WASM_DIR, 'demo-core.wasm');
  const glue = join(BUILT_WASM_DIR, 'demo-core.mjs');
  if (!existsSync(wasm) || !existsSync(glue)) return null;
  const dir = mkdtempSync(join(tmpdir(), 'danmaku-wasm-'));
  copyFileSync(wasm, join(dir, 'demo-core.wasm'));
  copyFileSync(glue, join(dir, 'demo-core.mjs'));
  return { dir, wasmPath: join(dir, 'demo-core.wasm'), gluePath: join(dir, 'demo-core.mjs'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 用临时目录里的那一份实例化一个核心（独立线性内存与模型槽）。 */
export async function loadCore(copy) {
  const factory = (await import(pathToFileURL(copy.gluePath).href)).default;
  return factory({ wasmBinary: readFileSync(copy.wasmPath), print: () => {}, printErr: () => {} });
}

export const readAiModel = (name) => new Uint8Array(readFileSync(join(AI_DATA_DIR, name)));

/**
 * 真实打一局并录回放：先由脚本 Boss（demo_ext_step_ai(0)）打 aiTicks 个 tick，之后 Boss 原地不动、不出招，直到被击倒。
 * （实测脚本 Boss 对脚本学生几乎不死，见契约 §3.7；这里让它“挂机”以得到 outcome:'dead' 的完整局。）
 * @param core 核心实例
 * @param o {mode, seedLo, seedHi, students, fieldW, fieldH, flags, patchVersion, params(按 §3.2 顺序写入的全部参数),
 *           headerParams(写进回放头的配方参数), models:{student?,boss?}, aiTicks, maxTicks}
 */
export function playRun(core, o) {
  applySetup(core, { flags: o.flags, patchVersion: o.patchVersion >= 7 ? o.patchVersion : 0, params: o.params ?? [] });
  clearModel(core, MODEL_SLOT_STUDENT);
  clearModel(core, MODEL_SLOT_BOSS);
  if (o.models?.student) loadModel(core, MODEL_SLOT_STUDENT, o.models.student);
  if (o.models?.boss) loadModel(core, MODEL_SLOT_BOSS, o.models.boss);
  const fieldW = o.fieldW ?? 960;
  const fieldH = o.fieldH ?? 720;
  if (core._demo_reset_sized(o.seedLo, o.seedHi, o.students, fieldW, fieldH) !== 1) throw new Error('reset 失败');
  const start = decodeExtState(readExtStateBytes(core));
  const rec = new ReplayRecorder({
    mode: o.mode, seedLo: o.seedLo, seedHi: o.seedHi, students: o.students, fieldW, fieldH,
    flags: start.flags, patchVersion: o.patchVersion, configHash: start.configHash,
    studentModelHash: start.studentModelHash, bossModelHash: start.bossModelHash,
    ...(o.headerParams ? { params: o.headerParams } : {}),
  });
  const aiTicks = o.aiTicks ?? 1800;
  const maxTicks = o.maxTicks ?? 40000;
  let tick = 0;
  for (; tick < aiTicks; tick++) {
    if (core._demo_ext_step_ai(0) !== 1) break;
    rec.recordBytes(readLastInputRecord(core));
  }
  for (; tick < maxTicks; tick++) {
    const n = normalizeInput({ moveX: 0, moveY: 0, perkChoice: 0 });
    if (stepCore(core, n) !== 1) break;
    rec.push(n);
  }
  const summary = readCoreSummary(core);
  const end = decodeExtState(readExtStateBytes(core));
  const replay = rec.finish({
    endStatus: summary.status, clientKills: summary.kills, outcome: summary.status === 0 ? 'abandon' : 'dead',
  });
  return { replay, summary, startState: start, endState: end };
}
