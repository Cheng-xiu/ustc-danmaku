// 服务器配置：环境变量 → 配置对象。所有上限集中在这里，测试可用 overrides 覆盖。
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const serverRoot = resolve(here, '..');
const repoRoot = resolve(serverRoot, '..', '..');

function intEnv(env, name, def, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const v = Number(raw);
  if (!Number.isInteger(v) || v < min || v > max) throw new Error(`环境变量 ${name} 必须是 ${min}..${max} 的整数`);
  return v;
}

export function loadConfig(env = process.env, overrides = {}) {
  const dataDir = resolve(env.DATA_DIR || join(serverRoot, 'data'));
  const staticDir = resolve(env.STATIC_DIR || join(repoRoot, 'build', 'release'));
  const config = {
    port: intEnv(env, 'PORT', 8080, { min: 0, max: 65535 }),
    host: env.HOST || '0.0.0.0',
    dataDir,
    dbPath: join(dataDir, 'danmaku.db'),
    staticDir,
    staticIndex: env.STATIC_INDEX || 'ustc-danmaku-endless.html',
    adminToken: env.ADMIN_TOKEN || '',
    trustProxy: env.TRUST_PROXY === '1',
    // 复算
    verifierModule: env.VERIFIER_MODULE ? resolve(env.VERIFIER_MODULE) : join(here, 'verifier-wasm.mjs'),
    wasmPath: resolve(env.WASM_PATH || join(dataDir, 'demo-core.wasm')),
    verifyTimeoutMs: intEnv(env, 'VERIFY_TIMEOUT_MS', 20000, { min: 100, max: 120000 }),
    verifyMaxQueue: intEnv(env, 'VERIFY_MAX_QUEUE', 16, { min: 1, max: 200 }),
    verifierIdleMs: 30000,
    // 大小上限
    jsonBodyLimit: 64 * 1024,
    replayMaxBytes: 2 * 1024 * 1024, // 解码后的回放 body
    maxTicks: 72000, // 20 分钟 @60Hz；最坏情况 72000×22 字节 ≈ 1.6 MB < replayMaxBytes
    modelMaxBytes: 1 << 20,
    // 对决
    maxRooms: intEnv(env, 'MAX_ROOMS', 200, { min: 1, max: 5000 }),
    maxWsConnections: intEnv(env, 'MAX_WS', 300, { min: 1, max: 5000 }),
    maxWsPerIp: 6,
    duelCapMs: 5 * 60000,
    duelStartDelayMs: 3000,
    duelFlags: 3, // FLAG_PERKS | FLAG_REINFORCE
    duelTier: 1,
    // 推荐
    banditSeed: intEnv(env, 'BANDIT_SEED', randomBytes(4).readUInt32LE(0), { min: 0, max: 0xffffffff }),
    tiers: [
      { id: 0, name: '平行班' },
      { id: 1, name: '实验班' },
      { id: 2, name: '少年班' },
    ],
    mixes: [0, 500, 1000],
    targetDeathSec: [90, 300],
    banditLearnFromBots: false, // 默认只让真人的反馈更新汤普森计数；实验室想用虚拟玩家做闭环演示时可在 overrides 里打开
    paramTablePath: env.PARAM_TABLE || join(dataDir, 'param-table.json'),
    // 限流（令牌桶）：capacity 为突发量，refillPerSec 为稳态速率
    rateLimits: {
      ipGeneral: { capacity: 120, refillPerSec: 20 },
      tokenGeneral: { capacity: 120, refillPerSec: 10 },
      ipRuns: { capacity: 8, refillPerSec: 0.2 },
      tokenRuns: { capacity: 8, refillPerSec: 0.1 },
      ipPlayers: { capacity: 5, refillPerSec: 1 / 60 },
      ipAdminFail: { capacity: 8, refillPerSec: 1 / 30 },
      ipWs: { capacity: 12, refillPerSec: 0.5 },
    },
  };
  return { ...config, ...overrides, rateLimits: { ...config.rateLimits, ...(overrides.rateLimits ?? {}) } };
}
