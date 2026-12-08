// 学生 AI 档位（契约 §6.1）：固定 id 与名称，服务器只决定每档的学生模型哈希与 NN 混合比例。
// 档位来源优先级：管理端 POST /api/admin/tiers 写入的 kv('tiers') > TIERS_PATH 文件 > 内置默认。
// 某档配置了模型哈希但服务器库里没有该模型时，对外一律按“尚未训练”（studentModelHash:null）处理，不暗示已有 NN 对手。
import { readFileSync, existsSync } from 'node:fs';
import { HttpError } from './http.mjs';

/** 契约 §6.1 的固定档位。t1–t4 的混合比例是“未训练前的占位值”，由实验室按训练结果下发覆盖。 */
export const DEFAULT_TIERS = Object.freeze([
  Object.freeze({ id: 't0', name: '第0届·旁听生', studentModelHash: null, mixPermille: 0 }),
  Object.freeze({ id: 't1', name: '大一新生', studentModelHash: null, mixPermille: 250 }),
  Object.freeze({ id: 't2', name: '普通班', studentModelHash: null, mixPermille: 500 }),
  Object.freeze({ id: 't3', name: '学霸班', studentModelHash: null, mixPermille: 750 }),
  Object.freeze({ id: 't4', name: '卷王班', studentModelHash: null, mixPermille: 1000 }),
]);

export const TIER_IDS = DEFAULT_TIERS.map((t) => t.id);

const isU32 = (v) => Number.isInteger(v) && v >= 0 && v <= 0xffffffff;

/**
 * 校验档位表。接受 5 项或其子集（按 id 覆盖默认值）；名称固定，传了也必须与契约一致。
 * @returns 完整 5 项、按 t0..t4 排序的新数组
 */
export function validateTiers(list) {
  const bad = (m) => new HttpError(400, 'bad_tiers', `档位表无效：${m}`);
  if (!Array.isArray(list) || list.length < 1 || list.length > DEFAULT_TIERS.length) throw bad('必须是 1..5 项的数组');
  const out = DEFAULT_TIERS.map((t) => ({ ...t }));
  const seen = new Set();
  for (const item of list) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw bad('每项必须是对象');
    const idx = TIER_IDS.indexOf(item.id);
    if (idx < 0) throw bad(`未知档位 id：${item.id}（只允许 ${TIER_IDS.join('/')}）`);
    if (seen.has(item.id)) throw bad(`档位 ${item.id} 重复`);
    seen.add(item.id);
    if (item.name !== undefined && item.name !== DEFAULT_TIERS[idx].name) throw bad(`档位 ${item.id} 的名称固定为「${DEFAULT_TIERS[idx].name}」`);
    const hash = item.studentModelHash ?? null;
    if (hash !== null && (!isU32(hash) || hash === 0)) throw bad(`档位 ${item.id} 的 studentModelHash 必须是非零 u32 或 null`);
    if (item.id === 't0' && hash !== null) throw bad('t0 是脚本学生，studentModelHash 必须为 null');
    const mix = item.mixPermille ?? DEFAULT_TIERS[idx].mixPermille;
    if (!Number.isInteger(mix) || mix < 0 || mix > 1000) throw bad(`档位 ${item.id} 的 mixPermille 必须是 0..1000 的整数`);
    if (item.id === 't0' && mix !== 0) throw bad('t0 的 mixPermille 必须为 0');
    out[idx] = { id: item.id, name: DEFAULT_TIERS[idx].name, studentModelHash: hash, mixPermille: mix };
  }
  return out;
}

/** 读取 TIERS_PATH 文件（JSON 数组）；不存在返回 null，格式错误抛错。 */
export function loadTiersFile(path) {
  if (!path || !existsSync(path)) return null;
  return validateTiers(JSON.parse(readFileSync(path, 'utf8')));
}

/**
 * 当前生效的档位表（对外下发的形状 {id,name,studentModelHash,mixPermille}）。
 * @param {{store:any, fileTiers:Array|null}} deps
 */
export function effectiveTiers({ store, fileTiers }) {
  const saved = store.kvGet('tiers');
  const base = saved ? JSON.parse(saved) : (fileTiers ?? DEFAULT_TIERS);
  return base.map((t) => ({
    id: t.id,
    name: t.name,
    // 模型不在库里 = 尚未训练：对外按脚本学生处理
    studentModelHash: t.studentModelHash !== null && store.modelByHash('student', t.studentModelHash) ? t.studentModelHash : null,
    mixPermille: t.mixPermille,
  }));
}

/** 档位对应的 flags 中的学生 NN 位（4）：只有真的有模型才开。 */
export function tierNnFlag(tier) {
  return tier && tier.studentModelHash !== null ? 4 : 0;
}

const MIX_PARAM = 'student.nn_mix_permille';

/**
 * 一局的配方（导出用）：学生档位 id、NN 混合比例、学生模型哈希、是否开学生 NN。
 * - mix 取复算参数里最后一个 student.nn_mix_permille（没有则 null，即核心默认）；
 * - 每日一考的档位取当日声明（tierSource 'daily_decl'）；
 * - 其余模式：未开学生 NN 视为 t0（脚本学生），开 NN 时按（模型哈希, mix）在档位表里匹配（'matched'），匹配不到为 null。
 * @param {{header:object, params:Array|null, tiers:Array, dailyTier?:{id:string}|null}} p
 */
export function runRecipe({ header, params, tiers, dailyTier = null }) {
  let mix = null;
  for (const [k, v] of params ?? []) if (k === MIX_PARAM) mix = v;
  const studentNN = (header.flags & 4) !== 0;
  let tier = null;
  let tierSource = null;
  if (dailyTier) {
    tier = dailyTier.id;
    tierSource = 'daily_decl';
  } else if (!studentNN) {
    tier = 't0';
    tierSource = 'matched';
  } else {
    const t = tiers.find((x) => x.studentModelHash === header.studentModelHash && x.mixPermille === (mix ?? x.mixPermille));
    if (t) {
      tier = t.id;
      tierSource = 'matched';
    }
  }
  return { tier, tierSource, mix, studentModelHash: header.studentModelHash, studentNN };
}
