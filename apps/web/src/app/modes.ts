// 网页游戏模式定义（契约 §6）。规则只经 flags、补丁参数与学生数进入 C 核心；TypeScript 不实现任何规则。
import {
  FIXED_FIELD, FLAG_PERKS, FLAG_REINFORCE, MODES, isMode, type GameMode,
} from '../../../../packages/shared/modes.mjs';

export type { GameMode };
export { MODES, isMode, FIXED_FIELD };

export type ModeDefinition = {
  mode: GameMode;
  /** 界面名称。 */
  title: string;
  /** window：按本局窗口比例等面积场地；fixed：固定 960×720。 */
  field: 'window' | 'fixed';
  /** 模式自身决定的扩展位（学生 NN 位由档位决定）。 */
  flags: number;
  /** 是否施加当前平衡补丁。 */
  usePatch: boolean;
  /** 开局学生数。 */
  students: number;
  /** 种子来源：classic 沿用今天固定种子；random 每局随机；daily 当日固定；given 由调用方（对决房间/图鉴）给出。 */
  seed: 'classic' | 'random' | 'daily' | 'given';
  /** 学生档位来源：none 恒为脚本；choice 玩家可选（默认系统推荐）；fixed 由服务器声明（离线 t0）；given 由调用方给出。 */
  tier: 'none' | 'choice' | 'fixed' | 'given';
  /** 额外参数（960×720 参考值，补丁之后写入）。 */
  extraParams: Array<[string, number]>;
};

/** 经典模式与 ?baseline=1 使用的固定种子（与今天的完整流程一致）。 */
export const CLASSIC_SEED = { lo: 20261006, hi: 0 } as const;

export const MODE_DEFINITIONS: Readonly<Record<GameMode, ModeDefinition>> = Object.freeze({
  classic: { mode: 'classic', title: '经典', field: 'window', flags: 0, usePatch: false, students: 3, seed: 'classic', tier: 'none', extraParams: [] },
  standard: { mode: 'standard', title: '标准', field: 'window', flags: FLAG_PERKS, usePatch: true, students: 3, seed: 'random', tier: 'choice', extraParams: [] },
  daily: { mode: 'daily', title: '每日一考', field: 'fixed', flags: FLAG_PERKS, usePatch: true, students: 3, seed: 'daily', tier: 'fixed', extraParams: [] },
  duel: { mode: 'duel', title: '内卷对决', field: 'fixed', flags: FLAG_PERKS | FLAG_REINFORCE, usePatch: true, students: 3, seed: 'given', tier: 'given', extraParams: [] },
  gallery: { mode: 'gallery', title: 'AI 图鉴', field: 'fixed', flags: FLAG_PERKS, usePatch: true, students: 3, seed: 'given', tier: 'given', extraParams: [] },
  // 新手引导的“慢速学生”数值由 W4 决定后写入 extraParams（例如 student.speed），此处只定 1 名学生、无强化、无补丁。
  tutorial: { mode: 'tutorial', title: '新手引导', field: 'window', flags: 0, usePatch: false, students: 1, seed: 'classic', tier: 'none', extraParams: [] },
});

/** ?baseline=1 强制经典模式，并走今天的完整流程（不建会话、不调用任何 demo_ext_*）。 */
export function isBaselineUrl(search: string): boolean {
  return new URLSearchParams(search).get('baseline') === '1';
}

/** 场地：window 模式保持 960×720 的面积、匹配窗口比例；fixed 模式固定 960×720。 */
export function modeField(definition: ModeDefinition, windowField: { width: number; height: number }): { width: number; height: number } {
  return definition.field === 'fixed' ? { width: FIXED_FIELD.width, height: FIXED_FIELD.height } : windowField;
}

/** 离线每日种子：按本地日期 YYYY-MM-DD 的 FNV-1a（联网时由服务器 meta.daily 覆盖）。 */
export function offlineDailySeed(date = new Date()): { lo: number; hi: number; date: string } {
  const pad = (value: number) => String(value).padStart(2, '0');
  const text = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return { lo: h >>> 0, hi: 0, date: text };
}

/** 每局随机种子（crypto 随机）。 */
export function randomSeed(): { lo: number; hi: number } {
  const words = new Uint32Array(2);
  crypto.getRandomValues(words);
  return { lo: words[0] >>> 0, hi: words[1] >>> 0 };
}
