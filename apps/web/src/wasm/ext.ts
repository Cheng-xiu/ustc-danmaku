// Wasm 扩展客户端（契约 §4、§5；docs/final-sprint/ext-abi.md）。
// 在 ABI v5 客户端旁提供类型化的 demo_ext_* 封装，全部经 packages/shared 的纯 ESM 模块实现，
// 保证浏览器与服务器复算使用同一套“规范化 → 步进 → 录制”代码。
import { createCoreClient, instantiateCoreModule, type WasmModule } from './client';
import type { CoreClient } from '../types';
import {
  MODEL_SLOT_BOSS, MODEL_SLOT_STUDENT, applySetup, clearModel, hasExtensions, liveParam, loadModel, paramTable,
  readExtStateBytes, readLastInputRecord, type CoreModule, type ParamAssignment, type ParamEntry,
} from '../../../../packages/shared/coreSetup.mjs';
import { decodeExtState, type ExtState } from '../../../../packages/shared/extState.mjs';
import { readCoreSummary, stepCore, type CoreSummary, type InputRecord } from '../../../../packages/shared/replay.mjs';

export { MODEL_SLOT_BOSS, MODEL_SLOT_STUDENT };
export type { ExtState, ParamEntry, ParamAssignment, CoreSummary, InputRecord };

/** Boss AI 种类（同 boss_ai_choose）：0 脚本、1 NN 槽（未就绪回退脚本）。 */
export type BossAiKind = 0 | 1;
/** 扩展状态中“空位”的强化 id（u32 0xFFFFFFFF 解码后的值）。 */
export const PERK_EMPTY = 0xffff_ffff;

export type ExtSetup = { flags?: number; patchVersion?: number; params?: ParamAssignment[] };

/** 单个核心实例上的扩展操作。所有方法只读写这一实例的 Wasm 内存。 */
export class ExtClient {
  private readonly core: CoreModule;
  constructor(readonly raw: WasmModule) {
    this.core = raw as unknown as CoreModule;
    if (!hasExtensions(this.core)) throw new Error('这份 Wasm 核心缺少 demo_ext_* 扩展导出（需要最终冲刺构建）');
  }

  /** 供 packages/shared 函数（如 runReplay）直接使用的模块对象。 */
  get module(): CoreModule { return this.core; }
  version(): number { return this.raw_u32('_demo_ext_version'); }
  params(): ParamEntry[] { return paramTable(this.core); }
  liveParam(keyOrIndex: string | number): number { return liveParam(this.core, keyOrIndex); }

  /** 清空待用设置：下一次 reset 回到 cfg6 默认、全部扩展关闭（不清模型槽）。 */
  clearSetup(): void { this.call('_demo_ext_setup_clear'); }
  /** 写待用设置（clear → flags → 补丁号 → 参数，下一次 reset 生效）；核心拒绝时抛错且设置已被清空。 */
  applySetup(setup: ExtSetup): void { applySetup(this.core, setup); }

  loadModel(slot: number, bytes: Uint8Array): number { return loadModel(this.core, slot, bytes); }
  clearModel(slot: number): void { clearModel(this.core, slot); }
  modelHash(slot: number): number { return this.raw_u32('_demo_ext_model_hash', slot); }

  /** 锁存一次扩展输入，由下一次实际推进世界的 step 消费。 */
  input(perkChoice: number, reinforceAdd: number): void { this.call('_demo_ext_input', perkChoice, reinforceAdd); }
  /** 用一条规范化记录推进一个 tick（返回 1 = 已推进）。 */
  stepRecord(record: InputRecord): number { return stepCore(this.core, record); }
  /** 由 Boss AI 产生本 tick 输入并推进（返回 1 = 已推进）。 */
  stepAi(kind: BossAiKind): number { return this.call('_demo_ext_step_ai', kind); }

  stateBytes(): Uint8Array { return readExtStateBytes(this.core); }
  state(): ExtState { return decodeExtState(readExtStateBytes(this.core)); }
  lastInput(): Uint8Array { return readLastInputRecord(this.core); }
  summary(): CoreSummary { return readCoreSummary(this.core); }

  private call(name: string, ...args: number[]): number {
    const fn = (this.raw as unknown as Record<string, (...a: number[]) => number>)[name];
    if (typeof fn !== 'function') throw new Error(`缺少导出 ${name}`);
    return fn(...args);
  }
  private raw_u32(name: string, ...args: number[]): number { return this.call(name, ...args) >>> 0; }
}

/** 一个独立核心实例：ABI v5 客户端（快照、预瞄）与扩展客户端共享同一 WebAssembly.Instance。 */
export type CoreInstance = { client: CoreClient; ext: ExtClient; dispose(): void };

/** 新建独立核心实例。可多次调用，各实例之间没有共享状态（模型槽也各自独立）。 */
export async function createCoreInstance(): Promise<CoreInstance> {
  const raw = await instantiateCoreModule();
  const client = createCoreClient(raw);
  const ext = new ExtClient(raw);
  return { client, ext, dispose: () => client.dispose() };
}
