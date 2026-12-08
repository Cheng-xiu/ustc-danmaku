/* world_internal.h - world.c 向扩展模块（perks/reinforce/run_stats）开放的少量内部入口
 * 不属于对外接口；Wasm 桥接与网页不应直接调用。 */
#ifndef DEMO_WORLD_INTERNAL_H
#define DEMO_WORLD_INTERNAL_H

#include "world.h"

#ifdef __cplusplus
extern "C" {
#endif

/* 初始化一个学生槽位（新 ID、脚本状态与出生计数）。wave_reinforcement 为 true 时
 * 出生后先等待完整的射击间隔再反击。会令 students_deployed 加一，但不改 student_count。 */
void world_initialize_student(World *world, uint32_t index, float x, float y,
                              bool wave_reinforcement);

#ifdef __cplusplus
}
#endif

#endif /* DEMO_WORLD_INTERNAL_H */
