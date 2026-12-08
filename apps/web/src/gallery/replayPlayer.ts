// 逐 tick 回放器：在独立核心实例上按回放头部重建对局，再逐条喂入回放记录（幽灵回放、教授画像共用）。
// 与 packages/shared 的 runReplay 同一顺序：模型 → 待用设置（flags → 补丁号 → 补丁参数 + 头部 params）→ reset_sized →
// 核对配置哈希 → 每 tick stepCore。区别只是可以一帧推进若干 tick 并读取快照画出来。
import type { CoreInstance } from '../wasm/ext';
import { MODEL_SLOT_STUDENT } from '../wasm/ext';
import { getPatch, modelBytes, type ParamAssignment } from '../content';
import { FLAG_STUDENT_NN } from '../../../../packages/shared/modes.mjs';
import { RECORD_BYTES, decodeRecord, expandBody, type Replay } from '../../../../packages/shared/replay.mjs';
import { yieldToEventLoop } from '../tutorial/appRef';

/** 按补丁号取补丁参数：6 及以下为无补丁；其余只认当前生效补丁。W2 可注入服务器补丁库。 */
export type PatchResolver = (version: number) => ParamAssignment[] | null;
let patchResolver: PatchResolver | null = null;
export function setPatchResolver(resolver: PatchResolver | null): void { patchResolver = resolver; }
export function resolvePatchParams(version: number): ParamAssignment[] | null {
  if (version < 7) return [];
  const injected = patchResolver?.(version);
  if (injected) return injected;
  const patch = getPatch();
  return patch.version === version ? patch.params : null;
}

export class ReplayPlayer {
  private readonly flat: Uint8Array;
  private index = 0;
  readonly total: number;

  private constructor(readonly instance: CoreInstance, readonly replay: Replay) {
    this.flat = expandBody(replay.body);
    this.total = this.flat.length / RECORD_BYTES;
  }

  /** 在实例上重建回放开局；无法复现（缺模型/缺补丁/哈希不符）时抛出中文错误。 */
  static prepare(instance: CoreInstance, replay: Replay): ReplayPlayer {
    const { header } = replay;
    const { ext, client } = instance;
    if ((header.flags & FLAG_STUDENT_NN) !== 0 && header.studentModelHash !== 0) {
      const bytes = modelBytes(header.studentModelHash);
      if (!bytes) throw new Error(`本机没有该局使用的学生模型（哈希 ${header.studentModelHash}），无法重放。`);
      if (ext.loadModel(MODEL_SLOT_STUDENT, bytes) !== header.studentModelHash) throw new Error('学生模型装入后哈希不符，无法重放。');
    } else ext.clearModel(MODEL_SLOT_STUDENT);
    const patchParams = resolvePatchParams(header.patchVersion);
    if (!patchParams) throw new Error(`本机没有平衡补丁 v${header.patchVersion} 的参数，无法重放该局。`);
    const params: ParamAssignment[] = [...patchParams, ...((header.params ?? []) as ParamAssignment[])];
    if (header.flags === 0 && header.patchVersion < 7 && params.length === 0) ext.clearSetup();
    else ext.applySetup({ flags: header.flags, patchVersion: header.patchVersion >= 7 ? header.patchVersion : 0, params });
    client.reset(header.seedLo >>> 0, header.seedHi >>> 0, header.students, header.fieldW, header.fieldH);
    const hash = ext.state().configHash;
    if (hash !== header.configHash) throw new Error(`配置哈希不符（回放 ${header.configHash}，本机 ${hash}），规则版本不同，无法重放。`);
    return new ReplayPlayer(instance, replay);
  }

  get tick(): number { return this.index; }
  get done(): boolean { return this.index >= this.total; }

  /** 推进至多 count 个 tick；返回实际推进数。核心拒绝时抛错。 */
  step(count = 1): number {
    let advanced = 0;
    while (advanced < count && this.index < this.total) {
      const record = decodeRecord(this.flat, this.index * RECORD_BYTES);
      if (this.instance.ext.stepRecord(record) !== 1) throw new Error(`第 ${this.index} 个 tick 被核心拒绝，回放与本机核心不一致。`);
      this.index++;
      advanced++;
    }
    return advanced;
  }

  /** 分块跑到结尾（每块之间让出主线程）。 */
  async runToEnd(chunk = 3000, isCancelled: () => boolean = () => false): Promise<void> {
    while (!this.done) {
      if (isCancelled()) return;
      this.step(chunk);
      if (!this.done) await yieldToEventLoop();
    }
  }
}
