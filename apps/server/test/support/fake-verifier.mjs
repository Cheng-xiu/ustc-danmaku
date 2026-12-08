// 测试用假复算器：不加载 Wasm，只做回放形状解析，用头部的 clientKills 当作“复算击倒数”。
// 带有几个由头部 seedLo 触发的测试钩子，用来覆盖拒绝/超时/崩溃路径。仅用于测试，绝不能用于生产。
// 返回形状与真实复算器（src/verifier-wasm.mjs）一致：configHash 为初始配置哈希，extStats 为 decodeExtState 形状。
import { decodeReplayBody } from '../../src/replay-format.mjs';

const ENERGY_COST = [25, 50, 20, 100];

export const HOOKS = {
  CONFIG_MISMATCH: 555001, // 返回与头部不同的 configHash
  KILLS_MISMATCH: 555002, // 复算击倒数比自报少 1
  HANG: 555003, // 永不返回（测试超时）
  THROW: 555004, // 抛异常
  SLOW: 555005, // 慢 150ms（测试队列串行）
  CRASH: 555006, // worker 线程直接退出（测试崩溃后自动重建）
  SPIN: 555007, // 同步死循环占满 CPU（测试超时能否真正终止一个不让出事件循环的 worker）
};

export async function verify({ header, replayBytes, models }) {
  const shape = decodeReplayBody(replayBytes);
  if (!shape.ok) return { ok: false, reason: 'bad_replay' };
  if (header.seedLo === HOOKS.THROW) throw new Error('boom');
  if (header.seedLo === HOOKS.CRASH) process.exit(3); // 在 worker 里只结束该线程
  if (header.seedLo === HOOKS.HANG) await new Promise(() => {});
  if (header.seedLo === HOOKS.SPIN) for (;;) { /* 不让出事件循环 */ }
  if (header.seedLo === HOOKS.SLOW) await new Promise((r) => setTimeout(r, 150));
  if (header.studentModelHash !== 0 && !models.student) return { ok: false, reason: 'model_hash_mismatch' };

  // 由输入序列合成“扩展统计”：每个 attacks 位计一次被接受的出招
  const accepted = [0, 0, 0, 0];
  let moveTicks = 0;
  for (const r of shape.runs) {
    if (r.moveX !== 0 || r.moveY !== 0) moveTicks += r.count;
    for (let i = 0; i < 4; i++) if (r.attacks & (1 << i)) accepted[i] += 1;
  }
  const kills = header.seedLo === HOOKS.KILLS_MISMATCH ? Math.max(0, header.clientKills - 1) : header.clientKills;
  const ticks = shape.ticks;
  return {
    ok: true,
    kills,
    ticks,
    endStatus: header.outcome === 'dead' ? 2 : 0,
    configHash: header.seedLo === HOOKS.CONFIG_MISMATCH ? (header.configHash ^ 1) >>> 0 : header.configHash,
    studentModelHash: header.studentModelHash,
    bossModelHash: header.bossModelHash,
    extStats: {
      version: 1,
      tick: ticks,
      flags: header.flags,
      configHash: (header.configHash ^ 0x5a5a) >>> 0, // 终局哈希（选强化后会变），不得拿来与头部比较
      studentModelHash: header.studentModelHash,
      bossModelHash: header.bossModelHash,
      perkOffer: { open: false, ids: [], remainingTicks: 0 },
      perkPicks: 0,
      perkLevels: new Array(12).fill(0),
      reinforce: { queue: 0, previewActive: false, spawnTick: 0, pointX: 0, pointY: 0 },
      patterns: accepted.map((a, i) => ({
        accepted: a, rejectedNoEnergy: 0, rejectedBusy: 0, rejectedGeometry: 0,
        bullets: a * 10, hits: a, kills: 0, energySpent: a * ENERGY_COST[i], rejectedNoTarget: 0,
      })),
      global: {
        moveTicks, energyFullIdleTicks: 0, bossHitsTaken: 0, bossDistance: 0,
        nearestDistSum: 200 * ticks, nearestSamples: ticks, firstBossHitTick: -1, lastKnockdownTick: ticks,
      },
    },
  };
}
