/* perks.h - 肉鸽强化（最终冲刺契约 §3.4）
 *
 * 流程：清波后（出生预告阶段）若满足节奏，用独立的 perk_rng 公开最多 3 个互不相同、
 * 等级未满且“再选一级会产生数值变化”的强化（不足 3 个则公开实际数量，0 个则不公开、
 * 不阻塞出生）；有未选强化时下一波不出生；选择经 DemoExtInput.perk_choice 作为输入
 * 进入世界（因此可回放）；超过 perk_auto_pick_ticks 自动选第 1 项；选定后若已过原出生
 * 时刻，则 60 tick 后出生。强化直接修改本局 world->cfg（经参数表按硬边界夹紧），
 * 已锁定的攻击计划不受影响。每次选择只应用一次效果并令等级加一；kill_refund 在每次击倒
 * 时按 m×等级 返还能量。
 *
 * id、key 与语义冻结（见契约表）。
 */
#ifndef DEMO_PERKS_H
#define DEMO_PERKS_H

#include "world.h"

#ifdef __cplusplus
extern "C" {
#endif

/* 强化 id（下标即 ID，与 perk_magnitude[] 同序）。 */
typedef enum DemoPerkId {
    DEMO_PERK_ENERGY_REGEN = 0, /* 加课 */
    DEMO_PERK_ENERGY_MAX = 1,   /* 扩招 */
    DEMO_PERK_BOSS_HEAL = 2,    /* 教学评估优秀 */
    DEMO_PERK_QUICK_WINDUP = 3, /* 提前点名 */
    DEMO_PERK_RING_DENSITY = 4, /* 桃李满园 */
    DEMO_PERK_COURSE_TIGHT = 5, /* 调课 */
    DEMO_PERK_MINE_WAVE = 6,    /* 深挖 */
    DEMO_PERK_SHOWER_WAVE = 7,  /* 加时 */
    DEMO_PERK_BULLET_SPEED = 8, /* 快弹 */
    DEMO_PERK_BOSS_SPEED = 9,   /* 教授步伐 */
    DEMO_PERK_BOSS_INVULN = 10, /* 铁饭碗 */
    DEMO_PERK_KILL_REFUND = 11  /* 挂科返点 */
} DemoPerkId;

/* 出生延迟：自动/手动选择发生时若已过原出生时刻，则再等待这么多 tick。 */
#define DEMO_PERK_SPAWN_DELAY_TICKS 60

const char *perk_key(uint32_t id);        /* 越界返回 NULL */
int32_t perk_id_from_key(const char *key); /* 找不到返回 -1 */

/* world_reset 调用：播种 perk_rng（独立流，不触碰既有 RNG），清空强化状态。 */
void perks_reset(World *world);
/* 清波进入出生预告后调用：按节奏决定是否公开强化。 */
void perks_on_wave_cleared(World *world);
/* 是否有未选的公开强化（此时下一波不出生）。 */
bool perks_offer_pending(const World *world);
/* 选择当前公开的第 choice 项（1..3）。无公开项或该位为空返回 false，不改变状态。 */
bool perks_choose(World *world, uint32_t choice);
/* 该强化是否可进入候选池：等级未满，且再选一级至少改变一项数值——配置效果在配置副本上
 * 试应用后比较参数表全部字段；扩招回能/评估回血按潜在量 round(m) > 0 计；挂科返点比较
 * round(m×(等级+1)) 与 round(m×等级)。纯函数，不推进任何 RNG。 */
bool perks_would_change(const World *world, uint32_t id);
/* 无条件应用一次某强化并令等级加一（不要求公开；测试与实验使用）。 */
bool perks_apply(World *world, uint32_t id);
/* 出生预告阶段每 tick 末尾调用：倒计时，到期自动选第 1 项。 */
void perks_tick(World *world);
/* 学生被击倒时调用：挂科返点。 */
void perks_on_knockdown(World *world);

#ifdef __cplusplus
}
#endif

#endif /* DEMO_PERKS_H */
