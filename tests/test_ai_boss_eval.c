/* test_ai_boss_eval.c - 脚本 Boss 与 sim 旧“mixed”脚本的强度对比（契约 §3.7 验收）。
 *
 * 对手一律是默认配置下的脚本学生（student_policy = SCRIPT）。
 *   mixed：复刻 apps/sim/main.c 的 --script mixed（朝最近学生“指针”移动——在
 *          pointer_to_position=false 的当前配置下等于不动；按 tick%4 轮转请求四招，旧的自动锁定
 *          瞄准，不带 manual_aim）。本文件已核对：seed 1 的结局 tick 与 sim.exe 相同。
 *   script：boss_ai_choose(kind 0)，手动瞄准、会躲弹、按能量与目标分布选招。
 *
 * 无参数（CTest）：20 个种子、每局最多 7200 tick（2 分钟），断言脚本 Boss 的平均击倒数与平均
 * 存活 tick 都明显高于 mixed，并打印数字。
 * 参数：--seeds N（从 1 开始）--cap T（每局 tick 上限）--perks 0/1（脚本 Boss 局是否开强化）
 *       --verbose（逐种子输出）
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "boss_ai.h"
#include "world.h"

static World g_world;
static uint32_t g_pattern_accepted[DEMO_PATTERN_COUNT]; /* 脚本 Boss 局累计接受的出招数 */

typedef struct Outcome {
    int32_t ticks;
    uint32_t kills;
    uint32_t waves_cleared;
    uint32_t boss_hits;
    bool boss_dead;
} Outcome;

static void mixed_input(const World *world, BossInput *in) {
    boss_input_clear(in);
    DemoEntityId id = 0u;
    float tx = 0.0f, ty = 0.0f;
    if (world_nearest_student(world, &id, &tx, &ty)) {
        in->pointer_valid = true;
        in->pointer_x = tx;
        in->pointer_y = ty;
        in->pointer_deadzone = world->cfg.pointer_deadzone;
        in->pointer_saturate = world->cfg.pointer_saturate;
    }
    const DemoPattern p = (DemoPattern)(world->tick % (int32_t)DEMO_PATTERN_COUNT);
    if (world->energy >= world->cfg.patterns[p].cost) {
        in->attack_requested[p] = true;
    }
}

static Outcome run_mixed(uint64_t seed, int32_t cap) {
    DemoConfig cfg;
    demo_config_init(&cfg);
    world_reset(&g_world, &cfg, seed);
    while (g_world.status == DEMO_STATUS_RUNNING && g_world.tick < cap) {
        BossInput in;
        mixed_input(&g_world, &in);
        world_step(&g_world, &in);
    }
    Outcome o = {g_world.tick, g_world.students_defeated, g_world.waves_cleared,
                 g_world.boss_hits_taken, g_world.status != DEMO_STATUS_RUNNING};
    return o;
}

static Outcome run_script(uint64_t seed, int32_t cap, bool perks) {
    DemoConfig cfg;
    demo_config_init(&cfg);
    cfg.ext.perks_enabled = perks ? 1 : 0;
    world_reset(&g_world, &cfg, seed);
    BossAiState st;
    boss_ai_init(&st, seed * 7919u + 13u);
    while (g_world.status == DEMO_STATUS_RUNNING && g_world.tick < cap) {
        BossInput in;
        DemoExtInput ext;
        boss_ai_choose(&g_world, &st, BOSS_AI_KIND_SCRIPT, &in, &ext);
        world_step_ex(&g_world, &in, &ext, NULL);
    }
    for (int p = 0; p < (int)DEMO_PATTERN_COUNT; ++p) g_pattern_accepted[p] += g_world.ext.stats.pattern[p].accepted;
    Outcome o = {g_world.tick, g_world.students_defeated, g_world.waves_cleared,
                 g_world.boss_hits_taken, g_world.status != DEMO_STATUS_RUNNING};
    return o;
}

int main(int argc, char **argv) {
    int seeds = 20;
    int32_t cap = 7200;
    bool perks = false, verbose = false;
    bool ci_mode = (argc == 1);
    for (int i = 1; i < argc; ++i) {
        if (strcmp(argv[i], "--seeds") == 0 && i + 1 < argc) seeds = atoi(argv[++i]);
        else if (strcmp(argv[i], "--cap") == 0 && i + 1 < argc) cap = atoi(argv[++i]);
        else if (strcmp(argv[i], "--perks") == 0 && i + 1 < argc) perks = atoi(argv[++i]) != 0;
        else if (strcmp(argv[i], "--verbose") == 0) verbose = true;
        else { fprintf(stderr, "unknown arg %s\n", argv[i]); return 2; }
    }
    double m_ticks = 0, m_kills = 0, s_ticks = 0, s_kills = 0, s_waves = 0, s_hits = 0;
    int s_dead = 0, m_dead = 0;
    int32_t m_min_ticks = 1 << 30, s_min_ticks = 1 << 30;
    for (int k = 1; k <= seeds; ++k) {
        const Outcome m = run_mixed((uint64_t)k, cap);
        const Outcome s = run_script((uint64_t)k, cap, perks);
        m_ticks += m.ticks; m_kills += m.kills; m_dead += m.boss_dead;
        s_ticks += s.ticks; s_kills += s.kills; s_waves += s.waves_cleared; s_hits += s.boss_hits; s_dead += s.boss_dead;
        if (m.ticks < m_min_ticks) m_min_ticks = m.ticks;
        if (s.ticks < s_min_ticks) s_min_ticks = s.ticks;
        if (verbose) {
            printf("seed %2d  mixed: ticks=%5d kills=%2u dead=%d | script: ticks=%5d kills=%2u waves=%u dead=%d\n",
                   k, m.ticks, m.kills, m.boss_dead, s.ticks, s.kills, s.waves_cleared, s.boss_dead);
        }
    }
    m_ticks /= seeds; m_kills /= seeds; s_ticks /= seeds; s_kills /= seeds; s_waves /= seeds; s_hits /= seeds;
    printf("boss strength vs script students: %d seeds, cap %d ticks, perks=%d\n", seeds, cap, perks ? 1 : 0);
    printf("  mixed : mean_ticks=%.1f (%.1fs) min_ticks=%d mean_kills=%.2f boss_died=%d/%d\n",
           m_ticks, m_ticks / 60.0, m_min_ticks, m_kills, m_dead, seeds);
    printf("  script: mean_ticks=%.1f (%.1fs) min_ticks=%d mean_kills=%.2f mean_waves_cleared=%.2f mean_boss_hits=%.2f boss_died=%d/%d\n",
           s_ticks, s_ticks / 60.0, s_min_ticks, s_kills, s_waves, s_hits, s_dead, seeds);
    printf("  script accepted attacks per game: ring=%.1f course=%.1f mine=%.1f shower=%.1f\n",
           (double)g_pattern_accepted[0] / seeds, (double)g_pattern_accepted[1] / seeds,
           (double)g_pattern_accepted[2] / seeds, (double)g_pattern_accepted[3] / seeds);
    if (ci_mode) {
        int failures = 0;
        if (!(s_kills > m_kills + 3.0)) { fprintf(stderr, "FAIL: script kills not clearly above mixed\n"); ++failures; }
        if (!(s_ticks > 2.0 * m_ticks)) { fprintf(stderr, "FAIL: script survival not clearly above mixed\n"); ++failures; }
        return failures == 0 ? 0 : 1;
    }
    return 0;
}
