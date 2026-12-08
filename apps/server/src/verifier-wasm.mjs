// 真实复算器（骨架）——成绩复算的接入点。**本波未接入、未验证**：下一波由集成任务完成。
//
// 接入步骤（A3 的 packages/shared 与 Wasm 导出就绪后）：
//   1. init(): 读取 WASM_PATH（默认 DATA_DIR/demo-core.wasm，即与网页同一份 demo-core.wasm），
//      用与 apps/web/src/wasm 相同的方式实例化，得到 coreExports（9 个旧导出 + demo_ext_*）。
//      每个 worker 只实例化一次；复算互相独立，靠 demo_reset 重置世界。
//   2. verify(): 按 header 建 setup（补丁参数、flags、模型），调用
//      packages/shared/replay.mjs 的 runReplay(coreExports, replay, setup)，
//      取回最终击倒数、tick、状态、扩展统计（decodeExtState 的结果），映射成 verifier 契约返回值。
//   3. 校验 configHash / 模型哈希：与头部不符返回 ok:false，reason 为
//      config_hash_mismatch / model_hash_mismatch（verifier.mjs 之外的 app.mjs 也会再核对一遍）。
//
// 在接入之前，init() 会抛错，POST /api/runs 返回 503 verifier_unavailable，而不是“信任客户端”。
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

let core = null;
let shared = null;

export async function init(workerData) {
  const sharedUrl = new URL('../../../packages/shared/replay.mjs', import.meta.url);
  if (!existsSync(fileURLToPath(sharedUrl))) {
    throw new Error('packages/shared/replay.mjs 不存在：真实复算器尚未接入');
  }
  shared = await import(pathToFileURL(fileURLToPath(sharedUrl)).href);
  const wasmPath = workerData.wasmPath;
  if (!wasmPath || !existsSync(wasmPath)) throw new Error(`找不到 demo-core.wasm：${wasmPath}`);
  const bytes = await readFile(wasmPath);
  core = await instantiateCore(bytes);
}

/**
 * TODO(下一波)：按网页端 apps/web/src/wasm 的加载方式实例化（含 Emscripten 的 imports）。
 * 这里故意不猜测导入对象，避免出现“看似可用、实则未验证”的实现。
 */
async function instantiateCore(_bytes) {
  throw new Error('instantiateCore 尚未实现（下一波接入）');
}

export async function verify({ header, replayBytes, patch, models }) {
  if (core === null || shared === null) return { ok: false, reason: 'verifier_unavailable' };
  // 以下调用形状依据契约 §5 的描述编写，尚未对照 A3 的真实 API 验证。
  const setup = {
    mode: header.mode,
    seedLo: header.seedLo, seedHi: header.seedHi,
    students: header.students, fieldW: header.fieldW, fieldH: header.fieldH,
    flags: header.flags,
    patchVersion: header.patchVersion,
    params: patch?.params ?? [],
    models: { student: models.student ?? null, boss: models.boss ?? null },
  };
  const replay = { header, body: replayBytes };
  const out = await shared.runReplay(core, replay, setup);
  if (!out || out.ok === false) return { ok: false, reason: out?.reason ?? 'sim_error' };
  const ext = out.extStats ?? out.ext;
  return {
    ok: true,
    kills: out.kills,
    ticks: out.ticks,
    endStatus: out.status ?? out.endStatus,
    extStats: ext,
  };
}
