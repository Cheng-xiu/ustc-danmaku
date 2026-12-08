// 教授画像（本地规则版）：从一局的扩展统计（契约 §3.6、§4.3）算出四种画像的得分，取最高者。
// 这是离线时的“本地估计”，不是服务器聚类（HANDOFF §9 第三环）；联网时以服务器画像为准。
import type { ExtState } from '../../wasm/ext';

export type PersonaId = 'brawler' | 'controller' | 'calculator' | 'survivor';
export const PERSONA_NAMES: Record<PersonaId, string> = { brawler: '莽夫型', controller: '控场型', calculator: '精算型', survivor: '养生型' };
export const PERSONA_BLURBS: Record<PersonaId, string> = {
  brawler: '贴脸输出、出招频繁——绩点是打出来的。',
  controller: '偏爱课表与淋浴封路，用弹幕给学生“排课”。',
  calculator: '每一点能量都花在刀刃上：击倒效率高，很少空放。',
  survivor: '能量常常攒满、和学生保持距离，先活下来再说。',
};

export type PersonaStats = {
  minutes: number;
  energyShare: [number, number, number, number];
  accepted: number;
  rejectRate: number;
  attacksPerMinute: number;
  killsPerMinute: number;
  killsPer100Energy: number;
  avgNearestPx: number;
  moveRatio: number;
  idleRatio: number;
};

export type PersonaResult = {
  id: PersonaId | null;
  name: string;
  blurb: string;
  scores: Record<PersonaId, number>;
  stats: PersonaStats;
  /** 局太短或没有出招时为 false，界面只显示统计。 */
  enough: boolean;
};

const clamp01 = (value: number) => Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));

export function personaStats(state: ExtState, ticks: number, kills: number): PersonaStats {
  const minutes = Math.max(ticks, 1) / 3600;
  const spent = state.patterns.map((p) => p.energySpent);
  const totalSpent = spent.reduce((a, b) => a + b, 0);
  const accepted = state.patterns.reduce((a, p) => a + p.accepted, 0);
  // “没有存活学生”的拒绝多发生在出生预告阶段，不算操作失误。
  const rejected = state.patterns.reduce((a, p) => a + p.rejectedNoEnergy + p.rejectedBusy + p.rejectedGeometry, 0);
  const g = state.global;
  return {
    minutes,
    energyShare: [0, 1, 2, 3].map((i) => (totalSpent > 0 ? spent[i] / totalSpent : 0)) as PersonaStats['energyShare'],
    accepted,
    rejectRate: accepted + rejected > 0 ? rejected / (accepted + rejected) : 0,
    attacksPerMinute: accepted / minutes,
    killsPerMinute: kills / minutes,
    killsPer100Energy: totalSpent > 0 ? kills / totalSpent * 100 : 0,
    avgNearestPx: g.nearestSamples > 0 ? g.nearestDistSum / g.nearestSamples : 0,
    moveRatio: ticks > 0 ? g.moveTicks / ticks : 0,
    idleRatio: ticks > 0 ? g.energyFullIdleTicks / ticks : 0,
  };
}

/** 规则版画像。阈值是凭设计经验定的起点，不是由数据拟合得到。 */
export function localPersona(state: ExtState, ticks: number, kills: number): PersonaResult {
  const s = personaStats(state, ticks, kills);
  const near = s.avgNearestPx > 0 ? s.avgNearestPx : 300;
  const scores: Record<PersonaId, number> = {
    brawler: 0.4 * clamp01((300 - near) / 180) + 0.35 * clamp01(s.attacksPerMinute / 14) + 0.25 * clamp01(s.rejectRate / 0.35),
    controller: 0.75 * clamp01((s.energyShare[1] + s.energyShare[3] - 0.3) / 0.45) + 0.25 * clamp01(s.moveRatio / 0.8),
    calculator: 0.5 * clamp01(s.killsPer100Energy / 3) + 0.3 * clamp01(1 - s.rejectRate / 0.25) + 0.2 * clamp01(1 - s.idleRatio / 0.25),
    survivor: 0.45 * clamp01(s.idleRatio / 0.3) + 0.35 * clamp01((near - 260) / 200) + 0.2 * clamp01(1 - s.attacksPerMinute / 6),
  };
  const enough = ticks >= 600 && s.accepted >= 3;
  let best: PersonaId | null = null;
  if (enough) for (const id of Object.keys(scores) as PersonaId[]) if (best === null || scores[id] > scores[best]) best = id;
  return {
    id: best, name: best ? PERSONA_NAMES[best] : '样本不足', blurb: best ? PERSONA_BLURBS[best] : '本局太短或出招太少（少于 10 秒或不足 3 次出招），暂不估计画像。',
    scores, stats: s, enough,
  };
}
