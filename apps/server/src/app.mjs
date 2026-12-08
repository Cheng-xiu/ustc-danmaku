// 应用装配：HTTP 路由、鉴权、限流、WS 升级、优雅退出。业务逻辑在各专门模块里。
import http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { Store, DuplicateRunError } from './store.mjs';
import {
  HttpError, clientIp, errorBody, getBearer, readBody, readJson, sendError, sendJson,
} from './http.mjs';
import { createRateLimits } from './ratelimit.mjs';
import { dailyDate, gpaHundredths, isValidDate } from './gpa.mjs';
import {
  MODES, decodeBase64Strict, queryInt, validateBotMeta, validateHeader, validateNickname,
} from './validate.mjs';
import { canonicalBodyBytes, decodeReplayBody, isIdleInput } from './replay-format.mjs';
import { VerifierPool } from './verifier.mjs';
import {
  computeRunFeatures, normalizeExtStats, updateProfile, updateSession, sessionFeatures,
} from './features.mjs';
import { createPrng } from './bandit.mjs';
import { Recommender, nearestPersona } from './recommend.mjs';
import { fnv1a32, loadParamTable, validatePatchParams, validateUdnn } from './models.mjs';
import { StaticSite } from './static.mjs';
import { DuelHub } from './duel.mjs';
import {
  DEFAULT_TIERS, effectiveTiers, loadTiersFile, runRecipe, validateTiers,
} from './tiers.mjs';
import { dailyDeclaration, dailyRulesKey, resolveRunRules } from './rules.mjs';

const sha256hex = (s) => createHash('sha256').update(s).digest('hex');
const b64 = (u8) => Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('base64');
const LEADERBOARD_MODES = ['daily', 'duel'];

/** 解析请求目标；只接受以 / 开头的 origin-form，避免 "//" 之类被当成协议相对 URL 而抛出 TypeError（原先返回 500）。 */
function parseRequestUrl(target) {
  if (typeof target !== 'string' || !target.startsWith('/')) throw new HttpError(400, 'bad_url', '请求路径无效');
  try {
    return new URL(`http://localhost${target}`);
  } catch {
    throw new HttpError(400, 'bad_url', '请求路径无效');
  }
}

/** 路径参数解码；畸形的百分号编码按 400 处理（原先 URIError 变成 500）。 */
function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    throw new HttpError(400, 'bad_url', '路径参数编码无效');
  }
}

/**
 * 复算结果与客户端自报的交叉核对。不符返回拒绝原因，相符返回 null。
 * 配置哈希只比复算器给出的“初始”哈希（result.configHash）：扩展状态里的 configHash 是终局值，选强化后会变。
 * 模型哈希比复算器给出的值与扩展状态里的槽哈希（整局不变）。
 */
export function crossCheck(header, result, ext) {
  if (result.ticks !== header.ticks) return 'ticks_mismatch';
  if (result.kills !== header.clientKills) return 'result_mismatch';
  if (result.endStatus !== header.endStatus) return 'result_mismatch';
  const differs = (a, b) => a !== undefined && a !== null && a >>> 0 !== b;
  if (differs(result.configHash, header.configHash)) return 'config_hash_mismatch';
  for (const src of [result, ext]) {
    if (src && (differs(src.studentModelHash, header.studentModelHash) || differs(src.bossModelHash, header.bossModelHash))) {
      return 'model_hash_mismatch';
    }
  }
  return null;
}

/**
 * 去重指纹：只取决定“这是哪一局”的内容——种子、学生数、场地、flags、补丁号、配置哈希、模型哈希与规范化后的逐 tick 输入。
 * 不含 mode、outcome、clientKills、params 等客户端可自由改写而不影响复算结果的字段，也不含回放体的原始字节
 * （游程切分与无效字段可以有多种写法）。
 * 去重口径（H3 修订）：库里按 (playerId, 指纹) 唯一——同一玩家重复上传同一局 409；不同玩家的同指纹局都可入库
 * （同一每日考题全程不操作的局对所有人天然相同）。为了不让别人的公开回放（GET /api/runs/:id）被“搬运”上榜，
 * 别的玩家已传过同指纹、且有实际操作的局照常入库但不入榜（countedReason 'copied_replay'）。
 */
export function runFingerprint(header, runs) {
  const identity = [
    'fp2', header.seedLo, header.seedHi, header.students, header.fieldW, header.fieldH, header.flags,
    header.patchVersion, header.configHash, header.studentModelHash, header.bossModelHash,
  ];
  return createHash('sha256').update(JSON.stringify(identity)).update('\0').update(canonicalBodyBytes(runs)).digest('hex');
}

/**
 * @param {ReturnType<import('./config.mjs').loadConfig>} config
 * @param {{now?:()=>number, rng?:()=>number, verifier?:{verify:Function, close:Function, pending?:number}, log?:Function}} [deps]
 */
export function createApp(config, deps = {}) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m) => console.error(`[server] ${m}`));
  const store = new Store(config.dbPath);
  const limits = createRateLimits(config.rateLimits, now);
  const verifier = deps.verifier ?? new VerifierPool({
    modulePath: config.verifierModule,
    workerData: { wasmPath: config.wasmPath, gluePath: config.wasmGluePath },
    timeoutMs: config.verifyTimeoutMs,
    maxQueue: config.verifyMaxQueue,
    idleMs: config.verifierIdleMs,
  });
  // ------------------------------------------------------------ 档位（契约 §6.1）与每日一考声明
  let fileTiers = null;
  try {
    fileTiers = loadTiersFile(config.tiersPath);
  } catch (e) {
    log(`档位文件 ${config.tiersPath} 无效，使用内置默认：${e.message}`);
  }
  if (config.tiers) fileTiers = validateTiers(config.tiers); // 测试或嵌入方可在 overrides 里直接给档位表
  const getTiers = () => effectiveTiers({ store, fileTiers });
  const tierById = (id) => getTiers().find((t) => t.id === id) ?? { ...DEFAULT_TIERS[0] };
  const currentPatchVersion = () => store.latestPatch()?.version ?? 6;
  /** 某日的每日一考声明：固定 flags、学生数、档位（上传白名单的依据，也是 /api/meta 的 daily）。 */
  const dailyDecl = (date) => dailyDeclaration({
    date, tier: tierById(config.dailyTier), students: config.dailyStudents, patchVersion: currentPatchVersion(),
  });
  /** 当前每日榜的规则键：补丁、flags、学生数、学生模型、混合比例、场地都相同才算“同一版规则”。 */
  const currentDailyRulesKey = () => dailyRulesKey(dailyDecl(dailyDate(now())));

  const recommender = new Recommender({
    store, config, rng: deps.rng ?? createPrng(config.banditSeed), now, getTiers,
  });
  let paramTable = null;
  try {
    paramTable = loadParamTable(config.paramTablePath);
  } catch (e) {
    log(`参数表读取失败，补丁将只做类型校验：${e.message}`);
  }
  const site = new StaticSite({ dir: config.staticDir, index: config.staticIndex });
  const startedAt = now();
  const runBodyLimit = Math.ceil((config.replayMaxBytes * 4) / 3) + 8192;
  const adminHash = config.adminToken ? createHash('sha256').update(config.adminToken).digest() : null;

  const hub = new DuelHub({
    config, store, now, log,
    getPatchVersion: currentPatchVersion,
    getTier: () => tierById(config.duelTier),
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2048, perMessageDeflate: false });

  // ------------------------------------------------------------ 鉴权与限流
  function takeOrThrow(limiter, key, cost = 1) {
    const r = limiter.take(key, cost);
    if (!r.ok) {
      const e = new HttpError(429, 'rate_limited', '请求过于频繁，请稍后再试', { retryAfterSec: r.retryAfterSec });
      e.headers['retry-after'] = String(r.retryAfterSec);
      throw e;
    }
  }

  function playerFromRequest(req, { required }) {
    const token = getBearer(req);
    if (!token) {
      if (required) throw new HttpError(401, 'unauthorized', '需要在 Authorization 头里带上玩家令牌（Bearer）');
      return null;
    }
    const hash = sha256hex(token);
    const player = store.playerByTokenHash(hash);
    if (!player) {
      if (required) throw new HttpError(401, 'unauthorized', '令牌无效');
      return null;
    }
    player.tokenHash = hash;
    return player;
  }

  function requireAdmin(req, ip) {
    if (!adminHash) throw new HttpError(403, 'admin_disabled', '管理接口未启用');
    if (limits.ipAdminFail.blocked(ip)) takeOrThrow(limits.ipAdminFail, ip, 1);
    const token = getBearer(req);
    const ok = token !== null && timingSafeEqual(createHash('sha256').update(token).digest(), adminHash);
    if (!ok) {
      takeOrThrow(limits.ipAdminFail, ip, 1);
      throw new HttpError(403, 'forbidden', '管理令牌无效');
    }
  }

  // ------------------------------------------------------------ 公共读取
  const dailyInfo = () => dailyDecl(dailyDate(now()));

  function modelEntry(m) {
    return { id: m.id, gen: m.gen, name: m.name, hash: m.hash, size: m.size, createdAt: m.created_at };
  }

  function metaBody() {
    const latest = store.latestPatch();
    const all = store.listModels();
    return {
      serverTime: now(),
      patch: latest ? { version: latest.version, name: latest.name, createdAt: latest.createdAt } : null,
      models: {
        student: all.filter((m) => m.role === 'student').map(modelEntry),
        boss: all.filter((m) => m.role === 'boss').map(modelEntry),
      },
      daily: dailyInfo(),
      tiers: getTiers(),
      // 兼容第 1 波：当前可推荐的混合比例（由已训练的档位推出）
      mixes: [...new Set(recommender.arms().map((a) => a.mix))],
    };
  }

  function patchView(p) {
    const diff = [];
    for (const [key, to] of p.params) {
      const from = paramTable?.get(key)?.def ?? null;
      if (from === null || from !== to) diff.push({ key, from, to });
    }
    return {
      version: p.version, name: p.name, notes: p.notes, createdAt: p.createdAt, source: p.source,
      diff, params: p.params, evidence: p.evidence,
    };
  }

  let insightCache = null;
  function insightBody() {
    const t = now();
    if (insightCache && t - insightCache.at < 30000) return insightCache.body;
    const lab = recommender.getInsight();
    const counts = store.insightCounts();
    const side = (isBot) => {
      const personaShare = {};
      let np = 0;
      for (const profile of store.iterateProfiles(isBot)) {
        const p = nearestPersona(profile, lab);
        personaShare[p.name] = (personaShare[p.name] ?? 0) + 1;
        np += 1;
      }
      for (const k of Object.keys(personaShare)) personaShare[k] = Math.round((personaShare[k] / np) * 1000) / 1000;
      const sum = { ring: 0, course: 0, mine: 0, shower: 0, attack: 0, survive: 0, economy: 0, reject: 0 };
      let nr = 0;
      for (const f of store.iterateFeatures(isBot)) {
        if (f.abandoned || typeof f.ringShare !== 'number') continue;
        nr += 1;
        sum.ring += f.ringShare; sum.course += f.courseShare; sum.mine += f.mineShare; sum.shower += f.showerShare;
        sum.attack += f.perkAttack ?? 0; sum.survive += f.perkSurvive ?? 0; sum.economy += f.perkEconomy ?? 0;
        sum.reject += f.rejectRate ?? 0;
      }
      const avg = (v) => (nr > 0 ? Math.round((v / nr) * 1000) / 1000 : null);
      return {
        personaShare,
        patternShare: {
          skills: { ring: avg(sum.ring), course: avg(sum.course), mine: avg(sum.mine), shower: avg(sum.shower) },
          perks: { attack: avg(sum.attack), survive: avg(sum.survive), economy: avg(sum.economy) },
          rejectRate: avg(sum.reject),
          runsUsed: nr,
        },
      };
    };
    const human = side(false);
    const bots = side(true);
    const body = {
      players: counts.humanPlayers,
      humanRuns: counts.humanRuns,
      botRuns: counts.botRuns,
      humanAbandons: counts.humanAbandons,
      patternShare: human.patternShare,
      personaShare: human.personaShare,
      updatedAt: t,
      // 机器人（AI 虚拟玩家）数据单独汇总，绝不混入上面的真人数字
      bots: {
        players: counts.botPlayers, runs: counts.botRuns, abandons: counts.botAbandons,
        patternShare: bots.patternShare, personaShare: bots.personaShare,
      },
      personaSource: lab.source,
      patternWeights: lab.patternWeights,
      insightUpdatedAt: lab.updatedAt,
    };
    insightCache = { at: t, body };
    return body;
  }

  // ------------------------------------------------------------ 路由处理
  const H = {};

  H.health = async (ctx) => {
    sendJson(ctx.res, 200, {
      ok: true,
      time: now(),
      uptimeSec: Math.round((now() - startedAt) / 1000),
      rssBytes: process.memoryUsage().rss,
      rooms: hub.roomCount,
      verifierPending: verifier.pending ?? 0,
    });
  };

  H.meta = async (ctx) => sendJson(ctx.res, 200, metaBody());

  H.createPlayer = async (ctx) => {
    takeOrThrow(limits.ipPlayers, ctx.ip);
    const body = await readJson(ctx.req, config.jsonBodyLimit);
    const nickname = validateNickname(body.nickname);
    if (body.isBot !== undefined && typeof body.isBot !== 'boolean') throw new HttpError(400, 'bad_request', 'isBot 必须是布尔值');
    const id = `p_${randomBytes(8).toString('hex')}`;
    const token = `dk_${randomBytes(24).toString('base64url')}`;
    store.createPlayer({ id, nickname, tokenHash: sha256hex(token), isBot: body.isBot === true, now: now() });
    sendJson(ctx.res, 201, { playerId: id, token, nickname });
  };

  H.postRun = async (ctx) => {
    const player = playerFromRequest(ctx.req, { required: true });
    takeOrThrow(limits.tokenGeneral, player.tokenHash);
    takeOrThrow(limits.ipRuns, ctx.ip);
    takeOrThrow(limits.tokenRuns, player.tokenHash);
    const body = await readJson(ctx.req, runBodyLimit);
    const header = validateHeader(body.header, { maxTicks: config.maxTicks });
    const replayBytes = decodeBase64Strict(body.replay, config.replayMaxBytes);
    // 虚拟玩家灌数用的可选元数据；真人带了 400。simulatedAt 不得早于该虚拟玩家上一局的结束时刻（会话时钟不能倒退）
    const botMeta = validateBotMeta(body.botMeta, player.isBot);
    if (botMeta?.simulatedAt != null && player.session?.lastEndAt != null && botMeta.simulatedAt < player.session.lastEndAt) {
      throw new HttpError(400, 'bad_bot_meta', 'botMeta 无效：simulatedAt 不得早于该虚拟玩家上一局的结束时刻',
        { lastEndAt: player.session.lastEndAt });
    }
    const reject = (code, reason, status = 422) => {
      store.counterAdd(`rejected:${reason}`);
      return new HttpError(status, code, `回放被拒绝：${reason}`, { reason });
    };
    const shape = decodeReplayBody(replayBytes);
    if (!shape.ok) throw reject('verify_rejected', 'bad_replay');
    if (shape.ticks !== header.ticks) throw reject('verify_rejected', 'ticks_mismatch');

    let patch = null;
    if (header.patchVersion >= 7) {
      patch = store.getPatch(header.patchVersion);
      if (!patch) throw reject('verify_rejected', 'unknown_patch');
    }
    // 服务器认可的规则：按模式核对 flags/场地/学生数/档位（每日一考白名单），给出复算参数与规则键
    const rules = resolveRunRules({
      header, patch, currentPatchVersion: currentPatchVersion(), today: dailyDate(now()), declFor: dailyDecl,
    });
    if (!rules.ok) throw reject('verify_rejected', rules.reason);
    const dDate = rules.dailyDate;
    const models = { student: null, boss: null };
    for (const [role, hash] of [['student', header.studentModelHash], ['boss', header.bossModelHash]]) {
      if (hash === 0) continue;
      const m = store.modelByHash(role, hash);
      if (!m) throw reject('verify_rejected', 'unknown_model');
      models[role] = m.bytes;
    }

    const fingerprint = runFingerprint(header, shape.runs);
    const dup = store.runByFingerprint(fingerprint, player.id);
    if (dup !== null) throw new HttpError(409, 'duplicate_run', '这局已经上传过', { runId: dup });

    const result = await verifier.verify({
      header,
      replayBytes,
      patch: patch ? { version: patch.version, params: patch.params } : null,
      serverParams: rules.serverParams,
      models,
    });
    if (!result.ok) {
      switch (result.reason) {
        case 'busy': {
          const e = new HttpError(503, 'verifier_busy', '复算队列已满，请稍后重试');
          e.headers['retry-after'] = '10';
          throw e;
        }
        case 'verifier_unavailable': {
          const e = new HttpError(503, 'verifier_unavailable', '成绩复算暂不可用');
          e.headers['retry-after'] = '60';
          throw e;
        }
        case 'timeout':
          store.counterAdd('rejected:timeout');
          throw new HttpError(504, 'verify_timeout', '成绩复算超时');
        default:
          throw reject('verify_rejected', result.reason);
      }
    }
    const ext = normalizeExtStats(result.extStats);
    const mismatch = crossCheck(header, result, ext);
    if (mismatch) throw reject('verify_rejected', mismatch);

    const t = now();
    const features = computeRunFeatures({
      ext, ticks: result.ticks, kills: result.kills, outcome: header.outcome, runs: shape.runs,
    });
    // 排行榜类模式对所有人使用同一版规则：只有在“当前规则”（当前补丁 + 当日声明的 flags/学生数/档位）下打的
    // 每日一考才入榜；旧补丁的局照常入库（行为数据仍有用）但不入榜。排行榜查询时再按当前规则键过滤一次。
    const eligible = header.mode === 'daily' && header.outcome === 'dead';
    const currentRules = eligible && rules.rulesKey !== null && rules.rulesKey === currentDailyRulesKey();
    // 搬运判定：别的玩家已经传过同指纹、且有实际操作的局，入库但不入榜（全程不操作的局人人相同，不算搬运）
    const copied = currentRules && !isIdleInput(shape.runs) && store.fingerprintUsedByOther(fingerprint, player.id);
    const counted = currentRules && !copied;
    let countedReason = null;
    if (!counted) {
      if (!eligible) countedReason = header.mode !== 'daily' ? 'no_leaderboard' : 'abandoned';
      else countedReason = currentRules ? 'copied_replay' : 'patch_outdated';
    }
    const gpa = gpaHundredths(result.kills);
    const recipe = runRecipe({
      header, params: rules.serverParams, tiers: getTiers(), dailyTier: dDate ? dailyDecl(dDate).tier : null,
    });
    // 会话时钟：真人永远用服务器时间；isBot 玩家带了 botMeta.simulatedAt 时用虚拟时钟（只影响会话特征）
    const sessionEndAt = player.isBot && botMeta?.simulatedAt != null ? botMeta.simulatedAt : t;
    let runId;
    try {
      store.tx(() => {
        const cur = store.playerById(player.id) ?? player; // 事务内重读，避免同一玩家并发上传时覆盖彼此的会话状态
        const tracked = header.mode !== 'tutorial' && header.mode !== 'gallery';
        let newProfile = cur.profile;
        let session = null;
        if (tracked) {
          if (header.outcome === 'dead') newProfile = updateProfile(cur.profile, features);
          session = updateSession(cur.session, { endAtMs: sessionEndAt, ticks: result.ticks, outcome: header.outcome });
        }
        const p = nearestPersona(newProfile, recommender.getInsight());
        runId = store.insertRun({
          playerId: player.id, mode: header.mode, dailyDate: dDate, seedLo: header.seedLo, seedHi: header.seedHi,
          patchVersion: header.patchVersion, flags: header.flags, configHash: header.configHash,
          studentModelHash: header.studentModelHash, bossModelHash: header.bossModelHash,
          outcome: header.outcome, endStatus: result.endStatus, kills: result.kills, clientKills: header.clientKills,
          ticks: result.ticks, gpaHundredths: gpa, counted, isBot: player.isBot, fingerprint, header,
          rulesKey: rules.rulesKey,
          replay: replayBytes, extStats: ext, features, createdAt: t,
          botMeta: player.isBot ? botMeta : null,
          recipe,
          persona: { id: p.id, key: p.key, name: p.name, provisional: p.provisional, n: p.n, scores: p.scores },
          session,
        });
        if (tracked) {
          store.setPlayerState(player.id, newProfile ?? { n: 0, mean: {} }, session);
          // AI 虚拟玩家的局不进汤普森计数：否则机器人的“回报”会混进给真人的推荐（契约：isBot 数据单独计数）。
          // 推荐的回报一律按服务器时间结算（simulatedAt 只用于会话特征）。
          if (!player.isBot || config.banditLearnFromBots) {
            recommender.onRun({
              playerId: player.id, runId, mode: header.mode, outcome: header.outcome, ticks: result.ticks, endAtMs: t,
            });
          }
        }
      });
    } catch (e) {
      if (e instanceof DuplicateRunError) throw new HttpError(409, 'duplicate_run', '这局已经上传过', { runId: e.runId });
      throw e;
    }
    store.touchPlayer(player.id, t);

    const rankOf = (date) => store.leaderboard({
      mode: header.mode, date, isBot: player.isBot, limit: 1, playerId: player.id, rulesKey: currentDailyRulesKey(),
    })[0]?.rank ?? null;
    const best = store.bestRun(player.id, header.mode);
    const fresh = store.playerById(player.id);
    const persona = nearestPersona(fresh.profile, recommender.getInsight());
    const rec = recommender.recommend(fresh);
    sendJson(ctx.res, 200, {
      runId,
      verified: true,
      counted,
      countedReason,
      outcome: header.outcome,
      kills: result.kills,
      gpaHundredths: gpa,
      ticks: result.ticks,
      rank: counted ? { daily: rankOf(dDate), all: rankOf(null) } : { daily: null, all: null },
      personalBest: best
        ? { runId: best.id, kills: best.kills, ticks: best.ticks, gpaHundredths: best.gpa_hundredths, isNew: best.id === runId }
        : null,
      persona: { id: persona.id, name: persona.name, scores: persona.scores, provisional: persona.provisional },
      recommendation: { tier: rec.tier, mix: rec.mix, reason: rec.reason, arm: rec.arm },
      session: sessionFeatures(fresh.session),
    });
  };

  H.leaderboard = async (ctx) => {
    const { url } = ctx;
    const mode = url.searchParams.get('mode') ?? 'daily';
    if (!MODES.includes(mode)) throw new HttpError(400, 'bad_query', 'mode 未知');
    if (!LEADERBOARD_MODES.includes(mode)) throw new HttpError(400, 'no_leaderboard', '该模式没有排行榜');
    const limit = queryInt(url, 'limit', { def: 50, min: 1, max: 100 });
    const isBot = url.searchParams.get('isBot') === '1';
    if (mode === 'duel') {
      sendJson(ctx.res, 200, { entries: store.duelBoard(isBot, limit), me: null });
      return;
    }
    const scope = url.searchParams.get('scope') ?? 'all';
    if (scope !== 'all' && scope !== 'daily') throw new HttpError(400, 'bad_query', 'scope 必须是 all 或 daily');
    let date = null;
    if (scope === 'daily') {
      date = url.searchParams.get('date') ?? dailyDate(now());
      if (!isValidDate(date)) throw new HttpError(400, 'bad_query', 'date 必须是 YYYY-MM-DD');
    }
    const rulesKey = currentDailyRulesKey();
    const entries = store.leaderboard({ mode, date, isBot, limit, rulesKey });
    const player = playerFromRequest(ctx.req, { required: false });
    const me = player
      ? (store.leaderboard({ mode, date, isBot, limit: 1, playerId: player.id, rulesKey })[0] ?? null)
      : null;
    sendJson(ctx.res, 200, { scope, date, entries, me, rulesKey });
  };

  H.getRun = async (ctx) => {
    const id = Number(ctx.params.id);
    if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(404, 'not_found', '回放不存在');
    const run = store.getRun(id);
    if (!run) throw new HttpError(404, 'not_found', '回放不存在');
    sendJson(ctx.res, 200, { header: run.header, replay: b64(run.replay) }, { 'cache-control': 'public, max-age=3600' });
  };

  H.patches = async (ctx) => sendJson(ctx.res, 200, store.listPatches().map(patchView));

  H.getModel = async (ctx) => {
    const id = Number(ctx.params.id);
    const m = Number.isSafeInteger(id) ? store.getModel(id) : null;
    if (!m) throw new HttpError(404, 'not_found', '模型不存在');
    const etag = `"${m.hash.toString(16)}"`;
    const headers = {
      'content-type': 'application/octet-stream', 'content-length': m.bytes.length,
      etag, 'cache-control': 'public, max-age=31536000, immutable',
    };
    if (ctx.req.headers['if-none-match'] === etag) {
      ctx.res.writeHead(304, headers);
      ctx.res.end();
      return;
    }
    ctx.res.writeHead(200, headers);
    ctx.res.end(m.bytes);
  };

  H.insight = async (ctx) => sendJson(ctx.res, 200, insightBody());

  H.recommend = async (ctx) => {
    const player = playerFromRequest(ctx.req, { required: true });
    takeOrThrow(limits.tokenGeneral, player.tokenHash);
    const rec = recommender.recommend(player);
    sendJson(ctx.res, 200, { tier: rec.tier, mix: rec.mix, reason: rec.reason, arm: rec.arm, persona: {
      id: rec.persona.id, name: rec.persona.name, provisional: rec.persona.provisional,
    } });
  };

  // ------------------------------------------------------------ 管理接口
  H.adminPatch = async (ctx) => {
    requireAdmin(ctx.req, ctx.ip);
    const b = await readJson(ctx.req, 256 * 1024);
    const bad = (m) => new HttpError(400, 'bad_patch', `补丁无效：${m}`);
    if (!Number.isInteger(b.version) || b.version < 7 || b.version > 0x7fffffff) throw bad('version 必须是 ≥7 的整数');
    if (typeof b.name !== 'string' || b.name.length < 1 || b.name.length > 64) throw bad('name 需为 1..64 字符');
    if (b.notes !== undefined && (typeof b.notes !== 'string' || b.notes.length > 4000)) throw bad('notes 需为不超过 4000 字符的字符串');
    if (b.source !== undefined && (typeof b.source !== 'string' || b.source.length > 64)) throw bad('source 需为不超过 64 字符的字符串');
    const params = validatePatchParams(b.params, paramTable);
    if (store.getPatch(b.version)) throw new HttpError(409, 'patch_exists', `补丁版本 ${b.version} 已存在（补丁不可改写，请使用新版本号）`);
    store.insertPatch({
      version: b.version, name: b.name, notes: b.notes ?? '', params, evidence: b.evidence ?? null,
      source: b.source ?? '', createdAt: now(),
    });
    insightCache = null;
    sendJson(ctx.res, 201, { version: b.version, params: params.length, validatedAgainstParamTable: paramTable !== null });
  };

  H.adminModel = async (ctx) => {
    requireAdmin(ctx.req, ctx.ip);
    const role = ctx.url.searchParams.get('role');
    if (role !== 'student' && role !== 'boss') throw new HttpError(400, 'bad_query', 'role 必须是 student 或 boss');
    const gen = queryInt(ctx.url, 'gen', { def: 0, min: 0, max: 100000 });
    const name = (ctx.url.searchParams.get('name') ?? '').slice(0, 64);
    const buf = await readBody(ctx.req, config.modelMaxBytes);
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
    validateUdnn(bytes, role, config.modelMaxBytes);
    const hash = fnv1a32(bytes);
    const existing = store.modelByHash(role, hash);
    if (existing) {
      sendJson(ctx.res, 200, { id: existing.id, role, hash, duplicate: true });
      return;
    }
    const id = store.insertModel({ role, gen, name, hash, bytes: buf, createdAt: now() });
    sendJson(ctx.res, 201, { id, role, hash, size: bytes.length, duplicate: false });
  };

  /** 设置档位表（契约 §6.1 的 t0..t4；名称固定，只改模型哈希与混合比例）。引用的模型必须已在库里。 */
  H.adminTiers = async (ctx) => {
    requireAdmin(ctx.req, ctx.ip);
    const body = await readJson(ctx.req, 16 * 1024);
    const tiers = validateTiers(body.tiers);
    for (const t of tiers) {
      if (t.studentModelHash !== null && !store.modelByHash('student', t.studentModelHash)) {
        throw new HttpError(400, 'unknown_model', `档位 ${t.id} 引用的学生模型 ${t.studentModelHash} 不在库里，请先上传模型`);
      }
    }
    store.kvSet('tiers', JSON.stringify(tiers));
    sendJson(ctx.res, 200, { tiers: getTiers() });
  };

  H.adminExport = async (ctx) => {
    requireAdmin(ctx.req, ctx.ip);
    const raw = ctx.url.searchParams.get('since');
    let since = 0;
    if (raw !== null && raw !== '') {
      since = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
      if (!Number.isFinite(since)) throw new HttpError(400, 'bad_query', 'since 必须是毫秒时间戳或 ISO 时间');
    }
    const { res } = ctx;
    res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
    const tiers = getTiers();
    for (const row of store.iterateExport(since)) {
      if (!res.write(`${JSON.stringify(exportRow(row, tiers))}\n`)) await once(res, 'drain');
    }
    res.end();
  };

  /**
   * 导出行的最终形状（字段表见 README“管理接口导出”）。本次修订前入库的局没有配方/画像/会话快照：
   * 配方按头部与当前档位表补算（recipe.source 'derived'），会话退回玩家当前状态（session.source 'player_latest'）。
   */
  function exportRow(row, tiers) {
    const { runSession, playerSession, recipe, ...rest } = row;
    const snap = runSession ?? playerSession;
    const sessionSource = runSession ? 'run' : playerSession ? 'player_latest' : null;
    let fallback = null;
    if (!recipe) {
      fallback = { ...runRecipe({ header: row.header, params: row.header?.params ?? null, tiers }), source: 'derived' };
      // 旧的每日一考局不知道当日声明的档位，不猜
      if (row.mode === 'daily') Object.assign(fallback, { tier: null, tierSource: null });
    }
    return {
      ...rest,
      recipe: recipe ? { ...recipe, source: 'upload' } : fallback,
      session: snap
        ? {
          ...snap,
          ...sessionFeatures(snap),
          restartedWithin60s: typeof snap.lastGapMs === 'number' ? snap.lastGapMs <= 60000 : null,
          clock: row.botMeta?.simulatedAt != null ? 'simulated' : 'server',
          source: sessionSource,
        }
        : null,
    };
  }

  H.adminInsight = async (ctx) => {
    requireAdmin(ctx.req, ctx.ip);
    const body = await readJson(ctx.req, 256 * 1024);
    const saved = recommender.setInsight(body);
    insightCache = null;
    sendJson(ctx.res, 200, { ok: true, personas: saved.personaNames, updatedAt: saved.updatedAt });
  };

  // ------------------------------------------------------------ 路由表
  const route = (method, pattern, handler) => {
    const keys = [];
    const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
    return { method, re, keys, handler };
  };
  const routes = [
    route('GET', '/api/health', H.health),
    route('GET', '/api/meta', H.meta),
    route('POST', '/api/players', H.createPlayer),
    route('POST', '/api/runs', H.postRun),
    route('GET', '/api/leaderboard', H.leaderboard),
    route('GET', '/api/runs/:id', H.getRun),
    route('GET', '/api/patches', H.patches),
    route('GET', '/api/models/:id', H.getModel),
    route('GET', '/api/insight', H.insight),
    route('GET', '/api/recommend', H.recommend),
    route('POST', '/api/admin/patches', H.adminPatch),
    route('POST', '/api/admin/models', H.adminModel),
    route('POST', '/api/admin/tiers', H.adminTiers),
    route('GET', '/api/admin/export', H.adminExport),
    route('POST', '/api/admin/insight', H.adminInsight),
  ];

  const CORS = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-max-age': '600',
  };

  async function onRequest(req, res) {
    const ip = clientIp(req, config.trustProxy);
    try {
      takeOrThrow(limits.ipGeneral, ip);
      const url = parseRequestUrl(req.url);
      const { pathname } = url;
      if (pathname.startsWith('/api/')) {
        for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);
        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }
        let allowed = [];
        for (const r of routes) {
          const m = r.re.exec(pathname);
          if (!m) continue;
          if (r.method !== req.method) { allowed.push(r.method); continue; }
          const params = Object.fromEntries(r.keys.map((k, i) => [k, safeDecode(m[i + 1])]));
          await r.handler({ req, res, url, ip, params });
          return;
        }
        if (allowed.length > 0) {
          const e = new HttpError(405, 'method_not_allowed', '请求方法不被允许');
          e.headers.allow = allowed.join(', ');
          throw e;
        }
        throw new HttpError(404, 'not_found', '接口不存在');
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed', '请求方法不被允许');
      await site.serve(req, res, pathname);
    } catch (err) {
      if (!(err instanceof HttpError)) log(`未处理的错误 ${req.method} ${req.url}: ${err?.stack ?? err}`);
      sendError(res, err);
    }
  }

  const server = http.createServer({ requestTimeout: 60000, headersTimeout: 15000, keepAliveTimeout: 5000 }, onRequest);
  server.maxHeadersCount = 50;

  server.on('upgrade', (req, socket, head) => {
    const reject = (status, text) => {
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    try {
      const url = parseRequestUrl(req.url);
      if (url.pathname !== '/ws') return reject(404, 'Not Found');
      const ip = clientIp(req, config.trustProxy);
      if (!limits.ipWs.take(ip).ok) return reject(429, 'Too Many Requests');
      if (hub.clients.size >= config.maxWsConnections || hub.ipCount(ip) >= config.maxWsPerIp) {
        return reject(503, 'Service Unavailable');
      }
      let player = null;
      const qt = url.searchParams.get('token');
      const token = qt ?? getBearer(req);
      if (token) {
        player = store.playerByTokenHash(sha256hex(token));
        if (!player) return reject(401, 'Unauthorized');
      }
      wss.handleUpgrade(req, socket, head, (ws) => hub.attach(ws, { player, ip }));
    } catch (e) {
      log(`upgrade error: ${e?.message ?? e}`);
      reject(400, 'Bad Request');
    }
  });

  let closed = false;
  return {
    server, store, hub, recommender, verifier, config,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
          server.off('error', reject);
          resolve(server.address());
        });
      });
    },
    address: () => server.address(),
    async close() {
      if (closed) return;
      closed = true;
      hub.close();
      for (const c of wss.clients) c.terminate();
      wss.close();
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
        setTimeout(() => { server.closeAllConnections(); }, 2000).unref();
      });
      await verifier.close();
      store.close();
    },
  };
}

export { errorBody };
