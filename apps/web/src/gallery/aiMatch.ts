// AI 图鉴的对打：独立核心实例上由核心内置 Boss AI（demo_ext_step_ai）驱动 Boss，学生按所选档位。
// 规则全部在 C 核心；这里复用 W1 的 GameSession（gallery 模式：当前补丁 + 强化、固定 960×720），只决定用哪个 Boss AI。
import type { CoreInstance } from '../wasm/ext';
import { MODEL_SLOT_BOSS } from '../wasm/ext';
import { bossModelTitle, embeddedModels, modelBytes } from '../content';
import { GameSession } from '../app/session';
import type { TickInput } from '../types';

export type BossChoice = { kind: 0 | 1; label: string; trained: boolean; modelHash: number | null };

/** 可选的 Boss：脚本 AI，以及内嵌的 Boss 模型（没有时照实标注“尚未训练，回退脚本”）。 */
export function bossChoices(): BossChoice[] {
  const choices: BossChoice[] = [{ kind: 0, label: '脚本 AI 教授（会走位躲弹、按能量选招）', trained: false, modelHash: null }];
  const models = embeddedModels().filter((model) => model.role === 1);
  if (models.length === 0) choices.push({ kind: 1, label: '训练的 AI 教授（尚未装入，回退脚本）', trained: false, modelHash: null });
  for (const model of models) choices.push({ kind: 1, label: bossModelTitle(model), trained: true, modelHash: model.hash });
  return choices;
}

const IDLE: TickInput = { moveX: 0, moveY: 0, pointerValid: false, pointerX: 0, pointerY: 0, attacks: 0 };

export class AiMatch {
  readonly session: GameSession;
  ended = false;

  constructor(readonly instance: CoreInstance, boss: BossChoice, tierId: string, seed?: { lo: number; hi: number }) {
    const { ext } = instance;
    const bytes = boss.modelHash !== null ? modelBytes(boss.modelHash) : null;
    if (boss.kind === 1 && bytes) {
      if (ext.loadModel(MODEL_SLOT_BOSS, bytes) !== boss.modelHash) throw new Error('Boss 模型装入后哈希不符');
    } else ext.clearModel(MODEL_SLOT_BOSS);
    this.session = new GameSession(instance, { mode: 'gallery', tierId, seed, boss: { ai: boss.kind } });
    this.session.reset({ width: 960, height: 720 });
  }

  /** 推进至多 count 个 tick；核心不再推进（Boss 已倒下）时停止。返回实际推进数。
   * 不逐 tick 读快照（快照要在核心里组装，较贵）；调用方每帧读一次快照，status≠0 时调用 markEnded。 */
  step(count: number): number {
    let advanced = 0;
    while (!this.ended && advanced < count) {
      if (this.session.advance(IDLE) !== 1) { this.ended = true; break; }
      advanced++;
    }
    return advanced;
  }

  markEnded(): void { this.ended = true; }
}
