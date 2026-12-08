// 学生 AI 档位的“系统推荐”数据源（契约 §6.1、HANDOFF §9 第三环的透明要求）。
// 离线：按本机最近几局（标准模式、Boss 倒下）的存活时间用规则推荐升/降/保持一档，界面写明“本地估计”。
// 联网：以服务器 /api/recommend 的推荐为准（W2 经 setRecommendationSource 注入取数函数，或由 net 模块写入应用层）；
//       联网时本地估计不写入，避免覆盖服务器推荐。
// 推荐只影响“系统推荐”这一选项；玩家随时可手动改选；每日一考、对决的档位固定，不受推荐影响。
import type { ScreenAppApi } from './registry';
import { readLocal, writeLocal } from '../../tutorial/appRef';

export const TIER_ORDER = ['t0', 't1', 't2', 't3', 't4'] as const;
export type RunRecord = { at: number; mode: string; ticks: number; kills: number; tierId: string; outcome: 'dead' | 'abandon' };
export const HISTORY_KEY = 'ustc-danmaku.w4.runHistory';
export const HISTORY_LIMIT = 12;
/** 参与推荐的最近局数。 */
export const RECOMMEND_WINDOW = 5;
/** 目标存活区间（秒）：低于下限降一档、高于上限升一档（HANDOFF §8：中档中位存活 90–180 秒）。 */
export const TARGET_MIN_SECONDS = 90;
export const TARGET_MAX_SECONDS = 180;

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

/** 本地规则推荐；没有可用记录时返回 null。tierName 用于文案。 */
export function localRecommendation(history: RunRecord[], tierName: (id: string) => string = (id) => id): LocalRecommendation | null {
  const runs = history.filter((run) => run.mode === 'standard' && run.outcome === 'dead').slice(-RECOMMEND_WINDOW);
  if (runs.length === 0) return null;
  const seconds = median(runs.map((run) => run.ticks / 60));
  const base = runs[runs.length - 1].tierId;
  const baseIndex = Math.max(0, TIER_ORDER.indexOf(base as typeof TIER_ORDER[number]));
  let index = baseIndex;
  let direction: LocalRecommendation['direction'] = 'keep';
  if (seconds < TARGET_MIN_SECONDS && baseIndex > 0) { index = baseIndex - 1; direction = 'down'; }
  else if (seconds > TARGET_MAX_SECONDS && baseIndex < TIER_ORDER.length - 1) { index = baseIndex + 1; direction = 'up'; }
  const tierId = TIER_ORDER[index];
  const s = Math.round(seconds);
  const what = `最近 ${runs.length} 局中位存活 ${s} 秒`;
  const reason = direction === 'down' ? `本地估计：${what}，低于 ${TARGET_MIN_SECONDS} 秒，降一档到「${tierName(tierId)}」`
    : direction === 'up' ? `本地估计：${what}，超过 ${TARGET_MAX_SECONDS} 秒，升一档到「${tierName(tierId)}」`
      : seconds < TARGET_MIN_SECONDS ? `本地估计：${what}，已是最低档「${tierName(tierId)}」`
        : seconds > TARGET_MAX_SECONDS ? `本地估计：${what}，已是最高档「${tierName(tierId)}」`
          : `本地估计：${what}，在 ${TARGET_MIN_SECONDS}–${TARGET_MAX_SECONDS} 秒目标区间内，保持「${tierName(tierId)}」`;
  return { tierId, reason, direction, medianSeconds: seconds, samples: runs.length, baseTierId: TIER_ORDER[baseIndex] };
}

// ---- 联网推荐数据源（W2 注入 /api/recommend 的取数函数） ----
export type RecommendationPayload = { tier: string; mix?: number; reason: string };
let onlineSource: (() => Promise<RecommendationPayload | null>) | null = null;
/** W2 调用：注入 /api/recommend 的取数函数；传 null 取消。未注入时档位屏直接读 net 模块缓存的服务器推荐。 */
export function setRecommendationSource(source: (() => Promise<RecommendationPayload | null>) | null): void { onlineSource = source; }
export function recommendationSource(): (() => Promise<RecommendationPayload | null>) | null { return onlineSource; }

// ---- 写入应用层的“系统推荐” ----

type RecommendationSink = { setRecommendation?: (value: RecommendationPayload | null) => void };
/** 应用层是否开放了“写入系统推荐”的接口（W1 GameApp.setRecommendation 尚未进入 ScreenAppApi 时为 false）。 */
export function canInjectRecommendation(app: ScreenAppApi): boolean {
  return typeof (app as ScreenAppApi & RecommendationSink).setRecommendation === 'function';
}
/** 把推荐写进应用层（“系统推荐”选项因此生效）；不支持时返回 false，界面改为提供“采用此建议”按钮。 */
export function injectRecommendation(app: ScreenAppApi, value: RecommendationPayload | null): boolean {
  const sink = (app as ScreenAppApi & RecommendationSink).setRecommendation;
  if (typeof sink !== 'function') return false;
  sink.call(app, value);
  return true;
}
