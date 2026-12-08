// 回放：逐 tick 输入的记录、游程编码、容器编解码与按核心导出重放（契约 §5）。
// 纯 ESM、无依赖；浏览器与 Node（含服务器工作线程）共用同一份。
//
// 回放 = { header, body }
//   header：JSON（见 REPLAY_HEADER_FIELDS），可选字段 params 为额外参数覆盖 [[键或下标, 值], ...]。
//   body：游程编码，若干 [u16 重复次数][20 字节记录]，记录 = f32 moveX, moveY, aimX, aimY,
//         u8 attacks, aimValid, perkChoice, reinforceAdd（小端）。
// 规范化规则（对局时必须“先规范化、再用规范化后的记录步进、步进成功后再写入回放”）：
//   attacks==0 时 aimValid=0 且 aim=(0,0)；pointerValid 一律不记录、步进时传 0；
//   非有限数一律记为 0；浮点先 Math.fround；attacks 取低 4 位；perkChoice 限 0..3；reinforceAdd 限 0..8。

import { FLAG_STUDENT_NN, FLAGS_MASK, isMode } from './modes.mjs';
import { decodeExtState } from './extState.mjs';
import {
  MODEL_SLOT_BOSS, MODEL_SLOT_STUDENT, applySetup, clearModel, hasExtensions, loadModel,
  readExtStateBytes,
} from './coreSetup.mjs';

export const REPLAY_VERSION = 1;
export const RECORD_BYTES = 20;
export const MAX_RUN = 0xffff;
export const REPLAY_MAGIC = 0x50524455; // 'UDRP' 小端
export const REPLAY_CONTAINER_VERSION = 1;
export const REPLAY_HEADER_FIELDS = Object.freeze([
  'v', 'mode', 'seedLo', 'seedHi', 'students', 'fieldW', 'fieldH', 'flags', 'patchVersion',
  'configHash', 'studentModelHash', 'bossModelHash', 'ticks', 'endStatus', 'clientKills', 'outcome',
]);
export const OUTCOMES = Object.freeze(['dead', 'abandon']);
/** decodeReplay 默认上限：整个容器 16 MiB、总 tick 数 2,000,000（约 9 小时）。 */
export const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_TICKS = 2_000_000;
const MAX_HEADER_BYTES = 64 * 1024;

export class ReplayError extends Error {
  /** @param {string} code 机器可读：format|header|config-hash|model-hash|setup|reset|step|core */
  constructor(code, message) {
    super(message);
    this.name = 'ReplayError';
    this.code = code;
  }
}

// ---------------------------------------------------------------- 记录与规范化

/**
 * 把一帧原始输入规范化。返回的对象就是应当喂给核心、并写入回放的那一份。
 * @param {{moveX?:number,moveY?:number,aimX?:number,aimY?:number,attacks?:number,aimValid?:boolean|number,perkChoice?:number,reinforceAdd?:number}} raw
 */
export function normalizeInput(raw) {
  const fin = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.fround(v) : 0);
  const attacks = Number.isInteger(raw.attacks) ? raw.attacks & 15 : 0;
  let aimX = fin(raw.aimX);
  let aimY = fin(raw.aimY);
  // 与桥接 normalize_aim 同一判据：长度 < 1e-6 视为无方向
  const aimValid = attacks !== 0 && Boolean(raw.aimValid) && Math.hypot(aimX, aimY) >= 1e-6 ? 1 : 0;
  if (!aimValid) { aimX = 0; aimY = 0; }
  const perk = Number.isInteger(raw.perkChoice) && raw.perkChoice >= 0 && raw.perkChoice <= 3 ? raw.perkChoice : 0;
  let reinforce = 0;
  if (typeof raw.reinforceAdd === 'number' && Number.isFinite(raw.reinforceAdd)) {
    reinforce = Math.min(8, Math.max(0, Math.floor(raw.reinforceAdd)));
  }
  return {
    moveX: fin(raw.moveX), moveY: fin(raw.moveY), aimX, aimY,
    attacks, aimValid, perkChoice: perk, reinforceAdd: reinforce,
  };
}

/** 规范化记录 -> 20 字节。输入应当已经过 normalizeInput。 */
export function encodeRecord(record, out = new Uint8Array(RECORD_BYTES)) {
  const view = new DataView(out.buffer, out.byteOffset, RECORD_BYTES);
  view.setFloat32(0, record.moveX, true); view.setFloat32(4, record.moveY, true);
  view.setFloat32(8, record.aimX, true); view.setFloat32(12, record.aimY, true);
  out[16] = record.attacks; out[17] = record.aimValid ? 1 : 0;
  out[18] = record.perkChoice; out[19] = record.reinforceAdd;
  return out;
}

/** 20 字节 -> 记录对象。 */
export function decodeRecord(bytes, offset = 0) {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, RECORD_BYTES);
  return {
    moveX: view.getFloat32(0, true), moveY: view.getFloat32(4, true),
    aimX: view.getFloat32(8, true), aimY: view.getFloat32(12, true),
    attacks: bytes[offset + 16], aimValid: bytes[offset + 17], perkChoice: bytes[offset + 18],
    reinforceAdd: bytes[offset + 19],
  };
}

/**
 * 用一条规范化记录推进核心一个 tick（对局与重放共用，保证逐位一致）。
 * 返回核心的 step 结果（1 = 已推进，0 = 被拒绝：对局已结束/截断/输入非法）。
 */
export function stepCore(core, record) {
  // 每个 tick 都显式写锁存（含 0），否则此前被拒绝的 step 残留的锁存会被后面的 tick 误消费。
  // 没有扩展导出的旧核心（基线 Wasm）不受影响。
  if (typeof core._demo_ext_input === 'function') core._demo_ext_input(record.perkChoice, record.reinforceAdd);
  return record.aimValid
    ? core._demo_step_aim(record.moveX, record.moveY, 0, 0, 0, record.attacks, record.aimX, record.aimY)
    : core._demo_step(record.moveX, record.moveY, 0, 0, 0, record.attacks);
}

// ---------------------------------------------------------------- 记录器

export class ReplayRecorder {
  /**
   * @param {object} header 起始字段：mode、seedLo、seedHi、students、fieldW、fieldH、flags、patchVersion、
   *   configHash、studentModelHash、bossModelHash，可选 params。ticks/endStatus/clientKills/outcome 在 finish 时给出。
   */
  constructor(header) {
    this.header = { ...header, v: REPLAY_VERSION };
    this._chunks = [];
    this._cur = new Uint8Array(RECORD_BYTES);
    this._curCount = 0;
    this._ticks = 0;
  }

  get ticks() { return this._ticks; }

  /**
   * 追加一条“核心已接受”的规范化记录。正确顺序：normalizeInput(raw) → stepCore(core, 规范化结果)
   * → 返回 1 时才 push(规范化结果)。被核心拒绝的 step 不进回放。
   */
  push(record) {
    this._append(encodeRecord(record));
  }

  /** 直接追加核心给出的 20 字节规范化记录（Boss AI 驱动的 demo_ext_step_ai 之后使用）。 */
  recordBytes(bytes20) {
    if (!(bytes20 instanceof Uint8Array) || bytes20.length !== RECORD_BYTES) throw new RangeError('记录必须是 20 字节');
    this._append(bytes20);
  }

  _append(rec) {
    if (this._curCount > 0 && this._curCount < MAX_RUN && sameBytes(this._cur, rec)) {
      this._curCount++;
    } else {
      this._flush();
      this._cur.set(rec);
      this._curCount = 1;
    }
    this._ticks++;
  }

  _flush() {
    if (this._curCount === 0) return;
    const chunk = new Uint8Array(2 + RECORD_BYTES);
    chunk[0] = this._curCount & 0xff; chunk[1] = this._curCount >> 8;
    chunk.set(this._cur, 2);
    this._chunks.push(chunk);
    this._curCount = 0;
  }

  /** 结束并产出回放对象（可重复调用，结果不变）。 */
  finish({ endStatus, clientKills, outcome }) {
    this._flush();
    const body = new Uint8Array(this._chunks.length * (2 + RECORD_BYTES));
    this._chunks.forEach((chunk, i) => body.set(chunk, i * chunk.length));
    const header = canonicalHeader({ ...this.header, ticks: this._ticks, endStatus, clientKills, outcome });
    return { header, body };
  }
}

function sameBytes(a, b) {
  for (let i = 0; i < RECORD_BYTES; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ---------------------------------------------------------------- 头部校验与容器编解码

function isU32(v) { return Number.isInteger(v) && v >= 0 && v <= 0xffffffff; }

/** 校验并整理头部（固定键序；可选 params 保留）。不合法抛 ReplayError('header')。 */
export function canonicalHeader(h) {
  const fail = (what) => { throw new ReplayError('header', `回放头部不合法：${what}`); };
  if (h === null || typeof h !== 'object') fail('不是对象');
  if (h.v !== REPLAY_VERSION) fail(`v=${h.v}`);
  if (!isMode(h.mode)) fail(`mode=${h.mode}`);
  for (const key of ['seedLo', 'seedHi', 'configHash', 'studentModelHash', 'bossModelHash', 'patchVersion', 'clientKills', 'endStatus']) {
    if (!isU32(h[key])) fail(`${key}=${h[key]}`);
  }
  if (!Number.isInteger(h.students) || h.students < 1 || h.students > 8) fail(`students=${h.students}`);
  if (!Number.isFinite(h.fieldW) || !Number.isFinite(h.fieldH) || h.fieldW <= 0 || h.fieldH <= 0) fail('场地尺寸');
  if (!Number.isInteger(h.flags) || h.flags < 0 || (h.flags & ~FLAGS_MASK) !== 0) fail(`flags=${h.flags}`);
  if (!Number.isInteger(h.ticks) || h.ticks < 0 || h.ticks > DEFAULT_MAX_TICKS) fail(`ticks=${h.ticks}`);
  if (!OUTCOMES.includes(h.outcome)) fail(`outcome=${h.outcome}`);
  const out = {};
  for (const key of REPLAY_HEADER_FIELDS) out[key] = h[key];
  if (h.params !== undefined) {
    if (!Array.isArray(h.params) || h.params.length > 512 ||
        !h.params.every((p) => Array.isArray(p) && p.length === 2 && (typeof p[0] === 'string' || Number.isInteger(p[0])) &&
          typeof p[1] === 'number' && Number.isFinite(p[1]))) fail('params');
    out.params = h.params.map(([k, v]) => [k, v]);
  }
  return out;
}

/** 游程编码体 -> 总 tick 数；格式不合法抛 ReplayError('format')。 */
export function countBodyTicks(body) {
  if (!(body instanceof Uint8Array)) throw new ReplayError('format', '回放体必须是 Uint8Array');
  const step = 2 + RECORD_BYTES;
  if (body.length % step !== 0) throw new ReplayError('format', '回放体长度不是 22 的倍数');
  let ticks = 0;
  for (let at = 0; at < body.length; at += step) {
    const run = body[at] | (body[at + 1] << 8);
    if (run === 0) throw new ReplayError('format', '游程重复次数为 0');
    ticks += run;
  }
  return ticks;
}

/** 回放 -> 字节：'UDRP' + u32 容器版本 + u32 头长 + 头 JSON(UTF-8) + u32 体长 + 体。 */
export function encodeReplay(replay) {
  const header = canonicalHeader(replay.header);
  if (countBodyTicks(replay.body) !== header.ticks) throw new ReplayError('format', '头部 ticks 与回放体 tick 总数不符');
  const json = new TextEncoder().encode(JSON.stringify(header));
  if (json.length > MAX_HEADER_BYTES) throw new ReplayError('format', '头部过大');
  const out = new Uint8Array(4 + 4 + 4 + json.length + 4 + replay.body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, REPLAY_MAGIC, true);
  view.setUint32(4, REPLAY_CONTAINER_VERSION, true);
  view.setUint32(8, json.length, true);
  out.set(json, 12);
  view.setUint32(12 + json.length, replay.body.length, true);
  out.set(replay.body, 16 + json.length);
  return out;
}

/** 字节 -> 回放。严格校验：魔数、版本、长度、头部、游程与 tick 总数；多余字节拒绝。 */
export function decodeReplay(bytes, { maxBytes = DEFAULT_MAX_BYTES } = {}) {
  if (!(bytes instanceof Uint8Array)) throw new ReplayError('format', '需要 Uint8Array');
  if (bytes.length < 16 || bytes.length > maxBytes) throw new ReplayError('format', `回放大小不合法：${bytes.length}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== REPLAY_MAGIC) throw new ReplayError('format', '魔数错误');
  if (view.getUint32(4, true) !== REPLAY_CONTAINER_VERSION) throw new ReplayError('format', '容器版本不支持');
  const headerLen = view.getUint32(8, true);
  if (headerLen > MAX_HEADER_BYTES || 12 + headerLen + 4 > bytes.length) throw new ReplayError('format', '头部长度越界');
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(12, 12 + headerLen)));
  } catch (error) {
    throw new ReplayError('format', `头部不是合法 JSON：${error.message}`);
  }
  const header = canonicalHeader(parsed);
  const bodyLen = view.getUint32(12 + headerLen, true);
  if (16 + headerLen + bodyLen !== bytes.length) throw new ReplayError('format', '体长度与容器不符');
  const body = bytes.slice(16 + headerLen);
  if (countBodyTicks(body) !== header.ticks) throw new ReplayError('format', '头部 ticks 与回放体 tick 总数不符');
  return { header, body };
}

/** 逐条产出展开后的 20 字节记录视图（每 tick 一条）。 */
export function* iterateRecords(body) {
  const step = 2 + RECORD_BYTES;
  for (let at = 0; at < body.length; at += step) {
    const run = body[at] | (body[at + 1] << 8);
    const rec = body.subarray(at + 2, at + step);
    for (let i = 0; i < run; i++) yield rec;
  }
}

/** 展开为连续的 ticks×20 字节（原生回放器的任务文件使用）。 */
export function expandBody(body) {
  const out = new Uint8Array(countBodyTicks(body) * RECORD_BYTES);
  let at = 0;
  for (const rec of iterateRecords(body)) { out.set(rec, at); at += RECORD_BYTES; }
  return out;
}

/** 字节 <-> base64（浏览器与 Node 通用，分块避免超长参数）。 */
export function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
export function base64ToBytes(text) {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

// ---------------------------------------------------------------- 重放

/** 读当前对局的关键快照字段：tick、status(0 进行中)、kills(累计击倒)、gpaHundredths 等。 */
export function readCoreSummary(core) {
  const ptr = core._demo_snapshot();
  const size = core._demo_snapshot_size();
  if (!ptr || size < 64 * 4) throw new ReplayError('core', '核心没有可用快照');
  const view = new DataView(core.HEAPU8.buffer, ptr, size);
  const u = (word) => view.getUint32(word * 4, true);
  return { tick: u(3), status: u(4), gpaHundredths: u(50), kills: u(51), deployed: u(52), wavesCleared: u(46) };
}

/**
 * 按核心导出重放一局并返回复算结果。
 * @param core Emscripten 核心实例（需最终冲刺构建的 demo_ext_* 导出）
 * @param replay {header, body}（decodeReplay 的结果或 ReplayRecorder.finish 的结果）
 * @param setup 重放需要但回放里没有的东西：
 *   models: {student?: Uint8Array, boss?: Uint8Array}（服务器从自己的库按哈希取；不信任客户端给的权重）
 *   params: [[键或下标, 值], ...]（补丁参数；服务器按 patchVersion 取）。header.params（可选）随后覆盖。
 *   expectedConfigHash: 服务器自己预先复算的期望配置哈希（强烈建议提供：header.params 与 header.configHash 都由客户端给出）。
 * 无法重放（配置哈希/模型哈希不符、核心拒绝 step 等）抛 ReplayError；能重放完则返回结果，
 * 其中 mismatches 列出与头部自报不符的项（ticks、endStatus、clientKills）。
 * 返回：{ ok, ticks, status, kills, gpaHundredths, state(decodeExtState), mismatches }
 */
export function runReplay(core, replay, setup = {}) {
  if (!hasExtensions(core)) throw new ReplayError('core', '核心缺少 demo_ext_* 扩展导出');
  const header = canonicalHeader(replay.header);
  if (countBodyTicks(replay.body) !== header.ticks) throw new ReplayError('format', '头部 ticks 与回放体 tick 总数不符');

  try {
    if (setup.models?.student) loadModel(core, MODEL_SLOT_STUDENT, setup.models.student);
    if (setup.models?.boss) loadModel(core, MODEL_SLOT_BOSS, setup.models.boss);
  } catch (error) {
    throw new ReplayError('model-hash', `装入模型失败：${error.message}`);
  }
  if (header.flags & FLAG_STUDENT_NN) {
    // 学生 NN 开启时，结果取决于槽里的模型：必须与头部记录的哈希一致（0 = 当时槽为空，核心回退脚本）
    if (header.studentModelHash === 0) clearModel(core, MODEL_SLOT_STUDENT);
    const have = core._demo_ext_model_hash(MODEL_SLOT_STUDENT) >>> 0;
    if (have !== header.studentModelHash) {
      throw new ReplayError('model-hash', `学生模型哈希不符：头部 ${header.studentModelHash}，实际 ${have}`);
    }
  }
  try {
    applySetup(core, {
      flags: header.flags,
      patchVersion: header.patchVersion >= 7 ? header.patchVersion : 0,
      params: [...(setup.params ?? []), ...(header.params ?? [])],
    });
  } catch (error) {
    throw new ReplayError('setup', error.message);
  }
  if (core._demo_reset_sized(header.seedLo, header.seedHi, header.students, header.fieldW, header.fieldH) !== 1) {
    throw new ReplayError('reset', '核心拒绝了重置（参数在该场地尺寸下不合法？）');
  }
  const initial = decodeExtState(readExtStateBytes(core));
  if (initial.configHash !== header.configHash) {
    throw new ReplayError('config-hash', `配置哈希不符：头部 ${header.configHash}，复算 ${initial.configHash}`);
  }
  // 头部的 params 与 configHash 都来自客户端，二者互相自洽并不代表规则是服务器认可的那一套。
  // 服务器应传入自己算出的期望哈希（按模式/补丁/配方在可信核心上预先复算），这里再核一次。
  if (setup.expectedConfigHash !== undefined && initial.configHash !== (setup.expectedConfigHash >>> 0)) {
    throw new ReplayError('config-hash', `配置哈希与期望不符：期望 ${setup.expectedConfigHash >>> 0}，复算 ${initial.configHash}`);
  }

  let tick = 0;
  for (const rec of iterateRecords(replay.body)) {
    if (stepCore(core, decodeRecord(rec)) !== 1) throw new ReplayError('step', `第 ${tick} 个 tick 被核心拒绝（对局已结束或输入非法）`);
    tick++;
  }

  const snap = readCoreSummary(core);
  const state = decodeExtState(readExtStateBytes(core));
  const mismatches = [];
  if (snap.tick !== header.ticks) mismatches.push({ field: 'ticks', claimed: header.ticks, actual: snap.tick });
  if (snap.status !== header.endStatus) mismatches.push({ field: 'endStatus', claimed: header.endStatus, actual: snap.status });
  if (snap.kills !== header.clientKills) mismatches.push({ field: 'clientKills', claimed: header.clientKills, actual: snap.kills });
  return {
    ok: mismatches.length === 0, ticks: snap.tick, status: snap.status, kills: snap.kills,
    gpaHundredths: snap.gpaHundredths, state, mismatches,
  };
}
