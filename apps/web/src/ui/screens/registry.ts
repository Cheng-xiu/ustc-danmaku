// 屏幕注册机制。后续任务（W2..W4）只新增屏幕文件并在 ./index.ts 里 import 一行，不再改 hud.ts / main.ts。
//
// 三类注册：
//   registerScreen  —— 全屏界面（菜单之上的一层），同 id 后注册者覆盖先注册者（占位屏可被正式屏替换）。
//   registerMenuEntry —— 主菜单按钮；requiresOnline 的入口在没有服务器时隐藏。
//   registerWidget  —— 对局中的小部件槽位（如 'perk-offer' 强化选择），同槽位取 priority 最大者。
import type { GameMode } from '../../app/modes';
import type { PerkOfferView, RunEnd } from '../../app/session';
import type { Recommendation, TierResolution } from '../../app/tiers';
import type { TierView } from '../../app/app';
import type { Phase, Snapshot } from '../../types';

/** 屏幕可用的应用接口（只读状态 + 少量动作；不能改核心状态）。 */
export interface ScreenAppApi {
  /** 按模式开新一局（会关闭当前屏幕）。 */
  startMode(mode: GameMode): void;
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
export interface WidgetActions { choosePerk(slot: number): boolean }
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
