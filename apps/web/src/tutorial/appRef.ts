// W4 共用：记住屏幕上下文里的 ScreenAppApi。
// 对局小部件（WidgetActions）只能选强化，拿不到开局、档位、最近一局等接口；W4 的引导教练、画像卡片需要它们。
// 主菜单在启动时一定会渲染（非 baseline），W4 的主菜单装饰器在那时记下这份引用，小部件之后只读使用。
// 正式方案应由 W1 把 ScreenAppApi 交给小部件（见 W4 报告的“注册机制缺口”）。
import type { ScreenAppApi } from '../ui/screens/registry';

let current: ScreenAppApi | null = null;

export function rememberApp(api: ScreenAppApi): void { current = api; }
export function appRef(): ScreenAppApi | null { return current; }

/** 读写本机存储；隐私模式等不可用时静默降级为本页内存。 */
const memory = new Map<string, string>();
export function readLocal(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { return memory.get(key) ?? null; }
}
export function writeLocal(key: string, value: string): void {
  memory.set(key, value);
  try { window.localStorage.setItem(key, value); } catch { /* 只在本页生效 */ }
}

/** 是否请求“减少动态效果”。 */
export function prefersReducedMotion(): boolean {
  try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
}

/** 让出主线程一次（不受页面时钟替身影响，用于分块重放）。 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
    channel.port2.postMessage(0);
  });
}
