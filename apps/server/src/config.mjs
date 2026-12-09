// 服务器配置：环境变量 → 配置对象。所有上限集中在这里，测试可用 overrides 覆盖。
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';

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

/**
 * 复算用 Wasm 的默认位置：WASM_PATH 未设置时依次找 DATA_DIR/demo-core.wasm（部署位置）、
 * apps/web/public/wasm/demo-core.wasm（npm run build 的 build:wasm 产物，网页构建由此复制）、apps/web/dist/wasm/demo-core.wasm。
 * 都不存在时返回第一个（启动不报错，复算返回 503，而不是信任客户端）。
 */
export function defaultWasmPath(dataDir) {
  const candidates = [
    join(dataDir, 'demo-core.wasm'),
    join(repoRoot, 'apps', 'web', 'public', 'wasm', 'demo-core.wasm'),
    join(repoRoot, 'apps', 'web', 'dist', 'wasm', 'demo-core.wasm'),
  ];
  return candidates.find((p) => existsSync(p)) ?? candidates[0];
}

function numEnv(env, name, def, { min, max }) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < min || v > max) throw new Error(`环境变量 ${name} 必须是 ${min}..${max} 的数`);
  return v;
}

/**
 * 令牌桶限流默认值（试玩期放宽 IP 维度，令牌维度不变）。
 * 环境变量：RL_<名称>_BURST（突发量，整数 1..100000）与 RL_<名称>_PER_SEC（稳态每秒补充，0.001..100000），
 * 名称为 IP_GENERAL / TOKEN_GENERAL / IP_RUNS / TOKEN_RUNS / IP_PLAYERS / IP_ADMIN_FAIL / IP_WS。
 */
export const RATE_LIMIT_DEFAULTS = {
  ipGeneral: { capacity: 600, refillPerSec: 100 },
  tokenGeneral: { capacity: 120, refillPerSec: 10 },
  ipRuns: { capacity: 60, refillPerSec: 1 },
  tokenRuns: { capacity: 8, refillPerSec: 0.1 },
  ipPlayers: { capacity: 40, refillPerSec: 1 / 6 },
  ipAdminFail: { capacity: 8, refillPerSec: 1 / 30 },
  ipWs: { capacity: 60, refillPerSec: 2 },
};
const RATE_LIMIT_ENV_NAMES = {
  ipGeneral: 'IP_GENERAL', tokenGeneral: 'TOKEN_GENERAL', ipRuns: 'IP_RUNS', tokenRuns: 'TOKEN_RUNS',
  ipPlayers: 'IP_PLAYERS', ipAdminFail: 'IP_ADMIN_FAIL', ipWs: 'IP_WS',
};
export function rateLimitsFromEnv(env) {
  const out = {};
  for (const [key, def] of Object.entries(RATE_LIMIT_DEFAULTS)) {
    const n = RATE_LIMIT_ENV_NAMES[key];
    out[key] = {
      capacity: intEnv(env, `RL_${n}_BURST`, def.capacity, { min: 1, max: 100000 }),
      refillPerSec: numEnv(env, `RL_${n}_PER_SEC`, def.refillPerSec, { min: 0.001, max: 100000 }),
    };
  }
  return out;
}

const TIER_ID_RE = /^t[0-4]$/;

export function loadConfig(env = process.env, overrides = {}) {
  const dataDir = resolve(env.DATA_DIR || join(serverRoot, 'data'));
  const tierEnv = (name, def) => {
    const v = env[name] || def;
    if (!TIER_ID_RE.test(v)) throw new Error(`环境变量 ${name} 必须是 t0..t4`);
    return v;
  };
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
    wasmPath: resolve(env.WASM_PATH || defaultWasmPath(dataDir)),
    // Emscripten 胶水（ES 模块）；默认与 wasm 同目录的 demo-core.mjs
    wasmGluePath: env.WASM_GLUE ? resolve(env.WASM_GLUE) : '',
    verifyTimeoutMs: intEnv(env, 'VERIFY_TIMEOUT_MS', 20000, { min: 100, max: 120000 }),
    verifyMaxQueue: intEnv(env, 'VERIFY_MAX_QUEUE', 16, { min: 1, max: 200 }),
    verifierIdleMs: 30000,
    // 大小上限
    jsonBodyLimit: 64 * 1024,
    // 解码后的回放 body 上限与单局 tick 上限。无尽模式没有时限：超过 MAX_TICKS 的局会以 400 bad_header 被拒，
    // 需要收更长的局时两者一起调大（最坏情况每 tick 一个游程 22 字节）。
    replayMaxBytes: intEnv(env, 'REPLAY_MAX_BYTES', 2 * 1024 * 1024, { min: 64 * 1024, max: 16 * 1024 * 1024 }),
    maxTicks: intEnv(env, 'MAX_TICKS', 72000, { min: 3600, max: 720000 }), // 默认 20 分钟 @60Hz；72000×22 字节 ≈ 1.6 MB
    modelMaxBytes: 1 << 20,
    // 对决
    maxRooms: intEnv(env, 'MAX_ROOMS', 200, { min: 1, max: 5000 }),
    maxWsConnections: intEnv(env, 'MAX_WS', 300, { min: 1, max: 5000 }),
    maxWsPerIp: intEnv(env, 'MAX_WS_PER_IP', 40, { min: 1, max: 1000 }),
    duelCapMs: 5 * 60000,
    duelStartDelayMs: 3000,
    // 对决与每日一考的固定档位（契约 §6.1）；flags 由档位推出（有模型才开学生 NN 位）
    duelTier: tierEnv('DUEL_TIER', 't0'),
    dailyTier: tierEnv('DAILY_TIER', 't0'),
    dailyStudents: intEnv(env, 'DAILY_STUDENTS', 3, { min: 1, max: 8 }),
    tiersPath: env.TIERS_PATH || join(dataDir, 'tiers.json'),
    // 推荐
    banditSeed: intEnv(env, 'BANDIT_SEED', randomBytes(4).readUInt32LE(0), { min: 0, max: 0xffffffff }),
    targetDeathSec: [90, 300],
    banditLearnFromBots: false, // 默认只让真人的反馈更新汤普森计数；实验室想用虚拟玩家做闭环演示时可在 overrides 里打开
    paramTablePath: env.PARAM_TABLE || join(dataDir, 'param-table.json'),
    // 限流（令牌桶）：capacity 为突发量，refillPerSec 为稳态速率；默认值与环境变量见 RATE_LIMIT_DEFAULTS
    rateLimits: rateLimitsFromEnv(env),
  };
  return { ...config, ...overrides, rateLimits: { ...config.rateLimits, ...(overrides.rateLimits ?? {}) } };
}
