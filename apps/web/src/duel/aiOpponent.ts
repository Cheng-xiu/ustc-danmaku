// 人机对决的 AI 对手：本机第二个独立核心实例，同种子、同模式规则，由核心内置 Boss AI（demo_ext_step_ai）驱动。
// 不需要服务器。AI 对手是 AI 虚拟玩家，不是真人；界面与 QA 状态都照此标注。
import { createCoreInstance, MODEL_SLOT_BOSS, type CoreInstance } from '../wasm/ext';
import { GameSession } from '../app/session';
import { bossModelTitle, embeddedModels, modelBytes } from '../content';
import type { Snapshot } from '../types';
import { bytesToBase64 } from '../../../../packages/shared/replay.mjs';
import { FIXED_FIELD } from '../app/modes';

export type AiProgress = { tick: number; status: number; kills: number; wavesCleared: number; deployed: number; dead: boolean };

export class AiOpponent {
  private lastSummary: AiProgress = { tick: 0, status: 0, kills: 0, wavesCleared: 0, deployed: 0, dead: false };
  private disposed = false;

  private constructor(private readonly instance: CoreInstance, readonly session: GameSession,
    readonly kind: 0 | 1, readonly bossModelHash: number, readonly seed: { lo: number; hi: number }) {}

  /** 新建独立核心实例；装得进 Boss 模型（role 1）就用 NN 槽（kind 1），否则用脚本 Boss（kind 0）。 */
  static async create(seed: { lo: number; hi: number }, tier: { tierId: string; mixPermille?: number }): Promise<AiOpponent> {
    const instance = await createCoreInstance();
    try {
      let kind: 0 | 1 = 0;
      let bossModelHash = 0;
      for (const model of embeddedModels().filter((entry) => entry.role === 1)) {
        const bytes = modelBytes(model.hash);
        if (!bytes) continue;
        try {
          if (instance.ext.loadModel(MODEL_SLOT_BOSS, bytes) === model.hash) { kind = 1; bossModelHash = model.hash; break; }
        } catch { /* 模型被核心拒绝：继续找下一个，最后回退脚本 Boss */ }
      }
      if (kind === 0) instance.ext.clearModel(MODEL_SLOT_BOSS);
      const session = new GameSession(instance, { mode: 'duel', seed: { ...seed }, tierId: tier.tierId,
        ...(tier.mixPermille === undefined ? {} : { mixPermille: tier.mixPermille }), boss: { ai: kind } });
      const opponent = new AiOpponent(instance, session, kind, bossModelHash, { ...seed });
      opponent.reset();
      return opponent;
    } catch (error) {
      instance.dispose();
      throw error;
    }
  }

  /** 同种子重开（玩家在对局中按 R 重开时，AI 也从头开始）。 */
  reset(): void {
    this.session.reset({ width: FIXED_FIELD.width, height: FIXED_FIELD.height });
    this.refresh();
  }

  get config() { return this.session.config; }
  get progress(): AiProgress { return this.lastSummary; }
  get label(): string {
    if (this.kind !== 1) return '脚本 AI 教授（没有可用的训练模型）';
    const model = embeddedModels().find((entry) => entry.role === 1 && entry.hash === this.bossModelHash);
    return `${model ? bossModelTitle(model) : '训练的 AI 教授'}（模型 ${this.bossModelHash.toString(16).padStart(8, '0')}）`;
  }

  /** 推进到 targetTick（最多 maxSteps 步）；Boss 倒下后不再推进。返回实际推进步数。 */
  advanceTo(targetTick: number, maxSteps: number): number {
    if (this.disposed) return 0;
    let steps = 0;
    while (!this.lastSummary.dead && this.lastSummary.tick < targetTick && steps < maxSteps) {
      const advanced = this.session.stepAi(this.kind);
      if (advanced !== 1) { this.refresh(); break; }
      this.lastSummary.tick += 1;
      steps += 1;
    }
    if (steps > 0) this.refresh();
    return steps;
  }

  /** 核心扩展状态里实际装入的 Boss 模型哈希（只读，QA 与验收用；0 = 槽为空，即脚本 Boss）。 */
  liveBossModelHash(): number | null {
    if (this.disposed) return null;
    try { return this.instance.ext.state().bossModelHash >>> 0; } catch { return null; }
  }

  /** 结束 AI 这一局并取回放（base64）；只给 ?qa=1 验收用，之后 AI 对手不再推进。 */
  qaReplayBase64(): string | null {
    if (this.disposed) return null;
    const end = this.session.finish(this.lastSummary.dead ? 'dead' : 'abandon');
    return end ? bytesToBase64(end.bytes) : null;
  }

  addReinforce(count: number): void {
    if (!this.disposed && !this.lastSummary.dead) this.session.addReinforce(count);
  }

  /** 完整快照（面板与小地图用，调用方限频）。 */
  snapshot(): Snapshot | null {
    if (this.disposed) return null;
    try { return this.instance.client.snapshot(); } catch { return null; }
  }

  reinforceState(): { queue: number; previewActive: boolean } | null {
    if (this.disposed) return null;
    try { const state = this.instance.ext.state(); return { queue: state.reinforce.queue, previewActive: state.reinforce.previewActive }; }
    catch { return null; }
  }

  private refresh(): void {
    const summary = this.instance.ext.summary();
    this.lastSummary = { tick: summary.tick, status: summary.status, kills: summary.kills, wavesCleared: summary.wavesCleared,
      deployed: summary.deployed, dead: summary.status !== 0 };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try { this.session.finish('abandon'); } catch { /* 已结束 */ }
    this.instance.dispose();
  }
}
