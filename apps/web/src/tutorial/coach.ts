// 新手引导的分步判定（纯逻辑，只读公开快照与 HUD 显示状态；不改任何规则）。
// 四步：走位 → 按住预瞄 → 松手发射 → 预瞄后取消。完成当前步才进入下一步。
//
// 时序注意：主循环每帧先推进核心、再更新小部件、最后才刷新 HUD 的预瞄状态，
// 所以小部件看到的“是否在预瞄”比出招事件晚一帧。判定“取消”时用最近一次出招事件的 tick 兜住这一帧差。

export type CoachStepId = 'move' | 'aim' | 'fire' | 'cancel' | 'done';
export const COACH_STEPS: readonly CoachStepId[] = ['move', 'aim', 'fire', 'cancel', 'done'];

/** 走位累计位移（参考场地像素）。 */
export const MOVE_DISTANCE_PX = 120;
/** 按住预瞄至少保持的 tick 数（0.5 秒）。 */
export const AIM_HOLD_TICKS = 30;
/** 预瞄结束前后这么多 tick 内没有出招事件，即判为“取消”（松手发射一定会产生接受或拒绝事件）。 */
export const CANCEL_SETTLE_TICKS = 8;

export type CoachObservation = {
  tick: number;
  bossX: number;
  bossY: number;
  /** HUD 上是否有技能处于预瞄状态。 */
  aiming: boolean;
  /** 本帧 Boss 出招被接受的事件数（事件类型 1）。 */
  accepted: number;
  /** 本帧 Boss 出招被拒绝的原因（事件类型 2 的 reject 字段）。 */
  rejects: number[];
};

const REJECT_HINTS: Record<number, string> = {
  0: '这个方向放不出去，换个方向再试。',
  1: '能量不足，等能量条回一点再试。',
  2: '上一招还没放完，稍等片刻。',
  3: '现在场上没有学生，等下一波入场后再发射。',
};

export class TutorialCoach {
  private stepIndex = 0;
  private moved = 0;
  private lastPos: { x: number; y: number } | null = null;
  private lastTick = -1;
  private wasAiming = false;
  /** 当前这次预瞄从哪个 tick、在哪一步开始。 */
  private aimStartTick = -1;
  private aimStartStep = -1;
  private lastAttackEventTick = Number.NEGATIVE_INFINITY;
  private cancelCandidate: number | null = null;
  /** 最近一次提示（例如“能量不足”）。 */
  hint = '';

  get step(): CoachStepId { return COACH_STEPS[this.stepIndex]; }
  get stepNumber(): number { return Math.min(this.stepIndex + 1, 4); }
  get done(): boolean { return this.step === 'done'; }
  get moveProgress(): number { return Math.min(1, this.moved / MOVE_DISTANCE_PX); }

  reset(): void {
    this.stepIndex = 0; this.moved = 0; this.lastPos = null; this.lastTick = -1; this.wasAiming = false;
    this.aimStartTick = -1; this.aimStartStep = -1; this.lastAttackEventTick = Number.NEGATIVE_INFINITY;
    this.cancelCandidate = null; this.hint = '';
  }

  private advance(): void {
    if (this.stepIndex < COACH_STEPS.length - 1) this.stepIndex++;
    this.hint = '';
    this.cancelCandidate = null;
  }

  /** 键盘在预瞄中按下空格：立即算作取消（触屏取消走 observe 的过渡判定）。 */
  noteCancelKey(): boolean {
    if (this.step !== 'cancel' || !this.wasAiming || this.aimStartStep !== this.stepIndex) return false;
    this.advance();
    return true;
  }

  /** 每帧调用；返回本帧步骤是否变化。 */
  observe(obs: CoachObservation): boolean {
    const before = this.stepIndex;
    if (obs.tick < this.lastTick) this.reset(); // 新的一局
    const ticked = obs.tick !== this.lastTick;
    this.lastTick = obs.tick;

    if (this.lastPos && ticked && this.step === 'move') {
      const d = Math.hypot(obs.bossX - this.lastPos.x, obs.bossY - this.lastPos.y);
      if (d < 50) this.moved += d; // 大跳变（换局、出生）不计
    }
    this.lastPos = { x: obs.bossX, y: obs.bossY };

    const attackEvent = obs.accepted > 0 || obs.rejects.length > 0;
    if (attackEvent) this.lastAttackEventTick = obs.tick;
    for (const reason of obs.rejects) this.hint = REJECT_HINTS[reason] ?? '这次出招没有被接受，再试一次。';

    const startedAiming = obs.aiming && !this.wasAiming;
    const stoppedAiming = !obs.aiming && this.wasAiming;
    if (startedAiming) { this.aimStartTick = obs.tick; this.aimStartStep = this.stepIndex; }
    const aimBelongsHere = this.aimStartStep === this.stepIndex;

    switch (this.step) {
      case 'move':
        if (this.moved >= MOVE_DISTANCE_PX) this.advance();
        break;
      case 'aim':
        if (obs.aiming && aimBelongsHere && obs.tick - this.aimStartTick >= AIM_HOLD_TICKS) this.advance();
        else if (stoppedAiming && aimBelongsHere) this.hint = '再按久一点：按住不放，看清预瞄范围。';
        break;
      case 'fire':
        if (obs.accepted > 0) this.advance();
        break;
      case 'cancel':
        if (stoppedAiming && aimBelongsHere) {
          if (obs.tick - this.lastAttackEventTick <= 2) this.releasedInsteadOfCancel();
          else this.cancelCandidate = obs.tick;
        } else if (this.cancelCandidate !== null) {
          if (attackEvent) { this.cancelCandidate = null; this.releasedInsteadOfCancel(); }
          else if (obs.tick - this.cancelCandidate >= CANCEL_SETTLE_TICKS) this.advance();
        }
        break;
      default:
        break;
    }
    this.wasAiming = obs.aiming;
    return before !== this.stepIndex;
  }

  private releasedInsteadOfCancel(): void {
    this.hint = '这次是松手发射了。按住预瞄时按空格（触屏：上滑到取消区），就能不出招地取消。';
  }
}
