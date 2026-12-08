// 内卷对决的胜负口径（契约 §7）。联网对决以服务器 result 为准；人机对决在本机按同一口径判定。
// 这里只比较双方的击倒数与存活状态，不实现任何游戏规则（击倒、增援出生等全部在 C 核心里）。

/** 对决封顶：5 分钟（人机对决按游戏时间 tick 计；联网对决由服务器按墙钟计）。 */
export const DUEL_CAP_TICKS = 5 * 60 * 60;

export type DuelWinner = 'you' | 'peer' | 'draw';
export type DuelReason = 'bothDead' | 'overtaken' | 'timeCap' | 'peerLeft';
export type DuelSide = { kills: number; ticks: number; dead: boolean };
export type DuelResult = { winner: DuelWinner; reason: DuelReason; you: DuelSide; peer: DuelSide };

const compare = (you: DuelSide, peer: DuelSide): DuelWinner =>
  you.kills > peer.kills ? 'you' : peer.kills > you.kills ? 'peer' : 'draw';

/**
 * 与服务器 DuelHub._evaluate 相同的口径：双方都倒下后击倒数多者胜、相同判平；
 * 一方倒下且另一方击倒数已超过时立即结束；双方都到封顶（或已倒下）时按击倒数判。未分胜负返回 null。
 */
export function decideDuel(you: DuelSide, peer: DuelSide): DuelResult | null {
  const done = (winner: DuelWinner, reason: DuelReason): DuelResult => ({ winner, reason, you: { ...you }, peer: { ...peer } });
  if (you.dead && peer.dead) return done(compare(you, peer), 'bothDead');
  if (you.dead && peer.kills > you.kills) return done('peer', 'overtaken');
  if (peer.dead && you.kills > peer.kills) return done('you', 'overtaken');
  const capped = (side: DuelSide) => side.dead || side.ticks >= DUEL_CAP_TICKS;
  if (capped(you) && capped(peer)) return done(compare(you, peer), 'timeCap');
  return null;
}

export const REASON_TEXT: Readonly<Record<DuelReason, string>> = {
  bothDead: '双方都已倒下，按累计击倒数比较',
  overtaken: '一方倒下时，另一方的击倒数已经超过',
  timeCap: '到达 5 分钟封顶，按累计击倒数比较',
  peerLeft: '对手中途离开，按规则判你获胜',
};

export const WINNER_TEXT: Readonly<Record<DuelWinner, string>> = { you: '你赢了！', peer: '你输了', draw: '平局' };

/** tick → mm:ss。 */
export function formatTicks(ticks: number): string {
  const seconds = Math.max(0, Math.floor(ticks / 60));
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

// ---- 联网消息（契约 §7；字段名 type）----
export type ServerTier = { id: string; name: string; studentModelHash: number | null; mixPermille: number };
export type ServerMessage =
  | { type: 'room'; code: string; you: number; players: number; peer: { nickname: string } | null }
  | { type: 'peerReady'; ready: boolean }
  | { type: 'start'; code?: string; you?: number; seedLo: number; seedHi: number; startAt: number; patchVersion: number; flags: number; tier: ServerTier }
  | { type: 'peer'; tick: number; hp: number; kills: number; wave: number; energy: number }
  | { type: 'reinforce'; count: number }
  | { type: 'result'; winner: DuelWinner; reason?: string; you: DuelSide; peer: DuelSide }
  | { type: 'peerRematch' }
  | { type: 'peerLeft' }
  | { type: 'error'; code?: string; message?: string };

export type ClientMessage =
  | { type: 'create'; nickname?: string }
  | { type: 'join'; code: string; nickname?: string }
  | { type: 'ready' }
  | { type: 'progress'; tick: number; hp: number; kills: number; wave: number; energy: number }
  | { type: 'waveClear'; wave: number }
  | { type: 'dead'; kills: number; ticks: number }
  | { type: 'rematch' }
  | { type: 'leave' };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** 宽松解析服务器消息：类型未知或字段缺失时返回 null（不抛错）。 */
export function parseServerMessage(text: string): ServerMessage | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!isObject(value) || typeof value.type !== 'string') return null;
  const m = value;
  switch (m.type) {
    case 'room':
      return typeof m.code === 'string' && isFiniteNumber(m.you) && isFiniteNumber(m.players)
        ? { type: 'room', code: m.code, you: m.you, players: m.players,
          peer: isObject(m.peer) && typeof m.peer.nickname === 'string' ? { nickname: m.peer.nickname } : null } : null;
    case 'peerReady': return { type: 'peerReady', ready: m.ready !== false };
    case 'start': {
      const t = m.tier;
      if (![m.seedLo, m.seedHi, m.startAt, m.patchVersion, m.flags].every(isFiniteNumber) || !isObject(t) || typeof t.id !== 'string') return null;
      return { type: 'start', seedLo: (m.seedLo as number) >>> 0, seedHi: (m.seedHi as number) >>> 0, startAt: m.startAt as number,
        patchVersion: m.patchVersion as number, flags: m.flags as number,
        tier: { id: t.id, name: typeof t.name === 'string' ? t.name : t.id,
          studentModelHash: isFiniteNumber(t.studentModelHash) ? t.studentModelHash >>> 0 : null,
          mixPermille: isFiniteNumber(t.mixPermille) ? t.mixPermille : 0 } };
    }
    case 'peer':
      return [m.tick, m.hp, m.kills, m.wave, m.energy].every(isFiniteNumber)
        ? { type: 'peer', tick: m.tick as number, hp: m.hp as number, kills: m.kills as number, wave: m.wave as number, energy: m.energy as number } : null;
    case 'reinforce': return { type: 'reinforce', count: isFiniteNumber(m.count) ? Math.max(0, Math.min(8, Math.floor(m.count))) : 1 };
    case 'result': {
      const side = (v: unknown): DuelSide => isObject(v)
        ? { kills: isFiniteNumber(v.kills) ? v.kills : 0, ticks: isFiniteNumber(v.ticks) ? v.ticks : 0, dead: v.dead === true }
        : { kills: 0, ticks: 0, dead: false };
      const winner = m.winner === 'you' || m.winner === 'peer' || m.winner === 'draw' ? m.winner : null;
      return winner ? { type: 'result', winner, reason: typeof m.reason === 'string' ? m.reason : undefined, you: side(m.you), peer: side(m.peer) } : null;
    }
    case 'peerRematch': return { type: 'peerRematch' };
    case 'peerLeft': return { type: 'peerLeft' };
    case 'error': return { type: 'error', code: typeof m.code === 'string' ? m.code : undefined, message: typeof m.message === 'string' ? m.message : undefined };
    default: return null;
  }
}
