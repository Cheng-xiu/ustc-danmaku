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
