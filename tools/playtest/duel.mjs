// 脚本化的两名对决玩家（WS /ws）：create → join → ready×2 → start → progress / waveClear → dead×2 → result。
// 只走服务器的消息协议（apps/server/src/duel.mjs），不跑游戏核心；用于预检与压测。使用 Node 内置 WebSocket。
import { sleep } from './lib.mjs';

function connect(base, token, timeoutMs = 10000) {
  const url = base.replace(/^http/, 'ws').replace(/\/+$/, '') + '/ws' + (token ? `?token=${encodeURIComponent(token)}` : '');
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const inbox = [];
    const waiters = [];
    ws.addEventListener('message', (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      const i = waiters.findIndex((w) => w.test(m));
      if (i >= 0) waiters.splice(i, 1)[0].resolve(m); else inbox.push(m);
    });
    const timer = setTimeout(() => reject(new Error('WS 连接超时')), timeoutMs);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      const c = {
        ws,
        send: (o) => ws.send(JSON.stringify(o)),
        /** 等一条满足条件的消息（先查已到的）。 */
        wait(test, ms = 15000) {
          const k = inbox.findIndex(test);
          if (k >= 0) return Promise.resolve(inbox.splice(k, 1)[0]);
          return new Promise((res, rej) => {
            const w = { test, resolve: (m) => { clearTimeout(t); res(m); } };
            const t = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); rej(new Error('等待 WS 消息超时')); }, ms);
            waiters.push(w);
          });
        },
        close: () => { try { ws.close(); } catch { /* 已关闭 */ } },
      };
      resolve(c);
    });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('WS 连接失败')); });
  });
}

/**
 * 跑完一个房间。tokenA/tokenB 为 isBot 账号令牌（可为 null = 访客）。
 * 返回各步耗时（毫秒）与结果；任何一步失败抛错。
 */
export async function playDuelRoom(base, tokenA, tokenB, { killsA = 4, killsB = 7, progressMs = 250 } = {}) {
  const t = {};
  let a = null;
  let b = null;
  try {
    a = await connect(base, tokenA);
    b = await connect(base, tokenB);
    let t0 = performance.now();
    a.send({ type: 'create' });
    const room = await a.wait((m) => m.type === 'room');
    t.createMs = performance.now() - t0;
    t0 = performance.now();
    b.send({ type: 'join', code: room.code });
    await b.wait((m) => m.type === 'room' && m.players === 2);
    t.joinMs = performance.now() - t0;
    t0 = performance.now();
    a.send({ type: 'ready' });
    b.send({ type: 'ready' });
    const [sa, sb] = await Promise.all([a.wait((m) => m.type === 'start'), b.wait((m) => m.type === 'start')]);
    t.startMs = performance.now() - t0;
    const same = sa.seedLo === sb.seedLo && sa.seedHi === sb.seedHi && sa.patchVersion === sb.patchVersion;
    // 双方各发几次 progress（服务器限 5 Hz），一方过波触发对手增援
    for (let i = 1; i <= 3; i++) {
      await sleep(progressMs);
      a.send({ type: 'progress', tick: i * 60, kills: Math.min(killsA, i), wave: 1, hp: 3, energy: 50 });
      b.send({ type: 'progress', tick: i * 60, kills: Math.min(killsB, i * 2), wave: 1, hp: 3, energy: 50 });
    }
    a.send({ type: 'waveClear', wave: 1 });
    const reinforce = await b.wait((m) => m.type === 'reinforce');
    t0 = performance.now();
    a.send({ type: 'dead', kills: killsA, ticks: 900 });
    b.send({ type: 'dead', kills: killsB, ticks: 1200 });
    const [ra, rb] = await Promise.all([a.wait((m) => m.type === 'result'), b.wait((m) => m.type === 'result')]);
    t.resultMs = performance.now() - t0;
    return {
      ok: same && reinforce.count === 1 && ra.winner === 'peer' && rb.winner === 'you',
      sameConfig: same, reinforce: reinforce.count, winnerA: ra.winner, winnerB: rb.winner, reason: ra.reason, ...t,
    };
  } finally {
    a?.close();
    b?.close();
  }
}
