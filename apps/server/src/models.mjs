// 模型（UDNN1，契约 §3.7）校验与哈希；参数表（sim --dump-params）的可选加载与补丁校验。
import { existsSync, readFileSync } from 'node:fs';
import { HttpError } from './http.mjs';

/** FNV-1a 32 位（与 C 的 ai_model_hash 对应：对模型字节整体做哈希）。 */
export function fnv1a32(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export const UDNN_MAGIC = 0x4e4e4455;
const HEADER_WORDS = 17;

/**
 * 校验 UDNN1 字节：魔数、版本、角色、层尺寸与总字节数精确相符、权重全为有限数。
 * @param {Uint8Array} bytes
 * @param {'student'|'boss'} role
 */
export function validateUdnn(bytes, role, maxBytes) {
  const bad = (m) => new HttpError(400, 'bad_model', `模型无效：${m}`);
  if (bytes.length < HEADER_WORDS * 4) throw bad('文件过短');
  if (bytes.length > maxBytes) throw new HttpError(413, 'body_too_large', `模型过大（上限 ${maxBytes} 字节）`);
  if (bytes.length % 4 !== 0) throw bad('长度不是 4 的倍数');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const w = (i) => dv.getUint32(i * 4, true);
  if (w(0) !== UDNN_MAGIC) throw bad('魔数不符（不是 UDNN1）');
  if (w(1) !== 1) throw bad('版本必须为 1');
  const roleId = role === 'student' ? 0 : 1;
  if (w(2) !== roleId) throw bad(`模型 role 与 ${role} 不一致`);
  const obsDim = w(4);
  const nHidden = w(5);
  const nHeads = w(9);
  if (obsDim < 1 || obsDim > 4096) throw bad('obs_dim 超出范围');
  if (nHidden < 1 || nHidden > 3 || nHeads < 1 || nHeads > 3) throw bad('隐藏层或输出头数量超出 1..3');
  let floats = 0;
  let inDim = obsDim;
  for (let i = 0; i < nHidden; i++) {
    const out = w(6 + i);
    if (out < 1 || out > 4096) throw bad('隐藏层宽度超出范围');
    floats += out * inDim + out;
    inDim = out;
  }
  for (let i = 0; i < nHeads; i++) {
    const out = w(10 + i);
    if (out < 1 || out > 256) throw bad('输出头宽度超出范围');
    floats += out * inDim + out;
  }
  if (bytes.length !== (HEADER_WORDS + floats) * 4) throw bad('文件大小与头部声明的层尺寸不符');
  for (let i = HEADER_WORDS; i < HEADER_WORDS + floats; i++) {
    if (!Number.isFinite(dv.getFloat32(i * 4, true))) throw bad('权重含 NaN 或无穷');
  }
  return { obsDim, role: roleId };
}

/**
 * 读取参数表 JSON（任务 A1 的 `sim --dump-params` 输出）。格式容忍：数组或 {params:[…]}；
 * 条目字段 key、hard_min/hardMin、hard_max/hardMax、默认值 default/def/value、is_int/isInt。
 * 文件不存在返回 null（此时补丁校验只检查类型，不检查键名与边界）。
 */
export function loadParamTable(path) {
  if (!path || !existsSync(path)) return null;
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const list = Array.isArray(raw) ? raw : raw.params;
  if (!Array.isArray(list)) throw new Error(`参数表格式无法识别：${path}`);
  const table = new Map();
  for (const e of list) {
    const pick = (...ks) => ks.map((k) => e[k]).find((v) => v !== undefined);
    table.set(e.key, {
      hardMin: pick('hard_min', 'hardMin'),
      hardMax: pick('hard_max', 'hardMax'),
      def: pick('default', 'def', 'value'),
      isInt: Boolean(pick('is_int', 'isInt')),
    });
  }
  return table;
}

/** 校验补丁参数列表 [[key,value]…]；返回规范化数组。table 为 null 时跳过键名与边界检查。 */
export function validatePatchParams(params, table) {
  const bad = (m) => new HttpError(400, 'bad_patch', `补丁无效：${m}`);
  if (!Array.isArray(params) || params.length === 0 || params.length > 256) throw bad('params 必须是 1..256 项的数组');
  const seen = new Set();
  const out = [];
  for (const p of params) {
    if (!Array.isArray(p) || p.length !== 2 || typeof p[0] !== 'string' || p[0].length > 64
      || typeof p[1] !== 'number' || !Number.isFinite(p[1])) {
      throw bad('每项必须是 [键名, 有限数值]');
    }
    const [key, value] = p;
    if (seen.has(key)) throw bad(`键重复：${key}`);
    seen.add(key);
    if (table) {
      const info = table.get(key);
      if (!info) throw bad(`未知参数键：${key}`);
      if (typeof info.hardMin === 'number' && value < info.hardMin) throw bad(`${key} 低于硬下界 ${info.hardMin}`);
      if (typeof info.hardMax === 'number' && value > info.hardMax) throw bad(`${key} 高于硬上界 ${info.hardMax}`);
    }
    out.push([key, value]);
  }
  return out;
}
