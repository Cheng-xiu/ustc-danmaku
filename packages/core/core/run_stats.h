/* run_stats.h - 对局统计（最终冲刺契约 §3.6）
 * 只读累加，不参与任何规则判定、不使用 RNG、不改变 World 的非统计字段。 */
#ifndef DEMO_RUN_STATS_H
#define DEMO_RUN_STATS_H

#include "world.h"

#ifdef __cplusplus
extern "C" {
#endif

void run_stats_reset(DemoRunStats *stats);
/* 每个有效 tick 的末尾调用（world->tick 递增之前）。boss_moving 表示本 tick 有移动输入。 */
void run_stats_end_tick(World *world, bool boss_moving);

#ifdef __cplusplus
}
#endif

#endif /* DEMO_RUN_STATS_H */
