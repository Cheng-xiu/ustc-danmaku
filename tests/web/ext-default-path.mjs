// 默认路径守卫：从未调用 demo_ext_setup_* 时，新 Wasm 的逐 tick 快照必须与改动前的基线 Wasm
// （.sprint-logs/baseline-demo-core.wasm）逐字节相同；demo_ext_setup_clear 之后的 reset 同样如此。
// 基线 .wasm 用当前胶水代码经 locateFile 实例化（导出集合是新旧的子集关系，旧导出名不变）。
import { existsSync } from 'node:fs';
import path from 'node:path';
import { Checker, loadCore, loadCoreFromBinary, root } from './ext-common.mjs';

const c = new Checker('ext-default-path');
const baselinePath = path.join(root, '.sprint-logs', 'baseline-demo-core.wasm');
if (!existsSync(baselinePath)) {
  console.log(`ext-default-path: SKIP（没有基线 ${baselinePath}）`);
  process.exit(0);
}
const baseline = await loadCoreFromBinary(baselinePath);
const current = await loadCore();
const cleared = await loadCore();
cleared._demo_ext_setup_clear();
c.eq(typeof baseline._demo_ext_version, 'undefined', '基线 Wasm 确实没有扩展导出');
c.eq(typeof current._demo_ext_version, 'function', '当前 Wasm 有扩展导出');

const snap = (m) => {
  const ptr = m._demo_snapshot(); const size = m._demo_snapshot_size();
  if (!ptr || !size) throw new Error('快照为空');
  return Buffer.from(m.HEAPU8.slice(ptr, ptr + size));
};
const dirs = [[1, 0], [Math.fround(.70710677), Math.fround(.70710677)], [0, 1], [-Math.fround(.70710677), Math.fround(.70710677)],
  [-1, 0], [-Math.fround(.70710677), -Math.fround(.70710677)], [0, -1], [Math.fround(.70710677), -Math.fround(.70710677)]];
const cases = [[20261006, 0, 3, 960, 720, 0], [12345, 0, 1, 960, 720, 0], [0x9abcdef0, 0x12345678, 8, 960, 720, 0],
  [20261007, 0, 3, 1120, 617.1428833, 0], [7654321, 0, 8, 1280, 540, 0], [13579, 0, 3, 650, 1063.38464, 0],
  [20261006, 0, 3, 960, 720, 1], [20261007, 0, 3, 1120, 617.1428833, 1], [7654321, 0, 8, 1280, 540, 1], [13579, 0, 3, 650, 1063.38464, 1]];
let compared = 0;
for (const [lo, hi, students, w, h, manual] of cases) {
  const tag = `${lo}/${hi}/${students}/${w}x${h}/${manual ? 'manual' : 'auto'}`;
  const machines = [baseline, current, cleared];
  for (const m of machines) if (m._demo_reset_sized(lo, hi, students, w, h) !== 1) throw new Error(`reset 失败 ${tag}`);
  let mismatch = null;
  const check = (tick) => {
    const [a, b, d] = machines.map(snap);
    if (!a.equals(b) && !mismatch) mismatch = `新旧不同 tick=${tick}`;
    if (!a.equals(d) && !mismatch) mismatch = `clear 之后不同 tick=${tick}`;
    compared++;
  };
  check(-1);
  for (let tick = 0; tick < 3600 && !mismatch; tick++) {
    const segment = Math.floor(tick / 120) % 4;
    const mx = segment === 0 ? 1 : segment === 2 ? -1 : 0;
    const my = segment === 1 ? -1 : segment === 3 ? 1 : 0;
    let attacks = tick % 240 === 0 ? 1 << (Math.floor(tick / 240) % 4) : 0;
    if (tick % 240 === 10) attacks = 8;
    const pointer = Math.floor(tick / 300) % 3 === 1 ? 1 : 0;
    const args = [mx, my, pointer, tick % 600 < 300 ? 260 : 720, tick % 480 < 240 ? 540 : 180, attacks];
    const results = machines.map((m) => (manual ? m._demo_step_aim(...args, ...dirs[Math.floor(tick / 300) % 8]) : m._demo_step(...args)));
    if (new Set(results).size !== 1 && !mismatch) mismatch = `step 返回值不同 tick=${tick}`;
    check(tick);
  }
  c.ok(!mismatch, `默认路径逐字节一致 ${tag}`, mismatch ?? '');
}
console.log(`逐字节对照的快照份数：${compared}`);
c.finish();
