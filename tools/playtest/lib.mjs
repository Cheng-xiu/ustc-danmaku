// 试玩预检与压测共用的小工具：HTTP、机器人账号缓存、备好一局回放、VPS 只读采样、分位数。
// 所有账号都是 isBot、昵称前缀 AI·（真人榜不会出现它们）。令牌缓存在仓库之外（~/.danmaku/playtest-bots.json），不进仓库。
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { bytesToBase64 } from '../../packages/shared/replay.mjs';
import { DEFAULT_WASM_DIR, copyWasm, loadCore, personaList, playGame } from '../insight/bots/play.mjs';

export const DEFAULT_SERVER = 'http://82.47.146.198';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const CACHE = join(homedir(), '.danmaku', 'playtest-bots.json');

export function quantile(values, q) {
  if (!values.length) return null;
  const a = [...values].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.max(0, Math.ceil(q * a.length) - 1))];
}

/** 一次请求（不自动重试），返回 {status, json, text, ms, headers}。 */
export async function http(base, method, path, { body, token, timeoutMs = 60000, raw = false } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const t0 = performance.now();
  const res = await fetch(base.replace(/\/+$/, '') + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  const buf = new Uint8Array(await res.arrayBuffer());
  const ms = performance.now() - t0;
  if (raw) return { status: res.status, bytes: buf, ms, headers: res.headers };
  const text = new TextDecoder().decode(buf);
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
  return { status: res.status, json, text, ms, headers: res.headers };
}

/** 遇 429 按 retry-after 等待重试；返回最终响应并附带 retries / waitedMs。 */
export async function httpRetry(base, method, path, opts = {}, { maxRetries = 40, log = () => {} } = {}) {
  let retries = 0;
  let waitedMs = 0;
  for (;;) {
    const r = await http(base, method, path, opts);
    if (r.status === 429 && retries < maxRetries) {
      const wait = Math.min(90, Number(r.headers.get('retry-after')) || 2);
      log(`${method} ${path} 429，${wait} 秒后重试`);
      await sleep(wait * 1000);
      waitedMs += wait * 1000;
      retries++;
      continue;
    }
    return { ...r, retries, waitedMs };
  }
}

// ---------------------------------------------------------------- 机器人账号缓存
function readCache() {
  try { return JSON.parse(readFileSync(CACHE, 'utf8')); } catch { return {}; }
}
function writeCache(c) {
  mkdirSync(dirname(CACHE), { recursive: true });
  writeFileSync(CACHE, JSON.stringify(c, null, 1));
}

/**
 * 取第 index 个压测账号（同一服务器上复用，免得每次都占用“每 IP 每分钟 1 个”的注册额度）。
 * 昵称 AI·压测NN（isBot）。注册遇到 429 会按 retry-after 等待。
 */
export async function ensureBotAccount(base, index, { log = () => {}, tag = '压测' } = {}) {
  const cache = readCache();
  const key = base.replace(/\/+$/, '');
  cache[key] ??= {};
  const nick = `AI·${tag}${String(index).padStart(2, '0')}`;
  const hit = cache[key][nick];
  if (hit) {
    const probe = await http(base, 'GET', '/api/recommend', { token: hit.token });
    if (probe.status === 200 || probe.status === 429) return { ...hit, nickname: nick, reused: true };
  }
  const r = await httpRetry(base, 'POST', '/api/players', { body: { nickname: nick, isBot: true } }, { log });
  if (r.status !== 201) throw new Error(`注册 ${nick} 失败：${r.status} ${r.text}`);
  const fresh = readCache();
  fresh[key] ??= {};
  fresh[key][nick] = { playerId: r.json.playerId, token: r.json.token };
  writeCache(fresh);
  return { playerId: r.json.playerId, token: r.json.token, nickname: r.json.nickname, reused: false, registerWaitMs: r.waitedMs };
}

// ---------------------------------------------------------------- 备好一局（本地 Wasm 脚本 AI 打完，得到可上传的回放）
export class GameFactory {
  constructor(base) { this.base = base; this.models = new Map(); this.patches = new Map(); }
  async init() {
    this.copy = copyWasm(DEFAULT_WASM_DIR);
    this.core = await loadCore(this.copy.dir);
    this.personas = personaList(this.core).map((p) => p.name);
    this.meta = (await http(this.base, 'GET', '/api/meta')).json;
    return this;
  }
  close() { this.copy?.cleanup(); }
  async patchParams(version) {
    if (version < 7) return [];
    if (!this.patches.has(version)) {
      const list = (await http(this.base, 'GET', '/api/patches')).json ?? [];
      const p = list.find((x) => x.version === version);
      if (!p) throw new Error(`服务器补丁列表里没有 v${version}`);
      this.patches.set(version, p.params);
    }
    return this.patches.get(version);
  }
  async model(hash) {
    if (hash === null || hash === undefined) return null;
    if (!this.models.has(hash)) {
      const entry = this.meta.models.student.find((m) => m.hash === hash);
      if (!entry) throw new Error(`meta 里找不到学生模型 ${hash}`);
      const r = await http(this.base, 'GET', `/api/models/${entry.id}`, { raw: true });
      if (r.status !== 200) throw new Error(`下载模型 ${entry.id} 失败：${r.status}`);
      this.models.set(hash, r.bytes);
    }
    return this.models.get(hash);
  }
  /** @returns {{body:object, tier:object, kills:number, ticks:number}} body 可直接 POST /api/runs */
  async prepare({ tierId, persona, seed, maxTicks = 10800 }) {
    const tier = this.meta.tiers.find((t) => t.id === tierId);
    if (!tier) throw new Error(`档位 ${tierId} 不在 meta.tiers 里`);
    const patchVersion = this.meta.patch?.version ?? 6;
    const played = playGame(this.core, {
      persona, seedLo: seed >>> 0, seedHi: Math.imul(seed, 2654435761) >>> 0, students: 3, fieldW: 960, fieldH: 720,
      patchVersion, patchParams: await this.patchParams(patchVersion), tier, studentModel: await this.model(tier.studentModelHash),
      maxTicks, mode: 'standard',
    });
    return {
      tier, kills: played.summary.kills, ticks: played.summary.tick, outcome: played.replay.header.outcome,
      body: { header: played.replay.header, replay: bytesToBase64(played.replay.body), botMeta: { persona } },
    };
  }
}

// ---------------------------------------------------------------- VPS 只读采样（ssh 里循环 systemctl show / /proc，不改任何东西）
const SAMPLE_CMD = 'echo ts=$(date +%s.%N); systemctl show -p ActiveState,MemoryCurrent,MemoryPeak,CPUUsageNSec,NRestarts,MainPID danmaku; '
  + 'echo pmrec_active=$(systemctl is-active pmrec); systemctl show -p MainPID,NRestarts,MemoryCurrent,CPUUsageNSec pmrec | sed "s/^/pmrec_/"; '
  + 'echo load=$(cut -d" " -f1-3 /proc/loadavg); echo memavail_kb=$(awk "/MemAvailable/{print \\$2}" /proc/meminfo)';

export const SSH_ARGS = ['-i', join(homedir(), '.ssh', 'sbot_vps'), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'ubuntu@82.47.146.198'];

export function parseSample(text) {
  const kv = {};
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0) kv[line.slice(0, i)] = line.slice(i + 1);
  }
  const n = (k) => (/^\d+$/.test(kv[k] ?? '') ? Number(kv[k]) : null);
  return {
    ts: Number(kv.ts), danmakuState: kv.ActiveState, memCur: n('MemoryCurrent'), memPeak: n('MemoryPeak'), cpuNs: n('CPUUsageNSec'),
    restarts: n('NRestarts'), pid: n('MainPID'), pmrecActive: kv.pmrec_active, pmrecPid: n('pmrec_MainPID'), pmrecRestarts: n('pmrec_NRestarts'),
    pmrecMem: n('pmrec_MemoryCurrent'), pmrecCpuNs: n('pmrec_CPUUsageNSec'), load: kv.load, memAvailKb: n('memavail_kb'),
  };
}

/** 一次性读取（预检用）。ssh 失败返回 null。 */
export function sshOnce() {
  return new Promise((resolve) => {
    const p = spawn('ssh', [...SSH_ARGS, SAMPLE_CMD], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve(code === 0 ? parseSample(out) : null));
    p.on('error', () => resolve(null));
    setTimeout(() => p.kill(), 20000).unref();
  });
}

/** 持续采样（每次循环里远端 sleep 2 秒）；stop() 返回全部样本。CPU 百分比相对 danmaku 的 60% 配额（0.6 核）。 */
export function startSampler({ onSample } = {}) {
  const remote = `while true; do ${SAMPLE_CMD}; echo END; sleep 2; done`;
  const p = spawn('ssh', [...SSH_ARGS, remote], { stdio: ['ignore', 'pipe', 'ignore'] });
  p.on('error', () => {});
  const samples = [];
  let buf = '';
  p.stdout.on('data', (d) => {
    buf += d;
    let m;
    while ((m = /END\r?\n/.exec(buf))) {
      const s = parseSample(buf.slice(0, m.index));
      buf = buf.slice(m.index + m[0].length);
      const prev = samples[samples.length - 1];
      if (prev && s.ts > prev.ts) {
        if (s.cpuNs !== null && prev.cpuNs !== null) s.cpuPctQuota = ((s.cpuNs - prev.cpuNs) / 1e9 / (s.ts - prev.ts) / 0.6) * 100;
        if (s.pmrecCpuNs !== null && prev.pmrecCpuNs !== null) s.pmrecCpuPct = ((s.pmrecCpuNs - prev.pmrecCpuNs) / 1e9 / (s.ts - prev.ts)) * 100;
      }
      samples.push(s);
      onSample?.(s);
    }
  });
  return { samples, stop() { p.kill(); return samples; } };
}

export const mib = (b) => (b === null || b === undefined ? null : Math.round((b / 1048576) * 10) / 10);
