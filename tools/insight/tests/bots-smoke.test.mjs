// 冒烟：本地临时服务器（真实 Wasm 复算）+ 1 个人格 1 局的 AI 虚拟玩家灌数。
// 运行：node --test tools/insight/tests/bots-smoke.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_WASM_DIR, copyWasm } from '../bots/play.mjs';
import { startLabServer } from '../bots/local-server.mjs';
import { runBots } from '../bots/run-bots.mjs';

const haveWasm = existsSync(join(DEFAULT_WASM_DIR, 'demo-core.wasm'));
const skip = haveWasm ? false : '没有 apps/web/public/wasm/demo-core.wasm（先运行 npm.cmd run build:wasm）';

test('机器人冒烟：1 个人格 1 局 → POST /api/runs 复算通过 → 导出带 isBot 与 botMeta', { skip }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'insight-smoke-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const copy = copyWasm(DEFAULT_WASM_DIR, data);
  const ADMIN = 'smoke-admin-token';
  const { app, url } = await startLabServer({ DATA_DIR: data, ADMIN_TOKEN: ADMIN, WASM_PATH: copy.wasmPath, BANDIT_SEED: '1' },
    { deps: { log: () => {} } });
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const res = await runBots({
    server: url, personas: ['ring_fan'], botsPerPersona: 1, gamesPerBot: 1, concurrency: 1, maxTicks: 1200,
    wasmDir: data, seed: 7, log: () => {},
  });
  assert.equal(res.summary.games, 1);
  assert.equal(res.summary.failed, 0, JSON.stringify(res.games));
  const g = res.games[0];
  assert.equal(g.status, 200);
  assert.equal(g.verified, true);
  assert.equal(g.serverKills, g.kills, '复算击倒数与本地一致');
  assert.equal(g.persona, 'ring_fan');

  const exp = await fetch(`${url}/api/admin/export`, { headers: { authorization: `Bearer ${ADMIN}` } });
  assert.equal(exp.status, 200);
  const rows = (await exp.text()).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].isBot, true);
  assert.equal(rows[0].botMeta.persona, 'ring_fan');
  assert.equal(rows[0].botMeta.simulatedAt, g.simulatedAt);
  assert.equal(rows[0].session.clock, 'simulated');
  assert.ok(rows[0].nickname.startsWith('AI'), rows[0].nickname);
  assert.equal(rows[0].recipe.tier, g.tier);
  assert.ok(rows[0].features.ringShare > 0.8, `桃李控的桃李苑能量占比应高：${rows[0].features.ringShare}`);
  // 真人榜不含机器人
  const board = await fetch(`${url}/api/insight`);
  const ins = await board.json();
  assert.equal(ins.humanRuns, 0);
  assert.equal(ins.botRuns, 1);
  t.diagnostic(`局长 ${g.ticks} tick，击倒 ${g.kills}，配方 ${g.arm}，昵称 ${rows[0].nickname}`);
});
