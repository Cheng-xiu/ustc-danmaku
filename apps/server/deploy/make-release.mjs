// 本机生成服务器发布包（不构建，只收集现有构建产物）：
//   build/release-server/<时间戳>/            发布目录（与仓库同样的相对布局，服务器源码按相对路径导入 packages/shared）
//   build/release-server/danmaku-<时间戳>.tar.gz  与其 .sha256
//
// 用法（仓库根，Git Bash）：node apps/server/deploy/make-release.mjs [--stamp 20261209-230000Z] [--require-clean]
//   --html <文件> / --wasm-dir <目录>：覆盖网页单文件与 wasm/胶水来源（默认 build/release 与 apps/web/public/wasm）
//   --require-clean：apps/server 或 packages/shared 有未提交改动时拒绝打包（默认只记进 RELEASE.json）
//
// 收集内容：
//   apps/server/src/**、apps/server/package.json、apps/server/deploy/**（脚本与文档，便于现场查阅）
//   packages/shared/*.mjs                         服务器启动与复算时按相对路径导入
//   node_modules/ws/**                            唯一运行时依赖（版本须与 apps/server/package.json 一致）
//   wasm/demo-core.wasm + wasm/demo-core.mjs      复算核心与胶水（取自 apps/web/public/wasm，即 build:wasm 产物）
//   web/index.html                                网页单文件（取自 build/release/ustc-danmaku-endless.html）
//   web/index.html.br / index.html.gz             预压缩副本（brotli 质量 11 / gzip 9），由服务器按 Accept-Encoding 选用
//   RELEASE.json、SHA256SUMS                      清单：来源路径、修改时间、sha256、git 提交与工作区状态
//
// 一致性检查（任一不过就失败，不产出压缩包）：
//   1. 网页单文件里内嵌的 Wasm（bytesBase64）与 wasm/demo-core.wasm 逐字节相同（同一次构建）；
//   2. 收集前后各算一次来源文件哈希，期间若有别的任务重建了产物则报错（相当于只读的“构建快照锁”）；
//   3. node_modules/ws 版本与 apps/server/package.json 锁定版本一致。
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { brotliCompressSync, constants as zc, gzipSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..', '..');

const { values: argv } = parseArgs({
  options: {
    stamp: { type: 'string', default: '' },
    'require-clean': { type: 'boolean', default: false },
    out: { type: 'string', default: join(repo, 'build', 'release-server') },
    // 覆盖产物来源（例如复用某个已部署 release 的 web/index.html 与 wasm/，只更新服务器代码或部署脚本）
    html: { type: 'string', default: join(repo, 'build', 'release', 'ustc-danmaku-endless.html') },
    'wasm-dir': { type: 'string', default: join(repo, 'apps', 'web', 'public', 'wasm') },
  },
});

const pad = (n) => String(n).padStart(2, '0');
function utcStamp(d = new Date()) {
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}
const stamp = argv.stamp || utcStamp();
if (!/^\d{8}-\d{6}Z$/.test(stamp)) throw new Error(`时间戳格式应为 YYYYMMDD-HHMMSSZ：${stamp}`);

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const fileSha = (p) => sha256(readFileSync(p));

const SRC = {
  html: resolve(argv.html),
  wasm: join(resolve(argv['wasm-dir']), 'demo-core.wasm'),
  glue: join(resolve(argv['wasm-dir']), 'demo-core.mjs'),
};
for (const p of Object.values(SRC)) if (!existsSync(p)) throw new Error(`缺少构建产物 ${p}（本脚本不构建，先由构建任务运行 npm.cmd run build）`);

function snapshot() {
  return Object.fromEntries(Object.entries(SRC).map(([k, p]) => {
    const st = statSync(p);
    return [k, { path: relative(repo, p).split(sep).join('/'), bytes: st.size, mtime: st.mtime.toISOString(), sha256: fileSha(p) }];
  }));
}
const before = snapshot();

// 1. 内嵌 Wasm 与独立 Wasm 一致
const html = readFileSync(SRC.html, 'utf8');
const m = /bytesBase64:"([A-Za-z0-9+/=]+)"/.exec(html);
if (!m) throw new Error('网页单文件里找不到内嵌 Wasm（bytesBase64）');
const embeddedSha = sha256(Buffer.from(m[1], 'base64'));
if (embeddedSha !== before.wasm.sha256) {
  throw new Error(`网页内嵌 Wasm ${embeddedSha} 与 ${before.wasm.path} ${before.wasm.sha256} 不同：不是同一次构建`);
}

// 3. ws 版本
const serverPkg = JSON.parse(readFileSync(join(repo, 'apps', 'server', 'package.json'), 'utf8'));
const wsPkg = JSON.parse(readFileSync(join(repo, 'node_modules', 'ws', 'package.json'), 'utf8'));
if (serverPkg.dependencies?.ws !== wsPkg.version) throw new Error(`node_modules/ws ${wsPkg.version} 与锁定 ${serverPkg.dependencies?.ws} 不符`);
const extraDeps = Object.keys(serverPkg.dependencies ?? {}).filter((d) => d !== 'ws');
if (extraDeps.length) throw new Error(`服务器出现 ws 以外的依赖 ${extraDeps.join(',')}，发布脚本需要同步更新`);

// 收集
const outRoot = resolve(argv.out);
const dir = join(outRoot, stamp);
if (existsSync(dir)) throw new Error(`发布目录已存在：${dir}`);
mkdirSync(dir, { recursive: true });
const skip = (src) => /[\\/](test|data|node_modules[\\/]\.cache)([\\/]|$)/.test(relative(repo, src)) && !src.includes(`${sep}node_modules${sep}ws`);
cpSync(join(repo, 'apps', 'server', 'src'), join(dir, 'apps', 'server', 'src'), { recursive: true });
cpSync(join(repo, 'apps', 'server', 'deploy'), join(dir, 'apps', 'server', 'deploy'), { recursive: true });
cpSync(join(repo, 'apps', 'server', 'package.json'), join(dir, 'apps', 'server', 'package.json'));
mkdirSync(join(dir, 'packages', 'shared'), { recursive: true });
for (const f of readdirSync(join(repo, 'packages', 'shared'))) {
  if (f.endsWith('.mjs')) cpSync(join(repo, 'packages', 'shared', f), join(dir, 'packages', 'shared', f));
}
cpSync(join(repo, 'node_modules', 'ws'), join(dir, 'node_modules', 'ws'), { recursive: true, filter: (s) => !skip(s) });
mkdirSync(join(dir, 'wasm'), { recursive: true });
cpSync(SRC.wasm, join(dir, 'wasm', 'demo-core.wasm'));
cpSync(SRC.glue, join(dir, 'wasm', 'demo-core.mjs'));
mkdirSync(join(dir, 'web'), { recursive: true });
cpSync(SRC.html, join(dir, 'web', 'index.html'));
// 预压缩首页（服务器按 Accept-Encoding 优先返回 br，其次 gzip；见 apps/server/src/static.mjs）
const htmlBuf = readFileSync(SRC.html);
const brBuf = brotliCompressSync(htmlBuf, { params: { [zc.BROTLI_PARAM_QUALITY]: 11, [zc.BROTLI_PARAM_MODE]: zc.BROTLI_MODE_TEXT, [zc.BROTLI_PARAM_SIZE_HINT]: htmlBuf.length } });
const gzBuf = gzipSync(htmlBuf, { level: 9 });
writeFileSync(join(dir, 'web', 'index.html.br'), brBuf);
writeFileSync(join(dir, 'web', 'index.html.gz'), gzBuf);

// 2. 收集后再快照一次，确认期间没有被重建，且副本与来源相同
const after = snapshot();
for (const k of Object.keys(SRC)) {
  if (before[k].sha256 !== after[k].sha256 || before[k].mtime !== after[k].mtime) throw new Error(`${before[k].path} 在打包期间发生变化（别的任务正在构建），请稍后重试`);
}
const copies = { html: join(dir, 'web', 'index.html'), wasm: join(dir, 'wasm', 'demo-core.wasm'), glue: join(dir, 'wasm', 'demo-core.mjs') };
for (const [k, p] of Object.entries(copies)) if (fileSha(p) !== before[k].sha256) throw new Error(`副本 ${p} 与来源不同`);

// 清单
function walk(d) {
  const out = [];
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}
const git = (args) => {
  try { return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim(); } catch { return null; }
};
const dirtyPaths = (git(['status', '--porcelain', '--', 'apps/server', 'packages/shared']) ?? '').split('\n').filter(Boolean);
if (dirtyPaths.length && argv['require-clean']) throw new Error(`服务器相关文件有未提交改动：\n${dirtyPaths.join('\n')}`);
const manifest = {
  stamp,
  createdAt: new Date().toISOString(),
  git: { commit: git(['rev-parse', 'HEAD']), branch: git(['rev-parse', '--abbrev-ref', 'HEAD']), dirtyServerPaths: dirtyPaths },
  node: { builtWith: process.version, required: serverPkg.engines?.node ?? null },
  ws: wsPkg.version,
  sources: before,
  embeddedWasmSha256: embeddedSha,
  precompressed: { 'web/index.html.br': { bytes: brBuf.length, sha256: sha256(brBuf) }, 'web/index.html.gz': { bytes: gzBuf.length, sha256: sha256(gzBuf) } },
  layout: {
    entry: 'apps/server/src/index.mjs',
    staticDir: 'web', staticIndex: 'index.html',
    wasmPath: 'wasm/demo-core.wasm', wasmGlue: 'wasm/demo-core.mjs',
  },
  note: '服务器发布包：只含已有构建产物与源码，本脚本没有运行任何构建',
};
writeFileSync(join(dir, 'RELEASE.json'), `${JSON.stringify(manifest, null, 2)}\n`);
const files = walk(dir).map((p) => relative(dir, p).split(sep).join('/')).filter((p) => p !== 'SHA256SUMS').sort();
writeFileSync(join(dir, 'SHA256SUMS'), files.map((f) => `${fileSha(join(dir, f))}  ${f}`).join('\n') + '\n');

// 压缩包：在发布目录内以相对路径打包（避免 Windows 盘符被 GNU tar 当成远程主机）
const tarName = `danmaku-${stamp}.tar.gz`;
const tarPath = join(outRoot, tarName);
const r = spawnSync('tar', ['-czf', `../${tarName}`, '.'], { cwd: dir, stdio: 'inherit' });
if (r.status !== 0) throw new Error(`tar 失败（退出码 ${r.status}）`);
const tarSha = fileSha(tarPath);
writeFileSync(`${tarPath}.sha256`, `${tarSha}  ${tarName}\n`);

process.stdout.write(`${JSON.stringify({
  stamp, dir: relative(repo, dir).split(sep).join('/'), tarball: relative(repo, tarPath).split(sep).join('/'),
  tarballBytes: statSync(tarPath).size, tarballSha256: tarSha, files: files.length + 1,
  precompressedBytes: { br: brBuf.length, gzip: gzBuf.length }, html: before.html, wasm: before.wasm, glue: before.glue, embeddedWasmMatches: true, ws: wsPkg.version,
  gitCommit: manifest.git.commit, dirtyServerPaths: dirtyPaths.length,
}, null, 2)}\n`);
