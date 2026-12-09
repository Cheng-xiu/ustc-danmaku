// 学生 AI 档位的“系统推荐”数据源（契约 §6.1、HANDOFF §9 第三环的透明要求）。
// 离线：没有 standard 已结束局时推荐 t0；之后按最近几局（标准模式、Boss 倒下）的每分钟击倒与存活用规则逐档升降（每次最多一档），界面写明“本地估计”。
// 联网：以服务器 /api/recommend 的推荐为准（net 模块经 AppShell 的联网接线写入应用层；也可经 setRecommendationSource 注入取数函数）；
//       联网时本地估计不写入，避免覆盖服务器推荐。
// 推荐只影响“系统推荐”这一选项；玩家随时可手动改选；每日一考、对决的档位固定，不受推荐影响。
import type { ScreenAppApi } from './registry';
import { readLocal, writeLocal } from '../../tutorial/appRef';

export const TIER_ORDER = ['t0', 't1', 't2', 't3', 't4'] as const;
export type RunRecord = { at: number; mode: string; ticks: number; kills: number; tierId: string; outcome: 'dead' | 'abandon' };
export const HISTORY_KEY = 'ustc-danmaku.w4.runHistory';
export const HISTORY_LIMIT = 12;
/** 参与推荐的最近局数（只取与最近一局同档位的连续局，换档后重新累计）。 */
export const RECOMMEND_WINDOW = 3;
/**
 * 升档条件：近几局每分钟击倒（中位）不低于此值且 Boss 中位存活不低于 UP_MIN_SECONDS。
 * 阈值依据 AI 虚拟玩家评估（training-log.md“定档与联赛”，casual 强度 Boss 的每分钟击倒）：
 * t0 20.86、t1 6.04、t2 0.69、t3 0.54、t4 0.45；击倒 ≥ 8/分已高于 t1 档的基准水平，说明当前档位打得很顺。
 */
export const UP_MIN_KPM = 8;
export const UP_MIN_SECONDS = 90;
/** 降档条件：每分钟击倒（中位）低于此值（低于 t1 基准 6.04 的约 1/4），或 Boss 中位存活不足 DOWN_MAX_SECONDS（被很快打死）。 */
export const DOWN_MAX_KPM = 1.5;
export const DOWN_MAX_SECONDS = 45;

function isRecord(value: unknown): value is RunRecord {
  const r = value as Partial<RunRecord> | null;
  return !!r && typeof r === 'object' && Number.isFinite(r.at) && typeof r.mode === 'string' && Number.isInteger(r.ticks)
    && (r.ticks as number) >= 0 && Number.isInteger(r.kills) && typeof r.tierId === 'string' && (r.outcome === 'dead' || r.outcome === 'abandon');
}

export function loadHistory(): RunRecord[] {
  try {
    const parsed: unknown = JSON.parse(readLocal(HISTORY_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter(isRecord).slice(-HISTORY_LIMIT) : [];
  } catch { return []; }
}

export function recordRun(record: RunRecord): void {
  const history = loadHistory();
  history.push(record);
  writeLocal(HISTORY_KEY, JSON.stringify(history.slice(-HISTORY_LIMIT)));
}

export type LocalRecommendation = {
  tierId: string; reason: string; direction: 'down' | 'keep' | 'up'; medianSeconds: number; samples: number; baseTierId: string;
};

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * 本地规则推荐；没有 standard 已结束局时返回 null（此时用离线默认 t0）。tierName 用于文案。
 * 以最近一局的档位为基准，取同档位的连续最近 RECOMMEND_WINDOW 局的中位每分钟击倒与中位存活：
 * 达到升档条件升一档，达到降档条件降一档，其余保持；每次最多动一档、不跳档。玩家手动选择永远优先（由应用层保证）。
 */
export function localRecommendation(history: RunRecord[], tierName: (id: string) => string = (id) => id): LocalRecommendation | null {
  const finished = history.filter((run) => run.mode === 'standard' && run.outcome === 'dead');
  if (finished.length === 0) return null;
  const base = finished[finished.length - 1].tierId;
  const runs: RunRecord[] = [];
  for (let i = finished.length - 1; i >= 0 && runs.length < RECOMMEND_WINDOW && finished[i].tierId === base; i--) runs.unshift(finished[i]);
  const seconds = median(runs.map((run) => run.ticks / 60));
  const kpm = median(runs.map((run) => (run.ticks > 0 ? run.kills / (run.ticks / 3600) : 0)));
  const baseIndex = Math.max(0, TIER_ORDER.indexOf(base as typeof TIER_ORDER[number]));
  let index = baseIndex;
  let direction: LocalRecommendation['direction'] = 'keep';
  const wantDown = kpm < DOWN_MAX_KPM || seconds < DOWN_MAX_SECONDS;
  const wantUp = !wantDown && kpm >= UP_MIN_KPM && seconds >= UP_MIN_SECONDS;
  if (wantDown && baseIndex > 0) { index = baseIndex - 1; direction = 'down'; }
  else if (wantUp && baseIndex < TIER_ORDER.length - 1) { index = baseIndex + 1; direction = 'up'; }
  const tierId = TIER_ORDER[index];
  const what = `最近 ${runs.length} 局中位存活 ${Math.round(seconds)} 秒、中位每分钟击倒 ${kpm.toFixed(1)} 个`;
  const reason = direction === 'down' ? `本地估计：${what}，有点吃力，降一档到「${tierName(tierId)}」`
    : direction === 'up' ? `本地估计：${what}，打得很顺，升一档到「${tierName(tierId)}」`
      : wantDown ? `本地估计：${what}，已是最低档「${tierName(tierId)}」`
        : wantUp ? `本地估计：${what}，已是最高档「${tierName(tierId)}」`
          : `本地估计：${what}，难度合适，保持「${tierName(tierId)}」`;
  return { tierId, reason, direction, medianSeconds: seconds, samples: runs.length, baseTierId: TIER_ORDER[baseIndex] };
}

// ---- 联网推荐数据源（W2 注入 /api/recommend 的取数函数） ----
export type RecommendationPayload = { tier: string; mix?: number; reason: string };
let onlineSource: (() => Promise<RecommendationPayload | null>) | null = null;
/** W2 调用：注入 /api/recommend 的取数函数；传 null 取消。未注入时档位屏直接读 net 模块缓存的服务器推荐。 */
export function setRecommendationSource(source: (() => Promise<RecommendationPayload | null>) | null): void { onlineSource = source; }
export function recommendationSource(): (() => Promise<RecommendationPayload | null>) | null { return onlineSource; }

// ---- 写入应用层的“系统推荐” ----

/** 应用层是否开放了“写入系统推荐”的接口（ScreenAppApi.setRecommendation 已是正式接口，恒为 true；保留以兼容调用方）。 */
export function canInjectRecommendation(app: ScreenAppApi): boolean {
  return typeof app.setRecommendation === 'function';
}
/** 把推荐写进应用层（“系统推荐”选项因此生效）；source 标明服务器推荐或本地估计。不支持时返回 false。 */
export function injectRecommendation(app: ScreenAppApi, value: RecommendationPayload | null, source: 'server' | 'local' = 'server'): boolean {
  if (!canInjectRecommendation(app)) return false;
  app.setRecommendation(value ? { ...value, source } : null);
  return true;
}
