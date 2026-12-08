// 服务器接口的响应类型（契约 §7 与 apps/server/README.md 的“新增或具体化的约定”）。
// 只描述网页用到的字段；服务器多给的字段原样保留在对象里，不依赖。
import type { ParamAssignment, Tier } from '../content';

export type ServerTier = Tier;

export type MetaDaily = {
  date: string;
  seedLo: number;
  seedHi: number;
  flags: number;
  students: number;
  tier: ServerTier;
  fieldW: number;
  fieldH: number;
  patchVersion: number;
};

export type ModelEntry = { id: number; gen: number | null; name: string | null; hash: number; size: number; createdAt: number };

export type Meta = {
  serverTime: number;
  /** 最新补丁摘要；无补丁（基线 v6）为 null。 */
  patch: { version: number; name: string; createdAt: number } | null;
  models: { student: ModelEntry[]; boss: ModelEntry[] };
  daily: MetaDaily;
  tiers: ServerTier[];
};

export type PatchDiff = { key: string | number; from: number | null; to: number };
export type PatchEntry = {
  version: number;
  name: string;
  notes: string;
  createdAt: number;
  source: string;
  diff: PatchDiff[];
  params: ParamAssignment[];
  evidence: unknown;
};

export type Player = { playerId: string; token: string; nickname: string };

export type Persona = { id: string | number; name: string; scores?: Record<string, number>; provisional?: boolean };
export type ServerRecommendation = { tier: string; mix: number; reason: string; arm?: string };

export type RunResponse = {
  runId: number;
  verified: boolean;
  counted: boolean;
  countedReason: 'patch_outdated' | 'abandoned' | 'no_leaderboard' | null | string;
  outcome: 'dead' | 'abandon';
  kills: number;
  gpaHundredths: number;
  ticks: number;
  rank: { daily: number | null; all: number | null };
  personalBest: { runId: number; kills: number; ticks: number; gpaHundredths: number; isNew: boolean } | null;
  persona: Persona;
  recommendation: ServerRecommendation;
};

export type LeaderboardEntry = {
  rank: number;
  nickname: string;
  kills: number;
  gpaHundredths: number;
  ticks: number;
  patchVersion: number;
  runId: number;
  isBot: boolean;
};
export type DuelEntry = { rank: number; nickname: string; wins: number; losses: number; games: number; isBot?: boolean };

export type Leaderboard = {
  scope: 'all' | 'daily';
  date: string | null;
  entries: LeaderboardEntry[];
  me: LeaderboardEntry | null;
  rulesKey?: string;
};
export type DuelBoard = { entries: DuelEntry[]; me: null };

export type RecommendResponse = ServerRecommendation & { persona?: Persona };
