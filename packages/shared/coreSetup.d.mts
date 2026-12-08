// 对 Wasm 核心扩展导出的小工具（契约 §4.1）。core = Emscripten 模块实例。
export type CoreModule = {
  HEAPU8: Uint8Array;
  [name: `_${string}`]: (...args: number[]) => number;
};

export declare const MODEL_SLOT_STUDENT: 0;
export declare const MODEL_SLOT_BOSS: 1;
export declare const MODEL_MAX_BYTES: number;

export interface ParamEntry {
  index: number;
  key: string;
  hardMin: number;
  hardMax: number;
  tuneMin: number;
  tuneMax: number;
  default: number;
  isInt: boolean;
}
export type ParamAssignment = [key: string | number, value: number];

export declare function hasExtensions(core: CoreModule): boolean;
export declare function paramTable(core: CoreModule): ParamEntry[];
export declare function resolveParam(core: CoreModule, keyOrIndex: string | number): number;
export declare function liveParam(core: CoreModule, keyOrIndex: string | number): number;
export declare function loadModel(core: CoreModule, slot: number, bytes: Uint8Array): number;
export declare function clearModel(core: CoreModule, slot: number): void;
export declare function applySetup(
  core: CoreModule,
  setup?: { flags?: number; patchVersion?: number; params?: ParamAssignment[] },
): void;
export declare function readExtStateBytes(core: CoreModule): Uint8Array;
export declare function readLastInputRecord(core: CoreModule): Uint8Array;

// ---------------------------------------------------------------- Boss AI 强度/人格（任务 H2，附加）
export declare const BOSS_PRESET_KIND_STRENGTH: 0;
export declare const BOSS_PRESET_KIND_PERSONA: 1;
export type BossTuningField =
  | 'dodgeProb' | 'reactionDecisions' | 'aimNoiseDeg' | 'moveNoise' | 'attackRate'
  | 'skillBiasRing' | 'skillBiasCourse' | 'skillBiasMine' | 'skillBiasShower'
  | 'perkPref' | 'energyGate' | 'prefDistancePx';
export declare const BOSS_TUNING_FIELDS: readonly BossTuningField[];
export declare const BOSS_STRENGTH_LABELS: readonly string[];
export declare const BOSS_PERSONA_LABELS: readonly string[];
export interface BossPresetEntry { id: number; name: string | null; label: string | null }
export declare function hasBossTuning(core: CoreModule): boolean;
export declare function bossPresetList(core: CoreModule, kind: 0 | 1): BossPresetEntry[];
export declare function setBossPreset(core: CoreModule, kind: 0 | 1, idOrName: number | string): void;
export declare function setBossTuning(core: CoreModule, fields: Partial<Record<BossTuningField, number>>): void;
export declare function readBossTuning(core: CoreModule, which?: 'pending' | 'active'): Record<BossTuningField, number>;
export declare function isBossTuned(core: CoreModule): boolean;
