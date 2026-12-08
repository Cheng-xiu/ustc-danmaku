/* reinforce.h - 对决增援（最终冲刺契约 §3.5）
 *
 * reinforce_enabled 时，DemoExtInput.reinforce_add 累加进队列（上限 32）。当波次处于进行中、
 * 没有正在预告的增援且队列非空：选一个空位（student_count < 8 时追加新槽位；否则取第一个
 * 已倒下的槽位复用，赋予新 ID），按出生预告的同一套安全规则选点（不抽 RNG）并公开预告
 * reinforce_preview_ticks，到时出生、students_deployed++、队列减 1。预告期间清波则取消
 * 该次预告，队列保留。没有空位或没有安全点则等待。
 */
#ifndef DEMO_REINFORCE_H
#define DEMO_REINFORCE_H

#include "world.h"

#ifdef __cplusplus
extern "C" {
#endif

/* 入队 n 个增援（受队列上限约束）。reinforce_enabled 为 0 时忽略。 */
void reinforce_enqueue(World *world, uint32_t n);
/* 波次进行中的 tick 末尾调用（碰撞与击倒之后）。 */
void reinforce_step(World *world);
/* 清波时调用：取消正在进行的预告，队列保留。 */
void reinforce_cancel_preview(World *world);

#ifdef __cplusplus
}
#endif

#endif /* DEMO_REINFORCE_H */
