// 补丁应用顺序（契约 §3.2，任务 H2 修正桥接）：待用参数先写在 960×720 默认配置上，再缩放到场地。
// 对 3 种验收场地（650×1063、1280×540、960×720）与两组补丁（只有 course.lane_spread_px=148；全部键（v8 起 67 个）取调参上界），
// Wasm 必须能开局，且 Wasm 与原生桥接（ext_native_replay.exe，同一份 demo_bridge.c）的配置哈希、扩展状态与快照逐字节一致。
// 另核对：无补丁路径的配置哈希仍为默认值（契约 §3.2 记录的 759189668）。
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Checker, loadCore, outDir, root } from './ext-common.mjs';
import { EXT_STATE_BYTES, decodeExtState } from '../../packages/shared/extState.mjs';
import { applySetup, paramTable, readExtStateBytes } from '../../packages/shared/coreSetup.mjs';

const executable = process.env.EXT_NATIVE_REPLAY ?? path.join(root, 'build', 'native', 'ext_native_replay.exe');
const c = new Checker('ext-patch-order');
const core = await loadCore();
const table = paramTable(core);
mkdirSync(outDir, { recursive: true });

function u32(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; }
function f32(n) { const b = Buffer.alloc(4); b.writeFloatLE(n); return b; }

function snapshotBytes() {
  const ptr = core._demo_snapshot(); const size = core._demo_snapshot_size();
  return Buffer.from(core.HEAPU8.slice(ptr, ptr + size));
}

// 原生：0 tick 的回放任务，只做 setup + reset，输出扩展状态与快照。
function nativeReset(tag, seed, students, [w, h], flags, patch, params) {
  const parts = [u32(0x314a4455), u32(seed), u32(0), u32(students), f32(w), f32(h), u32(flags), u32(patch), u32(params.length)];
  for (const [index, value] of params) parts.push(u32(index), f32(value));
  parts.push(u32(0), u32(0));
  const jobPath = path.join(outDir, `patch-order-${tag}.job`);
  const outPath = path.join(outDir, `patch-order-${tag}.native.out`);
  writeFileSync(jobPath, Buffer.concat(parts));
  const run = spawnSync(executable, [jobPath, outPath], { encoding: 'utf8' });
  if (run.status !== 0) return { status: run.status, stderr: run.stderr };
  const out = readFileSync(outPath);
  const snapSize = out.readUInt32LE(EXT_STATE_BYTES);
  return { status: 0, ext: new Uint8Array(out.subarray(0, EXT_STATE_BYTES)), snapshot: out.subarray(EXT_STATE_BYTES + 4, EXT_STATE_BYTES + 4 + snapSize) };
}

const lane = table.find((entry) => entry.key === 'course.lane_spread_px');
c.ok(lane && lane.tuneMax === 148, 'course.lane_spread_px 的调参上界为 148');
const patches = [
  { name: 'lane148', params: [[lane.index, 148]] },
  { name: 'all-tune-max', params: table.map((entry) => [entry.index, entry.tuneMax]) },
];
const fields = [[650, 1063.38464], [1280, 540], [960, 720]];
const rows = [];
for (const patch of patches) {
  for (const field of fields) {
    const tag = `${patch.name}-${field[0]}`;
    applySetup(core, { flags: 1, patchVersion: 7, params: patch.params });
    const ok = core._demo_reset_sized(4321, 0, 3, field[0], field[1]);
    c.eq(ok, 1, `${tag}: Wasm 开局`);
    if (ok !== 1) continue;
    const wasmExt = readExtStateBytes(core);
    const wasmState = decodeExtState(wasmExt);
    const wasmSnap = snapshotBytes();
    // 补丁值按 960×720 写入：lane_spread_px 的生效值 = 148 × 场宽 / 960（两组补丁里 lane 都是 148；float 运算，允许末位误差）
    const live = core._demo_ext_param_info(lane.index, 6);
    const expectLane = 148 * field[0] / 960;
    c.ok(Math.abs(live - expectLane) < 1e-3, `${tag}: lane_spread_px 生效值 ${live} ≈ ${expectLane}`);
    const native = nativeReset(tag, 4321, 3, field, 1, 7, patch.params);
    c.eq(native.status, 0, `${tag}: 原生开局 ${native.stderr ?? ''}`);
    if (native.status !== 0) continue;
    const nativeState = decodeExtState(native.ext);
    c.eq(nativeState.configHash, wasmState.configHash, `${tag}: 原生与 Wasm 配置哈希一致`);
    c.ok(Buffer.from(native.ext).equals(Buffer.from(wasmExt)), `${tag}: 扩展状态逐字节一致`);
    c.ok(native.snapshot.equals(wasmSnap), `${tag}: 初始快照逐字节一致`);
    // 开局后能正常步进
    let stepped = 0;
    for (let t = 0; t < 120; t++) stepped += core._demo_step(t % 60 < 30 ? 1 : -1, 0, 0, 0, 0, 0);
    c.eq(stepped, 120, `${tag}: 开局后 120 tick 正常步进`);
    rows.push({ patch: patch.name, field: `${field[0]}x${field[1]}`, params: patch.params.length, configHash: wasmState.configHash, nativeHash: nativeState.configHash, laneLive: Number(live.toFixed(3)) });
  }
}

// 无补丁路径：clear 后 960×720 的哈希等于契约记录的默认哈希；从未调用 setup 的全新实例也一样。
const fresh = await loadCore();
c.eq(fresh._demo_reset_sized(1, 0, 3, 960, 720), 1, '全新实例开局');
c.eq(decodeExtState(readExtStateBytes(fresh)).configHash, 759189668, '全新实例：默认配置哈希 759189668');
applySetup(core, {});
c.eq(core._demo_reset_sized(1, 0, 3, 960, 720), 1, 'clear 后开局');
c.eq(decodeExtState(readExtStateBytes(core)).configHash, 759189668, 'clear 后：默认配置哈希 759189668');

console.table(rows);
c.finish();
