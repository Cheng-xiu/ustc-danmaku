// 屏幕宿主：在 #game-shell 上叠一层（位于 HUD 状态卡之上），按注册表渲染当前屏幕；
// 另在战场上挂对局小部件（强化选择等）。只读快照与扩展状态，动作经 ScreenAppApi / WidgetActions。
import { getScreen, getWidget, listWidgets, type ScreenAppApi, type WidgetActions, type WidgetFrame, type WidgetInstance } from './registry';
import './screens.css';

export const MAIN_MENU = 'main-menu';

export class ScreenHost {
  private readonly root: HTMLElement;
  private readonly body: HTMLElement;
  private currentId: string | null = null;
  private cleanup: (() => void) | null = null;
  private readonly notice: HTMLElement;

  constructor(shell: HTMLElement, private readonly app: ScreenAppApi) {
    this.root = document.createElement('section');
    // 视觉沿用 HUD 状态卡（.demo-status-card 等），外层用独立类名，避免与 HUD 的 .demo-status-overlay 混淆。
    this.root.className = 'ustc-screens';
    this.root.setAttribute('aria-label', '主菜单与功能屏');
    this.root.hidden = true;
    this.body = document.createElement('div');
    this.body.className = 'demo-status-card ustc-screen-card';
    this.root.append(this.body);
    // 屏幕卡片顶部的一行提示（例如从菜单开局被核心拒绝时的“窗口空间不足”）。
    // 菜单阶段 HUD 状态卡被隐藏，原因文案只能由这里显示。
    this.notice = document.createElement('p');
    this.notice.className = 'ustc-screen-notice';
    this.notice.setAttribute('role', 'alert');
    this.notice.dataset.ui = 'screen-notice';
    this.notice.hidden = true;
    shell.append(this.root);
  }

  /** 设置屏幕卡片顶部的提示；空串隐藏。切换到其他屏幕或隐藏宿主时自动清空。 */
  setNotice(text: string): void {
    this.notice.textContent = text;
    this.notice.hidden = !text;
  }

  get visible(): boolean { return !this.root.hidden; }
  get screenId(): string | null { return this.visible ? this.currentId : null; }

  /** 显示某个屏幕；未注册的 id 回落到主菜单。 */
  show(id: string = MAIN_MENU): void {
    const definition = getScreen(id) ?? getScreen(MAIN_MENU);
    if (!definition) throw new Error('主菜单屏幕未注册');
    if (definition.id !== this.currentId) this.setNotice('');
    this.teardown();
    this.currentId = definition.id;
    this.root.dataset.screen = definition.id;
    this.root.setAttribute('aria-label', definition.title);
    this.root.hidden = false;
    this.root.classList.toggle('touch-mode', this.app.controlMode() === 'touch');
    const result = definition.render(this.body, { app: this.app });
    this.cleanup = typeof result === 'function' ? result : null;
    this.body.prepend(this.notice);
    this.root.scrollTop = 0;
  }

  /** 重新渲染当前屏幕（联网状态、操作方式变化后）。 */
  refresh(): void { if (this.visible && this.currentId) this.show(this.currentId); }

  hide(): void {
    this.setNotice('');
    this.teardown();
    this.root.hidden = true;
    this.currentId = null;
  }

  private teardown(): void {
    const cleanup = this.cleanup;
    this.cleanup = null;
    try { cleanup?.(); } catch (error) { console.error('屏幕清理出错', error); }
    this.body.replaceChildren();
  }

  dispose(): void { this.hide(); this.root.remove(); }
}

/** 对局小部件宿主：每个槽位挂注册表里优先级最高的实现。 */
export class WidgetHost {
  private readonly root: HTMLElement;
  private readonly mounted: WidgetInstance[] = [];

  constructor(arena: HTMLElement, actions: WidgetActions) {
    this.root = document.createElement('div');
    this.root.className = 'ustc-widgets';
    arena.append(this.root);
    for (const definition of listWidgets()) {
      const winner = getWidget(definition.slot);
      if (winner !== definition) continue;
      const host = document.createElement('div');
      host.className = 'ustc-widget';
      host.dataset.slot = definition.slot;
      this.root.append(host);
      this.mounted.push(definition.mount(host, actions));
    }
  }

  update(frame: WidgetFrame): void {
    for (const widget of this.mounted) {
      try { widget.update(frame); } catch (error) { console.error('小部件更新出错', error); }
    }
  }

  dispose(): void {
    for (const widget of this.mounted) widget.dispose();
    this.mounted.length = 0;
    this.root.remove();
  }
}
