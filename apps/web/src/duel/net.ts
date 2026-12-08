// 联网对决的 WebSocket 客户端（契约 §7：WS /ws，JSON 消息，字段名 type）。
// 服务器地址与 W2 联网模块同一口径（net/config.ts）：页面由游戏服务器托管时同源；也可用 ?server=http(s)://… 指定。
// 离线单文件（file://）且没有 ?server= 时联网对决不可用，界面会说明原因。
// 已在“我的学籍”登记过的玩家，连接时带上令牌（?token=），服务器据此记录对决胜负；令牌失效时退回匿名连接。
import { resolveServerBase } from '../net/config';
import { loadIdentity } from '../net/identity';
import { parseServerMessage, type ClientMessage, type ServerMessage } from './rules';

export type DuelServer = { wsUrl: string; label: string; token: string | null; nickname: string | null };

/** 解析对决服务器的 WS 地址；不可用返回 null。 */
export function resolveDuelServer(location: Location = window.location): DuelServer | null {
  const base = resolveServerBase(location);
  if (!base) return null;
  let url: URL;
  try { url = new URL(`${base}/ws`); } catch { return null; }
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const identity = loadIdentity(base);
  return { wsUrl: url.href, label: url.host, token: identity?.token ?? null, nickname: identity?.nickname ?? null };
}

export function withToken(wsUrl: string, token: string | null): string {
  if (!token) return wsUrl;
  const url = new URL(wsUrl);
  url.searchParams.set('token', token);
  return url.href;
}

export type DuelSocketHandlers = {
  open(): void;
  message(message: ServerMessage): void;
  close(info: { code: number; reason: string; wasOpen: boolean }): void;
};

export class DuelSocket {
  private readonly ws: WebSocket;
  private opened = false;
  private closedByUs = false;
  readonly sentCounts: Record<string, number> = {};
  readonly receivedCounts: Record<string, number> = {};

  constructor(url: string, private readonly handlers: DuelSocketHandlers) {
    this.ws = new WebSocket(url);
    this.ws.addEventListener('open', () => { this.opened = true; this.handlers.open(); });
    this.ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      const message = parseServerMessage(event.data);
      if (!message) return;
      this.receivedCounts[message.type] = (this.receivedCounts[message.type] ?? 0) + 1;
      this.handlers.message(message);
    });
    this.ws.addEventListener('close', (event) => {
      if (this.closedByUs) return;
      this.handlers.close({ code: event.code, reason: event.reason, wasOpen: this.opened });
    });
  }

  get isOpen(): boolean { return this.ws.readyState === WebSocket.OPEN; }

  send(message: ClientMessage): boolean {
    if (this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(message));
    this.sentCounts[message.type] = (this.sentCounts[message.type] ?? 0) + 1;
    return true;
  }

  /** 主动关闭（不触发 close 回调）。 */
  close(): void {
    this.closedByUs = true;
    try { this.ws.close(1000, 'bye'); } catch { /* 已关闭 */ }
  }
}
