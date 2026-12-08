// 真实复算器：在 worker_threads 里加载与网页同一份 demo-core.wasm，用 packages/shared 的 runReplay 重放回放。
//
// 输入（由 verifier.mjs 的 VerifierPool 转发，见该文件头）：
//   header        已校验的回放头（含可选 params）
//   replayBytes   回放 body（游程编码）
//   serverParams  服务器认可的参数列表 [[key,value]…] = 库里的补丁参数 + 服务器判定的配方参数（rules.mjs）
//   models        { student, boss }：服务器按头部哈希从自己库里取出的模型字节（或 null）
// 流程：清空两个模型槽 → 装入服务器的模型并核对哈希 → 用 serverParams 在同一核心上算“期望配置哈希”
//       （与网页同一构造顺序：默认配置 → 补丁参数 → 配方参数 → flags → 场地，均由桥接的待用设置完成）
//       → runReplay(core, replay, {params: serverParams, expectedConfigHash}) → 以复算结果为准。
// 头部的 params / configHash 只作为“客户端声称”，与期望不符即拒绝。
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

let core = null;
let lib = null;

const sharedUrl = (name) => new URL(`../../../packages/shared/${name}`, import.meta.url);

export async function init(workerData) {
  for (const name of ['replay.mjs', 'coreSetup.mjs', 'extState.mjs']) {
    if (!existsSync(fileURLToPath(sharedUrl(name)))) throw new Error(`缺少 packages/shared/${name}`);
  }
  const [replay, coreSetup, extState] = await Promise.all([
    import(sharedUrl('replay.mjs').href), import(sharedUrl('coreSetup.mjs').href), import(sharedUrl('extState.mjs').href),
  ]);
  lib = { ...replay, ...coreSetup, ...extState };
  const wasmPath = workerData.wasmPath;
  if (!wasmPath || !existsSync(wasmPath)) throw new Error(`找不到 demo-core.wasm：${wasmPath}`);
  const gluePath = workerData.gluePath || join(dirname(wasmPath), 'demo-core.mjs');
  if (!existsSync(gluePath)) throw new Error(`找不到 Emscripten 胶水 demo-core.mjs：${gluePath}`);
  const factory = (await import(pathToFileURL(gluePath).href)).default;
  if (typeof factory !== 'function') throw new Error('demo-core.mjs 没有默认导出的模块工厂');
  const wasmBinary = await readFile(wasmPath);
  core = await factory({ wasmBinary, print: () => {}, printErr: () => {} });
  if (!lib.hasExtensions(core)) throw new Error('这份 demo-core.wasm 没有 demo_ext_* 扩展导出（需最终冲刺构建）');
}

const REASON_BY_CODE = {
  format: 'bad_replay',
  header: 'bad_replay',
  'config-hash': 'config_hash_mismatch',
  'model-hash': 'model_hash_mismatch',
  setup: 'bad_params',
  reset: 'bad_setup',
  step: 'step_rejected',
  core: 'sim_error',
};

/** 算“服务器认可规则”下的初始配置哈希：与 runReplay 内部相同的待用设置与 reset。 */
function expectedHash(header, serverParams) {
  lib.applySetup(core, {
    flags: header.flags,
    patchVersion: header.patchVersion >= 7 ? header.patchVersion : 0,
    params: serverParams,
  });
  if (core._demo_reset_sized(header.seedLo, header.seedHi, header.students, header.fieldW, header.fieldH) !== 1) {
    return null;
  }
  return lib.decodeExtState(lib.readExtStateBytes(core)).configHash >>> 0;
}

export async function verify({ header, replayBytes, serverParams = [], models = {} }) {
  if (core === null || lib === null) return { ok: false, reason: 'verifier_unavailable' };
  // 1. 模型槽是进程级全局状态：先清空，避免上一局残留的模型改变结果或扩展状态里的哈希
  lib.clearModel(core, lib.MODEL_SLOT_STUDENT);
  lib.clearModel(core, lib.MODEL_SLOT_BOSS);
  const slots = [['student', lib.MODEL_SLOT_STUDENT, header.studentModelHash], ['boss', lib.MODEL_SLOT_BOSS, header.bossModelHash]];
  for (const [role, slot, want] of slots) {
    const bytes = models?.[role];
    if (want === 0) continue;
    if (!bytes) return { ok: false, reason: 'unknown_model' };
    let got;
    try {
      got = lib.loadModel(core, slot, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
    } catch {
      return { ok: false, reason: 'bad_model' };
    }
    if (got !== want) return { ok: false, reason: 'model_hash_mismatch' };
  }

  // 2. 期望配置哈希（服务器自己的补丁 + 配方）
  let expected;
  try {
    expected = expectedHash(header, serverParams);
  } catch {
    return { ok: false, reason: 'bad_params' };
  }
  if (expected === null) return { ok: false, reason: 'bad_setup' };
  if (expected !== header.configHash) return { ok: false, reason: 'config_hash_mismatch', expectedConfigHash: expected };

  // 3. 重放（runReplay 再核一次：头部哈希、期望哈希、模型哈希，逐 tick 步进）
  let out;
  try {
    out = lib.runReplay(core, { header, body: replayBytes }, { params: serverParams, expectedConfigHash: expected });
  } catch (error) {
    if (error && error.name === 'ReplayError') return { ok: false, reason: REASON_BY_CODE[error.code] ?? 'sim_error' };
    throw error;
  }
  if (out.mismatches.length > 0) {
    const ticks = out.mismatches.some((m) => m.field === 'ticks');
    return { ok: false, reason: ticks ? 'ticks_mismatch' : 'result_mismatch' };
  }
  return {
    ok: true,
    kills: out.kills,
    ticks: out.ticks,
    endStatus: out.status,
    gpaHundredths: out.gpaHundredths,
    // 初始配置哈希（= 期望值）。注意 extStats.configHash 是终局值：选强化后会变，不能拿来和头部比
    configHash: expected,
    studentModelHash: out.state.studentModelHash >>> 0,
    bossModelHash: out.state.bossModelHash >>> 0,
    extStats: out.state,
  };
}
