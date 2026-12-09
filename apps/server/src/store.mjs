// SQLite 存储层（node:sqlite 的 DatabaseSync，单文件）。所有 SQL 集中在这里。
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * runs 表的完整定义（新库直接建；旧库迁移时按它重建）。
 * fingerprint 不再全局唯一：去重口径是“同一玩家”，由唯一索引 runs_player_fp(player_id, fingerprint) 保证。
 * 后补的列：rules_key（规则键）、bot_meta_json（虚拟玩家附带的 botMeta）、recipe_json（配方：档位/mix）、
 * persona_json（上传时服务器算出的最近画像）、session_json（本局入库后的会话状态快照）。
 */
const RUNS_COLUMNS = [
  ['id', 'INTEGER PRIMARY KEY AUTOINCREMENT'], ['player_id', 'TEXT NOT NULL REFERENCES players(id)'],
  ['mode', 'TEXT NOT NULL'], ['daily_date', 'TEXT'], ['seed_lo', 'INTEGER'], ['seed_hi', 'INTEGER'],
  ['patch_version', 'INTEGER'], ['flags', 'INTEGER'], ['config_hash', 'INTEGER'], ['student_model_hash', 'INTEGER'],
  ['boss_model_hash', 'INTEGER'], ['outcome', 'TEXT NOT NULL'], ['end_status', 'INTEGER'], ['kills', 'INTEGER NOT NULL'],
  ['client_kills', 'INTEGER'], ['ticks', 'INTEGER NOT NULL'], ['gpa_hundredths', 'INTEGER NOT NULL'],
  ['counted', 'INTEGER NOT NULL DEFAULT 0'], ['is_bot', 'INTEGER NOT NULL DEFAULT 0'], ['fingerprint', 'TEXT NOT NULL'],
  ['header_json', 'TEXT NOT NULL'], ['replay', 'BLOB NOT NULL'], ['ext_stats_json', 'TEXT'], ['features_json', 'TEXT'],
  ['created_at', 'INTEGER NOT NULL'], ['rules_key', 'TEXT'], ['bot_meta_json', 'TEXT'], ['recipe_json', 'TEXT'],
  ['persona_json', 'TEXT'], ['session_json', 'TEXT'],
];
/** 旧库可能缺、可以用 ALTER TABLE ADD COLUMN 补上的列（都可为空）。 */
const RUNS_LATE_COLUMNS = ['rules_key', 'bot_meta_json', 'recipe_json', 'persona_json', 'session_json'];
const runsTableSql = (name) => `CREATE TABLE IF NOT EXISTS ${name}(\n  ${RUNS_COLUMNS.map(([c, t]) => `${c} ${t}`).join(', ')});`;
const RUNS_INDEXES = `
CREATE INDEX IF NOT EXISTS runs_board ON runs(mode, counted, is_bot, daily_date, kills DESC, ticks);
CREATE INDEX IF NOT EXISTS runs_player ON runs(player_id, mode, counted, kills DESC, ticks);
CREATE INDEX IF NOT EXISTS runs_created ON runs(created_at);
CREATE UNIQUE INDEX IF NOT EXISTS runs_player_fp ON runs(player_id, fingerprint);
CREATE INDEX IF NOT EXISTS runs_fp ON runs(fingerprint);
`;

/**
 * 排序口径（契约 §6 第 H3 次修订）：击倒数降序；击倒数相同时，击倒数 > 0 按 tick 升序（越快越好），
 * 击倒数为 0 按 tick 降序（存活越久越靠前）；最后 runId 升序。p 为表别名前缀（如 'r.'）。
 */
export const rankOrderSql = (p = '') => `${p}kills DESC, CASE WHEN ${p}kills > 0 THEN ${p}ticks ELSE -${p}ticks END ASC, ${p}id ASC`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS players(
  id TEXT PRIMARY KEY, nickname TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  is_bot INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL,
  profile_json TEXT, session_json TEXT);
${runsTableSql('runs')}
CREATE TABLE IF NOT EXISTS patches(
  version INTEGER PRIMARY KEY, name TEXT NOT NULL, notes TEXT, params_json TEXT NOT NULL,
  evidence_json TEXT, source TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS models(
  id INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL, gen INTEGER, name TEXT, hash INTEGER NOT NULL,
  bytes BLOB NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL, UNIQUE(role, hash));
CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS counters(name TEXT PRIMARY KEY, value INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS recs(
  id INTEGER PRIMARY KEY AUTOINCREMENT, player_id TEXT NOT NULL, persona TEXT NOT NULL, arm TEXT NOT NULL,
  issued_at INTEGER NOT NULL, run_id INTEGER, base_reward REAL, run_end_at INTEGER, abandoned INTEGER NOT NULL DEFAULT 0,
  resolved INTEGER NOT NULL DEFAULT 0, reward REAL);
CREATE INDEX IF NOT EXISTS recs_player ON recs(player_id, resolved, run_id);
CREATE INDEX IF NOT EXISTS recs_run ON recs(run_id);
CREATE TABLE IF NOT EXISTS bandit(
  persona TEXT NOT NULL, arm TEXT NOT NULL, obs_a REAL NOT NULL DEFAULT 0, obs_b REAL NOT NULL DEFAULT 0,
  pulls INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(persona, arm));
CREATE TABLE IF NOT EXISTS duels(
  id INTEGER PRIMARY KEY AUTOINCREMENT, started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL,
  seed_lo INTEGER, seed_hi INTEGER, patch_version INTEGER,
  p0_player TEXT, p1_player TEXT, p0_kills INTEGER, p1_kills INTEGER, p0_ticks INTEGER, p1_ticks INTEGER,
  winner INTEGER, reason TEXT);
`;

export class DuplicateRunError extends Error {
  constructor(runId) {
    super('duplicate run');
    this.runId = runId;
  }
}

const parse = (s) => (s ? JSON.parse(s) : null);

export class Store {
  constructor(path) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; '
      + 'PRAGMA busy_timeout=3000; PRAGMA cache_size=-8192; PRAGMA temp_store=FILE;');
    this.db.exec(SCHEMA);
    this._migrate();
    this._stmts = new Map();
  }

  /**
   * 迁移（幂等，不丢数据）：
   * 1. 旧库补列（rules_key 等，都可为空）；
   * 2. 旧库的 fingerprint 是列级 UNIQUE（全局唯一，SQLite 无法单独删掉这个约束），按新定义重建 runs 表，
   *    保留全部行、id 与自增序列，改由 (player_id, fingerprint) 唯一索引去重；
   * 3. 建齐索引。
   */
  _migrate() {
    const cols = new Set(this.db.prepare('PRAGMA table_info(runs)').all().map((c) => c.name));
    for (const c of RUNS_LATE_COLUMNS) {
      if (!cols.has(c)) this.db.exec(`ALTER TABLE runs ADD COLUMN ${c} TEXT`);
    }
    if (this._fingerprintGloballyUnique()) this._rebuildRunsTable();
    this.db.exec(RUNS_INDEXES);
  }

  /** runs 上是否还有“只含 fingerprint 一列”的唯一索引（旧库的列级 UNIQUE 生成的 sqlite_autoindex）。 */
  _fingerprintGloballyUnique() {
    for (const ix of this.db.prepare('PRAGMA index_list(runs)').all()) {
      if (!ix.unique) continue;
      const cols = this.db.prepare(`PRAGMA index_info("${String(ix.name).replace(/"/g, '""')}")`).all().map((c) => c.name);
      if (cols.length === 1 && cols[0] === 'fingerprint') return true;
    }
    return false;
  }

  /** 按 SQLite 官方“改表结构”步骤重建 runs：新表 → 复制 → 删旧表 → 改名 → 恢复自增序列 → 外键检查。 */
  _rebuildRunsTable() {
    const names = RUNS_COLUMNS.map(([c]) => c).join(', ');
    this.db.exec('PRAGMA foreign_keys=OFF'); // 只能在事务外切换
    try {
      this.tx(() => {
        const seq = this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name='runs'").get()?.seq ?? 0;
        this.db.exec('DROP TABLE IF EXISTS runs_rebuild');
        this.db.exec(runsTableSql('runs_rebuild'));
        this.db.exec(`INSERT INTO runs_rebuild(${names}) SELECT ${names} FROM runs`);
        this.db.exec('DROP TABLE runs');
        this.db.exec('ALTER TABLE runs_rebuild RENAME TO runs');
        const maxId = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM runs').get().m;
        this.db.exec("DELETE FROM sqlite_sequence WHERE name IN ('runs', 'runs_rebuild')");
        this.db.prepare("INSERT INTO sqlite_sequence(name, seq) VALUES('runs', ?)").run(Math.max(seq, maxId));
        const bad = this.db.prepare('PRAGMA foreign_key_check(runs)').all();
        if (bad.length > 0) throw new Error(`runs 表重建后外键检查失败（${bad.length} 行）`);
      });
    } finally {
      this.db.exec('PRAGMA foreign_keys=ON');
    }
  }

  _s(sql) {
    let s = this._stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this._stmts.set(sql, s);
    }
    return s;
  }

  /** 同步事务：fn 抛错则回滚。 */
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  close() {
    this._stmts.clear();
    this.db.close();
  }

  // ---- 计数与键值 ----
  counterAdd(name, n = 1) {
    this._s('INSERT INTO counters(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=value+excluded.value').run(name, n);
  }

  counters() {
    return Object.fromEntries(this._s('SELECT name,value FROM counters').all().map((r) => [r.name, r.value]));
  }

  kvGet(key) {
    return this._s('SELECT value FROM kv WHERE key=?').get(key)?.value ?? null;
  }

  kvSet(key, value) {
    this._s('INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
  }

  // ---- 玩家 ----
  createPlayer({ id, nickname, tokenHash, isBot, now }) {
    this._s('INSERT INTO players(id,nickname,token_hash,is_bot,created_at,last_seen) VALUES(?,?,?,?,?,?)')
      .run(id, nickname, tokenHash, isBot ? 1 : 0, now, now);
  }

  _player(row) {
    if (!row) return null;
    return {
      id: row.id, nickname: row.nickname, isBot: row.is_bot === 1, createdAt: row.created_at,
      profile: parse(row.profile_json), session: parse(row.session_json),
    };
  }

  playerByTokenHash(hash) {
    return this._player(this._s('SELECT * FROM players WHERE token_hash=?').get(hash));
  }

  playerById(id) {
    return this._player(this._s('SELECT * FROM players WHERE id=?').get(id));
  }

  touchPlayer(id, now) {
    this._s('UPDATE players SET last_seen=? WHERE id=?').run(now, id);
  }

  setPlayerState(id, profile, session) {
    this._s('UPDATE players SET profile_json=?, session_json=? WHERE id=?')
      .run(JSON.stringify(profile), JSON.stringify(session), id);
  }

  // ---- 成绩 ----
  insertRun(r) {
    try {
      const info = this._s(`INSERT INTO runs(player_id,mode,daily_date,seed_lo,seed_hi,patch_version,flags,config_hash,
        student_model_hash,boss_model_hash,outcome,end_status,kills,client_kills,ticks,gpa_hundredths,counted,is_bot,
        fingerprint,header_json,replay,ext_stats_json,features_json,created_at,rules_key,
        bot_meta_json,recipe_json,persona_json,session_json)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        r.playerId, r.mode, r.dailyDate ?? null, r.seedLo, r.seedHi, r.patchVersion, r.flags, r.configHash,
        r.studentModelHash, r.bossModelHash, r.outcome, r.endStatus, r.kills, r.clientKills, r.ticks, r.gpaHundredths,
        r.counted ? 1 : 0, r.isBot ? 1 : 0, r.fingerprint, JSON.stringify(r.header), r.replay,
        JSON.stringify(r.extStats ?? null), JSON.stringify(r.features ?? null), r.createdAt, r.rulesKey ?? null,
        r.botMeta ? JSON.stringify(r.botMeta) : null, r.recipe ? JSON.stringify(r.recipe) : null,
        r.persona ? JSON.stringify(r.persona) : null, r.session ? JSON.stringify(r.session) : null);
      return Number(info.lastInsertRowid);
    } catch (e) {
      if (/UNIQUE constraint failed: runs\.player_id, runs\.fingerprint/.test(String(e.message))) {
        throw new DuplicateRunError(this.runByFingerprint(r.fingerprint, r.playerId));
      }
      throw e;
    }
  }

  /** 同一玩家已上传过的同指纹局 id（去重口径为“同一玩家”）；没有返回 null。 */
  runByFingerprint(fp, playerId) {
    return this._s('SELECT id FROM runs WHERE player_id=? AND fingerprint=? ORDER BY id LIMIT 1').get(playerId, fp)?.id ?? null;
  }

  /** 是否已有“别的玩家”上传过同指纹的局（用于判定搬运的回放不入榜）。 */
  fingerprintUsedByOther(fp, playerId) {
    return this._s('SELECT 1 AS x FROM runs WHERE fingerprint=? AND player_id<>? LIMIT 1').get(fp, playerId) !== undefined;
  }

  getRun(id) {
    const row = this._s('SELECT header_json, replay FROM runs WHERE id=?').get(id);
    return row ? { header: JSON.parse(row.header_json), replay: row.replay } : null;
  }

  /** 玩家在某模式下的个人最佳（已复算且死亡结算的局；排序口径同排行榜）。 */
  bestRun(playerId, mode) {
    return this._s(`SELECT id,kills,ticks,gpa_hundredths FROM runs WHERE player_id=? AND mode=? AND outcome='dead'
      ORDER BY ${rankOrderSql()} LIMIT 1`).get(playerId, mode) ?? null;
  }

  /**
   * 排行榜：每名玩家取最佳一局；排序见 rankOrderSql（击倒数降序；同击倒数时 >0 按 tick 升序、0 击倒按 tick 降序；runId 升序）。
   * rulesKey 非空时只收该规则键下的局（契约：排行榜类模式对所有人使用同一版规则）。
   * @param {{mode:string, date:string|null, isBot:boolean, limit?:number, playerId?:string, rulesKey?:string|null}} q
   */
  leaderboard({ mode, date, isBot, limit = 50, playerId = null, rulesKey = null }) {
    const sql = `WITH best AS (
        SELECT r.id, r.player_id, r.kills, r.ticks, r.gpa_hundredths, r.patch_version, r.is_bot,
          ROW_NUMBER() OVER (PARTITION BY r.player_id ORDER BY ${rankOrderSql('r.')}) AS rn
        FROM runs r WHERE r.counted=1 AND r.mode=:mode AND r.is_bot=:bot AND (:date IS NULL OR r.daily_date=:date)
          AND (:rk IS NULL OR r.rules_key=:rk)),
      ranked AS (
        SELECT b.*, ROW_NUMBER() OVER (ORDER BY ${rankOrderSql('b.')}) AS rank FROM best b WHERE rn=1)
      SELECT ranked.rank AS rank, p.nickname AS nickname, ranked.kills AS kills, ranked.gpa_hundredths AS gpaHundredths,
        ranked.ticks AS ticks, ranked.patch_version AS patchVersion, ranked.id AS runId, ranked.is_bot AS isBot
      FROM ranked JOIN players p ON p.id=ranked.player_id
      WHERE (:pid IS NULL OR ranked.player_id=:pid) ORDER BY ranked.rank LIMIT :limit`;
    const rows = this._s(sql).all({ mode, bot: isBot ? 1 : 0, date: date ?? null, pid: playerId, limit, rk: rulesKey });
    return rows.map((r) => ({ ...r, isBot: r.isBot === 1 }));
  }

  // ---- 补丁 ----
  insertPatch(p) {
    this._s('INSERT INTO patches(version,name,notes,params_json,evidence_json,source,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(p.version, p.name, p.notes ?? '', JSON.stringify(p.params), JSON.stringify(p.evidence ?? null), p.source ?? '', p.createdAt);
  }

  _patch(r) {
    return r && {
      version: r.version, name: r.name, notes: r.notes, params: JSON.parse(r.params_json),
      evidence: parse(r.evidence_json), source: r.source, createdAt: r.created_at,
    };
  }

  listPatches() {
    return this._s('SELECT * FROM patches ORDER BY version').all().map((r) => this._patch(r));
  }

  getPatch(version) {
    return this._patch(this._s('SELECT * FROM patches WHERE version=?').get(version));
  }

  latestPatch() {
    return this._patch(this._s('SELECT * FROM patches ORDER BY version DESC LIMIT 1').get());
  }

  // ---- 模型 ----
  insertModel(m) {
    const info = this._s('INSERT INTO models(role,gen,name,hash,bytes,size,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(m.role, m.gen, m.name, m.hash, m.bytes, m.bytes.length, m.createdAt);
    return Number(info.lastInsertRowid);
  }

  modelByHash(role, hash) {
    return this._s('SELECT id,role,gen,name,hash,bytes,size,created_at FROM models WHERE role=? AND hash=?').get(role, hash) ?? null;
  }

  getModel(id) {
    return this._s('SELECT id,role,gen,name,hash,bytes,size,created_at FROM models WHERE id=?').get(id) ?? null;
  }

  listModels() {
    return this._s('SELECT id,role,gen,name,hash,size,created_at FROM models ORDER BY id').all();
  }

  hasModel(role) {
    return this._s('SELECT 1 AS x FROM models WHERE role=? LIMIT 1').get(role) !== undefined;
  }

  // ---- 推荐与汤普森采样 ----
  recOpen(playerId) {
    return this._s('SELECT * FROM recs WHERE player_id=? AND run_id IS NULL ORDER BY id DESC LIMIT 1').get(playerId) ?? null;
  }

  /**
   * 该玩家最近一局已入库（即已复算）的 standard 局所用档位：没有则 null（冷启动）；
   * 有但配方未匹配到档位时返回 { tier: null }。
   */
  lastStandardRun(playerId) {
    const row = this._s("SELECT recipe_json FROM runs WHERE player_id=? AND mode='standard' ORDER BY id DESC LIMIT 1").get(playerId);
    if (!row) return null;
    try { return { tier: row.recipe_json ? (JSON.parse(row.recipe_json).tier ?? null) : null }; } catch { return { tier: null }; }
  }

  recAttached(playerId) {
    return this._s('SELECT * FROM recs WHERE player_id=? AND run_id IS NOT NULL AND resolved=0 ORDER BY id DESC LIMIT 1').get(playerId) ?? null;
  }

  recInsert({ playerId, persona, arm, issuedAt }) {
    // 同一玩家只保留一条未挂接推荐
    this._s('DELETE FROM recs WHERE player_id=? AND run_id IS NULL').run(playerId);
    return Number(this._s('INSERT INTO recs(player_id,persona,arm,issued_at) VALUES(?,?,?,?)')
      .run(playerId, persona, arm, issuedAt).lastInsertRowid);
  }

  recAttach(id, { runId, baseReward, runEndAt, abandoned }) {
    this._s('UPDATE recs SET run_id=?, base_reward=?, run_end_at=?, abandoned=? WHERE id=?')
      .run(runId, baseReward, runEndAt, abandoned ? 1 : 0, id);
  }

  recStale(beforeMs) {
    return this._s('SELECT * FROM recs WHERE run_id IS NOT NULL AND resolved=0 AND run_end_at < ?').all(beforeMs);
  }

  recResolve(id, reward) {
    this._s('UPDATE recs SET resolved=1, reward=? WHERE id=?').run(reward, id);
  }

  banditRows(persona) {
    return this._s('SELECT arm,obs_a,obs_b,pulls FROM bandit WHERE persona=?').all(persona);
  }

  banditAdd(persona, arm, a, b) {
    this._s(`INSERT INTO bandit(persona,arm,obs_a,obs_b,pulls) VALUES(?,?,?,?,1)
      ON CONFLICT(persona,arm) DO UPDATE SET obs_a=obs_a+excluded.obs_a, obs_b=obs_b+excluded.obs_b, pulls=pulls+1`)
      .run(persona, arm, a, b);
  }

  banditAll() {
    return this._s('SELECT persona,arm,obs_a,obs_b,pulls FROM bandit ORDER BY persona,arm').all();
  }

  // ---- 对决记录 ----
  insertDuel(d) {
    this._s(`INSERT INTO duels(started_at,ended_at,seed_lo,seed_hi,patch_version,p0_player,p1_player,p0_kills,p1_kills,
      p0_ticks,p1_ticks,winner,reason) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      d.startedAt, d.endedAt, d.seedLo, d.seedHi, d.patchVersion, d.p0Player ?? null, d.p1Player ?? null,
      d.p0Kills, d.p1Kills, d.p0Ticks, d.p1Ticks, d.winner, d.reason);
  }

  duelBoard(isBot, limit) {
    return this._s(`WITH w AS (
        SELECT p0_player AS pid, CASE WHEN winner=0 THEN 1 ELSE 0 END AS win, CASE WHEN winner=1 THEN 1 ELSE 0 END AS loss FROM duels WHERE p0_player IS NOT NULL
        UNION ALL
        SELECT p1_player, CASE WHEN winner=1 THEN 1 ELSE 0 END, CASE WHEN winner=0 THEN 1 ELSE 0 END FROM duels WHERE p1_player IS NOT NULL),
      s AS (SELECT pid, SUM(win) AS wins, SUM(loss) AS losses, COUNT(*) AS games FROM w GROUP BY pid)
      SELECT ROW_NUMBER() OVER (ORDER BY s.wins DESC, s.losses ASC, p.created_at ASC) AS rank, p.nickname AS nickname,
        s.wins AS wins, s.losses AS losses, s.games AS games, p.is_bot AS isBot
      FROM s JOIN players p ON p.id=s.pid WHERE p.is_bot=? ORDER BY rank LIMIT ?`)
      .all(isBot ? 1 : 0, limit).map((r) => ({ ...r, isBot: r.isBot === 1 }));
  }

  duelCount() {
    return this._s('SELECT COUNT(*) AS n FROM duels').get().n;
  }

  // ---- 统计与导出 ----
  insightCounts() {
    const q = (sql) => this._s(sql).get().n;
    return {
      humanPlayers: q('SELECT COUNT(*) AS n FROM players WHERE is_bot=0 AND profile_json IS NOT NULL'),
      botPlayers: q('SELECT COUNT(*) AS n FROM players WHERE is_bot=1 AND profile_json IS NOT NULL'),
      humanRuns: q('SELECT COUNT(*) AS n FROM runs WHERE is_bot=0'),
      botRuns: q('SELECT COUNT(*) AS n FROM runs WHERE is_bot=1'),
      humanAbandons: q("SELECT COUNT(*) AS n FROM runs WHERE is_bot=0 AND outcome='abandon'"),
      botAbandons: q("SELECT COUNT(*) AS n FROM runs WHERE is_bot=1 AND outcome='abandon'"),
    };
  }

  /** 遍历全部玩家画像（用于画像占比），不一次性载入内存。 */
  *iterateProfiles(isBot) {
    for (const r of this._s('SELECT profile_json FROM players WHERE is_bot=? AND profile_json IS NOT NULL').iterate(isBot ? 1 : 0)) {
      yield JSON.parse(r.profile_json);
    }
  }

  /** 遍历每局的特征 JSON（用于玩法偏好占比）。 */
  *iterateFeatures(isBot) {
    for (const r of this._s("SELECT features_json FROM runs WHERE is_bot=? AND features_json IS NOT NULL AND features_json!='null'").iterate(isBot ? 1 : 0)) {
      yield JSON.parse(r.features_json);
    }
  }

  /**
   * 导出用：按 id 流式遍历，不含回放字节。返回库里的原始信息，形状整理（配方后备、会话特征）在 app.mjs 的 exportRow。
   * runSession 是本局入库后的会话快照（本次修订前入库的局为 null）；playerSession 是玩家当前的会话状态。
   */
  *iterateExport(sinceMs) {
    const stmt = this._s(`SELECT r.id, r.player_id, p.nickname, r.is_bot, r.created_at, r.mode, r.daily_date, r.outcome,
        r.end_status, r.kills, r.client_kills, r.ticks, r.gpa_hundredths, r.counted, r.rules_key, r.patch_version,
        r.header_json, r.ext_stats_json, r.features_json, r.bot_meta_json, r.recipe_json, r.persona_json,
        r.session_json AS run_session_json, p.session_json AS player_session_json,
        (SELECT c.arm FROM recs c WHERE c.run_id=r.id ORDER BY c.id DESC LIMIT 1) AS rec_arm,
        (SELECT c.persona FROM recs c WHERE c.run_id=r.id ORDER BY c.id DESC LIMIT 1) AS rec_persona
      FROM runs r JOIN players p ON p.id=r.player_id WHERE r.created_at>=? ORDER BY r.id`);
    for (const r of stmt.iterate(sinceMs)) {
      yield {
        runId: r.id, playerId: r.player_id, nickname: r.nickname, isBot: r.is_bot === 1, createdAt: r.created_at,
        mode: r.mode, dailyDate: r.daily_date, outcome: r.outcome, endStatus: r.end_status, kills: r.kills,
        clientKills: r.client_kills, ticks: r.ticks, gpaHundredths: r.gpa_hundredths, counted: r.counted === 1,
        rulesKey: r.rules_key, patchVersion: r.patch_version,
        header: JSON.parse(r.header_json), extStats: parse(r.ext_stats_json), features: parse(r.features_json),
        botMeta: parse(r.bot_meta_json), recipe: parse(r.recipe_json), persona: parse(r.persona_json),
        runSession: parse(r.run_session_json), playerSession: parse(r.player_session_json),
        recommendation: r.rec_arm ? { arm: r.rec_arm, persona: r.rec_persona } : null,
      };
    }
  }
}
