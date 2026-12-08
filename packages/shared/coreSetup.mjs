// 对 Wasm 核心扩展导出的小工具（契约 §4.1）：参数表、模型装载、待用设置。
// “core” 即 Emscripten 模块实例（带 _demo_* 导出与 HEAPU8）。纯 ESM、无依赖。

import { FLAGS_MASK } from './modes.mjs';
import { EXT_STATE_BYTES } from './extState.mjs';

export const MODEL_SLOT_STUDENT = 0;
export const MODEL_SLOT_BOSS = 1;
export const MODEL_MAX_BYTES = 1 << 20;

/** 核心是否带有扩展导出且版本为 1。 */
export function hasExtensions(core) {
  return typeof core._demo_ext_version === 'function' && core._demo_ext_version() === 1;
}

function requireExtensions(core) {
  if (!hasExtensions(core)) throw new Error('这份 Wasm 核心没有 demo_ext_* 扩展导出（需要最终冲刺构建）');
}

function readCString(core, ptr) {
  if (!ptr) return null;
  const heap = core.HEAPU8;
  let end = ptr;
  while (heap[end] !== 0) end++;
  return new TextDecoder().decode(heap.subarray(ptr, end));
}

const tableCache = new WeakMap();

/** 读取整张参数表（带缓存）。每项 {index,key,hardMin,hardMax,tuneMin,tuneMax,default,isInt}。 */
export function paramTable(core) {
  requireExtensions(core);
  let table = tableCache.get(core);
  if (table) return table;
  table = [];
  const count = core._demo_ext_param_count();
  for (let index = 0; index < count; index++) {
    table.push({
      index,
      key: readCString(core, core._demo_ext_param_key(index)),
      hardMin: core._demo_ext_param_info(index, 0),
      hardMax: core._demo_ext_param_info(index, 1),
      tuneMin: core._demo_ext_param_info(index, 2),
      tuneMax: core._demo_ext_param_info(index, 3),
      default: core._demo_ext_param_info(index, 4),
      isInt: core._demo_ext_param_info(index, 5) !== 0,
    });
  }
  tableCache.set(core, table);
  return table;
}

/** 键名或下标 -> 参数下标；找不到抛错。 */
export function resolveParam(core, keyOrIndex) {
  const table = paramTable(core);
  if (typeof keyOrIndex === 'number') {
    if (!Number.isInteger(keyOrIndex) || keyOrIndex < 0 || keyOrIndex >= table.length) {
      throw new RangeError(`参数下标越界：${keyOrIndex}`);
    }
    return keyOrIndex;
  }
  const found = table.find((entry) => entry.key === keyOrIndex);
  if (!found) throw new RangeError(`未知参数：${keyOrIndex}`);
  return found.index;
}

/** 当前世界里某参数的生效值（尚无世界时为默认值）。 */
export function liveParam(core, keyOrIndex) {
  return core._demo_ext_param_info(resolveParam(core, keyOrIndex), 6);
}

/** 装入模型槽，返回模型哈希；核心拒绝时抛错。 */
export function loadModel(core, slot, bytes) {
  requireExtensions(core);
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > MODEL_MAX_BYTES) {
    throw new RangeError('模型必须是 1..1 MiB 的 Uint8Array');
  }
  const ptr = core._demo_ext_model_buffer(slot, bytes.length);
  if (!ptr) throw new RangeError(`模型槽 ${slot} 或大小 ${bytes.length} 不被接受`);
  core.HEAPU8.set(bytes, ptr); // 每次取最新的 HEAPU8：内存增长后旧视图会失效
  if (core._demo_ext_model_commit(slot, bytes.length) !== 1) throw new Error(`核心拒绝了槽 ${slot} 的模型（格式或维度不符）`);
  return core._demo_ext_model_hash(slot) >>> 0;
}

/** 清空模型槽（需要 demo_ext_model_clear；这是契约之外追加的导出）。 */
export function clearModel(core, slot) {
  requireExtensions(core);
  core._demo_ext_model_clear(slot);
}

/**
 * 写入待用设置（在下一次 reset 生效）：先 clear，再写 flags、补丁号与参数（调用顺序）。
 * @param {{flags?: number, patchVersion?: number, params?: Array<[string|number, number]>}} setup
 */
export function applySetup(core, setup = {}) {
  requireExtensions(core);
  const flags = setup.flags ?? 0;
  if (!Number.isInteger(flags) || flags < 0 || (flags & ~FLAGS_MASK) !== 0) throw new RangeError(`flags 非法：${flags}`);
  core._demo_ext_setup_clear();
  core._demo_ext_setup_flags(flags);
  core._demo_ext_setup_version(setup.patchVersion ?? 0);
  for (const [key, value] of setup.params ?? []) {
    const index = resolveParam(core, key);
    if (core._demo_ext_setup_param(index, value) !== 1) throw new RangeError(`核心拒绝参数 ${String(key)}=${value}`);
  }
}

/** 取一份扩展状态的拷贝（核心尚无对局时抛错）。 */
export function readExtStateBytes(core) {
  requireExtensions(core);
  const ptr = core._demo_ext_state();
  const size = core._demo_ext_state_size();
  if (!ptr || size !== EXT_STATE_BYTES) throw new Error('核心没有可用的扩展状态（尚未 reset？）');
  return core.HEAPU8.slice(ptr, ptr + size);
}

/** 取最近一次被接受的 step 的 20 字节规范化输入记录拷贝（回放体记录格式）。 */
export function readLastInputRecord(core) {
  requireExtensions(core);
  const ptr = core._demo_ext_last_input();
  if (!ptr || core._demo_ext_last_input_size() !== 20) throw new Error('核心没有输入记录');
  return core.HEAPU8.slice(ptr, ptr + 20);
}

// ---------------------------------------------------------------- Boss AI 强度/人格（任务 H2，附加）
// 只影响 demo_ext_step_ai（Boss AI 驱动的对局）；在下一次 reset 生效，保持到 applySetup/demo_ext_setup_clear。
// 注意 applySetup 会先 clear，因此要在 applySetup 之后再调用 setBossPreset / setBossTuning。

export const BOSS_PRESET_KIND_STRENGTH = 0;
export const BOSS_PRESET_KIND_PERSONA = 1;

/** 逐字段写入/读取的字段顺序（与 demo_ext_setup_boss_tuning_field 的 field 下标一致）。 */
export const BOSS_TUNING_FIELDS = Object.freeze([
  'dodgeProb', 'reactionDecisions', 'aimNoiseDeg', 'moveNoise', 'attackRate',
  'skillBiasRing', 'skillBiasCourse', 'skillBiasMine', 'skillBiasShower',
  'perkPref', 'energyGate', 'prefDistancePx',
]);

/** 中文显示名（与核心的 boss_ai_tuning_preset_name / boss_ai_persona_name 同序）。 */
export const BOSS_STRENGTH_LABELS = Object.freeze(['原脚本', '熟练', '普通', '新手']);
export const BOSS_PERSONA_LABELS = Object.freeze(['莽夫', '控场', '精算', '养生', '桃李控', '金矿控', '乱按', '均衡']);

/** 核心是否带有 Boss 强度/人格导出（任务 H2 之后的构建）。 */
export function hasBossTuning(core) {
  return hasExtensions(core) && typeof core._demo_ext_setup_boss_tuning === 'function';
}

function requireBossTuning(core) {
  if (!hasBossTuning(core)) throw new Error('这份 Wasm 核心没有 Boss 强度/人格导出（需要任务 H2 之后的构建）');
}

/** 预设列表：[{id, name, label}]；kind 0 = 强度预设，1 = 人格预设。 */
export function bossPresetList(core, kind) {
  requireBossTuning(core);
  const labels = kind === BOSS_PRESET_KIND_PERSONA ? BOSS_PERSONA_LABELS : BOSS_STRENGTH_LABELS;
  const count = core._demo_ext_boss_preset_count(kind);
  const list = [];
  for (let id = 0; id < count; id++) {
    list.push({ id, name: readCString(core, core._demo_ext_boss_preset_name(kind, id)), label: labels[id] ?? null });
  }
  return list;
}

/**
 * 选一个 Boss 预设作为待用设置。idOrName 可为下标或 ASCII 名（如 'ring_fan'、'novice'）。
 * 核心拒绝（未知 id）时抛错。
 */
export function setBossPreset(core, kind, idOrName) {
  requireBossTuning(core);
  let id = idOrName;
  if (typeof idOrName === 'string') {
    const found = bossPresetList(core, kind).find((entry) => entry.name === idOrName);
    if (!found) throw new RangeError(`未知 Boss 预设：${idOrName}`);
    id = found.id;
  }
  if (!Number.isInteger(id) || id < 0 || core._demo_ext_setup_boss_tuning(kind, id) !== 1) {
    throw new RangeError(`Boss 预设不被接受：kind=${kind} id=${String(idOrName)}`);
  }
}

/**
 * 逐字段覆盖待用的 Boss 调参（在已选预设之上；从未选预设时以默认值为底）。
 * @param {Partial<Record<string, number>>} fields 键见 BOSS_TUNING_FIELDS
 */
export function setBossTuning(core, fields) {
  requireBossTuning(core);
  for (const [key, value] of Object.entries(fields ?? {})) {
    const field = BOSS_TUNING_FIELDS.indexOf(key);
    if (field < 0) throw new RangeError(`未知 Boss 调参字段：${key}`);
    if (core._demo_ext_setup_boss_tuning_field(field, value) !== 1) throw new RangeError(`核心拒绝 Boss 调参 ${key}=${value}`);
  }
}

/** 读 Boss 调参（which：'pending' 待用设置，'active' 当前对局实际生效值）。值是写入值，核心在使用时再夹紧。 */
export function readBossTuning(core, which = 'active') {
  requireBossTuning(core);
  const w = which === 'pending' ? 0 : 1;
  return Object.fromEntries(BOSS_TUNING_FIELDS.map((key, field) => [key, core._demo_ext_boss_tuning_get(w, field)]));
}

/** 当前对局的 Boss AI 是否使用了非默认调参（false = 原脚本 boss_ai_choose 路径）。 */
export function isBossTuned(core) {
  requireBossTuning(core);
  return core._demo_ext_boss_tuned() === 1;
}
