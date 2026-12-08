// 玩家身份（昵称 + 令牌）存 localStorage，按服务器地址分开保存；隐私模式等不可写时只在本次会话内有效。
import type { Player } from './types';

const PREFIX = 'ustc-danmaku.net.player:';

function storage(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

export function loadIdentity(base: string): Player | null {
  try {
    const raw = storage()?.getItem(PREFIX + base);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<Player>;
    if (typeof value.token !== 'string' || typeof value.playerId !== 'string' || typeof value.nickname !== 'string') return null;
    return { token: value.token, playerId: value.playerId, nickname: value.nickname };
  } catch {
    return null;
  }
}

export function saveIdentity(base: string, player: Player | null): void {
  try {
    if (player) storage()?.setItem(PREFIX + base, JSON.stringify(player));
    else storage()?.removeItem(PREFIX + base);
  } catch { /* 不可写：只在内存里保留 */ }
}

/** 与服务器 validateNickname 同口径的本地预检（服务器仍是最终判定）。返回错误文案或 null。 */
export function nicknameProblem(raw: string): string | null {
  const nick = raw.normalize('NFKC').trim();
  const length = [...nick].length;
  if (length < 1) return '请输入昵称';
  if (length > 16) return '昵称最多 16 个字符';
  return null;
}
