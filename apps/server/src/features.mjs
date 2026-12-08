// 行为特征：全部是纯函数，输入来自“服务器复算的扩展统计”与“回放输入序列”，不使用客户端自报数据。
//
// 扩展统计的形状以 packages/shared/extState.mjs 的 decodeExtState 为准（第 2 波已对照真实输出核对）：
//   { version, tick, flags, configHash(终局), studentModelHash, bossModelHash,
//     perkOffer:{open,ids,remainingTicks}, perkPicks, perkLevels: number[12],
//     reinforce:{queue,previewActive,spawnTick,pointX,pointY},
//     patterns: [{accepted, rejectedNoEnergy, rejectedBusy, rejectedGeometry, bullets, hits, kills, energySpent,
//                 rejectedNoTarget} × 4],                          // 顺序：桃李苑、课表、金矿、淋浴
//     global: {moveTicks, energyFullIdleTicks, bossHitsTaken, bossDistance, nearestDistSum, nearestSamples,
//              firstBossHitTick(无为 -1), lastKnockdownTick(无为 -1)} }
// normalizeExtStats 把它规范成同一形状（H3 起 version / perkOffer / reinforce 也保留，缺失为 null），也接受 §4.3 的 384 字节原始缓冲；
// 键名对大小写与下划线不敏感，并把第 1 波假定的 skills 视作 patterns 的别名（旧测试数据与旧导出）。
import { inputStats } from './replay-format.mjs';
import { decodeExtState } from '../../../packages/shared/extState.mjs';

export const SKILL_KEYS = ['ring', 'course', 'mine', 'shower'];
export const TICKS_PER_SEC = 60;

/** 强化类别：进攻 / 生存 / 经济（id 见契约 §3.4）。 */
export const PERK_CATEGORY = {
  attack: [3, 4, 5, 6, 7, 8],
  survive: [2, 9, 10],
  economy: [0, 1, 11],
};

/** 画像聚类使用的特征（顺序固定，质心按此顺序或按名字给出）。 */
export const PERSONA_FEATURES = [
  'ringShare', 'courseShare', 'mineShare', 'showerShare',
  'rejectRate', 'meanNearestDist', 'moveShare', 'idleFullShare',
  'killsPerMin', 'deathSec', 'perkAttack', 'perkSurvive', 'perkEconomy',
];

export const FEATURE_LABELS = {
  ringShare: '桃李苑占比', courseShare: '选课系统占比', mineShare: '一教金矿占比', showerShare: '期末淋浴占比',
  rejectRate: '出招被拒率', meanNearestDist: '与学生平均距离', moveShare: '移动占比', idleFullShare: '满能量空转占比',
  killsPerMin: '每分钟击倒', deathSec: '存活时长', perkAttack: '进攻型强化偏好', perkSurvive: '生存型强化偏好',
  perkEconomy: '经济型强化偏好',
};

const normKey = (k) => String(k).replace(/_/g, '').toLowerCase();

function lookup(obj, ...names) {
  if (obj === null || typeof obj !== 'object') return undefined;
  const wanted = new Set(names.map(normKey));
  for (const k of Object.keys(obj)) {
    if (wanted.has(normKey(k))) return obj[k];
  }
  return undefined;
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
/** 无值的 tick：-1（decodeExtState）或 0xFFFFFFFF（原始字）都记为 -1。 */
const tickOrNone = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v !== 0xffffffff ? v : -1);

/** 解码契约 §4.3 的 384 字节原始缓冲（用共享的 decodeExtState，魔数/版本/长度不符返回 null）。 */
export function decodeExtWords(bytes) {
  const u8 = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
  if (!(u8 instanceof Uint8Array)) return null;
  try {
    return decodeExtState(u8);
  } catch {
    return null;
  }
}

/** 把扩展统计规范化为固定结构；无法识别返回 null。 */
export function normalizeExtStats(raw) {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) {
    const decoded = decodeExtWords(raw);
    return decoded ? normalizeExtStats(decoded) : null;
  }
  if (typeof raw !== 'object') return null;
  const patternsRaw = lookup(raw, 'patterns', 'skills', 'skill', 'perSkill');
  const patterns = [];
  for (let i = 0; i < 4; i++) {
    const s = Array.isArray(patternsRaw) ? patternsRaw[i] : lookup(patternsRaw, SKILL_KEYS[i]);
    patterns.push({
      accepted: num(lookup(s, 'accepted')),
      rejectedNoEnergy: num(lookup(s, 'rejectedNoEnergy')),
      rejectedBusy: num(lookup(s, 'rejectedBusy')),
      rejectedGeometry: num(lookup(s, 'rejectedGeometry')),
      rejectedNoTarget: num(lookup(s, 'rejectedNoTarget')),
      bullets: num(lookup(s, 'bullets')),
      hits: num(lookup(s, 'hits')),
      kills: num(lookup(s, 'kills')),
      energySpent: num(lookup(s, 'energySpent')),
    });
  }
  const g = lookup(raw, 'global', 'stats') ?? raw;
  const lv = lookup(raw, 'perkLevels', 'perks');
  const perkLevels = Array.from({ length: 12 }, (_, i) => num(Array.isArray(lv) ? lv[i] : 0));
  // decodeExtState 的其余字段（终局快照）原样规范化保留，供导出；缺失时为 null（旧测试数据、旧导出）
  const version = lookup(raw, 'version');
  const po = lookup(raw, 'perkOffer');
  const rf = lookup(raw, 'reinforce');
  return {
    version: typeof version === 'number' && Number.isFinite(version) ? version : null,
    tick: num(lookup(raw, 'tick')),
    flags: num(lookup(raw, 'flags')),
    configHash: lookup(raw, 'configHash'),
    studentModelHash: lookup(raw, 'studentModelHash'),
    bossModelHash: lookup(raw, 'bossModelHash'),
    perkOffer: po !== null && typeof po === 'object'
      ? {
        open: lookup(po, 'open') === true,
        ids: Array.isArray(lookup(po, 'ids')) ? lookup(po, 'ids').map(num) : [],
        remainingTicks: num(lookup(po, 'remainingTicks')),
      }
      : null,
    perkPicks: num(lookup(raw, 'perkPicks', 'perksChosen')),
    perkLevels,
    reinforce: rf !== null && typeof rf === 'object'
      ? {
        queue: num(lookup(rf, 'queue')),
        previewActive: lookup(rf, 'previewActive') === true,
        spawnTick: num(lookup(rf, 'spawnTick')),
        pointX: num(lookup(rf, 'pointX')),
        pointY: num(lookup(rf, 'pointY')),
      }
      : null,
    patterns,
    global: {
      moveTicks: num(lookup(g, 'moveTicks')),
      energyFullIdleTicks: num(lookup(g, 'energyFullIdleTicks')),
      bossHitsTaken: num(lookup(g, 'bossHitsTaken')),
      bossDistance: num(lookup(g, 'bossDistance')),
      nearestDistSum: num(lookup(g, 'nearestDistSum')),
      nearestSamples: num(lookup(g, 'nearestSamples')),
      firstBossHitTick: tickOrNone(lookup(g, 'firstBossHitTick')),
      lastKnockdownTick: tickOrNone(lookup(g, 'lastKnockdownTick')),
    },
  };
}

const ratio = (a, b) => (b > 0 ? a / b : 0);

/**
 * 每局特征。
 * @param {{ext:object|null, ticks:number, kills:number, outcome:'dead'|'abandon', runs?:Array}} p
 *   ext 为 normalizeExtStats 的结果；runs 为 decodeReplayBody 的 runs（用于输入序列后备）。
 * @returns 带 PERSONA_FEATURES 全部键（缺失为 null）与若干附加字段的对象
 */
export function computeRunFeatures({ ext, ticks, kills, outcome, runs }) {
  const input = runs ? inputStats(runs) : null;
  const f = Object.fromEntries(PERSONA_FEATURES.map((k) => [k, null]));
  const minutes = ticks / TICKS_PER_SEC / 60;
  f.killsPerMin = minutes > 0 ? kills / minutes : 0;
  f.deathSec = outcome === 'dead' ? ticks / TICKS_PER_SEC : null;

  if (ext) {
    const spent = ext.patterns.map((s) => s.energySpent);
    const spentTotal = spent.reduce((a, b) => a + b, 0);
    SKILL_KEYS.forEach((k, i) => { f[`${k}Share`] = ratio(spent[i], spentTotal); });
    const accepted = ext.patterns.reduce((a, s) => a + s.accepted, 0);
    // 被拒：能量不足、忙、几何不合法，以及没有存活学生（出生预告期出招，第 1 次修订新增的计数）
    const rejected = ext.patterns.reduce(
      (a, s) => a + s.rejectedNoEnergy + s.rejectedBusy + s.rejectedGeometry + s.rejectedNoTarget, 0);
    f.rejectRate = ratio(rejected, accepted + rejected);
    f.meanNearestDist = ext.global.nearestSamples > 0 ? ext.global.nearestDistSum / ext.global.nearestSamples : null;
    f.moveShare = ratio(ext.global.moveTicks, ticks);
    f.idleFullShare = ratio(ext.global.energyFullIdleTicks, ticks);
    const levelSum = ext.perkLevels.reduce((a, b) => a + b, 0);
    for (const [cat, ids] of Object.entries(PERK_CATEGORY)) {
      const key = `perk${cat[0].toUpperCase()}${cat.slice(1)}`;
      f[key] = ratio(ids.reduce((a, id) => a + ext.perkLevels[id], 0), levelSum);
    }
    f.accepted = accepted;
    f.rejected = rejected;
    f.bossHitsTaken = ext.global.bossHitsTaken;
    f.perkPicks = ext.perkPicks;
  }
  if (f.moveShare === null && input) f.moveShare = ratio(input.moveTicks, input.ticks);
  if (input) f.attackRequestTicks = input.attackRequests;
  f.ticks = ticks;
  f.kills = kills;
  f.abandoned = outcome === 'abandon';
  return f;
}

/** 滑动均值：前几局取算术平均，之后权重不低于 0.2（约 5 局窗口）。null 特征不更新。 */
export function updateProfile(prev, features, names = PERSONA_FEATURES) {
  const n = (prev?.n ?? 0) + 1;
  const w = Math.max(1 / n, 0.2);
  const mean = { ...(prev?.mean ?? {}) };
  for (const k of names) {
    const v = features[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    mean[k] = typeof mean[k] === 'number' ? mean[k] + (v - mean[k]) * w : v;
  }
  return { n, mean };
}

/**
 * 会话级特征（纯函数）。以“本局结束时刻 − 局长”估计本局开始时刻。
 * endAtMs：真人一律是服务器收到上传的时刻；isBot 玩家可用 botMeta.simulatedAt（虚拟时钟）代替。
 * @param {object|null} prev {lastEndAt, runs, abandons, restarts60, streak, maxStreak, lastGapMs}
 * @param {{endAtMs:number, ticks:number, outcome:string}} run
 */
export function updateSession(prev, { endAtMs, ticks, outcome }, opts = {}) {
  const restartWindowMs = opts.restartWindowMs ?? 60000;
  const streakGapMs = opts.streakGapMs ?? 30 * 60000;
  const s = {
    lastEndAt: null, runs: 0, abandons: 0, restarts60: 0, streak: 0, maxStreak: 0, ...(prev ?? {}),
  };
  const startAt = endAtMs - (ticks / TICKS_PER_SEC) * 1000;
  s.runs += 1;
  if (outcome === 'abandon') s.abandons += 1;
  if (s.lastEndAt !== null) {
    const gap = startAt - s.lastEndAt;
    if (gap <= restartWindowMs) s.restarts60 += 1;
    s.streak = gap <= streakGapMs ? s.streak + 1 : 1;
    s.lastGapMs = gap; // 本局开始距上一局结束的毫秒数（≤60000 即“60 秒内再开局”）
  } else {
    s.streak = 1;
    s.lastGapMs = null;
  }
  s.maxStreak = Math.max(s.maxStreak, s.streak);
  s.lastEndAt = endAtMs;
  return s;
}

/** 会话特征的比例形式：60 秒内再开局比例（分母为有“下一局”机会的局数 runs-1）、弃局率、当前连续局数。 */
export function sessionFeatures(s) {
  if (!s || s.runs === 0) return { restart60Rate: 0, abandonRate: 0, streak: 0, runs: 0 };
  return {
    restart60Rate: s.runs > 1 ? s.restarts60 / (s.runs - 1) : 0,
    abandonRate: s.abandons / s.runs,
    streak: s.streak,
    runs: s.runs,
  };
}
