// 实验室准备：把学生模型经管理接口上传，并把 t1..t4 档位挂到该模型（不同混合比例），使推荐有 5 个臂可选。
// 只用于本地演练服务器；需要 ADMIN_TOKEN 环境变量。
// 用法：ADMIN_TOKEN=… node tools/insight/bots/setup-lab.mjs --server URL --model 路径.udnn [--mixes 250,500,750,1000] [--gen N] [--name 名]
import { readFileSync, readdirSync } from 'node:fs';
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

/**
 * 线上同款档位：把 apps/web/src/content/models/*.udnn 全部上传，再按 content/tiers.json 的 {id,studentModelHash,mixPermille} 设档
 * （t1..t4 各自一个训练出的学生模型，混合比例 1000），使本机实验室服务器的配方臂与线上一致。
 */
export async function setupLabLive({ server, token, contentDir }) {
  const base = server.replace(/\/+$/, '');
  const tiersDoc = JSON.parse(readFileSync(resolve(contentDir, 'tiers.json'), 'utf8'));
  const tierList = Array.isArray(tiersDoc) ? tiersDoc : tiersDoc.tiers;
  const uploaded = [];
  for (const f of readdirSync(resolve(contentDir, 'models')).filter((x) => x.endsWith('.udnn')).sort()) {
    const up = await fetch(`${base}/api/admin/models?role=student&gen=0&name=${encodeURIComponent(f.replace(/\.udnn$/, ''))}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
      body: readFileSync(resolve(contentDir, 'models', f)),
    });
    const j = await up.json();
    if (up.status !== 201 && up.status !== 200) throw new Error(`上传模型 ${f} 失败：${up.status} ${JSON.stringify(j)}`);
    uploaded.push({ file: f, hash: j.hash });
  }
  const tiers = tierList.filter((t) => t.studentModelHash !== null).map((t) => ({ id: t.id, studentModelHash: t.studentModelHash, mixPermille: t.mixPermille }));
  for (const t of tiers) if (!uploaded.some((u) => u.hash === t.studentModelHash)) throw new Error(`档位 ${t.id} 的模型哈希 ${t.studentModelHash} 没有对应的 .udnn`);
  const tr = await fetch(`${base}/api/admin/tiers`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ tiers }),
  });
  const trJson = await tr.json();
  if (tr.status !== 200) throw new Error(`设置档位失败：${tr.status} ${JSON.stringify(trJson)}`);
  return { models: uploaded, tiers: trJson.tiers };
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
      'content-dir': { type: 'string', default: '' },
    },
  });
  if (!process.env.ADMIN_TOKEN) throw new Error('需要 ADMIN_TOKEN 环境变量');
  if (values['content-dir']) {
    const res = await setupLabLive({ server: values.server, token: process.env.ADMIN_TOKEN, contentDir: values['content-dir'] });
    process.stdout.write(`${JSON.stringify(res, null, 2)}
`);
    process.exit(0);
  }
  if (!values.model) throw new Error('需要 --model（或 --content-dir apps/web/src/content 使用线上同款档位）');
  const res = await setupLab({
    server: values.server, token: process.env.ADMIN_TOKEN, modelPath: values.model,
    mixes: values.mixes.split(',').map(Number), gen: Number(values.gen), name: values.name,
  });
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
}
