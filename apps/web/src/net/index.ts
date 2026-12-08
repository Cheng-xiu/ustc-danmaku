// 联网服务（W2）：服务器检测、联网内容（补丁/档位/模型）、昵称登记、结算上传、推荐与画像。
// 没有服务器（file://、静态托管、连不上）时 isOnline() 保持 false，所有联网入口静默隐藏，不报错、不弹窗。
// 界面只读这里的状态；规则仍全部在 C 核心里，这里不实现任何玩法规则。
import { setOnline } from '../app/online';
import { embeddedModelBytes, fnv1a, getPatch, getTiers, setOnlineContent, type Patch, type Tier } from '../content';
import type { GameMode } from '../app/modes';
import type { GameApp } from '../app/app';
import type { RunEnd, SessionOptions } from '../app/session';
import { bytesToBase64 } from '../../../../packages/shared/replay.mjs';
import { NetClient, NetError } from './client';
import { startModeVia, whenAppCaptured } from './app-bridge';
import { resolveServerBase } from './config';
import { loadIdentity, nicknameProblem, saveIdentity } from './identity';
import { rejectText } from './format';
import type { Leaderboard, DuelBoard, Meta, PatchEntry, Persona, Player, RunResponse, ServerRecommendation } from './types';

export * from './types';
export * from './format';
export { NetError } from './client';

/** 需要应用层提供的接线（GameApp / AppShell 已有这些能力，但 ScreenAppApi 没有暴露）。 */
export interface NetAppPort {
  /** 对局结束（死亡或弃局）时得到回放。 */
  onRunEnd(listener: (end: RunEnd) => void): () => void;
  /** 服务器推荐 { tier, mix, reason }；null 恢复离线默认。 */
  setRecommendation(value: { tier: string; mix?: number; reason: string } | null): void;
  /** 选模式并开局，附服务器声明的种子/学生数/档位（每日一考）。缺省时经屏幕的 startMode 与 app-bridge 开局。 */
  startModeWith?(mode: GameMode, extra: Partial<SessionOptions>): void;
  /** 推荐变化后刷新主菜单（只在主菜单可见时刷新，避免打断其他屏的输入）。 */
  refreshMenu?(): void;
}

export type NetStatus = 'disabled' | 'probing' | 'online' | 'offline';

export type UploadState =
  | { state: 'uploading'; run: RunEnd }
  | { state: 'done'; run: RunEnd; result: RunResponse }
  | { state: 'error'; run: RunEnd; message: string; retryable: boolean }
  | { state: 'unregistered'; run: RunEnd };

/** 不上传的模式：新手引导与 AI 图鉴（不是玩家行为数据）。 */
const NO_UPLOAD_MODES: readonly GameMode[] = ['tutorial', 'gallery'];
/** 弃局短于 1 秒（例如刚开局就回菜单）不上传。 */
const MIN_ABANDON_TICKS = 60;

let status: NetStatus = 'disabled';
let base: string | null = null;
let client: NetClient | null = null;
let meta: Meta | null = null;
let patches: PatchEntry[] = [];
let player: Player | null = null;
let recommendation: ServerRecommendation | null = null;
let persona: Persona | null = null;
let lastUpload: UploadState | null = null;
let port: NetAppPort | null = null;
/** 过渡接线（app-bridge）挂上的端口；正式接线 attachNetApp 时撤下。 */
let autoDetach: (() => void) | null = null;
let initialized = false;
let syncing: Promise<boolean> | null = null;
let changeVersion = 0;
const modelCache = new Map<number, Uint8Array>();
const uploaded = new WeakSet<RunEnd>();
/** 每局最近一次上传的结果（教授画像卡片按局取服务器画像）。 */
const uploadResults = new WeakMap<RunEnd, Promise<RunResponse | null>>();
const listeners = new Set<() => void>();

function emit(): void {
  changeVersion++;
  for (const listener of listeners) {
    try { listener(); } catch (error) { console.error('联网状态监听器出错', error); }
  }
}

// ---------------------------------------------------------------- 只读状态

export function netStatus(): NetStatus { return status; }
export function netOnline(): boolean { return status === 'online'; }
export function serverBase(): string | null { return base; }
export function netClient(): NetClient | null { return status === 'online' ? client : null; }
export function getMeta(): Meta | null { return meta; }
export function getPatchLog(): PatchEntry[] { return patches; }
export function getPlayer(): Player | null { return player; }
export function getServerRecommendation(): ServerRecommendation | null { return recommendation; }
/** 最近一次服务器给出的教授画像（W4 的画像卡片用）。 */
export function getPersona(): Persona | null { return persona; }
/** 最近一局“死亡结算”的上传状态（弃局静默上传，不在这里）。 */
export function getLastUpload(): UploadState | null { return lastUpload; }
export function netChangeVersion(): number { return changeVersion; }
export function hasAppPort(): boolean { return port !== null; }

/** 任一联网状态变化（检测完成、登记、上传进度、推荐更新）。返回取消函数。 */
export function onNetChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// ---------------------------------------------------------------- 检测与内容同步

function isMetaShape(value: unknown): value is Meta {
  const m = value as Meta | null;
  const d = m?.daily;
  return !!m && typeof m === 'object' && Array.isArray(m.tiers) && !!d && typeof d.date === 'string'
    && Number.isInteger(d.seedLo) && Number.isInteger(d.seedHi) && Number.isInteger(d.flags) && Number.isInteger(d.students)
    && !!d.tier && typeof d.tier.id === 'string' && Number.isInteger(d.patchVersion)
    && !!m.models && Array.isArray(m.models.student);
}

async function prefetchModels(netClientValue: NetClient, value: Meta): Promise<void> {
  const wanted = new Set<number>();
  for (const tier of value.tiers) if (tier.studentModelHash !== null) wanted.add(tier.studentModelHash >>> 0);
  if (value.daily.tier.studentModelHash !== null) wanted.add(value.daily.tier.studentModelHash >>> 0);
  for (const hash of wanted) {
    if (modelCache.has(hash) || embeddedModelBytes(hash)) continue;
    const entry = value.models.student.find((model) => (model.hash >>> 0) === hash);
    if (!entry) continue;
    try {
      const bytes = await netClientValue.model(entry.id);
      if (fnv1a(bytes) === hash) modelCache.set(hash, bytes);
    } catch { /* 下载失败：该档位按“尚未训练”回退脚本学生；每日一考会提示无法开考 */ }
  }
}

/** 拉取 meta / 补丁 / 模型并生效。失败抛错（调用方决定是否转离线）。 */
async function syncContent(netClientValue: NetClient): Promise<void> {
  const value = await netClientValue.meta();
  if (!isMetaShape(value)) throw new NetError(200, 'bad_meta', '服务器 meta 格式不符');
  let log: PatchEntry[] = [];
  let patch: Patch = { version: 6, name: 'cfg6 默认规则', notes: '', params: [] };
  if (value.patch) {
    log = await netClientValue.patches();
    const entry = Array.isArray(log) ? log.find((item) => item.version === value.patch!.version) : undefined;
    if (!entry) throw new NetError(200, 'bad_patch', '服务器补丁列表缺少当前补丁');
    patch = { version: entry.version, name: entry.name, notes: entry.notes, params: entry.params };
  } else {
    try { log = await netClientValue.patches(); } catch { log = []; }
  }
  await prefetchModels(netClientValue, value);
  // 先生效内容，再置联网：屏幕刷新时看到的就是服务器的补丁与档位（排行榜模式必须与服务器一致）。
  setOnlineContent({ patch, tiers: value.tiers, models: (hash) => modelCache.get(hash >>> 0) ?? null });
  meta = value;
  patches = Array.isArray(log) ? [...log].sort((a, b) => b.version - a.version) : [];
}

/** 重新向服务器要一次推荐（学生档位屏打开时）；没有登记或失败时返回已有的推荐。 */
export async function fetchRecommendation(): Promise<ServerRecommendation | null> {
  await refreshRecommendation();
  return recommendation;
}

async function refreshRecommendation(): Promise<void> {
  if (!client || !player) return;
  try {
    const rec = await client.recommend(player.token);
    applyRecommendation(rec, rec.persona ?? null);
  } catch (error) {
    // 令牌失效（例如服务器换了数据库）：清掉本机身份，让玩家重新登记。
    if (error instanceof NetError && error.status === 401) {
      player = null;
      if (base) saveIdentity(base, null);
    }
  }
}

function applyRecommendation(rec: ServerRecommendation | null, nextPersona: Persona | null): void {
  recommendation = rec;
  if (nextPersona) persona = nextPersona;
  port?.setRecommendation(rec ? { tier: rec.tier, mix: rec.mix, reason: rec.reason } : null);
  port?.refreshMenu?.();
}

async function probe(): Promise<void> {
  if (!base) return;
  status = 'probing';
  emit();
  const candidate = new NetClient(base);
  try {
    const health = await candidate.health();
    if (!health || health.ok !== true) throw new NetError(200, 'bad_health', '健康检查未通过');
    await syncContent(candidate);
    client = candidate;
    player = loadIdentity(base);
    await refreshRecommendation();
    status = 'online';
    setOnline(true);
  } catch {
    // 静默降级：没有服务器就是离线单文件，不报错、不弹窗。
    status = 'offline';
    client = null;
    meta = null;
    setOnlineContent(null);
    setOnline(false);
  }
  emit();
}

/** 启动联网检测（幂等）。?baseline=1 不调用。 */
export function initNet(locationValue: { protocol: string; origin: string; search: string } = window.location): void {
  if (initialized) return;
  initialized = true;
  base = resolveServerBase(locationValue);
  if (!base) { status = 'disabled'; return; }
  void probe();
}

/**
 * 重新同步 meta/补丁/模型（每日一考开考前调用，确保与服务器当前规则一致）。
 * 失败时保留已有内容、不转离线；返回是否成功。
 */
export function resyncContent(): Promise<boolean> {
  if (!client || status !== 'online') return Promise.resolve(false);
  if (!syncing) {
    const current = client;
    syncing = syncContent(current).then(() => true, () => false).finally(() => { syncing = null; emit(); });
  }
  return syncing;
}

// ---------------------------------------------------------------- 昵称登记

/** 登记昵称：成功后保存令牌；若上一局因未登记没上传，自动补传。返回错误文案或 null。 */
export async function registerNickname(nickname: string): Promise<string | null> {
  const problem = nicknameProblem(nickname);
  if (problem) return problem;
  if (!client || !base) return '没有连上服务器';
  try {
    const created = await client.register(nickname.normalize('NFKC').trim());
    player = created;
    saveIdentity(base, created);
    emit();
    await refreshRecommendation();
    if (lastUpload?.state === 'unregistered') void uploadRun(lastUpload.run);
    emit();
    return null;
  } catch (error) {
    if (error instanceof NetError) return error.code === 'rate_limited' ? '登记太频繁，请稍后再试。' : error.message;
    return '登记失败，请稍后再试。';
  }
}

/** 清除本机身份（换昵称时重新登记；旧学籍的成绩仍在服务器上）。 */
export function forgetPlayer(): void {
  player = null;
  if (base) saveIdentity(base, null);
  emit();
}

// ---------------------------------------------------------------- 上传

function shouldUpload(end: RunEnd): boolean {
  if (NO_UPLOAD_MODES.includes(end.mode)) return false;
  if (end.replay.header.outcome === 'abandon' && end.replay.header.ticks < MIN_ABANDON_TICKS) return false;
  return true;
}

/**
 * 上传一局（header + 回放 body 的 base64，契约 §7）。死亡结算的局更新 getLastUpload()；弃局静默上传。
 * 同一局只传一次。
 */
export function uploadRun(end: RunEnd): Promise<RunResponse | null> {
  // 已在上传中或已上传成功（以及不可重试的失败）：返回那一次的结果，不重复上传。
  if (uploaded.has(end)) return uploadResults.get(end) ?? Promise.resolve(null);
  const task = uploadRunOnce(end);
  uploadResults.set(end, task);
  return task;
}

/** 某局的上传结果（没上传或失败为 null）。 */
export function uploadResultFor(end: RunEnd): Promise<RunResponse | null> {
  return uploadResults.get(end) ?? Promise.resolve(null);
}

async function uploadRunOnce(end: RunEnd): Promise<RunResponse | null> {
  const dead = end.replay.header.outcome === 'dead';
  if (status !== 'online' || !client || !shouldUpload(end)) {
    // 本局不上传（离线、新手引导等）：清掉上一局的结果，免得成绩单显示旧局的名次。
    if (dead && lastUpload && lastUpload.run !== end) { lastUpload = null; emit(); }
    return null;
  }
  if (!player) {
    if (dead) { lastUpload = { state: 'unregistered', run: end }; emit(); }
    return null;
  }
  if (uploaded.has(end)) return null;
  uploaded.add(end);
  if (dead) { lastUpload = { state: 'uploading', run: end }; emit(); }
  try {
    const result = await client.uploadRun(player.token, end.replay.header, bytesToBase64(end.replay.body));
    applyRecommendation(result.recommendation ?? null, result.persona ?? null);
    if (dead && lastUpload?.run === end) { lastUpload = { state: 'done', run: end, result }; emit(); }
    return result;
  } catch (error) {
    const netError = error instanceof NetError ? error : new NetError(0, 'network', '上传失败');
    const retryable = netError.status === 0 || netError.status === 429 || netError.status >= 500;
    if (retryable) uploaded.delete(end);
    if (netError.status === 401) { player = null; if (base) saveIdentity(base, null); }
    if (dead && lastUpload?.run === end) {
      const message = rejectText(netError.code, netError.detail.reason) || netError.message || '上传失败。';
      lastUpload = netError.status === 401 ? { state: 'unregistered', run: end } : { state: 'error', run: end, message, retryable };
      emit();
    }
    return null;
  }
}

/** 重试最近一局的上传（网络错误、限流或服务器繁忙时）。 */
export function retryLastUpload(): void {
  const current = lastUpload;
  if (current && (current.state === 'error' || current.state === 'unregistered')) void uploadRun(current.run);
}

// ---------------------------------------------------------------- 接线

/** 应用层接线：对局结束自动上传，推荐写回应用。返回取消函数。正式接线会撤下 app-bridge 的过渡接线。 */
export function attachNetApp(value: NetAppPort): () => void {
  if (autoDetach) { autoDetach(); autoDetach = null; }
  return attachPort(value);
}

function attachPort(value: NetAppPort): () => void {
  port = value;
  const off = value.onRunEnd((end) => { void uploadRun(end); });
  if (recommendation) value.setRecommendation({ tier: recommendation.tier, mix: recommendation.mix, reason: recommendation.reason });
  emit();
  return () => {
    off();
    if (port === value) port = null;
  };
}

// 过渡接线：取得 GameApp 实例后（主菜单第一次渲染时），若还没有正式接线就挂上。
whenAppCaptured((app) => {
  if (port) return;
  autoDetach = attachPort({
    onRunEnd: (listener) => app.onRunEnd(listener),
    setRecommendation: (value) => app.setRecommendation(value),
  });
});

/**
 * 由 GameApp 构造接线（供 AppShell 一行接入）：
 *   this.disposers.push(attachNetApp(netPortFromApp(this.app, () => this.host.restart(),
 *     () => { if (this.screens.screenId === MAIN_MENU) this.screens.refresh(); })));
 */
export function netPortFromApp(app: GameApp, restart: () => void, refreshMenu?: () => void): NetAppPort {
  return {
    onRunEnd: (listener) => app.onRunEnd(listener),
    setRecommendation: (value) => app.setRecommendation(value),
    startModeWith: (mode, extra) => { app.selectMode(mode, extra); restart(); },
    refreshMenu,
  };
}

// ---------------------------------------------------------------- 每日一考

export type DailyReadiness = { ok: true } | { ok: false; reason: string };

/** 每日一考能否按服务器声明开考（补丁一致、需要的学生模型已下载、应用已接线）。 */
export function dailyReadiness(): DailyReadiness {
  if (status !== 'online' || !meta) return { ok: false, reason: '没有连上服务器' };
  if (!port) return { ok: false, reason: '联网每日一考尚未接入本页面（应用层接线缺失）' };
  const daily = meta.daily;
  const patchVersion = getPatch().version;
  if (patchVersion !== daily.patchVersion && !(patchVersion < 7 && daily.patchVersion < 7)) return { ok: false, reason: '规则正在同步，请稍候' };
  const hash = daily.tier.studentModelHash;
  if (hash !== null && !(modelCache.has(hash >>> 0) || embeddedModelBytes(hash >>> 0))) return { ok: false, reason: '今日档位的学生模型下载失败，暂时无法开考' };
  return { ok: true };
}

/**
 * 按服务器 meta.daily 开考：当日全服同一种子、固定档位与学生数、固定 960×720（模式定义）。
 * api 是屏幕上下文里的 ScreenAppApi（正式接线提供 startModeWith 时不用它）。
 */
export function startDaily(api: { startMode(mode: GameMode): void }): boolean {
  const ready = dailyReadiness();
  if (!ready.ok || !meta || !port) return false;
  const daily = meta.daily;
  const extra: Partial<SessionOptions> = {
    seed: { lo: daily.seedLo >>> 0, hi: daily.seedHi >>> 0 },
    students: daily.students,
    tierId: daily.tier.id,
    mixPermille: daily.tier.mixPermille,
  };
  if (port.startModeWith) port.startModeWith('daily', extra);
  else startModeVia(api, 'daily', extra);
  return true;
}

/** 当前（联网时为服务器）档位表里的档位。 */
export function tierById(id: string): Tier | undefined { return getTiers().find((tier) => tier.id === id); }

// ---------------------------------------------------------------- 榜单

export function fetchLeaderboard(scope: 'all' | 'daily', isBot: boolean, signal?: AbortSignal): Promise<Leaderboard> {
  if (!client) return Promise.reject(new NetError(0, 'network', '没有连上服务器'));
  return client.leaderboard({ scope, isBot, date: scope === 'daily' ? meta?.daily.date : undefined }, player?.token ?? null, signal);
}

export function fetchDuelBoard(isBot: boolean, signal?: AbortSignal): Promise<DuelBoard> {
  if (!client) return Promise.reject(new NetError(0, 'network', '没有连上服务器'));
  return client.duelBoard(isBot, signal);
}

/** 重新拉取补丁日志（教学改革日志屏打开时）。 */
export async function refreshPatchLog(): Promise<PatchEntry[]> {
  if (!client) return patches;
  try {
    const log = await client.patches();
    if (Array.isArray(log)) { patches = [...log].sort((a, b) => b.version - a.version); emit(); }
  } catch { /* 保留已有 */ }
  return patches;
}
