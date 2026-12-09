// 内卷对决控制器（契约 §6 duel、§7 WS 协议、§3.5 增援）：人机对决与联网对决共用的状态机。
// 只观察玩家对局的公开快照，并经会话把对手清波带来的增援作为输入（reinforce_add）注入核心、录入回放；
// 增援何时何地出生、击倒与胜负以外的一切规则都在 C 核心里。
import type { Phase, Snapshot } from '../types';
import type { WidgetFrame } from '../ui/screens/registry';
import type { GameSession } from '../app/session';
import { randomSeed } from '../app/modes';
import { resolveTier } from '../app/tiers';
import { getPatch } from '../content';
import { FLAG_STUDENT_NN } from '../../../../packages/shared/modes.mjs';
import { AiOpponent } from './aiOpponent';
import * as bridge from './bridge';
import { DuelSocket, resolveDuelServer, withToken } from './net';
import { DUEL_CAP_TICKS, decideDuel, type ClientMessage, type DuelReason, type DuelResult, type ServerMessage } from './rules';

export type DuelKind = 'ai' | 'online';
export type DuelStage = 'idle' | 'preparing' | 'connecting' | 'lobby' | 'countdown' | 'playing' | 'waiting' | 'finished';
export type SideView = { known: boolean; tick: number; hp: number; hpMax: number; kills: number; wave: number; wavesCleared: number; energy: number; dead: boolean };
export type RoomView = { code: string; you: number; players: number; youReady: boolean; peerReady: boolean; youRematch: boolean; peerRematch: boolean };

const PROGRESS_GAP_MS = 220;   // ≤5 Hz（服务器丢弃间隔 < 180 ms 的进度）
const PANEL_GAP_MS = 200;      // 面板刷新 ≤5 Hz
const SPECTATE_TICKS_PER_FRAME = 8;   // 玩家倒下后观战 AI：8 倍速
const SKIP_TICKS_PER_FRAME = 900;     // “直接看结果”
const NICK_KEY = 'ustc-danmaku.duelNickname';

const emptySide = (): SideView => ({ known: false, tick: 0, hp: 0, hpMax: 0, kills: 0, wave: 0, wavesCleared: 0, energy: 0, dead: false });
const now = () => performance.now();

function readNick(): string {
  try { return window.localStorage.getItem(NICK_KEY) ?? ''; } catch { return ''; }
}
function writeNick(value: string): void {
  try { window.localStorage.setItem(NICK_KEY, value); } catch { /* 隐私模式：只本次有效 */ }
}

export class DuelController {
  kind: DuelKind | null = null;
  stage: DuelStage = 'idle';
  notice = '';
  noticeWarn = false;
  seed: { lo: number; hi: number } | null = null;
  flags = 0;
  serverFlags: number | null = null;
  tierLabel = '';
  you: SideView = emptySide();
  peer: SideView = emptySide();
  peerName = '';
  room: RoomView | null = null;
  result: DuelResult | null = null;
  connectionLost = false;
  peerLeft = false;
  reinforce = { sent: 0, received: 0 };
  round = 0;
  countdownEndsAt = 0;
  skipToResult = false;
  toast: { text: string; until: number } | null = null;
  lastReinforceAt = -Infinity;

  private socket: DuelSocket | null = null;
  private ai: AiOpponent | null = null;
  private sessionRef: GameSession | null = null;
  private pendingStart: { seed: { lo: number; hi: number }; tierId: string; mixPermille?: number } | null = null;
  private countdownTimer = 0;
  private sentClears = 0;
  private aiClears = 0;
  private deadSent = false;
  private resultShownRound = -1;
  private lastProgressAt = -Infinity;
  private lastEmitAt = -Infinity;
  private aiSnapshotAt = -Infinity;
  private aiSnapshotValue: Snapshot | null = null;
  private phase: Phase = 'menu';
  private readonly listeners = new Set<() => void>();
  private readonly log: string[] = [];

  get session(): GameSession | null { return this.sessionRef; }
  get aiOpponent(): AiOpponent | null { return this.ai; }
  get aiSnapshot(): Snapshot | null { return this.aiSnapshotValue; }
  get currentPhase(): Phase { return this.phase; }
  get server(): { wsUrl: string; label: string; nickname: string | null } | null { return resolveDuelServer(); }
  get nickname(): string { return readNick(); }
  get active(): boolean { return this.kind !== null; }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(force = true): void {
    const t = now();
    if (!force && t - this.lastEmitAt < PANEL_GAP_MS) return;
    this.lastEmitAt = t;
    for (const listener of [...this.listeners]) {
      try { listener(); } catch (error) { console.error('对决界面刷新出错', error); }
    }
  }

  private note(text: string, warn = false): void {
    this.notice = text;
    this.noticeWarn = warn;
    this.log.push(text);
    if (this.log.length > 40) this.log.shift();
  }

  private showToast(text: string, ms = 2600): void { this.toast = { text, until: now() + ms }; }

  // ------------------------------------------------------------ 人机对决
  async startAi(): Promise<void> {
    if (this.stage !== 'idle' && this.stage !== 'finished') return;
    this.closeQuietly();
    const api = bridge.getScreenApi();
    if (!api) return;
    this.kind = 'ai';
    this.stage = 'preparing';
    this.note('');
    this.emit();
    // 双方同档位：沿用标准模式的学生档位设置（系统推荐或手动选择）。
    const tier = api.resolvedTier('standard');
    const seed = randomSeed();
    const setup = { seed, tierId: tier.tier.id, ...(tier.nn ? { mixPermille: tier.mixPermille } : {}) };
    try {
      this.ai?.dispose();
      this.ai = await AiOpponent.create(seed, setup);
    } catch (error) {
      this.fail(`无法创建 AI 对手：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (this.kind !== 'ai' || this.stage !== 'preparing') { this.ai?.dispose(); this.ai = null; return; }
    this.peerName = `AI Boss · ${this.ai.kind === 1 ? 'NN 模型' : '脚本'}`;
    this.beginRound(setup);
  }

  // ------------------------------------------------------------ 联网对决
  connectOnline(action: { create: true } | { join: string }, nickname: string): void {
    if (this.stage !== 'idle' && this.stage !== 'finished') return;
    const server = resolveDuelServer();
    if (!server) { this.note('联网对决需要从游戏服务器打开网页（或在地址后加 ?server=服务器地址）。', true); this.emit(); return; }
    this.closeQuietly();
    const nick = nickname.trim().slice(0, 16);
    if (nick) writeNick(nick);
    this.kind = 'online';
    this.stage = 'connecting';
    this.note(`正在连接对决服务器 ${server.label}…`);
    this.emit();
    const first = 'create' in action ? { type: 'create' as const, ...(nick ? { nickname: nick } : {}) }
      : { type: 'join' as const, code: action.join, ...(nick ? { nickname: nick } : {}) };
    this.openSocket(server.wsUrl, server.token, first);
  }

  /** 建立连接；带令牌的连接在握手前被拒（令牌失效等）时退回匿名连接重试一次。 */
  private openSocket(wsUrl: string, token: string | null, first: ClientMessage): void {
    let socket: DuelSocket;
    try {
      socket = new DuelSocket(withToken(wsUrl, token), {
        open: () => { if (this.socket === socket) socket.send(first); },
        message: (message) => { if (this.socket === socket) this.onServer(message); },
        close: (info) => {
          if (this.socket !== socket) return;
          if (token && !info.wasOpen && this.stage === 'connecting') { this.socket = null; this.openSocket(wsUrl, null, first); return; }
          this.onSocketClosed(info.wasOpen);
        },
      });
    } catch (error) {
      this.fail(`无法连接对决服务器：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    this.socket = socket;
  }

  ready(): void {
    if (this.kind !== 'online' || this.stage !== 'lobby' || !this.room || this.room.players < 2) return;
    if (this.socket?.send({ type: 'ready' })) { this.room.youReady = true; this.emit(); }
  }

  private onServer(message: ServerMessage): void {
    switch (message.type) {
      case 'room': {
        const previous = this.room;
        this.room = { code: message.code, you: message.you, players: message.players, youReady: false, peerReady: false,
          youRematch: previous?.youRematch ?? false, peerRematch: previous?.peerRematch ?? false };
        this.peerName = message.peer?.nickname ?? '';
        if (this.stage === 'connecting' || this.stage === 'lobby') {
          this.stage = 'lobby';
          this.note(message.players < 2 ? `房间 ${message.code} 已创建，把房间码告诉对手。` : `对手「${this.peerName || '同学'}」已加入，双方准备后开始。`);
        }
        break;
      }
      case 'peerReady':
        if (this.room) this.room.peerReady = message.ready;
        break;
      case 'start': this.onStart(message); break;
      case 'peer':
        this.peer = { known: true, tick: message.tick, hp: message.hp, hpMax: Math.max(this.peer.hpMax, message.hp), kills: message.kills,
          wave: message.wave, wavesCleared: this.peer.wavesCleared, energy: message.energy, dead: this.peer.dead };
        this.emit(false);
        return;
      case 'reinforce': this.receiveReinforce(message.count); break;
      case 'result': {
        const reason: DuelReason = message.reason === 'bothDead' || message.reason === 'overtaken' || message.reason === 'timeCap' || message.reason === 'peerLeft'
          ? message.reason : 'bothDead';
        this.peer = { ...this.peer, known: true, kills: message.peer.kills, tick: message.peer.ticks, dead: message.peer.dead };
        this.finish({ winner: message.winner, reason, you: message.you, peer: message.peer });
        return;
      }
      case 'peerRematch':
        if (this.room) this.room.peerRematch = true;
        this.note('对手想再来一局。');
        break;
      case 'peerLeft':
        this.peerLeft = true;
        if (this.room) { this.room.players = 1; this.room.peerReady = false; this.room.peerRematch = false; }
        if (this.stage === 'playing' || this.stage === 'waiting') this.note('对手已掉线或离开，服务器判你获胜。', true);
        else if (this.stage === 'countdown') { this.cancelCountdown(); this.stage = 'lobby'; this.note('对手在开局前离开了房间。', true); }
        else this.note('对手已离开房间。', true);
        break;
      case 'error': {
        const text = message.message ?? message.code ?? '服务器拒绝了请求';
        if (this.stage === 'connecting') { this.fail(`无法进入房间：${text}`); return; }
        this.note(`服务器提示：${text}`, true);
        break;
      }
    }
    this.emit();
  }

  private onStart(message: Extract<ServerMessage, { type: 'start' }>): void {
    const patch = getPatch();
    if (message.patchVersion !== patch.version) {
      this.leaveRoom();
      this.fail(`服务器的规则补丁 v${message.patchVersion} 与本机 v${patch.version} 不一致，无法公平对决。请刷新页面后重试。`);
      return;
    }
    const wantNN = (message.flags & FLAG_STUDENT_NN) !== 0;
    let tierId = message.tier.id;
    const local = resolveTier(tierId, message.tier.mixPermille);
    if (wantNN && (!local.nn || local.modelHash !== message.tier.studentModelHash)) {
      this.leaveRoom();
      this.fail(`服务器指定的学生档位「${message.tier.name}」需要的 NN 模型本机没有，无法开始。请刷新页面后重试。`);
      return;
    }
    // 服务器认为该档位尚未训练（脚本学生）而本机有模型时，按服务器口径用脚本学生。
    if (!wantNN && local.nn) tierId = 't0';
    this.serverFlags = message.flags;
    this.peerLeft = false;
    if (this.room) { this.room.youReady = false; this.room.peerReady = false; this.room.youRematch = false; this.room.peerRematch = false; }
    const delay = Math.max(0, Math.min(5000, message.startAt - Date.now()));
    this.pendingStart = { seed: { lo: message.seedLo, hi: message.seedHi }, tierId, ...(wantNN ? { mixPermille: message.tier.mixPermille } : {}) };
    this.stage = 'countdown';
    this.countdownEndsAt = now() + delay;
    this.note(`双方已准备：同种子对决 ${Math.ceil(delay / 1000)} 秒后开始。`);
    this.cancelCountdown();
    this.countdownTimer = window.setTimeout(() => {
      this.countdownTimer = 0;
      const pending = this.pendingStart;
      this.pendingStart = null;
      if (pending && this.stage === 'countdown') this.beginRound(pending);
    }, delay);
  }

  private cancelCountdown(): void {
    if (this.countdownTimer) window.clearTimeout(this.countdownTimer);
    this.countdownTimer = 0;
  }

  private onSocketClosed(wasOpen: boolean): void {
    this.socket = null;
    this.cancelCountdown();
    if (this.stage === 'playing' || this.stage === 'waiting') {
      this.connectionLost = true;
      this.stage = 'finished';
      this.note('与对决服务器的连接已断开，本局无法判定胜负；你可以继续练习或返回。', true);
      if (this.you.dead) this.openResult();
    } else if (this.stage === 'finished') {
      this.connectionLost = true;
      this.note('与对决服务器的连接已断开。', true);
    } else {
      const text = wasOpen ? '与对决服务器的连接已断开。' : '无法连接对决服务器，请确认服务器在运行。';
      this.resetToIdle();
      this.note(text, true);
    }
    this.emit();
  }

  // ------------------------------------------------------------ 开局、再来一局、离开
  private beginRound(setup: { seed: { lo: number; hi: number }; tierId: string; mixPermille?: number }): void {
    this.seed = { ...setup.seed };
    this.resetRoundState();
    let session: GameSession | null = null;
    try {
      session = bridge.startDuelRound(setup);
    } catch (error) {
      console.error(error);
    }
    if (!session?.config) {
      if (this.kind === 'online') this.leaveRoom();
      this.fail('对决开局失败（核心拒绝了配置），请返回后重试。');
      return;
    }
    this.sessionRef = session;
    this.flags = session.config.flags;
    this.tierLabel = session.config.tier?.label ?? '';
    this.stage = 'playing';
    if (this.kind === 'online' && this.serverFlags !== null && this.serverFlags !== this.flags)
      this.note(`注意：本机规则位 ${this.flags} 与服务器 ${this.serverFlags} 不一致。`, true);
    else this.note(this.kind === 'ai' ? '人机对决开始：同种子、同规则，清一波就给 AI 派一名增援。' : '联网对决开始！暂停不会让对手暂停。');
    this.showToast(this.kind === 'ai' ? '对决开始！清一波 = 给 AI 派 1 名增援' : '对决开始！清一波 = 给对手派 1 名增援', 2400);
    this.emit();
  }

  private resetRoundState(): void {
    this.you = emptySide();
    this.peer = { ...emptySide(), known: this.kind === 'ai' };
    this.result = null;
    this.connectionLost = false;
    this.reinforce = { sent: 0, received: 0 };
    this.sentClears = 0;
    this.aiClears = 0;
    this.deadSent = false;
    this.skipToResult = false;
    this.lastProgressAt = -Infinity;
    this.aiSnapshotAt = -Infinity;
    this.aiSnapshotValue = null;
    this.toast = null;
    this.lastReinforceAt = -Infinity;
    this.round += 1;
  }

  /** 再来一局：人机对决换新种子立即开始；联网对决向服务器请求（双方都同意后由服务器下发新种子）。 */
  rematch(): void {
    if (this.kind === 'ai') {
      this.stage = 'idle';
      void this.startAi();
      return;
    }
    if (this.kind === 'online' && this.stage === 'finished' && this.room && this.socket?.isOpen && !this.peerLeft) {
      if (this.socket.send({ type: 'rematch' })) { this.room.youRematch = true; this.note('已请求再来一局，等待对手同意…'); this.emit(); }
    }
  }

  canRematch(): boolean {
    if (this.kind === 'ai') return this.stage === 'finished' || this.stage === 'waiting';
    return this.kind === 'online' && this.stage === 'finished' && !!this.socket?.isOpen && !this.peerLeft && !this.room?.youRematch;
  }

  /** 玩家倒下后观战 AI 时直接快进到结果。 */
  skip(): void { this.skipToResult = true; this.emit(); }

  /** 主动离开对决（回大厅/主菜单）：联网时通知服务器（进行中离开按认负处理）。 */
  leave(message = ''): void {
    this.closeQuietly();
    this.resetToIdle();
    if (message) this.note(message);
    this.emit();
  }

  private leaveRoom(): void {
    if (this.socket) { this.socket.send({ type: 'leave' }); this.socket.close(); this.socket = null; }
  }

  private closeQuietly(): void {
    this.cancelCountdown();
    this.leaveRoom();
    this.ai?.dispose();
    this.ai = null;
  }

  private resetToIdle(): void {
    this.kind = null;
    this.stage = 'idle';
    this.sessionRef = null;
    this.room = null;
    this.pendingStart = null;
    this.serverFlags = null;
    this.peerLeft = false;
    this.skipToResult = false;
  }

  private fail(message: string): void {
    this.closeQuietly();
    this.resetToIdle();
    this.note(message, true);
    this.emit();
  }

  private finish(result: DuelResult): void {
    if (this.result) return;
    this.result = result;
    this.stage = 'finished';
    this.note('');
    if (this.phase === 'playing') bridge.pauseGame();
    this.openResult();
    this.emit();
  }

  private openResult(): void {
    if (this.resultShownRound === this.round) return;
    this.resultShownRound = this.round;
    bridge.getScreenApi()?.openScreen('duel-result');
  }

  private receiveReinforce(count: number): void {
    const session = this.sessionRef;
    if (!session || count <= 0 || this.stage !== 'playing' || this.you.dead) return;
    if (!bridge.addReinforce(session, count)) return;
    this.reinforce.received += count;
    this.lastReinforceAt = now();
    this.showToast(`对手清空了一波：你这边将增援 ${count} 名学生！`);
  }

  // ------------------------------------------------------------ 每帧（由对局小部件调用）
  onFrame(frame: WidgetFrame): void {
    this.phase = frame.phase;
    if (!this.kind) return;
    if (this.stage === 'countdown') { this.emit(false); return; }
    const session = this.sessionRef;
    if (!session || (this.stage !== 'playing' && this.stage !== 'waiting' && this.stage !== 'finished')) return;
    if (bridge.currentSession() !== session || frame.phase === 'menu') {
      // 玩家经暂停卡回到主菜单，或已开了别的模式：进行中的对决按离开处理。
      if (this.stage === 'finished') this.leave();
      else this.leave(this.kind === 'online' ? '你离开了联网对决（进行中离开按认负处理）。' : '你离开了人机对决。');
      return;
    }
    const snapshot = frame.snapshot;
    if (!snapshot || frame.mode !== 'duel') return;
    if (snapshot.tick < this.you.tick) { this.onLocalRestart(); return; }
    const boss = snapshot.actors[0];
    this.you = { known: true, tick: snapshot.tick, hp: boss?.hp ?? 0, hpMax: boss?.hpMax ?? 0, kills: snapshot.kills, wave: snapshot.wave,
      wavesCleared: snapshot.wavesCleared, energy: snapshot.energy, dead: snapshot.status !== 0 };

    // 清波 → 给对手派增援（每清一波一次）。
    while (this.sentClears < snapshot.wavesCleared) {
      this.sentClears += 1;
      if (this.stage !== 'playing') continue;
      if (this.kind === 'online') this.socket?.send({ type: 'waveClear', wave: this.sentClears });
      else this.ai?.addReinforce(1);
      this.reinforce.sent += 1;
      this.showToast('你清空了一波：已给对手派出 1 名增援学生！');
    }

    if (this.kind === 'online' && this.stage === 'playing' && !this.you.dead && now() - this.lastProgressAt >= PROGRESS_GAP_MS) {
      if (this.socket?.send({ type: 'progress', tick: snapshot.tick, hp: this.you.hp, kills: snapshot.kills, wave: snapshot.wave, energy: snapshot.energy }))
        this.lastProgressAt = now();
    }

    if (this.you.dead && !this.deadSent) {
      this.deadSent = true;
      if (this.kind === 'online') this.socket?.send({ type: 'dead', kills: snapshot.kills, ticks: snapshot.tick });
      if (this.stage === 'playing') this.stage = 'waiting';
      this.openResult();
      this.emit();
    }

    if (this.kind === 'ai' && this.ai && !this.result) this.stepAi(snapshot);
    this.emit(false);
  }

  private stepAi(snapshot: Snapshot): void {
    const ai = this.ai!;
    if (this.you.dead) {
      const speed = this.skipToResult ? SKIP_TICKS_PER_FRAME : SPECTATE_TICKS_PER_FRAME;
      ai.advanceTo(Math.min(DUEL_CAP_TICKS, ai.progress.tick + speed), speed);
    } else {
      // 同步推进：AI 与玩家保持同一 tick（玩家暂停时 AI 也停）。
      ai.advanceTo(Math.min(DUEL_CAP_TICKS, snapshot.tick), 64);
    }
    const progress = ai.progress;
    while (this.aiClears < progress.wavesCleared) {
      this.aiClears += 1;
      this.receiveReinforce(1);
    }
    if (now() - this.aiSnapshotAt >= PANEL_GAP_MS || progress.dead) {
      this.aiSnapshotAt = now();
      this.aiSnapshotValue = ai.snapshot();
    }
    const aiBoss = this.aiSnapshotValue?.actors[0];
    this.peer = { known: true, tick: progress.tick, hp: progress.dead ? 0 : aiBoss?.hp ?? 0, hpMax: aiBoss?.hpMax ?? 0, kills: progress.kills,
      wave: this.aiSnapshotValue?.wave ?? 0, wavesCleared: progress.wavesCleared, energy: this.aiSnapshotValue?.energy ?? 0, dead: progress.dead };
    const result = decideDuel({ kills: this.you.kills, ticks: Math.min(this.you.tick, DUEL_CAP_TICKS), dead: this.you.dead },
      { kills: progress.kills, ticks: progress.tick, dead: progress.dead });
    if (result) this.finish(result);
  }

  /** 玩家在对局中按 R 重开（同一会话、同一种子）。 */
  private onLocalRestart(): void {
    if (this.kind === 'ai' && this.ai && this.seed) {
      this.ai.reset();
      this.resetRoundState();
      this.stage = 'playing';
      this.note('已重开：AI 对手也从同一种子重新开始。');
      this.emit();
      return;
    }
    this.leave('联网对决中重开视为离开房间（按认负处理）；本局继续作为单人练习。');
  }

  // ------------------------------------------------------------ QA（?qa=1 只读）
  inspect(): Record<string, unknown> {
    const ai = this.ai;
    return {
      kind: this.kind, stage: this.stage, round: this.round, notice: this.notice, seed: this.seed, flags: this.flags,
      serverFlags: this.serverFlags, tierLabel: this.tierLabel, you: this.you, peer: this.peer, peerName: this.peerName,
      room: this.room, result: this.result, connectionLost: this.connectionLost, peerLeft: this.peerLeft,
      reinforce: { ...this.reinforce }, phase: this.phase, server: resolveDuelServer()?.wsUrl ?? null,
      socket: this.socket ? { open: this.socket.isOpen, sent: { ...this.socket.sentCounts }, received: { ...this.socket.receivedCounts } } : null,
      ai: ai ? { kind: ai.kind, label: ai.label, bossModelHash: ai.bossModelHash, liveBossModelHash: ai.liveBossModelHash(), seed: ai.seed, progress: { ...ai.progress },
        config: ai.config ? { seedLo: ai.config.seed.lo, seedHi: ai.config.seed.hi, flags: ai.config.flags, fieldW: ai.config.field.width,
          fieldH: ai.config.field.height, configHash: ai.config.configHash, tier: ai.config.tier?.tier.id ?? null } : null,
        reinforceState: ai.reinforceState() } : null,
      log: [...this.log],
    };
  }
}

export const duel = new DuelController();

if (new URLSearchParams(window.location.search).has('qa')) {
  Object.assign(window, { __duel: { inspect: () => JSON.parse(JSON.stringify(duel.inspect())) as unknown,
    aiReplayBase64: () => duel.aiOpponent?.qaReplayBase64() ?? null } });
}
