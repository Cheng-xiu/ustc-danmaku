// 每局“服务器认可的规则”：按模式决定允许的 flags、场地、学生数、补丁与配方参数，
// 并给出复算时写入核心的参数列表（serverParams = 补丁参数 + 配方参数，按契约 §3.2 的顺序在默认配置上写入）。
// 期望配置哈希由复算线程用 serverParams 在同一份 Wasm 上算出（见 verifier-wasm.mjs），不信任头部的 params 与 configHash。
import { dailySeed, previousDate } from './gpa.mjs';
import { tierNnFlag } from './tiers.mjs';

export const FLAG_PERKS = 1;
export const FLAG_REINFORCE = 2;
export const FLAG_STUDENT_NN = 4;
/** 配方参数：学生 NN 混合比例（来自档位，不来自补丁）。 */
export const MIX_KEY = 'student.nn_mix_permille';
export const FIXED_FIELD = Object.freeze({ width: 960, height: 720 });

/** 当日“每日一考”声明（/api/meta 的 daily；上传白名单的依据）。 */
export function dailyDeclaration({ date, tier, students, patchVersion }) {
  const seed = dailySeed(date);
  return {
    date,
    seedLo: seed.seedLo,
    seedHi: seed.seedHi,
    flags: FLAG_PERKS | tierNnFlag(tier),
    students,
    tier: { ...tier },
    fieldW: FIXED_FIELD.width,
    fieldH: FIXED_FIELD.height,
    patchVersion,
  };
}

/** 排行榜“同一版规则”的键：补丁、flags、学生数、学生模型与混合比例、场地。两局键相同 ⇔ 规则相同。 */
export function dailyRulesKey(decl) {
  return `daily|p${decl.patchVersion}|f${decl.flags}|s${decl.students}|m${decl.tier.studentModelHash ?? 0}`
    + `|x${decl.tier.mixPermille}|${FIXED_FIELD.width}x${FIXED_FIELD.height}`;
}

const reject = (reason) => ({ ok: false, reason });

/** 头部 params 里只允许 MIX_KEY（字符串键）；返回 {ok, mix(undefined 表示未给)} */
function onlyMix(params) {
  let mix;
  for (const [key, value] of params ?? []) {
    if (key !== MIX_KEY) return { ok: false };
    if (!Number.isInteger(value) || value < 0 || value > 1000) return { ok: false };
    if (mix !== undefined && mix !== value) return { ok: false };
    mix = value;
  }
  return { ok: true, mix };
}

/**
 * 判定一局的规则并给出复算参数。
 * @param {{header:object, patch:{version:number, params:Array}|null, currentPatchVersion:number,
 *          today:string, declFor:(date:string)=>object}} p
 * @returns {{ok:true, serverParams:Array, rulesKey:string|null, dailyDate:string|null} | {ok:false, reason:string}}
 */
export function resolveRunRules({ header, patch, currentPatchVersion, today, declFor }) {
  const patchParams = patch ? patch.params.map(([k, v]) => [k, v]) : [];
  const fixedField = header.fieldW === FIXED_FIELD.width && header.fieldH === FIXED_FIELD.height;
  // 开学生 NN 必须带模型哈希；未开 NN 时允许槽里有模型（只影响扩展状态里的哈希，不影响规则）
  if ((header.flags & FLAG_STUDENT_NN) !== 0 && header.studentModelHash === 0) return reject('bad_flags');

  switch (header.mode) {
    case 'classic': {
      // cfg6 原规则：无补丁、无强化、脚本学生、无额外参数
      if (header.flags !== 0) return reject('bad_flags');
      if (header.patchVersion !== 6) return reject('bad_patch_for_mode');
      if ((header.params ?? []).length !== 0) return reject('params_not_allowed');
      return { ok: true, serverParams: [], rulesKey: null, dailyDate: null };
    }
    case 'standard': {
      if ((header.flags & ~FLAG_STUDENT_NN) !== FLAG_PERKS) return reject('bad_flags');
      const m = onlyMix(header.params);
      if (!m.ok) return reject('params_not_allowed');
      const serverParams = m.mix === undefined ? patchParams : [...patchParams, [MIX_KEY, m.mix]];
      return { ok: true, serverParams, rulesKey: null, dailyDate: null };
    }
    case 'daily': {
      if (!fixedField) return reject('bad_daily_field');
      const date = [today, previousDate(today)].find((d) => {
        const s = dailySeed(d);
        return s.seedLo === header.seedLo && s.seedHi === header.seedHi;
      });
      if (!date) return reject('bad_daily_seed');
      const decl = declFor(date);
      if (header.flags !== decl.flags) return reject('daily_mismatch');
      if (header.students !== decl.students) return reject('daily_mismatch');
      if (header.studentModelHash !== (decl.tier.studentModelHash ?? 0)) return reject('daily_mismatch');
      const m = onlyMix(header.params);
      if (!m.ok) return reject('params_not_allowed');
      if (m.mix !== undefined && m.mix !== decl.tier.mixPermille) return reject('daily_mismatch');
      // 配方参数一律由服务器按声明写入；客户端漏写或写错都会在配置哈希上暴露
      const serverParams = [...patchParams, [MIX_KEY, decl.tier.mixPermille]];
      const rulesKey = header.patchVersion === currentPatchVersion ? dailyRulesKey(decl) : null;
      return { ok: true, serverParams, rulesKey, dailyDate: date };
    }
    case 'duel': {
      if (!fixedField) return reject('bad_duel_field');
      if ((header.flags & ~FLAG_STUDENT_NN) !== (FLAG_PERKS | FLAG_REINFORCE)) return reject('bad_flags');
      const m = onlyMix(header.params);
      if (!m.ok) return reject('params_not_allowed');
      const serverParams = m.mix === undefined ? patchParams : [...patchParams, [MIX_KEY, m.mix]];
      return { ok: true, serverParams, rulesKey: null, dailyDate: null };
    }
    default: {
      // tutorial / gallery：不入任何榜，允许客户端附带额外参数（仍按服务器补丁打底，并由核心校验每个参数）
      return { ok: true, serverParams: [...patchParams, ...(header.params ?? [])], rulesKey: null, dailyDate: null };
    }
  }
}
