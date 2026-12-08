// 测试夹具：临时数据目录里启动完整服务，提供 JSON 请求、造回放、造 UDNN 模型等辅助。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Buffer } from 'node:buffer';
import { loadConfig } from '../../src/config.mjs';
import { createApp } from '../../src/app.mjs';
import { encodeReplayBody } from '../../src/replay-format.mjs';
import { dailyDate, dailySeed } from '../../src/gpa.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const FAKE_VERIFIER = join(here, 'fake-verifier.mjs');
export const ADMIN = 'test-admin-token-1234';

/** 启动服务。overrides 覆盖 config；deps 覆盖 now/rng/verifier。 */
export async function startServer({ overrides = {}, deps = {}, env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'danmaku-test-'));
  const staticDir = join(dir, 'static');
  const config = loadConfig(
    { DATA_DIR: join(dir, 'data'), STATIC_DIR: staticDir, ADMIN_TOKEN: ADMIN, ...env },
    {
      port: 0, host: '127.0.0.1', verifierModule: FAKE_VERIFIER, verifyTimeoutMs: 1500, banditSeed: 12345,
      // 测试默认放宽限流，限流专项测试自行覆盖
      rateLimits: {
        ipGeneral: { capacity: 100000, refillPerSec: 100000 },
        tokenGeneral: { capacity: 100000, refillPerSec: 100000 },
        ipRuns: { capacity: 100000, refillPerSec: 100000 },
        tokenRuns: { capacity: 100000, refillPerSec: 100000 },
        ipPlayers: { capacity: 100000, refillPerSec: 100000 },
        ipWs: { capacity: 100000, refillPerSec: 100000 },
      },
      ...overrides,
    },
  );
  const app = createApp(config, { log: () => {}, ...deps });
  const addr = await app.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const ctx = {
    app, base, dir, staticDir, config,
    wsUrl: `ws://127.0.0.1:${addr.port}/ws`,
    async close() {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    },
    async req(method, path, { body, token, raw, headers = {} } = {}) {
      const h = { ...headers };
      if (token) h.authorization = `Bearer ${token}`;
      let payload;
      if (raw !== undefined) payload = raw;
      else if (body !== undefined) {
        payload = JSON.stringify(body);
        h['content-type'] = 'application/json';
      }
      const res = await fetch(base + path, { method, headers: h, body: payload });
      const buf = Buffer.from(await res.arrayBuffer());
      let json = null;
      if ((res.headers.get('content-type') ?? '').includes('application/json')) json = JSON.parse(buf.toString('utf8'));
      return { status: res.status, headers: res.headers, json, buf, text: buf.toString('utf8') };
    },
    async newPlayer(nickname = '测试同学', extra = {}) {
      const r = await ctx.req('POST', '/api/players', { body: { nickname, ...extra } });
      if (r.status !== 201) throw new Error(`createPlayer failed: ${r.status} ${r.text}`);
      return r.json;
    },
  };
  return ctx;
}

/** 造回放 body：ticks 个 tick，前半段向右移动，并在若干 tick 发出各招。 */
export function makeReplayBytes(ticks = 600) {
  const half = Math.floor(ticks / 2);
  const runs = [
    { count: half, moveX: 1, moveY: 0 },
    { count: 1, moveX: 1, moveY: 0, attacks: 1, aimX: 1, aimY: 0, aimValid: 1 },
    { count: 1, moveX: 0, moveY: 0, attacks: 2, aimX: 1, aimY: 0, aimValid: 1 },
    { count: ticks - half - 2, moveX: 0, moveY: 0 },
  ];
  return encodeReplayBody(runs);
}

/** 各模式合法的默认 flags（rules.mjs）：classic 0；standard/daily 强化；duel 强化+增援；其余 0。 */
export const MODE_FLAGS = { classic: 0, standard: 1, daily: 1, duel: 3, tutorial: 0, gallery: 0 };

export function makeRun({
  mode = 'standard', ticks = 600, kills = 5, outcome = 'dead', seedLo = 1, seedHi = 2, patchVersion = 6,
  configHash = 0xabc, flags = MODE_FLAGS[mode] ?? 0, studentModelHash = 0, bossModelHash = 0, fieldW = 960, fieldH = 720,
  params,
} = {}) {
  const bytes = makeReplayBytes(ticks);
  return {
    header: {
      v: 1, mode, seedLo, seedHi, students: 3, fieldW, fieldH, flags, patchVersion, configHash,
      studentModelHash, bossModelHash, ticks, endStatus: outcome === 'dead' ? 2 : 0, clientKills: kills, outcome,
      ...(params ? { params } : {}),
    },
    replay: Buffer.from(bytes).toString('base64'),
    bytes,
  };
}

/** 造“每日一考”的一局（种子取当前服务器日期）。 */
export function makeDailyRun(opts = {}) {
  const seed = dailySeed(dailyDate(Date.now()));
  return makeRun({ mode: 'daily', seedLo: seed.seedLo, seedHi: seed.seedHi, ...opts });
}

/** 造合法的 UDNN1 字节（obsDim→hidden→1 个头），权重取确定性小数。 */
export function makeUdnn({ role = 0, obsDim = 4, hidden = 3, head = 2, fill = 0.1 } = {}) {
  const words = 17;
  const floats = hidden * obsDim + hidden + head * hidden + head;
  const buf = new ArrayBuffer((words + floats) * 4);
  const dv = new DataView(buf);
  const w = (i, v) => dv.setUint32(i * 4, v, true);
  w(0, 0x4e4e4455); w(1, 1); w(2, role); w(3, 1); w(4, obsDim); w(5, 1); w(6, hidden);
  w(9, 1); w(10, head);
  for (let i = 0; i < floats; i++) dv.setFloat32((words + i) * 4, fill + i * 0.001, true);
  return new Uint8Array(buf);
}
