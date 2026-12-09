// AI 虚拟玩家灌数（第三环数据不足的对策，HANDOFF §9）：对指定服务器注册 isBot 玩家，按人格用同一份 Wasm 打完整对局，
// 录回放后走真实的 POST /api/runs（服务器复算）。每局前 GET /api/recommend 拿配方并照做；局后按人格隐藏的“偏好档位”
// 决定是否继续玩（已知答案，见 preferences.json），并用 botMeta.simulatedAt 模拟时间线。
// 这里产生的全部数据都是 AI 虚拟玩家数据：只走 isBot 账号，昵称带 AI 前缀，与真人数据严格分开。
//
// 用法（Git Bash）：
//   node tools/insight/bots/run-bots.mjs --server http://127.0.0.1:8080 --bots-per-persona 2 --games-per-bot 6 \
//        --max-ticks 10800 --concurrency 4 --out tools/insight/runs/dryrun/bots.ndjson
// 选项见 parseCli()；--help 打印说明。
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { bytesToBase64 } from '../../../packages/shared/replay.mjs';
import { DEFAULT_WASM_DIR, MIX_KEY, TICKS_PER_SEC, copyWasm, loadCore, personaList, playGame } from './play.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PREFS = join(here, 'preferences.json');
/** 服务器昵称只允许文字、数字、_-·. 与单个空格；“[AI]”被拒时退回这个前缀。 */
export const FALLBACK_NICK_PREFIX = 'AI·';

/** mulberry32：可复现的 [0,1) 随机数。 */
export function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const uniform = (rng, lo, hi) => lo + (hi - lo) * rng();

/** 继续玩的概率（已知答案）：p = max(pMin, pMatch − dropPerStep × |档位距离|)。 */
export function continueProb(prefs, personaName, tierId) {
  const p = prefs.personas[personaName];
  const m = prefs.continueModel;
  const d = tierDistance(prefs, p.prefTier, tierId);
  return Math.max(m.pMin, m.pMatch - m.dropPerStep * d);
}

export function tierDistance(prefs, a, b) {
  const ia = prefs.tiers.indexOf(a);
  const ib = prefs.tiers.indexOf(b);
  if (ia < 0 || ib < 0) throw new Error(`未知档位 ${a} / ${b}`);
  return Math.abs(ia - ib);
}

/** 中途弃局概率：人格基础值 + mismatchBonus × [档位距离 ≥ 2]。 */
export function abandonProb(prefs, personaName, tierId) {
  const base = prefs.personas[personaName].abandon;
  return Math.min(1, base + (tierDistance(prefs, prefs.personas[personaName].prefTier, tierId) >= 2 ? prefs.abandonModel.mismatchBonus : 0));
}

// ------------------------------------------------------------ HTTP（遇 429/503 按 retry-after 重试）
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Api {
  constructor(base, { log = () => {}, maxRetries = 8 } = {}) {
    this.base = base.replace(/\/+$/, '');
    this.log = log;
    this.maxRetries = maxRetries;
  }

  async request(method, path, { body, token, raw = false } = {}) {
    for (let attempt = 0; ; attempt++) {
      const headers = {};
      if (token) headers.authorization = `Bearer ${token}`;
      if (body !== undefined) headers['content-type'] = 'application/json';
      const res = await fetch(this.base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      if ((res.status === 429 || res.status === 503) && attempt < this.maxRetries) {
        const wait = Math.min(120, Number(res.headers.get('retry-after')) || 2);
        this.log(`${method} ${path} → ${res.status}，${wait} 秒后重试`);
        await res.arrayBuffer();
        await sleep(wait * 1000);
        continue;
      }
      if (raw) {
        const buf = new Uint8Array(await res.arrayBuffer());
        return { status: res.status, bytes: buf };
      }
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
      return { status: res.status, json, text };
    }
  }
}

/** 注册一个 isBot 玩家。先试 “[AI]” 前缀；服务器的昵称规则不接受方括号时退回 “AI·”。 */
export async function registerBot(api, prefix, name) {
  const tries = [`${prefix}${name}`];
  if (prefix !== FALLBACK_NICK_PREFIX) tries.push(`${FALLBACK_NICK_PREFIX}${name}`);
  let last = null;
  for (const nickname of tries) {
    const r = await api.request('POST', '/api/players', { body: { nickname: [...nickname].slice(0, 16).join(''), isBot: true } });
    if (r.status === 201) return { ...r.json, nicknameFallback: nickname !== tries[0] };
    last = r;
    if (r.json?.error?.code !== 'bad_nickname') break;
  }
  throw new Error(`注册机器人失败：${last?.status} ${last?.text}`);
}

// ------------------------------------------------------------ 主流程
/**
 * @param {object} o
 *   server, personas(名数组或 null=全部), botsPerPersona, gamesPerBot, concurrency, maxTicks, students, seed,
 *   prefsPath, wasmDir, out(NDJSON 路径或 null), nickPrefix, simStart(ms), log(fn)
 * @returns {Promise<{games:Array, bots:Array, summary:object}>}
 */
export async function runBots(o) {
  const log = o.log ?? ((m) => process.stderr.write(`[bots] ${m}\n`));
  const prefs = JSON.parse(readFileSync(o.prefsPath ?? DEFAULT_PREFS, 'utf8'));
  const api = new Api(o.server ?? 'http://127.0.0.1:8080', { log });
  const copy = copyWasm(o.wasmDir ?? DEFAULT_WASM_DIR);
  const core = await loadCore(copy.dir);
  const coreNames = personaList(core).map((p) => p.name);
  const wanted = o.personas?.length ? o.personas : Object.keys(prefs.personas);
  for (const n of wanted) {
    if (!coreNames.includes(n)) throw new Error(`核心没有人格 ${n}（有：${coreNames.join(',')}）`);
    if (!prefs.personas[n]) throw new Error(`preferences.json 没有人格 ${n}`);
  }
  if (o.out) {
    mkdirSync(dirname(resolve(o.out)), { recursive: true });
    writeFileSync(o.out, '');
  }
  const emit = (row) => { if (o.out) appendFileSync(o.out, `${JSON.stringify(row)}\n`); };

  const health = await api.request('GET', '/api/health');
  if (health.status !== 200) throw new Error(`服务器不可用：${health.status} ${health.text}`);
  let meta = (await api.request('GET', '/api/meta')).json;
  const patchParamsCache = new Map();
  const patchParams = async (version) => {
    if (version < 7) return [];
    if (!patchParamsCache.has(version)) {
      const list = (await api.request('GET', '/api/patches')).json ?? [];
      const p = list.find((x) => x.version === version);
      if (!p) throw new Error(`服务器补丁列表里没有 v${version}`);
      patchParamsCache.set(version, p.params);
    }
    return patchParamsCache.get(version);
  };
  const modelCache = new Map();
  const studentModel = async (hash) => {
    if (hash === null || hash === undefined) return null;
    if (!modelCache.has(hash)) {
      let entry = meta.models.student.find((m) => m.hash === hash);
      if (!entry) {
        meta = (await api.request('GET', '/api/meta')).json;
        entry = meta.models.student.find((m) => m.hash === hash);
      }
      if (!entry) throw new Error(`meta 里找不到学生模型 ${hash}`);
      const r = await api.request('GET', `/api/models/${entry.id}`, { raw: true });
      if (r.status !== 200) throw new Error(`下载模型 ${entry.id} 失败：${r.status}`);
      modelCache.set(hash, r.bytes);
    }
    return modelCache.get(hash);
  };
  const tierById = async (id) => {
    let t = meta.tiers.find((x) => x.id === id);
    if (!t) {
      meta = (await api.request('GET', '/api/meta')).json;
      t = meta.tiers.find((x) => x.id === id);
    }
    if (!t) throw new Error(`档位 ${id} 不在 meta.tiers 里`);
    return t;
  };

  // 机器人名单：人格 × 每人格 botsPerPersona 个
  const bots = [];
  const botsPer = o.botsPerPersona ?? 1;
  wanted.forEach((persona, pi) => {
    for (let k = 0; k < botsPer; k++) {
      bots.push({ index: bots.length, persona, label: prefs.personas[persona].label, prefTier: prefs.personas[persona].prefTier, k, pi });
    }
  });
  const baseSeed = (o.seed ?? 20261209) >>> 0;
  const simStart = o.simStart ?? Date.parse('2026-12-01T10:00:00+08:00');
  const games = [];
  const t0 = Date.now();
  let simMs = 0;
  const nickPrefix = { requested: o.nickPrefix ?? '[AI]', current: o.nickPrefix ?? '[AI]' };

  // 资源看门：--guard-file 指向的文件内容为 PAUSE 时暂停（由 vps-watch.sh 依据 VPS 资源写入），直到变回 OK
  const guard = async () => {
    if (!o.guardFile) return;
    let warned = false;
    for (;;) {
      let st = 'OK';
      try { st = readFileSync(o.guardFile, 'utf8').trim().split(/\s+/)[0] || 'OK'; } catch { /* 文件不存在视为 OK */ }
      if (st !== 'PAUSE') return;
      if (!warned) { log('看门文件要求暂停（VPS 资源/状态异常），等待恢复'); warned = true; }
      await sleep(5000);
    }
  };

  async function runBot(bot) {
    const rng = prng((baseSeed ^ Math.imul(bot.index + 1, 0x9e3779b1)) >>> 0);
    // 服务器拒绝过“[AI]”后直接用退回前缀：线上每 IP 注册有限流，失败的注册请求同样消耗令牌
    const reg = await registerBot(api, nickPrefix.current, `${bot.label}${o.nameTag ?? ''}${String(bot.k + 1).padStart(2, '0')}`);
    if (reg.nicknameFallback) nickPrefix.current = FALLBACK_NICK_PREFIX;
    bot.playerId = reg.playerId;
    bot.nickname = reg.nickname;
    bot.nicknameFallback = nickPrefix.requested !== FALLBACK_NICK_PREFIX && !String(reg.nickname).startsWith(nickPrefix.requested);
    // 每个机器人的虚拟时钟错开，避免全部同一时刻开局
    let clock = simStart + Math.floor(uniform(rng, 0, 8 * 3600e3));
    for (let g = 0; g < (o.gamesPerBot ?? 1); g++) {
      await guard();
      // 每日一考：该人格的前 dailyBots 个机器人的第 0 局按 meta.daily 声明打（固定种子/档位/场地，服务器白名单校验）
      const isDaily = g === 0 && bot.k < (o.dailyBots ?? 0);
      let rec;
      let tier;
      if (isDaily) {
        meta = (await api.request('GET', '/api/meta')).json;
        tier = meta.daily.tier;
        rec = { json: { arm: 'daily', tier: tier.id, mix: tier.mixPermille, persona: null } };
      } else if (o.forceTier) {
        // 强制档位（NN 档位复算验证用）：不调推荐，不挂接推荐
        tier = await tierById(o.forceTier);
        rec = { json: { arm: `forced:${tier.id}`, tier: tier.id, mix: tier.mixPermille, persona: null } };
      } else {
        rec = await api.request('GET', '/api/recommend', { token: reg.token });
        if (rec.status !== 200) throw new Error(`推荐失败：${rec.status} ${rec.text}`);
        tier = await tierById(rec.json.tier);
        if (tier.mixPermille !== rec.json.mix) throw new Error(`推荐 mix ${rec.json.mix} 与档位表 ${tier.mixPermille} 不一致`);
      }
      const patchVersion = meta.patch?.version ?? 6;
      const pParams = await patchParams(patchVersion);
      const model = await studentModel(tier.studentModelHash);
      const seedLo = isDaily ? meta.daily.seedLo : Math.floor(rng() * 0x100000000) >>> 0;
      const seedHi = isDaily ? meta.daily.seedHi : Math.floor(rng() * 0x100000000) >>> 0;
      const maxTicks = o.maxTicks ?? 10800;
      const quit = !o.noQuit && rng() < abandonProb(prefs, bot.persona, tier.id);
      const quitTick = quit
        ? Math.floor(uniform(rng, prefs.abandonModel.minTick, Math.max(prefs.abandonModel.minTick + 1, maxTicks * prefs.abandonModel.maxFrac)))
        : undefined;
      const s0 = Date.now();
      const played = playGame(core, {
        persona: bot.persona, seedLo, seedHi, students: o.students ?? 3, fieldW: 960, fieldH: 720,
        patchVersion, patchParams: pParams, tier, studentModel: model, maxTicks, quitTick: isDaily ? undefined : quitTick,
        mode: isDaily ? 'daily' : 'standard', ...(isDaily ? { students: meta.daily.students } : {}),
      });
      simMs += Date.now() - s0;
      const ticks = played.summary.tick;
      const simulatedStart = clock;
      const simulatedAt = simulatedStart + Math.round((ticks / TICKS_PER_SEC) * 1000);
      const body = {
        header: played.replay.header,
        replay: bytesToBase64(played.replay.body),
        botMeta: { persona: bot.persona, simulatedAt },
      };
      const u0 = Date.now();
      const up = await api.request('POST', '/api/runs', { body, token: reg.token });
      const uploadMs = Date.now() - u0;
      // 继续与否：已知答案（偏好档位 vs 实际配方）；弃局后同样按概率决定是否立刻再开
      const pCont = continueProb(prefs, bot.persona, tier.id);
      const continued = rng() < pCont;
      const gm = prefs.gapModel;
      const gapMs = continued
        ? Math.round(uniform(rng, gm.continueMinSec, gm.continueMaxSec) * 1000)
        : Math.round(uniform(rng, gm.stopMinMin, gm.stopMaxMin) * 60000);
      clock = simulatedAt + gapMs;
      const row = {
        bot: bot.index, playerId: bot.playerId, nickname: bot.nickname, persona: bot.persona, label: bot.label,
        prefTier: bot.prefTier, game: g, arm: rec.json.arm, tier: tier.id, mix: tier.mixPermille,
        recommendPersona: rec.json.persona?.name ?? null, seedLo, seedHi, ticks, kills: played.summary.kills,
        outcome: played.replay.header.outcome, quit: played.quit, truncated: played.truncated,
        pContinue: pCont, continued, lastGame: g === (o.gamesPerBot ?? 1) - 1, simulatedStart, simulatedAt, nextGapMs: gapMs,
        mode: isDaily ? 'daily' : 'standard', uploadMs, counted: up.json?.counted ?? null, countedReason: up.json?.countedReason ?? null,
        killsMatch: up.status === 200 ? up.json?.kills === played.summary.kills : null,
        status: up.status, runId: up.json?.runId ?? null, verified: up.json?.verified ?? false,
        serverKills: up.json?.kills ?? null, serverPersona: up.json?.persona?.name ?? null,
        error: up.status === 200 ? null : (up.json?.error ?? up.text),
      };
      games.push(row);
      emit(row);
      if (up.status !== 200) log(`上传失败 bot=${bot.index} game=${g}：${up.status} ${up.text}`);
      if (o.paceMs) await sleep(o.paceMs);
    }
  }

  // 并发：同时推进 concurrency 个机器人（对局模拟是同步的，单线程；并发只让上传与复算重叠）
  const queue = [...bots];
  const workers = Array.from({ length: Math.max(1, o.concurrency ?? 2) }, async () => {
    while (queue.length) await runBot(queue.shift());
  });
  try {
    await Promise.all(workers);
  } finally {
    copy.cleanup();
  }
  const ok = games.filter((g) => g.status === 200);
  const summary = {
    bots: bots.length, games: games.length, uploaded: ok.length, failed: games.length - ok.length,
    verified: ok.filter((g) => g.verified).length,
    dead: ok.filter((g) => g.outcome === 'dead').length, quit: ok.filter((g) => g.quit).length,
    truncated: ok.filter((g) => g.truncated).length,
    continuedRate: games.length ? games.filter((g) => g.continued).length / games.length : 0,
    nicknameFallback: bots.some((b) => b.nicknameFallback),
    simSeconds: simMs / 1000, wallSeconds: (Date.now() - t0) / 1000,
    armCounts: Object.fromEntries([...new Set(games.map((g) => g.arm))].sort().map((a) => [a, games.filter((g) => g.arm === a).length])),
    note: 'AI 虚拟玩家数据（isBot），不是真人数据',
  };
  return { games, bots: bots.map(({ index, persona, label, prefTier, playerId, nickname }) => ({ index, persona, label, prefTier, playerId, nickname })), summary };
}

export function parseCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      server: { type: 'string', default: 'http://127.0.0.1:8080' },
      personas: { type: 'string', default: '' },
      'bots-per-persona': { type: 'string', default: '1' },
      'games-per-bot': { type: 'string', default: '8' },
      concurrency: { type: 'string', default: '2' },
      'max-ticks': { type: 'string', default: '10800' },
      students: { type: 'string', default: '3' },
      seed: { type: 'string', default: '20261209' },
      prefs: { type: 'string', default: DEFAULT_PREFS },
      'wasm-dir': { type: 'string', default: DEFAULT_WASM_DIR },
      out: { type: 'string', default: '' },
      'summary-out': { type: 'string', default: '' },
      'nick-prefix': { type: 'string', default: '[AI]' },
      'sim-start': { type: 'string', default: '2026-12-01T10:00:00+08:00' },
      tier: { type: 'string', default: '' },
      'daily-bots': { type: 'string', default: '0' },
      'pace-ms': { type: 'string', default: '0' },
      'guard-file': { type: 'string', default: '' },
      'no-quit': { type: 'boolean', default: false },
      'name-tag': { type: 'string', default: '' },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) return null;
  const int = (k) => {
    const v = Number(values[k]);
    if (!Number.isInteger(v) || v < 0) throw new Error(`--${k} 必须是非负整数`);
    return v;
  };
  return {
    server: values.server, personas: values.personas ? values.personas.split(',').map((s) => s.trim()).filter(Boolean) : null,
    botsPerPersona: int('bots-per-persona'), gamesPerBot: int('games-per-bot'), concurrency: int('concurrency'),
    maxTicks: int('max-ticks'), students: int('students'), seed: int('seed'), prefsPath: values.prefs,
    wasmDir: values['wasm-dir'], out: values.out || null, summaryOut: values['summary-out'] || null,
    nickPrefix: values['nick-prefix'], simStart: Date.parse(values['sim-start']),
    forceTier: values.tier || null, dailyBots: int('daily-bots'), paceMs: int('pace-ms'), guardFile: values['guard-file'] || null, noQuit: values['no-quit'], nameTag: values['name-tag'],
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseCli(process.argv.slice(2));
  if (!opts) {
    process.stdout.write(`用法：node tools/insight/bots/run-bots.mjs [--server URL] [--personas brute,control,…]
  [--bots-per-persona N] [--games-per-bot N] [--concurrency N] [--max-ticks N] [--students N] [--seed N]
  [--prefs preferences.json] [--wasm-dir 目录] [--out bots.ndjson] [--summary-out summary.json] [--nick-prefix "[AI]"]
  [--sim-start ISO 时间]
  [--tier t2]            强制档位（NN 档位复算验证；不调 /api/recommend）
  [--daily-bots K]       每个人格前 K 个机器人的第 0 局打当日每日一考（meta.daily 声明；其余局为 standard）
  [--pace-ms N]          每局上传后等待毫秒数（线上灌数建议 ≥ 2500，串行 --concurrency 1）
  [--name-tag L]         昵称里人格标签后插入的标记（如 AI·莽夫L01，与别的批次的机器人区分）
  [--no-quit]            关闭虚拟弃局（NN 复算验证要完整对局）
  [--guard-file 路径]    内容为 PAUSE 时暂停（配合 vps-watch.sh）
全部是 AI 虚拟玩家（isBot）数据。\n`);
    process.exit(0);
  }
  const res = await runBots(opts);
  if (opts.summaryOut) writeFileSync(opts.summaryOut, `${JSON.stringify({ summary: res.summary, bots: res.bots }, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(res.summary, null, 2)}\n`);
  if (res.summary.failed > 0) process.exitCode = 1;
}

export { MIX_KEY };
