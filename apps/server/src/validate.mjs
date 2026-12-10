// 输入校验：昵称、回放头、base64、查询参数。
import { Buffer } from 'node:buffer';
import { HttpError } from './http.mjs';

export const MODES = ['classic', 'standard', 'daily', 'duel', 'gallery', 'tutorial'];
export const FLAG_PERKS = 1;
export const FLAG_REINFORCE = 2;
export const FLAG_STUDENT_NN = 4;

const NICK_RE = /^[\p{L}\p{N}_\-·.]+(?: [\p{L}\p{N}_\-·.]+)*$/u;

/** 昵称：NFKC 规范化后 1–16 个字符，仅限字母/数字/下划线/连字符/点/间隔号，单个空格可在中间。 */
export function validateNickname(raw) {
  if (typeof raw !== 'string') throw new HttpError(400, 'bad_nickname', '昵称必须是字符串');
  const nick = raw.normalize('NFKC').trim();
  const len = [...nick].length;
  if (len < 1 || len > 16) throw new HttpError(400, 'bad_nickname', '昵称长度需为 1–16 个字符');
  if (!NICK_RE.test(nick)) {
    throw new HttpError(400, 'bad_nickname', '昵称只能包含文字、数字、下划线、连字符、点和中间的单个空格');
  }
  return nick;
}

const isU32 = (v) => Number.isInteger(v) && v >= 0 && v <= 0xffffffff;
const isIntIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

/**
 * 校验并规范化回放头（契约 §5）。只保留已知字段，丢弃其余，防止垃圾数据入库。
 * @param {any} h
 * @param {{maxTicks:number}} limits
 */
export function validateHeader(h, limits) {
  const bad = (msg) => new HttpError(400, 'bad_header', `回放头无效：${msg}`);
  if (h === null || typeof h !== 'object' || Array.isArray(h)) throw bad('必须是对象');
  if (h.v !== 1) throw bad('v 必须为 1');
  if (!MODES.includes(h.mode)) throw bad('mode 未知');
  if (!isU32(h.seedLo) || !isU32(h.seedHi)) throw bad('seedLo/seedHi 必须是 u32');
  if (!isIntIn(h.students, 1, 8)) throw bad('students 需在 1..8');
  // 场地随窗口按等面积缩放，可以不是整数（例如 1120×617.14…），只要求有限且在范围内
  const inField = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 200 && v <= 4096;
  if (!inField(h.fieldW) || !inField(h.fieldH)) throw bad('场地尺寸超出范围');
  if (!isIntIn(h.flags, 0, 7)) throw bad('flags 需在 0..7');
  if (!(h.patchVersion === 0 || h.patchVersion === 6 || isIntIn(h.patchVersion, 7, 0x7fffffff))) {
    throw bad('patchVersion 需为 0、6 或 ≥7');
  }
  for (const k of ['configHash', 'studentModelHash', 'bossModelHash']) {
    if (!isU32(h[k])) throw bad(`${k} 必须是 u32`);
  }
  if (!isIntIn(h.ticks, 0, limits.maxTicks)) throw bad(`ticks 需在 0..${limits.maxTicks}`);
  if (!isIntIn(h.endStatus, 0, 3)) throw bad('endStatus 需在 0..3');
  if (!isIntIn(h.clientKills, 0, 100000)) throw bad('clientKills 超出范围');
  if (h.outcome !== 'dead' && h.outcome !== 'abandon') throw bad("outcome 必须是 'dead' 或 'abandon'");
  if (h.outcome === 'abandon' && h.endStatus !== 0) throw bad('abandon 的 endStatus 必须为 0（运行中）');
  if (h.outcome === 'dead' && h.endStatus === 0) throw bad('dead 的 endStatus 不能为 0');
  if ((h.flags & FLAG_STUDENT_NN) !== 0 && h.studentModelHash === 0) {
    throw bad('启用学生 NN 时必须给出 studentModelHash');
  }
  const out = {
    v: 1, mode: h.mode, seedLo: h.seedLo, seedHi: h.seedHi, students: h.students,
    fieldW: h.fieldW, fieldH: h.fieldH, flags: h.flags,
    patchVersion: h.patchVersion === 0 ? 6 : h.patchVersion,
    configHash: h.configHash, studentModelHash: h.studentModelHash, bossModelHash: h.bossModelHash,
    ticks: h.ticks, endStatus: h.endStatus, clientKills: h.clientKills, outcome: h.outcome,
  };
  // 可选 params（契约 §5）：配方给出的覆盖，如 student.nn_mix_permille。这里只做形状校验；
  // 哪些键被允许由 rules.mjs 按模式判定，值是否被服务器认可由期望配置哈希判定。
  if (h.params !== undefined) {
    if (!Array.isArray(h.params) || h.params.length > MAX_HEADER_PARAMS) throw bad(`params 必须是至多 ${MAX_HEADER_PARAMS} 项的数组`);
    out.params = h.params.map((p) => {
      if (!Array.isArray(p) || p.length !== 2) throw bad('params 每项必须是 [键, 值]');
      const [k, v] = p;
      const keyOk = (typeof k === 'string' && k.length >= 1 && k.length <= 64) || isIntIn(k, 0, 1023);
      if (!keyOk) throw bad('params 的键必须是 1..64 字符的字符串或参数下标');
      if (typeof v !== 'number' || !Number.isFinite(v)) throw bad('params 的值必须是有限数');
      return [k, v];
    });
  }
  return out;
}

// 形状上限，不是允许键集（允许哪些键由 rules.mjs 按模式判定）。参数表 v8 起 67 键，留到 128 以容纳全表回放头。
export const MAX_HEADER_PARAMS = 128;

/** botMeta.simulatedAt 的允许范围：2000-01-01 .. 2100-01-01（毫秒）。 */
export const SIMULATED_AT_RANGE = Object.freeze([946684800000, 4102444800000]);

/**
 * 上传时可选的 botMeta { persona?, simulatedAt? }：只接受 isBot 玩家（AI 虚拟玩家灌数）。
 * persona：虚拟玩家自称的人格名（1..32 字符，无控制字符）；simulatedAt：虚拟时钟下“本局结束时刻”（毫秒整数），
 * 只用于会话特征（60 秒内再开局等），不影响复算、入榜、排序与真人统计。
 * @returns {{persona:string|null, simulatedAt:number|null} | null}
 */
export function validateBotMeta(raw, isBot) {
  if (raw === undefined || raw === null) return null;
  if (!isBot) throw new HttpError(400, 'bot_meta_not_allowed', 'botMeta 只接受注册时声明 isBot 的虚拟玩家');
  const bad = (m) => new HttpError(400, 'bad_bot_meta', `botMeta 无效：${m}`);
  if (typeof raw !== 'object' || Array.isArray(raw)) throw bad('必须是对象');
  for (const k of Object.keys(raw)) if (k !== 'persona' && k !== 'simulatedAt') throw bad(`未知字段 ${k}`);
  let persona = null;
  if (raw.persona !== undefined && raw.persona !== null) {
    const len = typeof raw.persona === 'string' ? [...raw.persona].length : 0;
    if (len < 1 || len > 32 || /\p{Cc}/u.test(raw.persona)) throw bad('persona 必须是 1..32 字符、无控制字符的字符串');
    persona = raw.persona;
  }
  let simulatedAt = null;
  if (raw.simulatedAt !== undefined && raw.simulatedAt !== null) {
    const v = raw.simulatedAt;
    if (!Number.isSafeInteger(v) || v < SIMULATED_AT_RANGE[0] || v > SIMULATED_AT_RANGE[1]) {
      throw bad('simulatedAt 必须是 2000..2100 年之间的毫秒时间戳整数');
    }
    simulatedAt = v;
  }
  return { persona, simulatedAt };
}

/** 严格 base64 解码（不接受空白和 URL 安全字符），并限制解码后的字节数。 */
export function decodeBase64Strict(s, maxBytes) {
  if (typeof s !== 'string' || s.length === 0) throw new HttpError(400, 'bad_replay', 'replay 必须是非空 base64 字符串');
  if (s.length > Math.ceil((maxBytes * 4) / 3) + 4) throw new HttpError(413, 'replay_too_large', `回放过大（上限 ${maxBytes} 字节）`);
  if (s.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) throw new HttpError(400, 'bad_replay', 'replay 不是合法的 base64');
  const buf = Buffer.from(s, 'base64');
  if (buf.length > maxBytes) throw new HttpError(413, 'replay_too_large', `回放过大（上限 ${maxBytes} 字节）`);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
}

export function queryInt(url, name, { def, min, max }) {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === '') return def;
  if (!/^-?\d+$/.test(raw)) throw new HttpError(400, 'bad_query', `参数 ${name} 必须是整数`);
  const v = Number(raw);
  if (v < min || v > max) throw new HttpError(400, 'bad_query', `参数 ${name} 需在 ${min}..${max}`);
  return v;
}
