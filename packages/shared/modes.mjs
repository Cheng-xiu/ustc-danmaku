// 游戏模式与扩展开关位（契约 §5、§6）。纯 ESM、无依赖，浏览器与 Node 均可直接导入。

/** 强化（肉鸽波间三选一）。对应 demo_ext_setup_flags 的 bit0。 */
export const FLAG_PERKS = 1;
/** 对决增援。bit1。 */
export const FLAG_REINFORCE = 2;
/** 学生使用神经网络策略（模型槽未就绪时核心回退脚本）。bit2。 */
export const FLAG_STUDENT_NN = 4;
/** 合法的 flags 位掩码。 */
export const FLAGS_MASK = 7;

export const MODE_CLASSIC = 'classic';
export const MODE_STANDARD = 'standard';
export const MODE_DAILY = 'daily';
export const MODE_DUEL = 'duel';
export const MODE_GALLERY = 'gallery';
export const MODE_TUTORIAL = 'tutorial';

/** 六种模式名（顺序同契约 §6 的表）。 */
export const MODES = Object.freeze([
  MODE_CLASSIC, MODE_STANDARD, MODE_DAILY, MODE_DUEL, MODE_GALLERY, MODE_TUTORIAL,
]);

/** 契约 §6 的固定场地（daily、duel、gallery）。 */
export const FIXED_FIELD = Object.freeze({ width: 960, height: 720 });

/** 模式是否合法。 */
export function isMode(value) {
  return typeof value === 'string' && MODES.includes(value);
}

/** flags 是否为合法的非负整数且只含已定义位。 */
export function isValidFlags(flags) {
  return Number.isInteger(flags) && flags >= 0 && (flags & ~FLAGS_MASK) === 0;
}

/** 把 flags 展开为名字列表，便于日志与界面。 */
export function flagNames(flags) {
  const names = [];
  if (flags & FLAG_PERKS) names.push('perks');
  if (flags & FLAG_REINFORCE) names.push('reinforce');
  if (flags & FLAG_STUDENT_NN) names.push('studentNN');
  return names;
}
