// 把 models/*.udnn 以 base64 写进 models/embedded.json（契约 §6.2）。
// vite 与 esbuild（单文件构建）都能原生打包 JSON，因此网页只导入 embedded.json，
// 不依赖任何构建插件读取二进制文件。
//
// 用法：node apps/web/src/content/embed-models.mjs        （重新生成；内容不变时不写盘）
//       node apps/web/src/content/embed-models.mjs --check（只校验是否同步，不同步时退出码 1）
// apps/web/vite.config.ts 在 `vite build` 开始时自动调用一次；根 `npm run build` 先跑 vite 再跑单文件构建，
// 因此训练/平衡任务只需把 .udnn 放进 models/、更新 tiers.json 的 studentModelHash，再执行构建。
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
export const MODELS_DIR = path.join(here, 'models');
export const EMBEDDED_JSON = path.join(MODELS_DIR, 'embedded.json');
const UDNN_MAGIC = 0x4e4e4455;

/** FNV-1a 32 位（与 packages/core/ai/nn_policy.c 的模型哈希相同）。 */
export function fnv1a(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** 生成 embedded.json 的文本（确定性：按文件名排序，固定键序）。 */
export function buildEmbeddedJson(dir = MODELS_DIR) {
  const files = existsSync(dir) ? readdirSync(dir).filter((name) => name.toLowerCase().endsWith('.udnn')).sort() : [];
  const models = files.map((file) => {
    const bytes = readFileSync(path.join(dir, file));
    if (bytes.length < 68) throw new Error(`${file}: 不是 UDNN1 文件（过短）`);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) !== UDNN_MAGIC || view.getUint32(4, true) !== 1) throw new Error(`${file}: UDNN1 魔数或版本不符`);
    const role = view.getUint32(8, true);
    if (role !== 0 && role !== 1) throw new Error(`${file}: role=${role} 非法`);
    return { file, role, bytes: bytes.length, hash: fnv1a(bytes), base64: bytes.toString('base64') };
  });
  return `${JSON.stringify({ format: 'udnn-embedded-1', models }, null, 1)}\n`;
}

/** 重新生成；返回 {changed, count}。 */
export function embedModels(dir = MODELS_DIR, out = EMBEDDED_JSON) {
  const text = buildEmbeddedJson(dir);
  const old = existsSync(out) ? readFileSync(out, 'utf8') : '';
  const changed = old !== text;
  if (changed) writeFileSync(out, text, 'utf8');
  return { changed, count: JSON.parse(text).models.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    const synced = existsSync(EMBEDDED_JSON) && readFileSync(EMBEDDED_JSON, 'utf8') === buildEmbeddedJson();
    console.log(JSON.stringify({ synced }));
    if (!synced) process.exitCode = 1;
  } else {
    console.log(JSON.stringify(embedModels()));
  }
}
