// 行为特征：全部是纯函数，输入来自“服务器复算的扩展统计”与“回放输入序列”，不使用客户端自报数据。
//
// 假定的扩展统计形状（由 packages/shared/extState.mjs 的 decodeExtState 产生，或由 verifier 直接给出）：
//   { tick, flags, configHash, studentModelHash, bossModelHash,
//     perkLevels: number[12], perkPicks,
//     skills: [{accepted, rejectedNoEnergy, rejectedBusy, rejectedGeometry, bullets, hits, kills, energySpent} × 4],
//     global: {moveTicks, energyFullIdleTicks, bossHitsTaken, bossDistance, nearestDistSum, nearestSamples,
//              firstBossHitTick, lastKnockdownTick} }
// normalizeExtStats 对键名的大小写与下划线不敏感，也接受 §4.3 的 384 字节原始缓冲。
import { inputStats } from './replay-format.mjs';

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

/** 解码契约 §4.3 的 96 字原始缓冲（作为 normalizeExtStats 的后备路径）。 */
export function decodeExtWords(bytes) {
  const u8 = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
  if (!(u8 instanceof Uint8Array) || u8.length < 384) return null;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const u = (i) => dv.getUint32(i * 4, true);
  const f = (i) => dv.getFloat32(i * 4, true);
  if (u(0) !== 0x55445831) return null;
  const skills = [];
  for (let s = 0; s < 4; s++) {
    const b = 32 + s * 12;
    skills.push({
      accepted: u(b), rejectedNoEnergy: u(b + 1), rejectedBusy: u(b + 2), rejectedGeometry: u(b + 3),
      bullets: u(b + 4), hits: u(b + 5), kills: u(b + 6), energySpent: u(b + 7),
    });
  }
  const perkLevels = [];
  for (let i = 18; i < 30; i++) perkLevels.push(u(i));
  return {
    tick: u(3), flags: u(4), configHash: u(5), studentModelHash: u(6), bossModelHash: u(7),
    perkPicks: u(12), perkLevels, skills,
    global: {
      moveTicks: u(80), energyFullIdleTicks: u(81), bossHitsTaken: u(82), bossDistance: f(83),
      nearestDistSum: f(84), nearestSamples: u(85), firstBossHitTick: u(86), lastKnockdownTick: u(87),
    },
  };
}

/** 把各种形状的扩展统计规范化为固定结构；无法识别返回 null。 */
export function normalizeExtStats(raw) {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) return decodeExtWords(raw);
  if (typeof raw !== 'object') return null;
  const skillsRaw = lookup(raw, 'skills', 'skill', 'perSkill');
  const skills = [];
  for (let i = 0; i < 4; i++) {
    const s = Array.isArray(skillsRaw) ? skillsRaw[i] : lookup(skillsRaw, SKILL_KEYS[i]);
    skills.push({
      accepted: num(lookup(s, 'accepted')),
      rejectedNoEnergy: num(lookup(s, 'rejectedNoEnergy')),
      rejectedBusy: num(lookup(s, 'rejectedBusy')),
      rejectedGeometry: num(lookup(s, 'rejectedGeometry')),
      bullets: num(lookup(s, 'bullets')),
      hits: num(lookup(s, 'hits')),
      kills: num(lookup(s, 'kills')),
      energySpent: num(lookup(s, 'energySpent')),
    });
  }
  const g = lookup(raw, 'global', 'stats') ?? raw;
  const lv = lookup(raw, 'perkLevels', 'perks');
  const perkLevels = Array.from({ length: 12 }, (_, i) => num(Array.isArray(lv) ? lv[i] : 0));
  return {
    tick: num(lookup(raw, 'tick')),
    flags: num(lookup(raw, 'flags')),
    configHash: lookup(raw, 'configHash'),
    studentModelHash: lookup(raw, 'studentModelHash'),
    bossModelHash: lookup(raw, 'bossModelHash'),
    perkPicks: num(lookup(raw, 'perkPicks', 'perksChosen')),
    perkLevels,
    skills,
    global: {
      moveTicks: num(lookup(g, 'moveTicks')),
      energyFullIdleTicks: num(lookup(g, 'energyFullIdleTicks')),
      bossHitsTaken: num(lookup(g, 'bossHitsTaken')),
      bossDistance: num(lookup(g, 'bossDistance')),
      nearestDistSum: num(lookup(g, 'nearestDistSum')),
      nearestSamples: num(lookup(g, 'nearestSamples')),
      firstBossHitTick: num(lookup(g, 'firstBossHitTick')),
      lastKnockdownTick: num(lookup(g, 'lastKnockdownTick')),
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
    const spent = ext.skills.map((s) => s.energySpent);
    const spentTotal = spent.reduce((a, b) => a + b, 0);
    SKILL_KEYS.forEach((k, i) => { f[`${k}Share`] = ratio(spent[i], spentTotal); });
    const accepted = ext.skills.reduce((a, s) => a + s.accepted, 0);
    const rejected = ext.skills.reduce((a, s) => a + s.rejectedNoEnergy + s.rejectedBusy + s.rejectedGeometry, 0);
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
 * 会话级特征（纯函数）。以“上传时刻 − 局长”估计本局开始时刻。
 * @param {object|null} prev {lastEndAt, runs, abandons, restarts60, streak, maxStreak}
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
  } else {
    s.streak = 1;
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
