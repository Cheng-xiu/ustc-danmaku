// 扩展状态缓冲解码（契约 §4.3）：96 个小端 u32 字 = 384 字节。纯 ESM、无依赖。

export const EXT_STATE_WORDS = 96;
export const EXT_STATE_BYTES = 384;
export const EXT_STATE_MAGIC = 0x55445831;
export const EXT_STATE_VERSION = 1;
export const PERK_COUNT = 12;
export const PATTERN_COUNT = 4;
const NONE = 0xffffffff;

function viewOf(bytes) {
  if (bytes instanceof ArrayBuffer) return new DataView(bytes);
  if (ArrayBuffer.isView(bytes)) return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  throw new TypeError('decodeExtState 需要 Uint8Array、其他类型化数组视图或 ArrayBuffer');
}

/**
 * 解码扩展状态。魔数、版本或字节数不符时抛出 RangeError（宁可拒绝，不猜）。
 * 返回的全部是普通数字/数组/对象（不引用输入缓冲），可以安全保存。
 * @param {Uint8Array | ArrayBuffer} bytes
 */
export function decodeExtState(bytes) {
  const view = viewOf(bytes);
  if (view.byteLength !== EXT_STATE_BYTES) {
    throw new RangeError(`扩展状态应为 ${EXT_STATE_BYTES} 字节，实际 ${view.byteLength}`);
  }
  const u = (word) => view.getUint32(word * 4, true);
  const f = (word) => view.getFloat32(word * 4, true);
  if (u(0) !== EXT_STATE_MAGIC) throw new RangeError(`扩展状态魔数错误：0x${u(0).toString(16)}`);
  if (u(1) !== EXT_STATE_VERSION) throw new RangeError(`扩展状态版本不支持：${u(1)}`);
  if (u(2) !== EXT_STATE_BYTES) throw new RangeError(`扩展状态头部字节数错误：${u(2)}`);

  const perkOfferIds = [];
  for (let i = 0; i < 3; i++) if (u(9 + i) !== NONE) perkOfferIds.push(u(9 + i));
  const perkLevels = [];
  for (let i = 0; i < PERK_COUNT; i++) perkLevels.push(u(18 + i));
  const patterns = [];
  for (let p = 0; p < PATTERN_COUNT; p++) {
    const b = 32 + 12 * p;
    patterns.push({
      accepted: u(b), rejectedNoEnergy: u(b + 1), rejectedBusy: u(b + 2), rejectedGeometry: u(b + 3),
      bullets: u(b + 4), hits: u(b + 5), kills: u(b + 6), energySpent: u(b + 7),
      // 契约中此字为保留；本实现把“没有存活学生”拒绝数写在这里（见 docs/final-sprint/ext-abi.md）。
      rejectedNoTarget: u(b + 8),
      // 经济系统 v2（原保留字 9..11，economy-v2-spec.md §7）：本局被接受次数、当前有效费用、强化后的基础费。
      // 旧核心这三字为 0；基础费硬下界 >= 5，所以 costBase === 0 即“旧核心未提供”。
      uses: u(b + 9), costNow: u(b + 10), costBase: u(b + 11),
    });
  }
  const firstHit = u(86);
  const lastKnock = u(87);
  return {
    version: u(1),
    tick: u(3),
    flags: u(4),
    configHash: u(5),
    studentModelHash: u(6),
    bossModelHash: u(7),
    perkOffer: { open: u(8) !== 0, ids: perkOfferIds, remainingTicks: u(30) },
    perkPicks: u(12),
    perkLevels,
    reinforce: {
      queue: u(13),
      previewActive: u(14) !== 0,
      spawnTick: u(15),
      pointX: f(16),
      pointY: f(17),
    },
    patterns,
    global: {
      moveTicks: u(80),
      energyFullIdleTicks: u(81),
      bossHitsTaken: u(82),
      bossDistance: f(83),
      nearestDistSum: f(84),
      nearestSamples: u(85),
      firstBossHitTick: firstHit === NONE ? -1 : firstHit,
      lastKnockdownTick: lastKnock === NONE ? -1 : lastKnock,
    },
    // 经济系统 v2（原保留字 88、89）：当前有效能量上限、未与基础费取大的封顶。旧核心为 0。
    economy: { energyMaxNow: u(88), costCapNow: u(89) },
  };
}

function flatten(value, prefix, out) {
  if (Array.isArray(value)) value.forEach((v, i) => flatten(v, `${prefix}[${i}]`, out));
  else if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) flatten(value[key], prefix ? `${prefix}.${key}` : key, out);
  } else out.push([prefix, value]);
}

/**
 * 比较两份扩展状态（字节或已解码对象），返回差异列表 [{path, a, b}]，空数组 = 一致。
 * 浮点字段（boss 位移等）可给相对容差；整数与离散字段必须逐位一致。
 * @param {{floatRelTol?: number}} [options] 默认 floatRelTol=0（要求完全一致）
 */
export function diffExtState(a, b, options = {}) {
  const tol = options.floatRelTol ?? 0;
  const da = a instanceof Uint8Array || a instanceof ArrayBuffer ? decodeExtState(a) : a;
  const db = b instanceof Uint8Array || b instanceof ArrayBuffer ? decodeExtState(b) : b;
  const fa = []; const fb = [];
  flatten(da, '', fa); flatten(db, '', fb);
  const floatPaths = new Set(['reinforce.pointX', 'reinforce.pointY', 'global.bossDistance', 'global.nearestDistSum']);
  const diffs = [];
  for (let i = 0; i < fa.length; i++) {
    const [path, x] = fa[i];
    const y = fb[i]?.[1];
    if (floatPaths.has(path) && tol > 0) {
      const scale = Math.max(Math.abs(x), Math.abs(y), 1e-9);
      if (!(Math.abs(x - y) <= tol * scale)) diffs.push({ path, a: x, b: y });
    } else if (!Object.is(x, y) && !(x === y)) diffs.push({ path, a: x, b: y });
  }
  return diffs;
}
