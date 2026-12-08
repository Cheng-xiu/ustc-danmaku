// W4 共用的浏览器小工具：本机存储、减少动态效果、让出主线程。
// （文件名沿用历史：早先这里还偷存过一份 ScreenAppApi 引用；现在小部件经 WidgetActions.app、屏幕经 ScreenContext.app
//  取得应用接口，那份引用已删除。）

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
