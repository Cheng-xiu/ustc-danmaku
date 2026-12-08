// 内卷对决房间（WS /ws）。纯服务器端状态机，不信任客户端的规则细节，只做转发与胜负判定。
//
// 消息均为 JSON，类型字段为 `type`（入站同时容忍 `t`）。
// 客户端 → 服务器：create | join{code} | ready | progress{tick,hp,kills,wave,energy} | waveClear{wave}
//                  | dead{kills,ticks} | rematch | leave
// 服务器 → 客户端：room{code,you,players,peer} | peerReady{ready} | start{seedLo,seedHi,startAt,patchVersion,flags,tier,code,you}
//                  （tier 为契约 §6.1 的档位对象 {id,name,studentModelHash,mixPermille}；flags = 强化|增援|档位有模型时的学生 NN 位）
//                  | peer{tick,hp,kills,wave,energy} | reinforce{count} | result{winner:'you'|'peer'|'draw',reason,you,peer}
//                  | peerRematch | peerLeft | error{code,message}
import { randomBytes, randomInt } from 'node:crypto';
import { DEFAULT_TIERS, tierNnFlag } from './tiers.mjs';

const DUEL_BASE_FLAGS = 3; // FLAG_PERKS | FLAG_REINFORCE

const CODE_RE = /^\d{4}$/;
const MIN_PROGRESS_GAP_MS = 180; // ≤5 Hz，留一点抖动余量
const IDLE_ROOM_MS = 15 * 60000;

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const isNum = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;

/** 判定胜者：击倒数多者胜；相同为平局（契约未规定平局决胜，保守判平）。返回 0 | 1 | -1(平局)。 */
export function decideWinner(killsA, killsB) {
  if (killsA > killsB) return 0;
  if (killsB > killsA) return 1;
  return -1;
}

export class DuelHub {
  /**
   * @param {{config:any, store:any, now?:()=>number, getPatchVersion:()=>number, getTier?:()=>object, log?:(m:string)=>void}} deps
   */
  constructor({ config, store, now = Date.now, getPatchVersion, getTier, log = () => {} }) {
    this.config = config;
    this.store = store;
    this.now = now;
    this.getPatchVersion = getPatchVersion;
    this.getTier = getTier ?? (() => DEFAULT_TIERS[0]);
    this.log = log;
    /** @type {Map<string,object>} */
    this.rooms = new Map();
    this.clients = new Set();
    this.sweeper = setInterval(() => this.sweep(), 30000);
    this.sweeper.unref();
  }

  get roomCount() {
    return this.rooms.size;
  }

  /** @param {import('ws').WebSocket} ws @param {{player:object|null, ip:string}} info */
  attach(ws, { player, ip }) {
    const c = {
      ws, ip, player, nickname: player?.nickname ?? '同学', room: null, slot: -1,
      lastProgressAt: 0, bucket: { tokens: 20, at: this.now() }, bad: 0, alive: true,
    };
    this.clients.add(c);
    ws.on('pong', () => { c.alive = true; });
    ws.on('message', (data, isBinary) => {
      if (isBinary) { this._err(c, 'bad_message', '只接受文本消息'); return; }
      if (!this._allow(c)) { ws.close(1008, 'rate'); return; }
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        this._bad(c);
        return;
      }
      if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) { this._bad(c); return; }
      try {
        this.handle(c, msg.type ?? msg.t, msg);
      } catch (e) {
        this.log(`duel handler error: ${e?.stack ?? e}`);
        this._err(c, 'internal_error', '服务器内部错误');
      }
    });
    ws.on('close', () => this.detach(c));
    ws.on('error', () => {});
    this._heartbeatStart();
  }

  _allow(c) {
    const t = this.now();
    const b = c.bucket;
    b.tokens = Math.min(30, b.tokens + ((t - b.at) / 1000) * 20);
    b.at = t;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  _bad(c) {
    c.bad += 1;
    this._err(c, 'bad_message', '消息不是合法的 JSON 对象');
    if (c.bad >= 8) c.ws.close(1008, 'bad');
  }

  _err(c, code, message) {
    send(c.ws, { type: 'error', code, message });
  }

  _heartbeatStart() {
    if (this.hb) return;
    this.hb = setInterval(() => {
      for (const c of this.clients) {
        if (!c.alive) { c.ws.terminate(); continue; }
        c.alive = false;
        try { c.ws.ping(); } catch { /* 连接已关闭 */ }
      }
    }, 30000);
    this.hb.unref();
  }

  handle(c, type, msg) {
    switch (type) {
      case 'create': return this._create(c, msg);
      case 'join': return this._join(c, msg);
      case 'ready': return this._ready(c);
      case 'progress': return this._progress(c, msg);
      case 'waveClear': return this._waveClear(c, msg);
      case 'dead': return this._dead(c, msg);
      case 'rematch': return this._rematch(c);
      case 'leave': return this._leave(c);
      default: return this._err(c, 'unknown_type', '未知的消息类型');
    }
  }

  _nick(c, msg) {
    if (!c.player && typeof msg.nickname === 'string') {
      const n = msg.nickname.normalize('NFKC').trim();
      if (n.length >= 1 && [...n].length <= 16 && /^[\p{L}\p{N}_\-·. ]+$/u.test(n)) c.nickname = n;
    }
  }

  _create(c, msg) {
    if (c.room) return this._err(c, 'already_in_room', '你已经在一个房间里');
    if (this.rooms.size >= this.config.maxRooms) return this._err(c, 'too_many_rooms', '房间数已达上限，请稍后再试');
    this._nick(c, msg);
    let code;
    for (let i = 0; i < 50; i++) {
      const cand = String(randomInt(0, 10000)).padStart(4, '0');
      if (!this.rooms.has(cand)) { code = cand; break; }
    }
    if (!code) return this._err(c, 'too_many_rooms', '暂时没有可用的房间码');
    const room = {
      code, clients: [c, null], state: 'lobby', ready: [false, false], rematch: [false, false],
      stats: [null, null], round: null, timer: null, lastActivity: this.now(),
    };
    this.rooms.set(code, room);
    c.room = room;
    c.slot = 0;
    send(c.ws, { type: 'room', code, you: 0, players: 1, peer: null });
  }

  _join(c, msg) {
    if (c.room) return this._err(c, 'already_in_room', '你已经在一个房间里');
    const code = typeof msg.code === 'string' ? msg.code : String(msg.code ?? '');
    if (!CODE_RE.test(code)) return this._err(c, 'bad_code', '房间码必须是 4 位数字');
    const room = this.rooms.get(code);
    if (!room) return this._err(c, 'room_not_found', '房间不存在');
    const slot = room.clients[0] === null ? 0 : room.clients[1] === null ? 1 : -1;
    if (slot < 0 || room.state === 'playing') return this._err(c, 'room_full', '房间已满或对局进行中');
    this._nick(c, msg);
    room.clients[slot] = c;
    c.room = room;
    c.slot = slot;
    room.ready = [false, false];
    room.state = 'lobby';
    room.lastActivity = this.now();
    this._broadcastRoom(room);
  }

  _broadcastRoom(room) {
    room.clients.forEach((cl, i) => {
      if (!cl) return;
      const other = room.clients[1 - i];
      send(cl.ws, {
        type: 'room', code: room.code, you: i, players: room.clients.filter(Boolean).length,
        peer: other ? { nickname: other.nickname } : null,
      });
    });
  }

  _ready(c) {
    const room = c.room;
    if (!room) return this._err(c, 'not_in_room', '你不在任何房间里');
    if (room.state !== 'lobby') return this._err(c, 'bad_state', '当前状态不能准备');
    if (!room.clients[0] || !room.clients[1]) return this._err(c, 'bad_state', '需要两名玩家才能开始');
    room.ready[c.slot] = true;
    room.lastActivity = this.now();
    const other = room.clients[1 - c.slot];
    send(other.ws, { type: 'peerReady', ready: true });
    if (room.ready[0] && room.ready[1]) this._start(room);
  }

  _start(room) {
    const sb = randomBytes(8);
    const t = this.now();
    room.state = 'playing';
    room.ready = [false, false];
    room.rematch = [false, false];
    const tier = { ...this.getTier() };
    room.round = {
      seedLo: sb.readUInt32LE(0), seedHi: sb.readUInt32LE(4),
      startAt: t + this.config.duelStartDelayMs, patchVersion: this.getPatchVersion(),
      flags: DUEL_BASE_FLAGS | tierNnFlag(tier), tier,
    };
    room.players = room.clients.map((cl) => cl?.player?.id ?? null);
    room.stats = [0, 1].map(() => ({ kills: 0, ticks: 0, dead: false, hp: null, wave: 0, lastWave: 0 }));
    room.lastActivity = t;
    clearTimeout(room.timer);
    room.timer = setTimeout(() => this._finish(room, 'timeCap'),
      this.config.duelStartDelayMs + this.config.duelCapMs);
    room.timer.unref();
    room.clients.forEach((cl, i) => {
      cl.lastProgressAt = 0;
      send(cl.ws, { type: 'start', code: room.code, you: i, ...room.round });
    });
  }

  _playing(c) {
    const room = c.room;
    if (!room) { this._err(c, 'not_in_room', '你不在任何房间里'); return null; }
    if (room.state === 'finished') return null; // 结果已出，迟到的消息静默丢弃
    if (room.state !== 'playing') { this._err(c, 'bad_state', '对局未进行'); return null; }
    return room;
  }

  _progress(c, msg) {
    const room = c.room;
    if (!room || room.state !== 'playing') return; // 对局外的 progress 静默丢弃（迟到包）
    const t = this.now();
    if (t - c.lastProgressAt < MIN_PROGRESS_GAP_MS) return; // 超过 5 Hz 的丢弃
    if (!isInt(msg.tick, 0, 10_000_000) || !isInt(msg.kills, 0, 100000) || !isInt(msg.wave, 0, 10000)
      || !isNum(msg.hp, -1e6, 1e6) || !isNum(msg.energy, -1e6, 1e6)) {
      return this._err(c, 'bad_progress', 'progress 字段无效');
    }
    c.lastProgressAt = t;
    room.lastActivity = t;
    const st = room.stats[c.slot];
    if (st.dead) return;
    st.kills = Math.max(st.kills, msg.kills);
    st.ticks = Math.max(st.ticks, msg.tick);
    st.hp = msg.hp;
    st.wave = msg.wave;
    const other = room.clients[1 - c.slot];
    if (other) send(other.ws, { type: 'peer', tick: msg.tick, hp: msg.hp, kills: msg.kills, wave: msg.wave, energy: msg.energy });
    this._evaluate(room);
  }

  _waveClear(c, msg) {
    const room = this._playing(c);
    if (!room) return;
    if (!isInt(msg.wave, 1, 10000)) return this._err(c, 'bad_wave', 'wave 无效');
    const st = room.stats[c.slot];
    if (st.dead || msg.wave <= st.lastWave) return; // 每波只增援一次
    st.lastWave = msg.wave;
    const other = room.clients[1 - c.slot];
    if (other && !room.stats[1 - c.slot].dead) send(other.ws, { type: 'reinforce', count: 1 });
  }

  _dead(c, msg) {
    const room = this._playing(c);
    if (!room) return;
    if (!isInt(msg.kills, 0, 100000) || !isInt(msg.ticks, 0, 10_000_000)) {
      return this._err(c, 'bad_dead', 'dead 字段无效');
    }
    const st = room.stats[c.slot];
    if (st.dead) return;
    st.dead = true;
    st.kills = Math.max(st.kills, msg.kills);
    st.ticks = Math.max(st.ticks, msg.ticks);
    room.lastActivity = this.now();
    this._evaluate(room);
  }

  /** 结束条件：双方都倒下；或一方倒下而另一方击倒数已超过。 */
  _evaluate(room) {
    if (room.state !== 'playing') return;
    const [a, b] = room.stats;
    if (a.dead && b.dead) return this._finish(room, 'bothDead');
    if (a.dead && b.kills > a.kills) return this._finish(room, 'overtaken');
    if (b.dead && a.kills > b.kills) return this._finish(room, 'overtaken');
  }

  _finish(room, reason, forcedWinner = null) {
    if (room.state !== 'playing') return;
    clearTimeout(room.timer);
    room.state = 'finished';
    const [a, b] = room.stats;
    const winner = forcedWinner ?? decideWinner(a.kills, b.kills);
    const view = (s) => ({ kills: s.kills, ticks: s.ticks, dead: s.dead });
    room.clients.forEach((cl, i) => {
      if (!cl) return;
      const w = winner === -1 ? 'draw' : winner === i ? 'you' : 'peer';
      send(cl.ws, { type: 'result', winner: w, reason, you: view(room.stats[i]), peer: view(room.stats[1 - i]) });
    });
    try {
      this.store.insertDuel({
        startedAt: room.round.startAt, endedAt: this.now(), seedLo: room.round.seedLo, seedHi: room.round.seedHi,
        patchVersion: room.round.patchVersion,
        p0Player: room.players[0], p1Player: room.players[1],
        p0Kills: a.kills, p1Kills: b.kills, p0Ticks: a.ticks, p1Ticks: b.ticks, winner, reason,
      });
    } catch (e) {
      this.log(`duel persist failed: ${e?.message ?? e}`);
    }
  }

  _rematch(c) {
    const room = c.room;
    if (!room) return this._err(c, 'not_in_room', '你不在任何房间里');
    if (room.state !== 'finished') return this._err(c, 'bad_state', '对局结束后才能再来一局');
    if (!room.clients[0] || !room.clients[1]) return this._err(c, 'bad_state', '对手已离开');
    room.rematch[c.slot] = true;
    room.lastActivity = this.now();
    send(room.clients[1 - c.slot].ws, { type: 'peerRematch' });
    if (room.rematch[0] && room.rematch[1]) this._start(room);
  }

  _leave(c) {
    const room = c.room;
    if (!room) return;
    const slot = c.slot;
    room.clients[slot] = null;
    c.room = null;
    c.slot = -1;
    const other = room.clients[1 - slot];
    if (other) {
      send(other.ws, { type: 'peerLeft' });
      if (room.state === 'playing') {
        // 掉线者认负：对手立即获胜
        this._finish(room, 'peerLeft', 1 - slot);
      }
      room.state = room.state === 'playing' ? 'finished' : 'lobby';
      room.ready = [false, false];
      room.rematch = [false, false];
      this._broadcastRoom(room);
    } else {
      clearTimeout(room.timer);
      this.rooms.delete(room.code);
    }
  }

  detach(c) {
    this.clients.delete(c);
    this._leave(c);
  }

  sweep() {
    const t = this.now();
    for (const room of this.rooms.values()) {
      if (t - room.lastActivity > IDLE_ROOM_MS) {
        for (const cl of room.clients) cl?.ws.close(1000, 'idle');
      }
    }
  }

  ipCount(ip) {
    let n = 0;
    for (const c of this.clients) if (c.ip === ip) n += 1;
    return n;
  }

  close() {
    clearInterval(this.sweeper);
    clearInterval(this.hb);
    for (const room of this.rooms.values()) clearTimeout(room.timer);
    for (const c of this.clients) c.ws.close(1001, 'shutdown');
  }
}
