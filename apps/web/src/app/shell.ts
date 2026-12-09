// 应用外壳：把 GameApp（模式/会话/档位）、屏幕宿主、对局小部件与 HUD 状态卡接到 main.ts 的主循环上。
// main.ts 只在非 baseline 时创建它，并在五处调用：resetRound / step / roundOver / onPhase / frame（另有关页时的 pageHide）。
// 屏幕与小部件经同一份 ScreenAppApi 取得全部应用能力（带参数开局、推荐写入、当前会话、暂停/离局、成绩单插槽），
// 不再需要运行期包装 GameApp.prototype 或在模块里偷存引用。
import type { CoreInstance } from '../wasm/ext';
import type { HUD } from '../ui/hud';
import type { Phase, Snapshot, TickInput } from '../types';
import { MAIN_MENU, ScreenHost, WidgetHost, type ReportSlotName, type ScreenAppApi, type StartModeOptions } from '../ui/screens';
import { attachNetApp, markUnloading } from '../net';
import { GameApp } from './app';
import { onOnlineChange } from './online';
import { getMuted, onAudioChange, setMuted } from '../audio';
import { bytesToBase64 } from '../../../../packages/shared/replay.mjs';
import type { GameMode } from './modes';

/** 顶部栏阶段标签里的模式名（对局中显示）。 */
const MODE_LABELS: Partial<Record<GameMode, string>> = {
  standard: '标准模式', daily: '每日一考', duel: '内卷对决', tutorial: '新手引导', classic: '经典模式',
};

export type ShellHost = {
  /** 用当前模式开新一局（main.ts 的 restart）。 */
  restart(): void;
  /** 切到菜单阶段（main.ts 的 changePhase('menu')）。 */
  toMenu(): void;
  /** 暂停进行中的对局（main.ts 的 pause，只在 playing 阶段调用）。 */
  pause(): void;
  /** 当前主循环阶段。 */
  phase(): Phase;
  toggleControls(): void;
  controlMode(): 'touch' | 'desktop';
};

export class AppShell {
  readonly app: GameApp;
  readonly api: ScreenAppApi;
  private readonly screens: ScreenHost;
  private readonly widgets: WidgetHost;
  private readonly menuButton: HTMLButtonElement;
  private readonly reportSlots = new Map<ReportSlotName, HTMLElement>();
  private phase: Phase = 'menu';
  private readonly disposers: Array<() => void> = [];

  constructor(shell: HTMLElement, arena: HTMLElement, private readonly hud: HUD, instance: CoreInstance,
    private readonly host: ShellHost, options: { seedOverride?: { lo: number; hi: number } } = {}) {
    this.app = new GameApp(instance, options);
    // 成绩单插槽先于小部件建好（顺序固定：统计表 → 上传结果 → 教授画像），小部件挂载时即可取用。
    for (const name of ['net-result', 'persona'] as const) this.reportSlots.set(name, hud.mountReportSlot(name));
    const api: ScreenAppApi = {
      startMode: (mode, startOptions) => this.startMode(mode, startOptions),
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
      onRunEnd: (listener) => this.app.onRunEnd(listener),
      setRecommendation: (value) => this.app.setRecommendation(value),
      currentSession: () => this.app.currentSession,
      pauseRound: () => { if (this.host.phase() === 'playing') this.host.pause(); },
      leaveRound: () => this.toMenu(),
      toggleControls: () => host.toggleControls(),
      controlMode: () => host.controlMode(),
    };
    this.api = api;
    this.screens = new ScreenHost(shell, api);
    this.widgets = new WidgetHost(arena, {
      choosePerk: (slot) => this.app.choosePerk(slot),
      app: api,
      reportSlot: (name) => this.reportSlots.get(name)!,
    });
    // 暂停卡与成绩单上的“返回主菜单”（本局未结束时记为弃局）。
    this.menuButton = document.createElement('button');
    this.menuButton.type = 'button';
    this.menuButton.className = 'ustc-to-menu';
    this.menuButton.dataset.overlay = 'to-menu';
    this.menuButton.textContent = '返回主菜单';
    this.menuButton.hidden = true;
    this.menuButton.addEventListener('click', () => this.toMenu());
    hud.mountOverlayExtra(this.menuButton);
    // 声音开关：顶部栏（键鼠）与暂停卡/成绩单右上角（键鼠、触屏都有）各一个，和 M 键、设置屏共用同一个静音状态。
    const soundButtons = [this.soundButton('sound-toggle', 'ustc-sound-toggle'), this.soundButton('sound-toggle', 'demo-overlay-mode ustc-sound-toggle')];
    soundButtons[1].dataset.overlay = 'sound-toggle';
    delete soundButtons[1].dataset.ui;
    hud.mountSystemExtra(soundButtons[0]);
    hud.mountOverlayCorner(soundButtons[1]);
    const paintSound = () => {
      const muted = getMuted();
      for (const [index, button] of soundButtons.entries()) {
        button.replaceChildren(index === 0 ? `声音${muted ? '关' : '开'}` : `声音：${muted ? '关' : '开'}`);
        if (index === 0) button.append(Object.assign(document.createElement('kbd'), { textContent: 'M' }));
        button.setAttribute('aria-pressed', String(muted));
        // 触屏没有 M 键：标签里不写“M 键”（只改显示文案）。
        const keyHint = this.host.controlMode() === 'touch' ? '' : '（M 键）';
        button.setAttribute('aria-label', muted ? `声音已关闭，点按打开声音${keyHint}` : `声音已打开，点按静音${keyHint}`);
        button.classList.toggle('muted', muted);
      }
    };
    paintSound();
    // 控制模式（键鼠/触屏）可在运行中切换：聚焦或按下前刷新一次标签。
    for (const button of soundButtons) for (const type of ['focus', 'pointerdown']) button.addEventListener(type, paintSound);
    this.disposers.push(onAudioChange(paintSound), () => soundButtons.forEach((button) => button.remove()));
    this.disposers.push(onOnlineChange(() => this.screens.refresh()));
    // 联网接线（W2）：对局结束自动上传、服务器推荐写回应用、每日一考按服务器声明开局。没有服务器时这些都不触发。
    this.disposers.push(attachNetApp({
      onRunEnd: (listener) => this.app.onRunEnd(listener),
      setRecommendation: (value) => this.app.setRecommendation(value),
      startModeWith: (mode, extra) => this.startMode(mode, extra),
    }));
  }

  get menuVisible(): boolean { return this.screens.visible; }

  private soundButton(ui: string, className: string): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.dataset.ui = ui;
    button.addEventListener('click', () => {
      setMuted(!getMuted());
      // 点完把焦点还给页面：否则之后按空格（取消预瞄）会再次触发这个按钮。
      button.blur();
    });
    return button;
  }

  startMode(mode: GameMode, options: StartModeOptions = {}): void {
    this.app.selectMode(mode, options);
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
    const mode = this.app.mode;
    this.hud.setModeLabel(mode ? MODE_LABELS[mode] ?? null : null);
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

  /**
   * 页面关闭或刷新（pagehide 且不进往返缓存）：未结束的局记为弃局；联网时经 keepalive 请求尽力上传。
   * 不足 60 tick 的弃局不产出回放（会话层规则），也就不上传。
   */
  pageHide(): void {
    markUnloading();
    if (this.phase !== 'over') this.app.endRound('abandon');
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
