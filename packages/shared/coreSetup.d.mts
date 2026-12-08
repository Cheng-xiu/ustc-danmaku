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
