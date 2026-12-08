// 对决与网页基础（W1）之间的适配层。
//
// W1 的屏幕注册机制（ScreenAppApi / WidgetActions）目前缺少对决需要的四项能力：
//   1. 以给定种子与档位开 duel 局（GameApp.selectMode 支持 extra，但 ScreenAppApi.startMode 不透传）；
//   2. 往当前会话注入增援（GameSession.addReinforce 存在，但屏幕与小部件拿不到会话）；
//   3. 读当前会话的扩展状态（增援预告点与出生 tick）；
//   4. 从屏幕/小部件让对局暂停、回到菜单阶段。
// 在母代理给 ScreenAppApi 补上正式接口之前，本文件用最小的运行期适配实现它们，且全部集中在这里：
//   - 包装 GameApp.prototype.selectMode：只记下 GameApp 实例，并且只在“对决开局”时并入种子与档位，其余模式原样透传；
//   - 暂停：向 window 派发一次 Escape（与玩家按 Esc 完全相同的路径，只在 playing 阶段使用）；
//   - 回菜单：点击 W1 挂在 HUD 状态卡上的“返回主菜单”按钮（与玩家点击相同的路径）。
// 需求已写进 W3 报告；正式接口落地后只需改本文件。
import { GameApp } from '../app/app';
import type { GameSession, SessionOptions } from '../app/session';
import type { GameMode } from '../app/modes';
import type { ExtState } from '../wasm/ext';
import type { ScreenAppApi } from '../ui/screens/registry';

type SelectMode = (this: GameApp, mode: GameMode, extra?: Partial<SessionOptions>) => void;
const WRAPPED = Symbol.for('ustc-danmaku.duel.selectModeWrapped');

let capturedApp: GameApp | null = null;
let pendingDuel: Partial<SessionOptions> | null = null;
let screenApi: ScreenAppApi | null = null;

const proto = GameApp.prototype as unknown as { selectMode: SelectMode; [WRAPPED]?: boolean };
if (!proto[WRAPPED]) {
  const original = proto.selectMode;
  proto.selectMode = function selectModeForDuel(this: GameApp, mode: GameMode, extra: Partial<SessionOptions> = {}): void {
    capturedApp = this;
    if (mode === 'duel' && pendingDuel) {
      const duel = pendingDuel;
      pendingDuel = null;
      original.call(this, mode, { ...extra, ...duel });
      return;
    }
    original.call(this, mode, extra);
  };
  proto[WRAPPED] = true;
}

/** 屏幕渲染时登记 ScreenAppApi（对决总是从对决屏进入，所以开局前一定已登记）。 */
export function rememberScreenApi(api: ScreenAppApi): void { screenApi = api; }
export function getScreenApi(): ScreenAppApi | null { return screenApi; }

export type DuelRoundSetup = { seed: { lo: number; hi: number }; tierId: string; mixPermille?: number };

/** 以给定种子与档位开一局 duel（场地固定 960×720、flags = 强化|增援 由模式表决定）。返回新会话；开局失败返回 null。 */
export function startDuelRound(setup: DuelRoundSetup): GameSession | null {
  const api = screenApi;
  if (!api) throw new Error('对决屏尚未初始化');
  pendingDuel = { seed: { lo: setup.seed.lo >>> 0, hi: setup.seed.hi >>> 0 }, tierId: setup.tierId,
    ...(setup.mixPermille === undefined ? {} : { mixPermille: setup.mixPermille }) };
  try {
    api.startMode('duel');
  } finally {
    pendingDuel = null;
  }
  const session = capturedApp?.currentSession ?? null;
  return session && session.mode === 'duel' && session.config ? session : null;
}

export function currentSession(): GameSession | null { return capturedApp?.currentSession ?? null; }

/** 往当前 duel 会话注入增援：下一 tick 经 demo_ext_input 的 reinforce_add 进入世界并录入回放。 */
export function addReinforce(session: GameSession, count: number): boolean {
  if (session !== currentSession() || session.mode !== 'duel' || !session.config) return false;
  session.addReinforce(count);
  return true;
}

/** 当前会话的扩展状态（同 tick 缓存）。 */
export function sessionExtState(session: GameSession, tick: number): ExtState | null {
  if (!session.config) return null;
  try { return session.extState(tick); } catch { return null; }
}

/** 暂停正在进行的对局（等同玩家按 Esc）。调用方保证当前阶段是 playing，否则 Esc 会变成“继续”。 */
export function pauseGame(): void {
  window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', bubbles: true, cancelable: true }));
  window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Escape', key: 'Escape', bubbles: true, cancelable: true }));
}

/** 从暂停/结算阶段回到菜单阶段（等同玩家点“返回主菜单”；未结束的局记为弃局）。当前屏幕保持显示。 */
export function toMenuPhase(): boolean {
  const button = document.querySelector<HTMLButtonElement>('[data-overlay="to-menu"]');
  if (!button) return false;
  button.click();
  return true;
}
