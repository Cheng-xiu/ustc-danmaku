// 回放：记录、编码、重放（契约 §5）。
import type { GameMode } from './modes.mjs';
import type { CoreModule, ParamAssignment } from './coreSetup.mjs';
import type { ExtState } from './extState.mjs';

export declare const REPLAY_VERSION: 1;
export declare const RECORD_BYTES: 20;
export declare const MAX_RUN: 0xffff;
export declare const REPLAY_MAGIC: number;
export declare const REPLAY_CONTAINER_VERSION: 1;
export declare const REPLAY_HEADER_FIELDS: readonly string[];
export declare const OUTCOMES: readonly ['dead', 'abandon'];
export declare const DEFAULT_MAX_BYTES: number;
export declare const DEFAULT_MAX_TICKS: number;

export declare class ReplayError extends Error {
  code: 'format' | 'header' | 'config-hash' | 'model-hash' | 'setup' | 'reset' | 'step' | 'core';
  constructor(code: ReplayError['code'], message: string);
}

export interface RawInput {
  moveX?: number; moveY?: number; aimX?: number; aimY?: number;
  attacks?: number; aimValid?: boolean | number; perkChoice?: number; reinforceAdd?: number;
}
export interface InputRecord {
  moveX: number; moveY: number; aimX: number; aimY: number;
  attacks: number; aimValid: 0 | 1; perkChoice: number; reinforceAdd: number;
}

export interface ReplayHeader {
  v: 1;
  mode: GameMode;
  seedLo: number; seedHi: number;
  students: number;
  fieldW: number; fieldH: number;
  flags: number;
  patchVersion: number;
  configHash: number;
  studentModelHash: number;
  bossModelHash: number;
  ticks: number;
  endStatus: number;
  clientKills: number;
  outcome: 'dead' | 'abandon';
  /** 可选：额外参数覆盖（例如学生 NN 混合比例 student.nn_mix_permille）。 */
  params?: ParamAssignment[];
}
export interface Replay { header: ReplayHeader; body: Uint8Array }

export type RecorderStart = Omit<ReplayHeader, 'v' | 'ticks' | 'endStatus' | 'clientKills' | 'outcome'>;

export declare function normalizeInput(raw: RawInput): InputRecord;
export declare function encodeRecord(record: InputRecord, out?: Uint8Array): Uint8Array;
export declare function decodeRecord(bytes: Uint8Array, offset?: number): InputRecord;
export declare function stepCore(core: CoreModule, record: InputRecord): number;

export declare class ReplayRecorder {
  constructor(header: RecorderStart);
  readonly ticks: number;
  push(record: InputRecord): void;
  recordBytes(bytes20: Uint8Array): void;
  finish(end: { endStatus: number; clientKills: number; outcome: 'dead' | 'abandon' }): Replay;
}

export declare function canonicalHeader(header: unknown): ReplayHeader;
export declare function countBodyTicks(body: Uint8Array): number;
export declare function encodeReplay(replay: Replay): Uint8Array;
export declare function decodeReplay(bytes: Uint8Array, options?: { maxBytes?: number }): Replay;
export declare function iterateRecords(body: Uint8Array): Generator<Uint8Array, void, undefined>;
export declare function expandBody(body: Uint8Array): Uint8Array;
export declare function bytesToBase64(bytes: Uint8Array): string;
export declare function base64ToBytes(text: string): Uint8Array;

export interface CoreSummary { tick: number; status: number; gpaHundredths: number; kills: number; deployed: number; wavesCleared: number }
export declare function readCoreSummary(core: CoreModule): CoreSummary;

export interface ReplaySetup {
  models?: { student?: Uint8Array; boss?: Uint8Array };
  params?: ParamAssignment[];
  /** 服务器自己复算的期望配置哈希；给出后，头部 params/configHash 与之不符即抛 config-hash。 */
  expectedConfigHash?: number;
}
export interface ReplayResult {
  ok: boolean;
  ticks: number;
  status: number;
  kills: number;
  gpaHundredths: number;
  state: ExtState;
  mismatches: Array<{ field: 'ticks' | 'endStatus' | 'clientKills'; claimed: number; actual: number }>;
}
export declare function runReplay(core: CoreModule, replay: Replay, setup?: ReplaySetup): ReplayResult;
