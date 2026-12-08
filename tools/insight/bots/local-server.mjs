// 实验室本地服务器：在临时 DATA_DIR 启动与线上同一份 apps/server 代码，只放宽限流（AI 虚拟玩家灌数需要短时间大量上传）。
// 其余逻辑（复算、规则、推荐、导出）完全不变。不要把它当作线上部署入口——线上用 apps/server/src/index.mjs。
//
// 环境变量：DATA_DIR（必填，建议临时目录）、ADMIN_TOKEN（必填）、PORT（默认 0 = 随机）、HOST（默认 127.0.0.1）、
//           WASM_PATH / WASM_GLUE、BANDIT_SEED 等与 apps/server 相同；INSIGHT_KEEP_LIMITS=1 时不放宽限流。
//           INSIGHT_BANDIT_FROM_BOTS=1 时打开 config.banditLearnFromBots（config.mjs 注释允许的“实验室闭环演示”）：
//           线上默认关闭时，服务器不消费机器人的推荐（不挂接到局），同一机器人 30 分钟（服务器时间）内拿到的推荐不变，
//           高速灌数时每个机器人只会玩到一个配方；打开后推荐逐局轮换，但汤普森计数里会混入机器人的回报（只在实验室服务器上）。
// 启动后在 stdout 打印一行 `LISTENING http://127.0.0.1:端口`。
import { loadConfig } from '../../../apps/server/src/config.mjs';
import { createApp } from '../../../apps/server/src/app.mjs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RELAXED = { capacity: 1e6, refillPerSec: 1e6 };

/** 在进程内启动服务器；返回 {app, url, config}。 */
export async function startLabServer(env = process.env, extraOverrides = {}) {
  if (!env.DATA_DIR) throw new Error('需要 DATA_DIR（建议用临时目录，别用 apps/server/data）');
  if (!env.ADMIN_TOKEN) throw new Error('需要 ADMIN_TOKEN');
  const { deps = {}, ...rest } = extraOverrides;
  const overrides = {
    port: Number(env.PORT ?? 0), host: env.HOST || '127.0.0.1', ...rest,
  };
  if (env.INSIGHT_BANDIT_FROM_BOTS === '1') overrides.banditLearnFromBots = true;
  if (env.INSIGHT_KEEP_LIMITS !== '1') {
    overrides.rateLimits = {
      ipGeneral: RELAXED, tokenGeneral: RELAXED, ipRuns: RELAXED, tokenRuns: RELAXED, ipPlayers: RELAXED, ipWs: RELAXED,
      ...(rest.rateLimits ?? {}),
    };
  }
  const config = loadConfig(env, overrides);
  const app = createApp(config, deps);
  const addr = await app.listen();
  return { app, url: `http://127.0.0.1:${addr.port}`, config };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { app, url, config } = await startLabServer();
  process.stdout.write(`LISTENING ${url}\n`);
  process.stderr.write(`[lab-server] 数据目录 ${config.dataDir}，wasm ${config.wasmPath}（限流${process.env.INSIGHT_KEEP_LIMITS === '1' ? '未放宽' : '已放宽'}，banditLearnFromBots=${config.banditLearnFromBots}）\n`);
  const stop = async () => { await app.close(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
