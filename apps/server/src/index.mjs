// 服务器入口：读取环境变量、启动、处理 SIGINT/SIGTERM 的优雅退出。
import { loadConfig } from './config.mjs';
import { createApp } from './app.mjs';

const config = loadConfig();
if (!config.adminToken) console.error('[server] 未设置 ADMIN_TOKEN：管理接口全部返回 403');
const app = createApp(config);
const addr = await app.listen();
console.error(`[server] 监听 ${addr.address}:${addr.port}，数据目录 ${config.dataDir}，静态目录 ${config.staticDir}`);

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.error(`[server] 收到 ${signal}，正在关闭…`);
  const force = setTimeout(() => process.exit(1), 8000);
  force.unref();
  try {
    await app.close();
    process.exit(0);
  } catch (e) {
    console.error('[server] 关闭出错：', e);
    process.exit(1);
  }
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
