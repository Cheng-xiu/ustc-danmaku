// 屏幕注册机制。后续任务（W2..W4）只新增屏幕文件并在 ./index.ts 里 import 一行，不再改 hud.ts / main.ts。
//
// 三类注册：
//   registerScreen  —— 全屏界面（菜单之上的一层），同 id 后注册者覆盖先注册者（占位屏可被正式屏替换）。
//   registerMenuEntry —— 主菜单按钮；requiresOnline 的入口在没有服务器时隐藏。
//   registerWidget  —— 对局中的小部件槽位（如 'perk-offer' 强化选择），同槽位取 priority 最大者。
import type { GameMode } from '../../app/modes';
import type { GameSession, PerkOfferView, RunEnd, SessionOptions } from '../../app/session';
import type { Recommendation, TierResolution } from '../../app/tiers';
import type { RecommendationInput, TierView } from '../../app/app';
import type { Phase, Snapshot } from '../../types';

export type { RecommendationInput };

/**
 * 带参数开局的覆盖项：每日一考（服务器声明的种子/学生数/档位）、内卷对决（双方同种子、同档位）用。
 * 未给出的项按模式定义取默认（见 app/modes.ts）。
 */
export type StartModeOptions = Pick<SessionOptions, 'seed' | 'students' | 'tierId' | 'mixPermille'>;

/** 成绩单里的具名插槽：W2 上传结果条与 W4 教授画像卡各一个（顺序固定：统计表 → 上传结果 → 教授画像）。 */
export type ReportSlotName = 'net-result' | 'persona';

/** 屏幕与小部件可用的应用接口（只读状态 + 少量动作；不能改核心状态）。 */
export interface ScreenAppApi {
  /**
   * 按模式开新一局（会关闭当前屏幕）；options 覆盖种子、学生数、档位。
   * 核心拒绝开局时原对局保持，原因显示在菜单顶部提示里。
   */
  startMode(mode: GameMode, options?: StartModeOptions): void;
  openScreen(id: string): void;
  /** 回到主菜单。 */
  closeScreen(): void;
  isOnline(): boolean;
  tiers(): TierView[];
  getTierChoice(): string;
  setTierChoice(choice: string): void;
  recommendation(): Recommendation;
  resolvedTier(mode: GameMode): TierResolution;
  patchInfo(): { version: number; name: string; notes: string; paramCount: number };
  lastRun(): RunEnd | null;
  /** 对局结束（死亡，或不短于 60 tick 的弃局）时得到回放。返回取消函数。 */
  onRunEnd(listener: (end: RunEnd) => void): () => void;
  /** 写入“系统推荐”（服务器推荐或本地估计，source 标明来源）；null 恢复离线默认。 */
  setRecommendation(value: RecommendationInput | null): void;
  /** 当前会话（对决注入增援、读扩展状态用）。只读引用：规则仍全部在 C 核心里。 */
  currentSession(): GameSession | null;
  /** 暂停进行中的对局（与玩家按 Esc 相同的路径）；不在 playing 阶段时什么都不做。 */
  pauseRound(): void;
  /** 结束当前对局并回到菜单阶段（未结束的局记为弃局）；当前显示的屏幕保持不变。 */
  leaveRound(): void;
  toggleControls(): void;
  controlMode(): 'touch' | 'desktop';
}

export interface ScreenContext { app: ScreenAppApi }

export interface ScreenDefinition {
  id: string;
  title: string;
  /** 在 host 里渲染；可返回清理函数（离开屏幕时调用）。 */
  render(host: HTMLElement, context: ScreenContext): void | (() => void);
}

export interface MenuEntry {
  id: string;
  label: string;
  hint?: string;
  /** 越小越靠前。 */
  order: number;
  /** 需要服务器：isOnline() 为 false 时隐藏。 */
  requiresOnline?: boolean;
  primary?: boolean;
  /** 直接开局的模式；没有时打开同 id 的屏幕（或 screen 指定的屏幕）。 */
  startMode?: GameMode;
  screen?: string;
}

/** 对局中小部件每帧拿到的只读状态。 */
export interface WidgetFrame {
  phase: Phase;
  snapshot: Snapshot | null;
  mode: GameMode | null;
  perkOffer: PerkOfferView | null;
}
/** 小部件挂载时拿到的动作与正式接口。 */
export interface WidgetActions {
  choosePerk(slot: number): boolean;
  /** 与屏幕上下文相同的应用接口：小部件取得 app 的正式途径。 */
  readonly app: ScreenAppApi;
  /**
   * 成绩单里的具名插槽（HUD 状态卡统计表之后，位置固定）。小部件只往插槽里放内容，不搬动插槽本身；
   * 插槽用 display: contents，不额外占位。
   */
  reportSlot(name: ReportSlotName): HTMLElement;
}
export interface WidgetInstance { update(frame: WidgetFrame): void; dispose(): void }
export interface WidgetDefinition {
  slot: 'perk-offer' | (string & {});
  /** 同槽位取最大者；内置最简实现为 0。 */
  priority: number;
  mount(host: HTMLElement, actions: WidgetActions): WidgetInstance;
}

const screens = new Map<string, ScreenDefinition>();
const menuEntries = new Map<string, MenuEntry>();
const widgets = new Map<string, WidgetDefinition>();

export function registerScreen(definition: ScreenDefinition): void { screens.set(definition.id, definition); }
export function getScreen(id: string): ScreenDefinition | undefined { return screens.get(id); }
export function listScreens(): ScreenDefinition[] { return [...screens.values()]; }

export function registerMenuEntry(entry: MenuEntry): void { menuEntries.set(entry.id, entry); }
/** 主菜单按钮（已按 order 排序、已按联网状态过滤）。 */
export function menuEntriesFor(online: boolean): MenuEntry[] {
  return [...menuEntries.values()].filter((entry) => online || !entry.requiresOnline).sort((a, b) => a.order - b.order);
}

export function registerWidget(definition: WidgetDefinition): void {
  const existing = widgets.get(definition.slot);
  if (!existing || definition.priority >= existing.priority) widgets.set(definition.slot, definition);
}
export function getWidget(slot: string): WidgetDefinition | undefined { return widgets.get(slot); }
export function listWidgets(): WidgetDefinition[] { return [...widgets.values()]; }

/** 小工具：建元素。 */
export function element<K extends keyof HTMLElementTagNameMap>(tag: K, props: { className?: string; text?: string; attrs?: Record<string, string> } = {},
  ...children: Array<Node | string>): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props.className) node.className = props.className;
  if (props.text !== undefined) node.textContent = props.text;
  for (const [key, value] of Object.entries(props.attrs ?? {})) node.setAttribute(key, value);
  node.append(...children);
  return node;
}
