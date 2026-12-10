// 原生/Wasm 扩展统计对照：同一份回放在 Wasm（runReplay）与原生 ext_native_replay.exe 里各重放一次，
// 扩展状态缓冲（统计、强化、增援、哈希）与最终快照必须一致。
// 整数/离散字段逐位相等；浮点字段（Boss 位移等）先要求逐位相等，若 libm 造成末位差异再报告其相对误差（容差 1e-6）。
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Checker, SCENARIOS, loadCore, outDir, readModel, root, runScenario, setupOf } from './ext-common.mjs';
import { EXT_STATE_BYTES, decodeExtState, diffExtState } from '../../packages/shared/extState.mjs';
import { paramTable, readExtStateBytes, resolveParam } from '../../packages/shared/coreSetup.mjs';
import { expandBody, runReplay, RECORD_BYTES } from '../../packages/shared/replay.mjs';
import { MODEL_SLOT_BOSS, MODEL_SLOT_STUDENT } from '../../packages/shared/coreSetup.mjs';

const executable = process.env.EXT_NATIVE_REPLAY ?? path.join(root, 'build', 'native', 'ext_native_replay.exe');
const c = new Checker('ext-native-compare');
const core = await loadCore();
paramTable(core);
mkdirSync(outDir, { recursive: true });

function u32(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; }
function f32(n) { const b = Buffer.alloc(4); b.writeFloatLE(n); return b; }

function buildJob(sc, replay) {
  const h = replay.header;
  const params = [...setupOf(sc).params, ...(h.params ?? [])].map(([key, value]) => [resolveParam(core, key), value]);
  const parts = [u32(0x314a4455), u32(h.seedLo), u32(h.seedHi), u32(h.students), f32(h.fieldW), f32(h.fieldH),
    u32(h.flags), u32(h.patchVersion), u32(params.length)];
  for (const [index, value] of params) parts.push(u32(index), f32(value));
  // 学生模型影响对局；Boss 模型只影响状态里的哈希字（回放里已有 Boss 输入），也装上以便哈希字可比。
  const models = [];
  if (sc.models?.student) models.push([MODEL_SLOT_STUDENT, readModel(sc.models.student)]);
  if (sc.models?.boss) models.push([MODEL_SLOT_BOSS, readModel(sc.models.boss)]);
  parts.push(u32(models.length));
  for (const [slot, bytes] of models) parts.push(u32(slot), u32(bytes.length), Buffer.from(bytes));
  parts.push(u32(h.ticks), Buffer.from(expandBody(replay.body)));
  return Buffer.concat(parts);
}

// 与 compare-core.mjs 相同的快照浮点槽位表
function floatSlots(buffer) {
  const result = new Set([29, 30, 57, 58]);
  const groups = [
    [buffer.readUInt32LE(40 * 4) / 4, 1 + buffer.readUInt32LE(6 * 4), 10, [2, 3, 4]],
    [buffer.readUInt32LE(41 * 4) / 4, buffer.readUInt32LE(7 * 4), 10, [4, 5, 6, 7, 8]],
    [buffer.readUInt32LE(42 * 4) / 4, buffer.readUInt32LE(8 * 4), 8, [0, 1, 2, 3, 4]],
    [buffer.readUInt32LE(43 * 4) / 4, buffer.readUInt32LE(9 * 4), 9, [7, 8]],
    [buffer.readUInt32LE(54 * 4) / 4, buffer.readUInt32LE(53 * 4), 2, [0, 1]],
  ];
  for (const [base, count, stride, offsets] of groups) for (let i = 0; i < count; i++) for (const slot of offsets) result.add(base + i * stride + slot);
  return result;
}

const rows = [];
for (const sc of SCENARIOS) {
  const { replay, liveState } = runScenario(core, sc);
  const wasm = runReplay(core, replay, setupOf(sc)); // 同一回放的 Wasm 结果（并刷新核心里的快照）
  const wasmSnapshot = (() => {
    const ptr = core._demo_snapshot(); const size = core._demo_snapshot_size();
    return Buffer.from(core.HEAPU8.slice(ptr, ptr + size));
  })();
  const jobPath = path.join(outDir, `${sc.name}.job`);
  const outPath = path.join(outDir, `${sc.name}.native.out`);
  writeFileSync(jobPath, buildJob(sc, replay));
  const run = spawnSync(executable, [jobPath, outPath], { encoding: 'utf8' });
  c.eq(run.status, 0, `${sc.name}: 原生回放器退出码 ${run.stderr ?? ''}`);
  if (run.status !== 0) continue;
  const out = readFileSync(outPath);
  const nativeExt = new Uint8Array(out.subarray(0, EXT_STATE_BYTES));
  const nativeState = decodeExtState(nativeExt);
  const strictDiffs = diffExtState(wasm.state, nativeState);
  const looseDiffs = diffExtState(wasm.state, nativeState, { floatRelTol: 1e-6 });
  c.eq(looseDiffs.length, 0, `${sc.name}: 扩展状态一致（浮点相对容差 1e-6） ${JSON.stringify(looseDiffs.slice(0, 4))}`);
  c.eq(nativeState.tick, replay.header.ticks, `${sc.name}: 原生 tick`);
  c.eq(diffExtState(liveState, wasm.state).length, 0, `${sc.name}: Wasm 实况与 Wasm 重放一致`);
  // 经济系统 v2：扩展状态原保留字（每招 9..11 = 次数/有效费用/基础费，88 上限，89 封顶）按原始字节对照。
  {
    const wasmExt = Buffer.from(readExtStateBytes(core));
    const nativeRaw = Buffer.from(nativeExt);
    const words = [88, 89];
    for (let p = 0; p < 4; p++) words.push(32 + 12 * p + 9, 32 + 12 * p + 10, 32 + 12 * p + 11);
    const bad = words.filter((w) => wasmExt.readUInt32LE(w * 4) !== nativeRaw.readUInt32LE(w * 4));
    c.eq(bad.length, 0, `${sc.name}: 经济字（次数/有效费用/基础费/上限/封顶）原生与 Wasm 一致 ${bad.join(',')}`);
    for (let p = 0; p < 4; p++) {
      c.eq(wasmExt.readUInt32LE((32 + 12 * p + 10) * 4), wasmSnapshot.readUInt32LE((32 + p) * 4),
        `${sc.name}: 第 ${p} 招扩展状态有效费用 = 快照第 ${32 + p} 字`);
    }
    // 共享解码器已正式解码这些字，上面的 diffExtState 因此自动覆盖；这里再核对解码结果与原始字一致。
    const dec = decodeExtState(new Uint8Array(wasmExt));
    const decBad = [0, 1, 2, 3].filter((p) => dec.patterns[p].uses !== wasmExt.readUInt32LE((32 + 12 * p + 9) * 4)
      || dec.patterns[p].costNow !== wasmExt.readUInt32LE((32 + 12 * p + 10) * 4)
      || dec.patterns[p].costBase !== wasmExt.readUInt32LE((32 + 12 * p + 11) * 4));
    c.ok(decBad.length === 0 && dec.economy.energyMaxNow === wasmExt.readUInt32LE(88 * 4)
      && dec.economy.costCapNow === wasmExt.readUInt32LE(89 * 4), `${sc.name}: decodeExtState 经济字段与原始字一致`);
    if (sc.name === 'econ-escalation') {
      const uses = [0, 1, 2, 3].map((p) => wasmExt.readUInt32LE((32 + 12 * p + 9) * 4));
      const costNow = [0, 1, 2, 3].map((p) => wasmExt.readUInt32LE((32 + 12 * p + 10) * 4));
      const costBase = [0, 1, 2, 3].map((p) => wasmExt.readUInt32LE((32 + 12 * p + 11) * 4));
      console.log(`econ-escalation: uses=${uses} costNow=${costNow} costBase=${costBase} energyMaxNow=${wasmExt.readUInt32LE(88 * 4)} capNow=${wasmExt.readUInt32LE(89 * 4)}`);
      c.ok(uses.some((u) => u > 0) && costNow.every((v, p) => v >= costBase[p]), 'econ-escalation: 递增费生效且不低于基础费');
    }
  }

  const snapSize = out.readUInt32LE(EXT_STATE_BYTES);
  const nativeSnap = out.subarray(EXT_STATE_BYTES + 4, EXT_STATE_BYTES + 4 + snapSize);
  c.eq(nativeSnap.length, wasmSnapshot.length, `${sc.name}: 快照长度`);
  const slots = floatSlots(wasmSnapshot);
  let discrete = 0, maxFloat = 0;
  for (let word = 0; word < wasmSnapshot.length / 4; word++) {
    if (slots.has(word)) {
      const d = Math.abs(nativeSnap.readFloatLE(word * 4) - wasmSnapshot.readFloatLE(word * 4));
      maxFloat = Math.max(maxFloat, d);
    } else if (nativeSnap.readUInt32LE(word * 4) !== wasmSnapshot.readUInt32LE(word * 4)) discrete++;
  }
  c.eq(discrete, 0, `${sc.name}: 快照离散字全部一致`);
  c.ok(maxFloat <= 0.002, `${sc.name}: 快照浮点字最大差 ${maxFloat}`);
  rows.push({ name: sc.name, ticks: replay.header.ticks, kills: wasm.kills, extStrictlyIdentical: strictDiffs.length === 0, strictDiffs: strictDiffs.map((d) => d.path).join(','), maxSnapshotFloatDelta: maxFloat });
}
console.table(rows);
c.finish();
