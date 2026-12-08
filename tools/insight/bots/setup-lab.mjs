// 实验室准备：把学生模型经管理接口上传，并把 t1..t4 档位挂到该模型（不同混合比例），使推荐有 5 个臂可选。
// 只用于本地演练服务器；需要 ADMIN_TOKEN 环境变量。
// 用法：ADMIN_TOKEN=… node tools/insight/bots/setup-lab.mjs --server URL --model 路径.udnn [--mixes 250,500,750,1000] [--gen N] [--name 名]
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export async function setupLab({ server, token, modelPath, mixes = [250, 500, 750, 1000], gen = 0, name = 'lab' }) {
  const base = server.replace(/\/+$/, '');
  const bytes = readFileSync(modelPath);
  const up = await fetch(`${base}/api/admin/models?role=student&gen=${gen}&name=${encodeURIComponent(name)}`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' }, body: bytes,
  });
  const upJson = await up.json();
  if (up.status !== 201 && up.status !== 200) throw new Error(`上传模型失败：${up.status} ${JSON.stringify(upJson)}`);
  const tiers = ['t1', 't2', 't3', 't4'].map((id, i) => ({ id, studentModelHash: upJson.hash, mixPermille: mixes[i] }));
  const tr = await fetch(`${base}/api/admin/tiers`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ tiers }),
  });
  const trJson = await tr.json();
  if (tr.status !== 200) throw new Error(`设置档位失败：${tr.status} ${JSON.stringify(trJson)}`);
  return { model: upJson, tiers: trJson.tiers };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { values } = parseArgs({
    options: {
      server: { type: 'string', default: 'http://127.0.0.1:8080' },
      model: { type: 'string' },
      mixes: { type: 'string', default: '250,500,750,1000' },
      gen: { type: 'string', default: '0' },
      name: { type: 'string', default: 'lab' },
    },
  });
  if (!values.model) throw new Error('需要 --model');
  if (!process.env.ADMIN_TOKEN) throw new Error('需要 ADMIN_TOKEN 环境变量');
  const res = await setupLab({
    server: values.server, token: process.env.ADMIN_TOKEN, modelPath: values.model,
    mixes: values.mixes.split(',').map(Number), gen: Number(values.gen), name: values.name,
  });
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
}
