// 应用层过渡接线（W2）：W1 的 AppShell 还没有调用 attachNetApp，ScreenAppApi 也没有暴露 onRunEnd / setRecommendation /
// 带种子开局。在母代理给 app/shell.ts 补上正式的一行接线之前，本文件用最小的运行期适配取得 GameApp 实例：
//   - 包装 GameApp.prototype.isOnline 与 selectMode：第一次被调用时记下实例（主菜单渲染时就会调用 isOnline）；
//   - selectMode 只在“联网开局”（目前只有每日一考）期间并入服务器声明的种子/学生数/档位，其余调用原样透传。
// 与 duel/bridge.ts 的做法一致，可与它叠加（各自只处理自己的模式）。正式接线落地后，attachNetApp 会自动撤下这里的接线。
import { GameApp } from '../app/app';
import type { GameMode } from '../app/modes';
import type { SessionOptions } from '../app/session';

type SelectMode = (this: GameApp, mode: GameMode, extra?: Partial<SessionOptions>) => void;
type IsOnline = (this: GameApp) => boolean;
const WRAPPED = Symbol.for('ustc-danmaku.net.appBridgeWrapped');

let captured: GameApp | null = null;
let pending: { mode: GameMode; extra: Partial<SessionOptions> } | null = null;
let onCapture: ((app: GameApp) => void) | null = null;

function capture(app: GameApp): void {
  if (captured === app) return;
  captured = app;
  try { onCapture?.(app); } catch (error) { console.error('联网接线出错', error); }
}

const proto = GameApp.prototype as unknown as { selectMode: SelectMode; isOnline: IsOnline; [WRAPPED]?: boolean };
if (!proto[WRAPPED]) {
  const originalSelect = proto.selectMode;
  const originalOnline = proto.isOnline;
  proto.selectMode = function selectModeForNet(this: GameApp, mode: GameMode, extra: Partial<SessionOptions> = {}): void {
    capture(this);
    if (pending && pending.mode === mode) {
      const merged = { ...extra, ...pending.extra };
      pending = null;
      originalSelect.call(this, mode, merged);
      return;
    }
    originalSelect.call(this, mode, extra);
  };
  proto.isOnline = function isOnlineForNet(this: GameApp): boolean {
    capture(this);
    return originalOnline.call(this);
  };
  proto[WRAPPED] = true;
}

/** 登记“取得 GameApp 实例”时的回调（已取得时立即调用）。 */
export function whenAppCaptured(callback: (app: GameApp) => void): void {
  onCapture = callback;
  if (captured) callback(captured);
}

/** 经 ScreenAppApi.startMode 开局，并让这一次 selectMode 并入 extra（种子、学生数、档位）。 */
export function startModeVia(api: { startMode(mode: GameMode): void }, mode: GameMode, extra: Partial<SessionOptions>): void {
  pending = { mode, extra };
  try {
    api.startMode(mode);
  } finally {
    pending = null;
  }
}
