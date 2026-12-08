// 对决与应用层之间的薄适配：全部经 ScreenAppApi 的正式接口（带参数开局、当前会话、暂停、离局），
// 不再包装 GameApp.prototype、不再派发模拟按键或点击 DOM 按钮。
// 接口由对决小部件挂载时登记（AppShell 构造时就挂载小部件，早于任何对决），对决屏渲染时也会登记同一份接口。
import type { GameSession } from '../app/session';
import type { ExtState } from '../wasm/ext';
import type { ScreenAppApi } from '../ui/screens/registry';

let screenApi: ScreenAppApi | null = null;

/** 登记应用接口（对决小部件挂载、对决屏渲染时调用；同一页面只有一份）。 */
export function bindApp(api: ScreenAppApi): void { screenApi = api; }
export function getScreenApi(): ScreenAppApi | null { return screenApi; }

export type DuelRoundSetup = { seed: { lo: number; hi: number }; tierId: string; mixPermille?: number };

/** 以给定种子与档位开一局 duel（场地固定 960×720、flags = 强化|增援 由模式表决定）。返回新会话；开局失败返回 null。 */
export function startDuelRound(setup: DuelRoundSetup): GameSession | null {
  const api = screenApi;
  if (!api) throw new Error('对决尚未接入应用层');
  api.startMode('duel', { seed: { lo: setup.seed.lo >>> 0, hi: setup.seed.hi >>> 0 }, tierId: setup.tierId,
    ...(setup.mixPermille === undefined ? {} : { mixPermille: setup.mixPermille }) });
  const session = api.currentSession();
  return session && session.mode === 'duel' && session.config ? session : null;
}

export function currentSession(): GameSession | null { return screenApi?.currentSession() ?? null; }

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

/** 暂停正在进行的对局（与玩家按 Esc 相同的路径；不在 playing 阶段时什么都不做）。 */
export function pauseGame(): void { screenApi?.pauseRound(); }

/** 从暂停/结算阶段回到菜单阶段（未结束的局记为弃局）。当前屏幕保持显示。 */
export function toMenuPhase(): boolean {
  if (!screenApi) return false;
  screenApi.leaveRound();
  return true;
}
