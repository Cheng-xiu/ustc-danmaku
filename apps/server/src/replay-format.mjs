// 回放 body 的纯 JS 解析（契约 §5）：[u16 重复次数][20 字节记录]… 小端。
// 服务器只用它做“形状校验”和从输入序列取特征；复算本身由 verifier 完成。
export const RECORD_BYTES = 20;
export const RUN_BYTES = 2 + RECORD_BYTES;

/**
 * 解码游程编码的回放 body。
 * @param {Uint8Array} bytes
 * @returns {{ok:true, ticks:number, runs:Array<{count:number, moveX:number, moveY:number, aimX:number, aimY:number, attacks:number, aimValid:number, perkChoice:number, reinforceAdd:number}>}
 *          | {ok:false, reason:string}}
 */
export function decodeReplayBody(bytes) {
  if (!(bytes instanceof Uint8Array)) return { ok: false, reason: 'bad_replay' };
  if (bytes.length === 0 || bytes.length % RUN_BYTES !== 0) return { ok: false, reason: 'bad_replay' };
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const runs = [];
  let ticks = 0;
  for (let off = 0; off < bytes.length; off += RUN_BYTES) {
    const count = dv.getUint16(off, true);
    if (count === 0) return { ok: false, reason: 'bad_replay' };
    const moveX = dv.getFloat32(off + 2, true);
    const moveY = dv.getFloat32(off + 6, true);
    const aimX = dv.getFloat32(off + 10, true);
    const aimY = dv.getFloat32(off + 14, true);
    if (![moveX, moveY, aimX, aimY].every(Number.isFinite)) return { ok: false, reason: 'bad_replay' };
    runs.push({
      count, moveX, moveY, aimX, aimY,
      attacks: bytes[off + 18], aimValid: bytes[off + 19],
      perkChoice: bytes[off + 20], reinforceAdd: bytes[off + 21],
    });
    ticks += count;
  }
  return { ok: true, ticks, runs };
}

/** 供测试与假复算器使用：把 runs 编回字节。 */
export function encodeReplayBody(runs) {
  const out = new Uint8Array(runs.length * RUN_BYTES);
  const dv = new DataView(out.buffer);
  runs.forEach((r, i) => {
    const off = i * RUN_BYTES;
    dv.setUint16(off, r.count, true);
    dv.setFloat32(off + 2, r.moveX ?? 0, true);
    dv.setFloat32(off + 6, r.moveY ?? 0, true);
    dv.setFloat32(off + 10, r.aimX ?? 0, true);
    dv.setFloat32(off + 14, r.aimY ?? 0, true);
    out[off + 18] = r.attacks ?? 0;
    out[off + 19] = r.aimValid ?? 0;
    out[off + 20] = r.perkChoice ?? 0;
    out[off + 21] = r.reinforceAdd ?? 0;
  });
  return out;
}

/**
 * 规范化的回放体字节（用于去重指纹）：每条记录按契约 §5 的规范化规则整理（attacks 取低 4 位；attacks==0
 * 或瞄准长度 < 1e-6 时 aimValid=0 且 aim=(0,0)；perkChoice 限 0..3；reinforceAdd 限 0..8；-0 记为 +0），
 * 再把相邻相同的记录合并为 [u32 次数][20 字节]。同一串逐 tick 输入无论怎样切分游程、在无效字段里塞什么字节，
 * 结果都相同——原始字节可以有多种表示，按原始字节去重挡不住“同一局换个编码再传一次”。
 * @param {Array} runs decodeReplayBody 的 runs
 * @returns {Uint8Array}
 */
export function canonicalBodyBytes(runs) {
  const z = (v) => (v === 0 ? 0 : v); // -0 → +0
  const recs = [];
  for (const r of runs) {
    const attacks = r.attacks & 15;
    let aimX = z(r.aimX);
    let aimY = z(r.aimY);
    const aimValid = attacks !== 0 && r.aimValid !== 0 && Math.hypot(aimX, aimY) >= 1e-6 ? 1 : 0;
    if (!aimValid) { aimX = 0; aimY = 0; }
    const rec = new Uint8Array(RECORD_BYTES);
    const dv = new DataView(rec.buffer);
    dv.setFloat32(0, z(r.moveX), true);
    dv.setFloat32(4, z(r.moveY), true);
    dv.setFloat32(8, aimX, true);
    dv.setFloat32(12, aimY, true);
    rec[16] = attacks;
    rec[17] = aimValid;
    rec[18] = r.perkChoice <= 3 ? r.perkChoice : 0;
    rec[19] = Math.min(8, r.reinforceAdd);
    const last = recs[recs.length - 1];
    if (last && last.rec.every((b, i) => b === rec[i])) last.count += r.count;
    else recs.push({ count: r.count, rec });
  }
  const out = new Uint8Array(recs.length * (4 + RECORD_BYTES));
  const dv = new DataView(out.buffer);
  recs.forEach(({ count, rec }, i) => {
    dv.setUint32(i * (4 + RECORD_BYTES), count, true);
    out.set(rec, i * (4 + RECORD_BYTES) + 4);
  });
  return out;
}

/**
 * 整局是否“全程不操作”：按与 canonicalBodyBytes 相同的规范化，每个 tick 都没有移动、出招、强化选择与增援。
 * 这样的局对不同玩家天然完全相同（同一每日考题挂机），因而不视为“搬运”。
 */
export function isIdleInput(runs) {
  return runs.every((r) => r.moveX === 0 && r.moveY === 0 && (r.attacks & 15) === 0
    && !(r.perkChoice >= 1 && r.perkChoice <= 3) && Math.min(8, r.reinforceAdd) === 0);
}

/** 输入序列统计：有移动输入的 tick 占比、出招请求次数、每个强化选择。 */
export function inputStats(runs) {
  let ticks = 0;
  let moveTicks = 0;
  let attackRequests = 0;
  const perkChoices = [];
  for (const r of runs) {
    ticks += r.count;
    if (r.moveX !== 0 || r.moveY !== 0) moveTicks += r.count;
    if (r.attacks !== 0) attackRequests += r.count;
    if (r.perkChoice !== 0) perkChoices.push(r.perkChoice);
  }
  return { ticks, moveTicks, attackRequests, perkChoices };
}
