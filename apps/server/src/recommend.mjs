// 在线推荐（第三环的在线部分）：画像 → 臂（学生档位 × NN 混合比例）→ 汤普森采样 → 隐式回报。
// 档位表见 tiers.mjs（契约 §6.1，t0..t4，每档自带混合比例），臂 id 为 "档位id:混合比例"，如 "t2:500"。
// 画像质心由实验室经 POST /api/admin/insight 下发；未下发时使用内置默认并在推荐原因里标注。
import { HttpError } from './http.mjs';
import { FEATURE_LABELS, PERSONA_FEATURES, sessionFeatures } from './features.mjs';
import { posteriorMean, thompsonSelect } from './bandit.mjs';
import { DEFAULT_TIERS } from './tiers.mjs';
/** 目标死亡时间区间（秒）：落在其中视为“难度合适”。 */
export const DEFAULT_TARGET_DEATH_SEC = [90, 300];

const DEFAULT_CENTERS = {
  names: ['莽夫型', '控场型', '精算型', '养生型'],
  //          ring  course mine  shower reject dist  move  idle  kpm  death perkA perkS perkE
  centers: [
    [0.35, 0.15, 0.15, 0.35, 0.35, 150, 0.85, 0.05, 12, 90, 0.6, 0.15, 0.25],
    [0.15, 0.45, 0.30, 0.10, 0.20, 260, 0.70, 0.10, 8, 150, 0.5, 0.2, 0.3],
    [0.20, 0.20, 0.40, 0.20, 0.08, 220, 0.60, 0.04, 10, 140, 0.35, 0.25, 0.4],
    [0.30, 0.20, 0.20, 0.30, 0.12, 380, 0.35, 0.35, 4, 220, 0.2, 0.55, 0.25],
  ],
  std: [0.12, 0.12, 0.12, 0.12, 0.12, 80, 0.2, 0.1, 3.5, 50, 0.15, 0.15, 0.1],
};

function defaultInsight() {
  const centers = DEFAULT_CENTERS.centers;
  const mean = PERSONA_FEATURES.map((_, j) => centers.reduce((a, c) => a + c[j], 0) / centers.length);
  return {
    centroids: { featureNames: [...PERSONA_FEATURES], mean, std: [...DEFAULT_CENTERS.std], centers },
    personaNames: [...DEFAULT_CENTERS.names],
    banditPriors: {},
    patternWeights: {},
    source: 'default',
    updatedAt: null,
  };
}

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

/** 校验管理端下发的画像包，返回规范化对象；非法时抛 400。 */
export function validateInsightBody(body) {
  const bad = (m) => new HttpError(400, 'bad_insight', `画像包无效：${m}`);
  let c = body.centroids;
  if (Array.isArray(c)) c = { centers: c };
  if (c === null || typeof c !== 'object') throw bad('缺少 centroids');
  const names = c.featureNames ?? PERSONA_FEATURES;
  if (!Array.isArray(names) || names.length === 0 || names.length > PERSONA_FEATURES.length
    || !names.every((n) => PERSONA_FEATURES.includes(n)) || new Set(names).size !== names.length) {
    throw bad(`featureNames 必须是 ${PERSONA_FEATURES.join('/')} 的无重复子集`);
  }
  const centers = c.centers;
  if (!Array.isArray(centers) || centers.length < 1 || centers.length > 8) throw bad('centers 需有 1..8 个质心');
  for (const row of centers) {
    if (!Array.isArray(row) || row.length !== names.length || !row.every(finite)) throw bad('质心维度与 featureNames 不一致或含非数');
  }
  const mean = c.mean ?? names.map((_, j) => centers.reduce((a, r) => a + r[j], 0) / centers.length);
  const std = c.std ?? names.map(() => 1);
  if (!Array.isArray(mean) || mean.length !== names.length || !mean.every(finite)) throw bad('mean 维度不一致');
  if (!Array.isArray(std) || std.length !== names.length || !std.every((v) => finite(v) && v > 0)) throw bad('std 必须为正数且维度一致');
  const personaNames = body.personaNames ?? centers.map((_, i) => `画像${i + 1}`);
  if (!Array.isArray(personaNames) || personaNames.length !== centers.length
    || !personaNames.every((n) => typeof n === 'string' && [...n].length >= 1 && [...n].length <= 24)) {
    throw bad('personaNames 必须与质心数量一致，每个 1..24 字符');
  }
  if (new Set(personaNames).size !== personaNames.length) throw bad('personaNames 不能重名');
  const banditPriors = body.banditPriors ?? {};
  if (banditPriors === null || typeof banditPriors !== 'object' || Array.isArray(banditPriors)) throw bad('banditPriors 必须是对象');
  for (const [p, arms] of Object.entries(banditPriors)) {
    if (arms === null || typeof arms !== 'object' || Array.isArray(arms)) throw bad(`banditPriors.${p} 必须是对象`);
    for (const [arm, ab] of Object.entries(arms)) {
      if (!Array.isArray(ab) || ab.length !== 2 || !ab.every((v) => finite(v) && v >= 0.01 && v <= 10000)) {
        throw bad(`banditPriors.${p}.${arm} 必须是 [alpha, beta]，各在 0.01..10000`);
      }
    }
  }
  const patternWeights = body.patternWeights ?? {};
  if (patternWeights === null || typeof patternWeights !== 'object' || Array.isArray(patternWeights)
    || Object.keys(patternWeights).length > 64 || !Object.values(patternWeights).every(finite)) {
    throw bad('patternWeights 必须是不超过 64 项的 {名称:数值} 对象');
  }
  return {
    centroids: { featureNames: [...names], mean, std, centers },
    personaNames: [...personaNames],
    banditPriors,
    patternWeights,
  };
}

/** 最近质心画像。profile = {n, mean:{特征:均值}}；无数据返回“新玩家”。 */
export function nearestPersona(profile, insight) {
  const { centroids, personaNames } = insight;
  if (!profile || !profile.n) return { id: -1, key: 'new', name: '新玩家', scores: {}, provisional: true, n: 0 };
  const names = centroids.featureNames;
  const dists = centroids.centers.map((center) => {
    let sum = 0;
    let used = 0;
    names.forEach((f, j) => {
      const v = profile.mean[f];
      if (!finite(v)) return;
      const z = (v - center[j]) / centroids.std[j];
      sum += z * z;
      used += 1;
    });
    return used === 0 ? Infinity : sum / used;
  });
  if (!dists.some(Number.isFinite)) return { id: -1, key: 'new', name: '新玩家', scores: {}, provisional: true, n: profile.n };
  let best = 0;
  dists.forEach((d, i) => { if (d < dists[best]) best = i; });
  const w = dists.map((d) => (Number.isFinite(d) ? Math.exp(-2 * d) : 0));
  const total = w.reduce((a, b) => a + b, 0) || 1;
  const scores = {};
  personaNames.forEach((n, i) => { scores[n] = Math.round((w[i] / total) * 1000) / 1000; });
  return { id: best, key: personaNames[best], name: personaNames[best], scores, provisional: profile.n < 3, n: profile.n };
}

/** 最突出的一项特征（相对质心均值的标准化偏离），返回中文描述。 */
export function topTrait(profile, insight) {
  const { featureNames, mean, std } = insight.centroids;
  let best = null;
  featureNames.forEach((f, j) => {
    const v = profile?.mean?.[f];
    if (!finite(v)) return;
    const z = (v - mean[j]) / std[j];
    if (best === null || Math.abs(z) > Math.abs(best.z)) best = { f, z };
  });
  return best ? `${FEATURE_LABELS[best.f] ?? best.f}${best.z >= 0 ? '偏高' : '偏低'}` : null;
}

/** 由隐式信号合成回报 ∈ [0,1]：弃局为 0；否则 0.6×(死亡时间是否落在目标区间) + 0.4×(60 秒内是否再开一局)。 */
export function bandScore(deathSec, [lo, hi]) {
  if (!finite(deathSec)) return 0;
  if (deathSec < lo) return Math.max(0, deathSec / lo);
  if (deathSec > hi) return Math.max(0, 1 - (deathSec - hi) / hi);
  return 1;
}

export function synthesizeReward({ abandoned, deathSec, continued }, band = DEFAULT_TARGET_DEATH_SEC) {
  if (abandoned) return 0;
  return 0.6 * bandScore(deathSec, band) + 0.4 * (continued ? 1 : 0);
}

/**
 * 汤普森臂的默认先验 [alpha, beta]，向易档倾斜。依据：AI 虚拟玩家评估中对 casual 强度 Boss，
 * 部署路径每分钟击倒 t0 20.86、t1 6.04、t2 0.69、t3 0.54、t4 0.45（training-log.md“定档与联赛”），
 * 高档对新手几乎拿不到击倒。
 */
export const EASY_PRIORS = Object.freeze({ t0: [4, 1], t1: [3, 1], t2: [1.5, 1], t3: [1, 1], t4: [1, 1] });
const TIER_ORDER = ['t0', 't1', 't2', 't3', 't4'];

export const armId = (tier, mix) => `${tier}:${mix}`;
const REC_FRESH_MS = 30 * 60000;
const REC_ATTACH_MS = 2 * 3600000;
const STALE_RESOLVE_MS = 10 * 60000;

export class Recommender {
  /**
   * @param {{store:any, config:any, rng:()=>number, now:()=>number}} deps
   */
  constructor({ store, config, rng, now, getTiers }) {
    this.store = store;
    this.config = config;
    this.rng = rng;
    this.now = now;
    this.getTiers = getTiers ?? (() => DEFAULT_TIERS);
    this.band = config.targetDeathSec ?? DEFAULT_TARGET_DEATH_SEC;
    this._insight = null;
  }

  getInsight() {
    if (!this._insight) {
      const saved = this.store.kvGet('insight');
      this._insight = saved ? { ...JSON.parse(saved) } : defaultInsight();
    }
    return this._insight;
  }

  setInsight(body) {
    const v = validateInsightBody(body);
    const next = { ...v, source: 'lab', updatedAt: this.now() };
    this.store.kvSet('insight', JSON.stringify(next));
    this._insight = next;
    return next;
  }

  /**
   * 可推荐的臂：t0（脚本学生）恒可用；t1..t4 只有在服务器库里有该档模型（已训练）时才可用。
   * 因此服务器没有学生模型时只会推荐 t0（混合比例 0）。
   */
  arms() {
    return this.getTiers()
      .filter((t) => t.id === 't0' || t.studentModelHash !== null)
      .map((t) => ({ tier: t.id, mix: t.mixPermille, id: armId(t.id, t.mixPermille) }));
  }

  /**
   * 该玩家本次允许推荐的臂（可玩性优先、不得难上手）：
   * - 冷启动（没有已复算的 standard 局）只给 t0；
   * - 否则相对上一局所用档位最多升一档（可降可平）。
   */
  armsFor(playerId) {
    const arms = this.arms();
    const last = this.store.lastStandardRun(playerId);
    if (!last) return arms.filter((a) => a.tier === 't0');
    const cap = Math.max(0, TIER_ORDER.indexOf(last.tier ?? 't0')) + 1;
    return arms.filter((a) => TIER_ORDER.indexOf(a.tier) <= cap);
  }

  _posteriors(personaKey, arms) {
    const rows = new Map(this.store.banditRows(personaKey).map((r) => [r.arm, r]));
    const priors = this.getInsight().banditPriors?.[personaKey] ?? {};
    return arms.map((a) => {
      const row = rows.get(a.id);
      // 默认先验向易档倾斜；实验室下发的先验优先。
      const [pa, pb] = priors[a.id] ?? EASY_PRIORS[a.tier] ?? [1, 1];
      return { alpha: pa + (row?.obs_a ?? 0), beta: pb + (row?.obs_b ?? 0), pulls: row?.pulls ?? 0 };
    });
  }

  _describe(rec, persona, profile, cold = false) {
    const insight = this.getInsight();
    const [tierId, mixText] = rec.arm.split(':');
    const mix = Number(mixText);
    const tier = this.getTiers().find((t) => t.id === tierId) ?? { id: tierId, name: `档位${tierId}` };
    const arms = this.arms();
    const idx = arms.findIndex((a) => a.id === rec.arm);
    const post = idx >= 0 ? this._posteriors(persona.key, arms)[idx] : { alpha: 1, beta: 1, pulls: 0 };
    const parts = [tier.studentModelHash
      ? `系统推荐：${tier.name}，学生 AI 混合 ${mix / 10}%。`
      : `系统推荐：${tier.name}（脚本学生）。`];
    if (cold) {
      parts.push('依据：第一次玩先从旁听生开始，打得顺手后会自动推荐更强的学生。');
    } else if (persona.id >= 0) {
      const trait = topTrait(profile, insight);
      parts.push(`依据：你近 ${persona.n} 局的操作更接近「${persona.name}」${trait ? `（${trait}）` : ''}${persona.provisional ? '，对局还少，判断仅供参考' : ''}。`);
    } else {
      parts.push('依据：你还没有足够的对局，本次按新玩家处理。');
    }
    parts.push(post.pulls >= 5
      ? `同画像玩家在该配方下的综合反馈约 ${Math.round(posteriorMean(post) * 100)}%（${post.pulls} 局样本）。`
      : '该配方的样本较少，本次带探索性质。');
    if (insight.source === 'default') parts.push('画像参照为内置默认，尚未经实验室校准。');
    parts.push('可在主菜单的学生档位里手动更改；排行榜类模式不受个性化影响。');
    return { tier: tierId, mix, reason: parts.join(''), arm: rec.arm };
  }

  /** 给玩家推荐下一局配方（同一玩家 30 分钟内未使用的推荐保持不变，避免每次调用都重新采样）。 */
  recommend(player) {
    const t = this.now();
    this.sweep();
    const profile = player.profile;
    const persona = nearestPersona(profile, this.getInsight());
    const open = this.store.recOpen(player.id);
    const arms = this.armsFor(player.id);
    const cold = !this.store.lastStandardRun(player.id);
    if (open && t - open.issued_at < REC_FRESH_MS && arms.some((a) => a.id === open.arm)) {
      return { ...this._describe(open, persona, profile, cold), persona };
    }
    const idx = thompsonSelect(this._posteriors(persona.key, arms), this.rng);
    const rec = { arm: arms[idx].id, persona: persona.key, issued_at: t };
    this.store.recInsert({ playerId: player.id, persona: persona.key, arm: rec.arm, issuedAt: t });
    return { ...this._describe(rec, persona, profile, cold), persona };
  }

  /** 一局入库后调用：先结算上一条已挂接的推荐（是否 60 秒内再开一局），再把未用的推荐挂到本局。 */
  onRun({ playerId, runId, mode, outcome, ticks, endAtMs }) {
    const startAt = endAtMs - (ticks / 60) * 1000;
    const prev = this.store.recAttached(playerId);
    if (prev) {
      const continued = startAt - prev.run_end_at <= 60000;
      this._resolve(prev, continued);
    }
    if (mode === 'standard') {
      const open = this.store.recOpen(playerId);
      if (open && endAtMs - open.issued_at < REC_ATTACH_MS) {
        const reward0 = synthesizeReward({
          abandoned: outcome === 'abandon', deathSec: ticks / 60, continued: false,
        }, this.band);
        this.store.recAttach(open.id, { runId, baseReward: reward0, runEndAt: endAtMs, abandoned: outcome === 'abandon' });
      }
    }
    this.sweep();
  }

  _resolve(rec, continued) {
    // 弃局回报恒为 0；否则 base 已含 0.6×区间得分，再加 0.4×是否继续
    const reward = rec.abandoned ? 0 : rec.base_reward + (continued ? 0.4 : 0);
    this.store.recResolve(rec.id, reward);
    this.store.banditAdd(rec.persona, rec.arm, reward, 1 - reward);
  }

  /** 把超过 10 分钟仍未有下一局的挂接推荐按“未继续”结算。 */
  sweep() {
    for (const rec of this.store.recStale(this.now() - STALE_RESOLVE_MS)) this._resolve(rec, false);
  }

  sessionSummary(player) {
    return sessionFeatures(player.session);
  }
}
