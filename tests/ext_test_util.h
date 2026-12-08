/* ext_test_util.h - tests/test_ext_*.c 共用的小工具（不是独立测试，不会被 glob 到）。
 * 夹具沿用 tests/web/test_endless.c 的做法：学生 1 血、几乎不动，用“零速度的 Boss 弹”
 * 直接放在学生位置上击倒，从而精确驱动清波、强化与增援的时序。 */
#ifndef EXT_TEST_UTIL_H
#define EXT_TEST_UTIL_H

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "demo_base.h"
#include "param_table.h"
#include "perks.h"
#include "reinforce.h"
#include "run_stats.h"
#include "world.h"

static unsigned g_checks;
static unsigned g_failures;
#define CHECK(value)                                                                   \
    do {                                                                               \
        ++g_checks;                                                                    \
        if (!(value)) {                                                                \
            ++g_failures;                                                              \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #value);           \
        }                                                                              \
    } while (0)

static inline int ext_test_finish(const char *name) {
    printf("%s: %u checks, %u failures\n", name, g_checks, g_failures);
    return g_failures == 0u ? 0 : 1;
}

/* 慢速 1 血学生、无能量回复、厚血 Boss：清波/强化/增援只由测试注入的弹驱动。 */
static inline DemoConfig ext_fixture(void) {
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    cfg.student_hp = 1;
    cfg.student_speed = 0.0001f;
    cfg.energy_regen_per_sec = 0.0f;
    cfg.boss_hp = 100000;
    return cfg;
}

static inline bool ext_has_event(const World *w, DemoEventType type) {
    for (uint32_t i = 0; i < w->events.count; ++i)
        if (w->events.items[i].type == type) return true;
    return false;
}

/* 在存活学生 i 的位置放一发零速度的 Boss 弹。 */
static inline void ext_fire_at_student(World *w, uint32_t i) {
    const Actor *s = &w->students[i];
    CHECK(pool_spawn(&w->pool, DEMO_FACTION_BOSS, w->boss.id, 999, DEMO_PATTERN_RING, s->x, s->y,
                     0, 0, 6, 1, 300, (uint64_t)w->tick));
}

/* 用一个 tick 击倒全部存活学生（1 血、无敌时间 18 tick 内不会重复受击）。 */
static inline void ext_kill_all(World *w, const DemoExtInput *ext) {
    for (uint32_t i = 0; i < w->student_count; ++i)
        if (w->students[i].alive) ext_fire_at_student(w, i);
    world_step_ex(w, NULL, ext, NULL);
}

static inline void ext_step_n(World *w, uint32_t n) {
    for (uint32_t i = 0; i < n; ++i) world_step(w, NULL);
}

#endif /* EXT_TEST_UTIL_H */
