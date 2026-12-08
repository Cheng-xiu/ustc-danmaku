// 新手引导局的参数（契约 §6 tutorial：1 名慢速学生）。
// 值是 960×720 参考场地上的数值，经会话按契约 §3.2 顺序写入（先写参数、再缩放），并写入回放头 params。
// 全部在参数表硬边界内（docs/final-sprint/params.md）。
import { MODE_DEFINITIONS } from '../app/modes';
import { readLocal, writeLocal } from './appRef';

export const TUTORIAL_PARAMS: ReadonlyArray<readonly [string, number]> = Object.freeze([
  ['student.speed', 70],               // 默认 150：慢一半多，容易瞄准
  ['student.hp', 1],                   // 默认 3：打中一次就倒，反馈明确
  ['student.fire_interval_ticks', 240], // 默认 78：约 4 秒才开一枪
  ['student.bullet_speed', 150],       // 默认 260：子弹慢，容易躲
  ['boss.hp', 20],                     // 默认 6：引导局几乎不会输
  ['energy.start', 100],               // 默认 60：开局满能量
  ['energy.regen_per_sec', 25],        // 默认 10：练习时能量回得快
] as const);

/**
 * 写入 tutorial 模式定义的 extraParams（W1 在 modes.ts 中留给 W4 决定，见该文件注释）。
 * 只追加尚未存在的键，幂等；W1 若已写入同名键则以 W1 为准。
 */
export function installTutorialParams(): void {
  const list = MODE_DEFINITIONS.tutorial.extraParams;
  for (const [key, value] of TUTORIAL_PARAMS) {
    if (!list.some(([existing]) => existing === key)) list.push([key, value]);
  }
}

const SEEN_KEY = 'ustc-danmaku.tutorialSeen';
export function tutorialSeen(): boolean { return readLocal(SEEN_KEY) === '1'; }
export function markTutorialSeen(): void { writeLocal(SEEN_KEY, '1'); }
