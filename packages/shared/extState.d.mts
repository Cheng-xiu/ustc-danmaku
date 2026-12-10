// 扩展状态缓冲解码（契约 §4.3）。
export declare const EXT_STATE_WORDS: 96;
export declare const EXT_STATE_BYTES: 384;
export declare const EXT_STATE_MAGIC: 0x55445831;
export declare const EXT_STATE_VERSION: 1;
export declare const PERK_COUNT: 12;
export declare const PATTERN_COUNT: 4;

export interface PatternStats {
  accepted: number;
  rejectedNoEnergy: number;
  rejectedBusy: number;
  rejectedGeometry: number;
  bullets: number;
  hits: number;
  kills: number;
  energySpent: number;
  /** 契约中此字为保留；实现把“没有存活学生”拒绝数放在这里。 */
  rejectedNoTarget: number;
  /** 经济系统 v2：本局被接受次数（旧核心为 0）。 */
  uses: number;
  /** 经济系统 v2：当前有效费用（旧核心为 0）。 */
  costNow: number;
  /** 经济系统 v2：强化后的基础费；0 表示旧核心未提供。 */
  costBase: number;
}

export interface ExtState {
  version: number;
  tick: number;
  flags: number;
  configHash: number;
  studentModelHash: number;
  bossModelHash: number;
  perkOffer: { open: boolean; ids: number[]; remainingTicks: number };
  perkPicks: number;
  perkLevels: number[];
  reinforce: { queue: number; previewActive: boolean; spawnTick: number; pointX: number; pointY: number };
  patterns: PatternStats[];
  global: {
    moveTicks: number;
    energyFullIdleTicks: number;
    bossHitsTaken: number;
    bossDistance: number;
    nearestDistSum: number;
    nearestSamples: number;
    /** 无则 -1 */
    firstBossHitTick: number;
    /** 无则 -1 */
    lastKnockdownTick: number;
  };
  /** 经济系统 v2：当前有效能量上限与递增费封顶（未与基础费取大）；旧核心为 0。 */
  economy: { energyMaxNow: number; costCapNow: number };
}

export declare function decodeExtState(bytes: Uint8Array | ArrayBuffer): ExtState;

export interface ExtStateDiff { path: string; a: unknown; b: unknown }
export declare function diffExtState(
  a: Uint8Array | ArrayBuffer | ExtState,
  b: Uint8Array | ArrayBuffer | ExtState,
  options?: { floatRelTol?: number },
): ExtStateDiff[];
