// 应用外壳：把 GameApp（模式/会话/档位）、屏幕宿主、对局小部件与 HUD 状态卡接到 main.ts 的主循环上。
// main.ts 只在非 baseline 时创建它，并在五处调用：resetRound / step / roundOver / onPhase / frame。
import type { CoreInstance } from '../wasm/ext';
import type { HUD } from '../ui/hud';
import type { Phase, Snapshot, TickInput } from '../types';
import { MAIN_MENU, ScreenHost, WidgetHost, type ScreenAppApi } from '../ui/screens';
import { GameApp } from './app';
import { onOnlineChange } from './online';
import { bytesToBase64 } from '../../../../packages/shared/replay.mjs';
import type { GameMode } from './modes';

export type ShellHost = {
  /** 用当前模式开新一局（main.ts 的 restart）。 */
  restart(): void;
  /** 切到菜单阶段（main.ts 的 changePhase('menu')）。 */
  toMenu(): void;
  toggleControls(): void;
  controlMode(): 'touch' | 'desktop';
};

export class AppShell {
  readonly app: GameApp;
  private readonly screens: ScreenHost;
  private readonly widgets: WidgetHost;
  private readonly menuButton: HTMLButtonElement;
  private phase: Phase = 'menu';
  private readonly disposers: Array<() => void> = [];

  constructor(shell: HTMLElement, arena: HTMLElement, private readonly hud: HUD, instance: CoreInstance,
    private readonly host: ShellHost, options: { seedOverride?: { lo: number; hi: number } } = {}) {
    this.app = new GameApp(instance, options);
    const api: ScreenAppApi = {
      startMode: (mode: GameMode) => this.startMode(mode),
      openScreen: (id) => this.screens.show(id),
      closeScreen: () => this.screens.show(MAIN_MENU),
      isOnline: () => this.app.isOnline(),
      tiers: () => this.app.tiers(),
      getTierChoice: () => this.app.getTierChoice(),
      setTierChoice: (choice) => this.app.setTierChoice(choice),
      recommendation: () => this.app.recommendation(),
      resolvedTier: (mode) => this.app.resolvedTier(mode),
      patchInfo: () => this.app.patchInfo(),
      lastRun: () => this.app.lastRun,
      toggleControls: () => host.toggleControls(),
      controlMode: () => host.controlMode(),
    };
    this.screens = new ScreenHost(shell, api);
    this.widgets = new WidgetHost(arena, { choosePerk: (slot) => this.app.choosePerk(slot) });
    // 暂停卡与成绩单上的“返回主菜单”（本局未结束时记为弃局）。
    this.menuButton = document.createElement('button');
    this.menuButton.type = 'button';
    this.menuButton.className = 'ustc-to-menu';
    this.menuButton.dataset.overlay = 'to-menu';
    this.menuButton.textContent = '返回主菜单';
    this.menuButton.hidden = true;
    this.menuButton.addEventListener('click', () => this.toMenu());
    hud.mountOverlayExtra(this.menuButton);
    this.disposers.push(onOnlineChange(() => this.screens.refresh()));
  }

  get menuVisible(): boolean { return this.screens.visible; }

  startMode(mode: GameMode): void {
    this.app.selectMode(mode);
    this.host.restart();
  }

  toMenu(): void {
    if (this.phase !== 'over') this.app.endRound('abandon');
    this.host.toMenu();
  }

  resetRound(windowField: { width: number; height: number }): Snapshot {
    const snapshot = this.app.resetRound(windowField);
    // 状态卡脚注写明本局学生实际用的是脚本还是 NN（未训练档位回退脚本时也照实写）。
    const tier = this.app.currentSession?.config?.tier;
    this.hud.setStudentAiNote(tier ? `本局学生档位「${tier.tier.name}」：${tier.note}` : '学生使用脚本 AI。');
    return snapshot;
  }
  step(input: TickInput): void { this.app.step(input); }
  /** Boss 倒下：产出回放。 */
  roundOver(): void { this.app.endRound('dead'); }

  onPhase(phase: Phase, message = ''): void {
    this.phase = phase;
    const menu = phase === 'menu';
    this.hud.setOverlaySuppressed(menu);
    if (menu) {
      if (!this.screens.visible) this.screens.show(MAIN_MENU);
      // 菜单阶段 HUD 状态卡被隐藏：开局失败等原因改由屏幕顶部提示显示。
      this.screens.setNotice(message);
    } else if (this.screens.visible) this.screens.hide();
    this.menuButton.hidden = !(phase === 'paused' || phase === 'over');
  }

  /** 操作方式切换后刷新菜单文案。 */
  refresh(): void { this.screens.refresh(); }

  frame(phase: Phase, snapshot: Snapshot | null): void {
    const offer = phase === 'playing' && snapshot ? this.app.perkOffer(snapshot.tick) : null;
    this.widgets.update({ phase, snapshot, mode: this.app.mode, perkOffer: offer });
  }

  /** QA 只读信息（?qa=1）。 */
  inspect(): Record<string, unknown> {
    const session = this.app.currentSession;
    const config = session?.config;
    const tick = session && config ? this.app.instance.ext.summary().tick : 0;
    return {
      mode: this.app.mode, screen: this.screens.screenId,
      config: config ? { mode: config.mode, seedLo: config.seed.lo, seedHi: config.seed.hi, students: config.students,
        fieldW: config.field.width, fieldH: config.field.height, flags: config.flags, patchVersion: config.patchVersion,
        params: config.params, headerParams: config.headerParams, configHash: config.configHash,
        studentModelHash: config.studentModelHash, tier: config.tier && { id: config.tier.tier.id, nn: config.tier.nn, label: config.tier.label } } : null,
      ticksRecorded: session?.ticksRecorded ?? 0,
      perkOffer: config ? this.app.perkOffer(tick) : null,
      extState: config ? this.app.instance.ext.state() : null,
      lastRun: this.app.lastRun ? { header: this.app.lastRun.replay.header, summary: this.app.lastRun.summary, bytes: this.app.lastRun.bytes.length } : null,
    };
  }
  /** QA：最近一局回放的编码字节（base64）。 */
  lastReplayBase64(): string | null { return this.app.lastRun ? bytesToBase64(this.app.lastRun.bytes) : null; }

  /**
   * QA 自检：另建两个独立核心实例，分别跑“玩家式 + 强化”和“Boss AI + 8 学生”120 tick，
   * 确认它们互不影响、也不影响当前对局的核心实例。不改当前对局的任何状态。
   */
  async selfTestInstances(): Promise<Record<string, unknown>> {
    const main = this.app.instance.ext;
    const beforeTick = main.summary().tick;
    const beforeState = main.stateBytes();
    const [a, b] = await Promise.all([this.app.createExtraInstance(), this.app.createExtraInstance()]);
    try {
      a.ext.applySetup({ flags: 1 });
      a.client.reset(1, 0, 3, 960, 720);
      b.ext.clearSetup();
      b.client.reset(2, 0, 8, 960, 720);
      const idle = { moveX: 0, moveY: 0, aimX: 0, aimY: 0, attacks: 0, aimValid: 0 as const, perkChoice: 0, reinforceAdd: 0 };
      let stepsA = 0, stepsB = 0;
      for (let i = 0; i < 120; i++) { stepsA += a.ext.stepRecord(idle); stepsB += b.ext.stepAi(0); }
      const sa = a.ext.state(), sb = b.ext.state();
      const afterState = main.stateBytes();
      return {
        stepsA, stepsB, tickA: a.ext.summary().tick, tickB: b.ext.summary().tick,
        flagsA: sa.flags, flagsB: sb.flags, hashA: sa.configHash, hashB: sb.configHash,
        separateMemory: a.ext.module.HEAPU8.buffer !== b.ext.module.HEAPU8.buffer
          && a.ext.module.HEAPU8.buffer !== main.module.HEAPU8.buffer,
        mainUnchanged: main.summary().tick === beforeTick && afterState.every((byte, index) => byte === beforeState[index]),
      };
    } finally {
      a.dispose();
      b.dispose();
    }
  }

  dispose(): void {
    for (const dispose of this.disposers) dispose();
    this.widgets.dispose();
    this.screens.dispose();
    this.menuButton.remove();
  }
}
