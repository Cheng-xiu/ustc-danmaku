// 本机备用服务器启动器（start.ps1 / start.sh 都只是调用它）。
// 做的事：用本机 build/release 单文件 + 复算 Wasm + apps/server 源码启动服务器，等健康检查通过后
// 幂等地上传 4 个学生模型、Boss 模型、当前补丁（apps/web/src/content/），设置档位，最后打印局域网地址。
// 管理令牌只从 ~/.danmaku/admin_token 读取，通过环境变量交给子进程，不打印、不写文件。
// 用法：node tools/playtest/local-server/serve.mjs [--port 8080] [--host 0.0.0.0] [--data-dir 目录] [--no-provision]
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const { values } = parseArgs({ options: {
  port: { type: 'string', default: process.env.PORT || '8080' },
  host: { type: 'string', default: '0.0.0.0' },
  'data-dir': { type: 'string', default: join(homedir(), '.danmaku', 'local-data') },
  'no-provision': { type: 'boolean', default: false },
} });
const port = Number(values.port);
const dataDir = resolve(values['data-dir']);
const fail = (m) => { console.error(`[本机服务器] 错误：${m}`); process.exit(1); };
if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`端口无效：${values.port}`);

// ---- 前置检查
const html = join(repo, 'build', 'release', 'ustc-danmaku-endless.html');
const wasmDir = join(repo, 'apps', 'web', 'public', 'wasm');
if (!existsSync(html)) fail(`缺少 ${html}，先在仓库根运行 npm run build`);
if (!existsSync(join(wasmDir, 'demo-core.wasm')) || !existsSync(join(wasmDir, 'demo-core.mjs'))) fail(`缺少 ${wasmDir} 下的 demo-core.wasm/.mjs，先运行 npm run build:wasm`);
const tokenPath = join(homedir(), '.danmaku', 'admin_token');
if (!existsSync(tokenPath)) fail(`缺少管理令牌文件 ${tokenPath}`);
const adminToken = readFileSync(tokenPath, 'utf8').trim();
if (!adminToken) fail('管理令牌文件为空');
if (dataDir.toLowerCase().startsWith(repo.toLowerCase())) fail('数据目录必须在仓库外（真人数据不进仓库）');
mkdirSync(dataDir, { recursive: true });

// ---- 启动服务器（子进程；环境变量传令牌）
const child = spawn(process.execPath, [join(repo, 'apps', 'server', 'src', 'index.mjs')], {
  cwd: repo, stdio: ['ignore', 'inherit', 'inherit'],
  env: { ...process.env, PORT: String(port), HOST: values.host, DATA_DIR: dataDir, ADMIN_TOKEN: adminToken,
    STATIC_DIR: join(repo, 'build', 'release'), STATIC_INDEX: 'ustc-danmaku-endless.html',
    WASM_PATH: join(wasmDir, 'demo-core.wasm'), WASM_GLUE: join(wasmDir, 'demo-core.mjs'), TRUST_PROXY: '0' },
});
let stopping = false;
const stop = () => { stopping = true; if (!child.killed) child.kill(); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
child.on('exit', (code) => { console.error(`[本机服务器] 服务进程已退出（${code}）`); process.exit(stopping ? 0 : (code ?? 1)); });

const local = `http://127.0.0.1:${port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; ; i++) {
  try { const r = await fetch(`${local}/api/health`); if (r.ok) break; } catch { /* 尚未监听 */ }
  if (i > 100) { stop(); fail('服务器 20 秒内没有就绪'); }
  await sleep(200);
}

// ---- 幂等供给：模型、档位、补丁
const content = join(repo, 'apps', 'web', 'src', 'content');
const admin = async (method, path, body, headers = {}) => {
  const r = await fetch(local + path, { method, body, headers: { authorization: `Bearer ${adminToken}`, ...headers } });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: r.status, json, text };
};
async function provision() {
  const tiers = JSON.parse(readFileSync(join(content, 'tiers.json'), 'utf8'));
  const gens = new Map(tiers.filter((t) => t.source).map((t) => [/models\/([^；）)]+)\.udnn/.exec(t.source)?.[1], t.trainUpdates]));
  let up = 0;
  let dup = 0;
  for (const f of readdirSync(join(content, 'models')).filter((x) => x.endsWith('.udnn')).sort()) {
    const name = f.replace(/\.udnn$/, '');
    const role = name.startsWith('boss') ? 'boss' : 'student';
    const gen = role === 'boss' ? Number(/_(\d+)$/.exec(name)?.[1] ?? 0) : (gens.get(name) ?? 0);
    const r = await admin('POST', `/api/admin/models?role=${role}&gen=${gen}&name=${encodeURIComponent(name)}`, readFileSync(join(content, 'models', f)), { 'content-type': 'application/octet-stream' });
    if (r.status !== 201 && r.status !== 200) fail(`上传模型 ${f} 失败：${r.status} ${r.text.slice(0, 200)}`);
    if (r.json.duplicate) dup++; else up++;
  }
  const slim = tiers.map(({ id, studentModelHash, mixPermille }) => ({ id, studentModelHash, mixPermille }));
  const t = await admin('POST', '/api/admin/tiers', JSON.stringify({ tiers: slim }), { 'content-type': 'application/json' });
  if (t.status !== 200) fail(`设置档位失败：${t.status} ${t.text.slice(0, 200)}`);
  const p = JSON.parse(readFileSync(join(content, 'patch.json'), 'utf8'));
  const body = JSON.stringify({ version: p.version, name: p.name, notes: p.notes, params: p.params, source: 'local-server' });
  const pr = await admin('POST', '/api/admin/patches', body, { 'content-type': 'application/json' });
  if (pr.status !== 201 && pr.status !== 409) fail(`上传补丁 v${p.version} 失败：${pr.status} ${pr.text.slice(0, 200)}`);
  console.log(`[本机服务器] 供给完成：模型新增 ${up}、已有 ${dup}；档位已设；补丁 v${p.version} ${pr.status === 201 ? '已写入' : '已存在'}`);
}
if (!values['no-provision']) await provision();

// ---- 打印地址
const m = await (await fetch(`${local}/api/meta`)).json();
console.log(`[本机服务器] /api/meta：补丁 v${m.patch?.version}「${m.patch?.name}」；学生模型 ${m.models?.student?.length}、Boss 模型 ${m.models?.boss?.length}；每日一考 ${m.daily?.date}`);
console.log(`[本机服务器] 数据目录：${dataDir}（与 VPS 数据分开，不在仓库内）`);
console.log(`[本机服务器] 本机打开：${local}/`);
const ips = [];
for (const [name, list] of Object.entries(networkInterfaces())) {
  for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) ips.push({ name, address: a.address });
}
if (ips.length === 0) console.log('[本机服务器] 没有找到局域网 IPv4 地址（未联网？）');
for (const { name, address } of ips) {
  console.log(`[本机服务器] 同学请打开：http://${address}:${port}/   （网卡 ${name}${/^169\.254\./.test(address) ? '，链路本地地址，通常不可用' : ''}）`);
}
console.log(`[本机服务器] 同学连不上时：Windows 防火墙需由本人允许入站 TCP ${port}（见 README.md）。按 Ctrl+C 停止。`);
