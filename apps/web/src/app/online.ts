// 联网状态占位（W2 负责真正的服务器检测）。没有服务器时联网入口全部隐藏，不报错。
let online = false;
const listeners = new Set<(value: boolean) => void>();

/** 当前是否已连上游戏服务器。W1 阶段恒为 false。 */
export function isOnline(): boolean { return online; }

/** W2 在完成服务器检测后调用。 */
export function setOnline(value: boolean): void {
  if (online === value) return;
  online = value;
  for (const listener of listeners) listener(value);
}

export function onOnlineChange(listener: (value: boolean) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
