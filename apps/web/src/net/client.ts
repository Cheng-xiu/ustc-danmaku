// 极简 HTTP 客户端：JSON 请求、超时、统一错误（服务器错误格式 { error: { code, message } }）。
import type {
  DuelBoard, Leaderboard, Meta, PatchEntry, Player, RecommendResponse, RunResponse,
} from './types';
import type { ReplayHeader } from '../../../../packages/shared/replay.mjs';

export class NetError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'NetError';
  }
  /** 网络层失败（连不上、超时、跨域被拦），不是服务器给出的错误。 */
  get offline(): boolean { return this.status === 0; }
}

type RequestOptions = { method?: 'GET' | 'POST'; body?: unknown; token?: string | null; timeoutMs?: number; signal?: AbortSignal };

const DEFAULT_TIMEOUT_MS = 8000;
/** keepalive 请求体上限（浏览器约 64 KiB，按 UTF-16 码元保守估计；请求体是 ASCII 的 JSON + base64）。 */
const KEEPALIVE_BODY_LIMIT = 60 * 1024;

export class NetClient {
  constructor(readonly base: string) {}

  url(path: string): string { return `${this.base}${path}`; }

  private async send(path: string, options: RequestOptions): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const forward = () => controller.abort();
    options.signal?.addEventListener('abort', forward, { once: true });
    const headers: Record<string, string> = {};
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    let body: string | undefined;
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    try {
      return await fetch(this.url(path), { method: options.method ?? 'GET', headers, body, signal: controller.signal, cache: 'no-store' });
    } catch {
      throw new NetError(0, options.signal?.aborted ? 'aborted' : 'network', '连不上服务器');
    } finally {
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', forward);
    }
  }

  async json<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.send(path, options);
    let parsed: unknown = null;
    const type = response.headers.get('content-type') ?? '';
    if (type.includes('application/json')) {
      try { parsed = await response.json(); } catch { parsed = null; }
    }
    if (!response.ok) {
      const error = (parsed as { error?: { code?: unknown; message?: unknown } } | null)?.error;
      const code = typeof error?.code === 'string' ? error.code : `http_${response.status}`;
      const message = typeof error?.message === 'string' ? error.message : `服务器返回 ${response.status}`;
      throw new NetError(response.status, code, message, (error ?? {}) as Record<string, unknown>);
    }
    if (parsed === null) throw new NetError(response.status, 'bad_response', '服务器响应不是 JSON');
    return parsed as T;
  }

  async bytes(path: string, options: RequestOptions = {}): Promise<Uint8Array> {
    const response = await this.send(path, options);
    if (!response.ok) throw new NetError(response.status, `http_${response.status}`, `服务器返回 ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  }

  // ---- 接口 ----
  health(timeoutMs = 4000) { return this.json<{ ok: boolean }>('/api/health', { timeoutMs }); }
  meta() { return this.json<Meta>('/api/meta'); }
  patches() { return this.json<PatchEntry[]>('/api/patches'); }
  model(id: number) { return this.bytes(`/api/models/${encodeURIComponent(String(id))}`, { timeoutMs: 20000 }); }
  register(nickname: string) { return this.json<Player>('/api/players', { method: 'POST', body: { nickname } }); }
  recommend(token: string) { return this.json<RecommendResponse>('/api/recommend', { token }); }
  uploadRun(token: string, header: ReplayHeader, replayBase64: string) {
    // 复算长局最多数百毫秒，排队时更久：给足时间。
    return this.json<RunResponse>('/api/runs', { method: 'POST', token, body: { header, replay: replayBase64 }, timeoutMs: 45000 });
  }
  /**
   * 关页时的尽力上传：keepalive 请求在页面卸载后仍会发出，不等待、不读结果。
   * 请求体超过浏览器 keepalive 上限（约 64 KiB）时不发；返回是否已交给浏览器。
   */
  uploadRunKeepalive(token: string, header: ReplayHeader, replayBase64: string): boolean {
    const body = JSON.stringify({ header, replay: replayBase64 });
    if (body.length > KEEPALIVE_BODY_LIMIT) return false;
    try {
      void fetch(this.url('/api/runs'), {
        method: 'POST', keepalive: true, cache: 'no-store', body,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      }).catch(() => undefined);
      return true;
    } catch {
      return false;
    }
  }
  leaderboard(query: { scope: 'all' | 'daily'; date?: string; isBot?: boolean; limit?: number }, token?: string | null, signal?: AbortSignal) {
    const params = new URLSearchParams({ mode: 'daily', scope: query.scope, limit: String(query.limit ?? 50) });
    if (query.date) params.set('date', query.date);
    if (query.isBot) params.set('isBot', '1');
    return this.json<Leaderboard>(`/api/leaderboard?${params}`, { token, signal });
  }
  duelBoard(isBot: boolean, signal?: AbortSignal) {
    const params = new URLSearchParams({ mode: 'duel', limit: '50' });
    if (isBot) params.set('isBot', '1');
    return this.json<DuelBoard>(`/api/leaderboard?${params}`, { signal });
  }
}
