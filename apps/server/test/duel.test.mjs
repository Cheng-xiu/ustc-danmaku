import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { startServer } from './support/harness.mjs';
import { decideWinner } from '../src/duel.mjs';

/** 一个带消息队列的 WS 客户端：next(type) 等待指定类型的下一条消息。 */
async function connect(url) {
  const ws = new WebSocket(url);
  const queue = [];
  const waiters = [];
  const all = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    all.push(m);
    const i = waiters.findIndex((w) => !w.type || w.type === m.type);
    if (i >= 0) waiters.splice(i, 1)[0].resolve(m);
    else queue.push(m);
  });
  const closed = new Promise((r) => ws.on('close', (code) => r(code)));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return {
    ws, all, closed,
    send: (o) => ws.send(typeof o === 'string' ? o : JSON.stringify(o)),
    next(type, ms = 2000) {
      const i = queue.findIndex((m) => !type || m.type === type);
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const w = { type, resolve };
        waiters.push(w);
        setTimeout(() => {
          const j = waiters.indexOf(w);
          if (j >= 0) { waiters.splice(j, 1); reject(new Error(`等待 ${type ?? '任意'} 消息超时；已收到 ${JSON.stringify(all.map((m) => m.type))}`)); }
        }, ms).unref();
      });
    },
    async none(type, ms = 150) {
      await new Promise((r) => setTimeout(r, ms));
      assert.equal(queue.filter((m) => !type || m.type === type).length, 0, `不应收到 ${type}`);
    },
    close: () => ws.close(),
  };
}

const fastDuel = { duelStartDelayMs: 0 };

async function pair(s) {
  const a = await connect(s.wsUrl);
  const b = await connect(s.wsUrl);
  a.send({ type: 'create' });
  const room = await a.next('room');
  b.send({ type: 'join', code: room.code });
  const rb = await b.next('room');
  const ra = await a.next('room');
  return { a, b, code: room.code, room, ra, rb };
}

async function startRound(a, b) {
  a.send({ type: 'ready' });
  await b.next('peerReady');
  b.send({ type: 'ready' });
  await a.next('peerReady');
  return [await a.next('start'), await b.next('start')];
}

test('决胜规则纯函数：击倒数多者胜，相同判平', () => {
  assert.equal(decideWinner(5, 3), 0);
  assert.equal(decideWinner(3, 5), 1);
  assert.equal(decideWinner(4, 4), -1);
});

test('对决完整流程：建房、加入、准备、同种子开始、进度转发(≤5Hz)、增援、被超越即结束、再来一局', async (t) => {
  const s = await startServer({ overrides: fastDuel });
  t.after(() => s.close());
  const { a, b, code, room, ra, rb } = await pair(s);
  t.after(() => { a.close(); b.close(); });
  assert.match(code, /^\d{4}$/);
  assert.equal(room.you, 0);
  assert.equal(room.players, 1);
  assert.equal(rb.you, 1);
  assert.equal(rb.players, 2);
  assert.equal(ra.players, 2);
  assert.ok(ra.peer && rb.peer);

  const [sa, sb] = await startRound(a, b);
  for (const k of ['seedLo', 'seedHi', 'startAt', 'patchVersion', 'flags', 'tier']) assert.deepEqual(sa[k], sb[k], k);
  // 契约 §6.1：对决双方同一档位；默认 t0（脚本学生），flags = 强化 | 增援
  assert.equal(sa.tier.id, 't0');
  assert.equal(sa.flags, 3);
  assert.equal(sa.flags, 3);
  assert.equal(sa.patchVersion, 6);
  assert.ok(Number.isInteger(sa.seedLo) && Number.isInteger(sa.seedHi));
  assert.deepEqual([sa.you, sb.you], [0, 1]);

  // 进度转发：间隔小于 180ms 的第二条被丢弃
  a.send({ type: 'progress', tick: 60, hp: 10, kills: 1, wave: 1, energy: 50 });
  a.send({ type: 'progress', tick: 61, hp: 10, kills: 1, wave: 1, energy: 50 });
  const p1 = await b.next('peer');
  assert.deepEqual({ ...p1, type: undefined }, { type: undefined, tick: 60, hp: 10, kills: 1, wave: 1, energy: 50 });
  await b.none('peer', 100);

  // 清波 → 对手增援（每波只一次）
  a.send({ type: 'waveClear', wave: 1 });
  a.send({ type: 'waveClear', wave: 1 });
  assert.deepEqual(await b.next('reinforce'), { type: 'reinforce', count: 1 });
  await b.none('reinforce', 100);
  await a.none('reinforce', 50);

  // B 倒下（3 个），A 此时击倒数 1，继续玩；A 进度超过 3 → 立即结束
  b.send({ type: 'dead', kills: 3, ticks: 500 });
  await a.none('result', 100);
  await new Promise((r) => setTimeout(r, 200));
  a.send({ type: 'progress', tick: 400, hp: 8, kills: 4, wave: 2, energy: 10 });
  const ra1 = await a.next('result');
  const rb1 = await b.next('result');
  assert.equal(ra1.winner, 'you');
  assert.equal(rb1.winner, 'peer');
  assert.equal(ra1.reason, 'overtaken');
  assert.equal(ra1.you.kills, 4);
  assert.equal(ra1.peer.kills, 3);
  assert.equal(ra1.peer.dead, true);

  // 再来一局：双方都要求才开始
  a.send({ type: 'rematch' });
  await b.next('peerRematch');
  await a.none('start', 100);
  b.send({ type: 'rematch' });
  const [s2a, s2b] = [await a.next('start'), await b.next('start')];
  assert.equal(s2a.seedLo, s2b.seedLo);
  assert.ok(s2a.seedLo !== sa.seedLo || s2a.seedHi !== sa.seedHi, '再来一局应换种子');

  // 双方都倒下 → 击倒数多者胜
  a.send({ type: 'dead', kills: 9, ticks: 900 });
  await b.none('result', 80);
  b.send({ type: 'dead', kills: 12, ticks: 800 });
  const r2 = await a.next('result');
  assert.equal(r2.winner, 'peer');
  assert.equal(r2.reason, 'bothDead');
  assert.equal((await b.next('result')).winner, 'you');
  assert.equal(s.app.store.duelCount(), 2);

  // 第三局：平局
  a.send({ type: 'rematch' });
  b.send({ type: 'rematch' });
  await a.next('start');
  await b.next('start');
  a.send({ type: 'dead', kills: 5, ticks: 100 });
  b.send({ type: 'dead', kills: 5, ticks: 200 });
  assert.equal((await a.next('result')).winner, 'draw');
});

test('对决：5 分钟封顶按击倒数判（测试中封顶缩短为 400ms）', async (t) => {
  const s = await startServer({ overrides: { duelStartDelayMs: 0, duelCapMs: 400 } });
  t.after(() => s.close());
  const { a, b } = await pair(s);
  t.after(() => { a.close(); b.close(); });
  await startRound(a, b);
  a.send({ type: 'progress', tick: 10, hp: 5, kills: 2, wave: 1, energy: 0 });
  await new Promise((r) => setTimeout(r, 200));
  b.send({ type: 'progress', tick: 10, hp: 5, kills: 6, wave: 1, energy: 0 });
  const ra = await a.next('result', 3000);
  const rb = await b.next('result', 3000);
  assert.equal(ra.reason, 'timeCap');
  assert.equal(ra.winner, 'peer');
  assert.equal(rb.winner, 'you');
  assert.equal(ra.you.dead, false);
});

test('对决：掉线 —— 大厅里 peerLeft；对局中 peerLeft 后判留下者获胜；房间可再被加入', async (t) => {
  const s = await startServer({ overrides: fastDuel });
  t.after(() => s.close());
  // 大厅掉线
  const p1 = await pair(s);
  p1.b.close();
  await p1.a.next('peerLeft');
  const again = await connect(s.wsUrl);
  t.after(() => again.close());
  again.send({ type: 'join', code: p1.code });
  assert.equal((await again.next('room')).players, 2);
  p1.a.close();
  again.close();

  // 对局中掉线
  const p2 = await pair(s);
  await startRound(p2.a, p2.b);
  p2.a.send({ type: 'progress', tick: 5, hp: 5, kills: 1, wave: 1, energy: 0 });
  p2.b.close();
  await p2.a.next('peerLeft');
  const res = await p2.a.next('result');
  assert.equal(res.winner, 'you');
  assert.equal(res.reason, 'peerLeft');
  // 契约 §7（第 1 次修订）：先 peerLeft，再 result
  const order = p2.a.all.map((m) => m.type).filter((x) => x === 'peerLeft' || x === 'result');
  assert.deepEqual(order.slice(0, 2), ['peerLeft', 'result']);
  p2.a.close();
  await p2.a.closed;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.app.hub.roomCount, 0, '双方离开后房间被回收');
});

test('对决：错误与状态机边界', async (t) => {
  const s = await startServer({ overrides: fastDuel });
  t.after(() => s.close());
  const c = await connect(s.wsUrl);
  t.after(() => c.close());
  const err = async (msg, code) => {
    c.send(msg);
    assert.equal((await c.next('error')).code, code, JSON.stringify(msg));
  };
  await err({ type: 'join', code: '1234' }, 'room_not_found');
  await err({ type: 'join', code: 'abcd' }, 'bad_code');
  await err({ type: 'ready' }, 'not_in_room');
  await err({ type: 'rematch' }, 'not_in_room');
  await err({ type: 'bogus' }, 'unknown_type');
  c.send('not json');
  assert.equal((await c.next('error')).code, 'bad_message');
  c.send('[1,2]');
  assert.equal((await c.next('error')).code, 'bad_message');
  c.send({ type: 'create' });
  const room = await c.next('room');
  await err({ type: 'create' }, 'already_in_room');
  await err({ type: 'ready' }, 'bad_state'); // 只有一个人
  await err({ type: 'dead', kills: 1, ticks: 1 }, 'bad_state');
  // 第三人加入已满的房间
  const b = await connect(s.wsUrl);
  t.after(() => b.close());
  b.send({ type: 'join', code: room.code });
  await b.next('room');
  const x = await connect(s.wsUrl);
  t.after(() => x.close());
  x.send({ type: 'join', code: room.code });
  assert.equal((await x.next('error')).code, 'room_full');
  // 对局中字段无效
  c.send({ type: 'ready' });
  b.send({ type: 'ready' });
  await c.next('start');
  await err({ type: 'progress', tick: -1, hp: 1, kills: 0, wave: 0, energy: 0 }, 'bad_progress');
  await err({ type: 'waveClear', wave: 0 }, 'bad_wave');
  await err({ type: 'dead', kills: 'x', ticks: 1 }, 'bad_dead');
  await err({ type: 'join', code: '0000' }, 'already_in_room');
});

test('对决：过大的消息被断开；连接数与同 IP 并发有上限', async (t) => {
  const s = await startServer({ overrides: { maxWsPerIp: 2, maxWsConnections: 10 } });
  t.after(() => s.close());
  const c = await connect(s.wsUrl);
  c.send(JSON.stringify({ type: 'create', pad: 'x'.repeat(5000) }));
  assert.equal(await c.closed, 1009);
  await assert.rejects(connect(`${s.wsUrl}?token=dk_invalid_invalid`), /Unexpected server response: 401/);
  const a = await connect(s.wsUrl);
  const b = await connect(s.wsUrl);
  t.after(() => { a.close(); b.close(); });
  await assert.rejects(connect(s.wsUrl), /Unexpected server response: 503/);
  await assert.rejects(connect(`${s.wsUrl.replace('/ws', '/nope')}`), /Unexpected server response: 404/);
});

test('对决：连接速率限制（IP 令牌桶）', async (t) => {
  const s = await startServer({ overrides: { maxWsPerIp: 50, rateLimits: { ipWs: { capacity: 2, refillPerSec: 0.001 } } } });
  t.after(() => s.close());
  const a = await connect(s.wsUrl);
  const b = await connect(s.wsUrl);
  t.after(() => { a.close(); b.close(); });
  await assert.rejects(connect(s.wsUrl), /Unexpected server response: 429/);
});

test('对决：带令牌的玩家，结果写入记录并出现在对决榜；机器人另榜', async (t) => {
  const s = await startServer({ overrides: fastDuel });
  t.after(() => s.close());
  const pa = await s.newPlayer('甲');
  const pb = await s.newPlayer('乙');
  const a = await connect(`${s.wsUrl}?token=${pa.token}`);
  const b = await connect(`${s.wsUrl}?token=${pb.token}`);
  t.after(() => { a.close(); b.close(); });
  a.send({ type: 'create' });
  const room = await a.next('room');
  b.send({ type: 'join', code: room.code });
  const rb = await b.next('room');
  assert.deepEqual(rb.peer, { nickname: '甲' });
  await startRound(a, b);
  a.send({ type: 'dead', kills: 10, ticks: 100 });
  b.send({ type: 'dead', kills: 4, ticks: 100 });
  assert.equal((await a.next('result')).winner, 'you');
  const board = await s.req('GET', '/api/leaderboard?mode=duel');
  assert.equal(board.status, 200);
  assert.deepEqual(board.json.entries.map((e) => [e.rank, e.nickname, e.wins, e.losses]), [[1, '甲', 1, 0], [2, '乙', 0, 1]]);
  const bots = await s.req('GET', '/api/leaderboard?mode=duel&isBot=1');
  assert.deepEqual(bots.json.entries, []);
});

test('优雅退出：服务器关闭时 WS 连接被关闭', async () => {
  const s = await startServer();
  const c = await connect(s.wsUrl);
  await s.close();
  const code = await Promise.race([c.closed, new Promise((r) => setTimeout(() => r('timeout'), 3000))]);
  assert.notEqual(code, 'timeout');
});
