/* world_step 与 world_step_ex(NULL,NULL) 等价、扩展输入回放一致性、学生动作覆盖（契约 §3.3）。 */
#include "ext_test_util.h"

static World g_a, g_b;

/* 由 tick 与世界状态生成的“玩家”输入：手动瞄准最近学生，四招轮流，边走边打。 */
static BossInput scripted_input(const World *w, int tick) {
    BossInput in;
    boss_input_clear(&in);
    const int phase = (tick / 120) % 4;
    in.move_x = phase == 0 ? 1.0f : phase == 2 ? -1.0f : 0.0f;
    in.move_y = phase == 1 ? -1.0f : phase == 3 ? 1.0f : 0.0f;
    if (tick % 75 == 5) {
        float x = 0.0f, y = 0.0f;
        DemoEntityId id = 0u;
        if (world_nearest_student(w, &id, &x, &y)) {
            in.manual_aim = true;
            in.aim_dir_x = x - w->boss.x;
            in.aim_dir_y = y - w->boss.y;
            in.attack_requested[(tick / 75) % 4] = true;
        } else {
            in.attack_requested[(tick / 75) % 4] = true; /* 旧自动路径：无目标也要照常被拒绝 */
        }
    }
    return in;
}

static bool same_world(const World *a, const World *b) { return memcmp(a, b, sizeof(World)) == 0; }

static void test_step_equivalence(void) {
    DemoConfig cfg = ext_fixture();
    cfg.boss_hp = 6;
    cfg.student_hp = 3;
    cfg.student_speed = 150.0f;
    cfg.energy_regen_per_sec = 10.0f;
    const uint64_t seeds[] = {1u, 20261006u, 987654321u};
    for (size_t s = 0; s < sizeof(seeds) / sizeof(seeds[0]); ++s) {
        CHECK(world_reset(&g_a, &cfg, seeds[s]));
        CHECK(world_reset(&g_b, &cfg, seeds[s]));
        CHECK(same_world(&g_a, &g_b));
        for (int tick = 0; tick < 2400; ++tick) {
            const BossInput in = scripted_input(&g_a, tick);
            world_step(&g_a, &in);
            world_step_ex(&g_b, &in, NULL, NULL);
            if (!same_world(&g_a, &g_b)) {
                CHECK(false);
                break;
            }
            if (g_a.status != DEMO_STATUS_RUNNING) break;
        }
        CHECK(g_a.tick > 120);
    }
}

/* 全零扩展输入与空覆盖等价于不传（默认路径不受扩展输入影响）。 */
static void test_zero_ext_is_noop(void) {
    DemoConfig cfg = ext_fixture();
    cfg.boss_hp = 6;
    cfg.student_hp = 3;
    cfg.student_speed = 150.0f;
    cfg.energy_regen_per_sec = 10.0f;
    CHECK(world_reset(&g_a, &cfg, 77u));
    CHECK(world_reset(&g_b, &cfg, 77u));
    const DemoExtInput zero = {0, 0};
    DemoStudentOverride none;
    memset(&none, 0, sizeof(none));
    for (int tick = 0; tick < 1500 && g_a.status == DEMO_STATUS_RUNNING; ++tick) {
        const BossInput in = scripted_input(&g_a, tick);
        world_step(&g_a, &in);
        world_step_ex(&g_b, &in, &zero, &none);
        if (!same_world(&g_a, &g_b)) {
            CHECK(false);
            break;
        }
    }
    CHECK(g_a.tick > 60);
}

/* 开关全 0 时不论扩展输入如何（选强化、加增援），世界都与不传输入逐字节一致。 */
static void test_disabled_switches_ignore_ext_input(void) {
    DemoConfig cfg = ext_fixture();
    CHECK(world_reset(&g_a, &cfg, 5u));
    CHECK(world_reset(&g_b, &cfg, 5u));
    const DemoExtInput noisy = {2, 8};
    for (int i = 0; i < 400; ++i) {
        world_step(&g_a, NULL);
        world_step_ex(&g_b, NULL, &noisy, NULL);
    }
    CHECK(same_world(&g_a, &g_b));
    CHECK(g_b.ext.reinforce_queue == 0 && g_b.ext.perk_picks == 0);
}

/* 同种子、同输入序列运行两次得到逐字节相同的 World（含开启强化与增援）。 */
static void run_with_everything(World *w, uint64_t seed) {
    DemoConfig cfg = ext_fixture();
    cfg.ext.perks_enabled = 1;
    cfg.ext.reinforce_enabled = 1;
    cfg.ext.perk_auto_pick_ticks = 90;
    CHECK(world_reset(w, &cfg, seed));
    for (int tick = 0; tick < 1800; ++tick) {
        DemoExtInput ext = {0, 0};
        if (tick % 200 == 3) ext.reinforce_add = 2;
        if (tick % 53 == 0) ext.perk_choice = (uint8_t)(1 + (tick / 53) % 3);
        for (uint32_t i = 0; i < w->student_count; ++i)
            if (w->students[i].alive && (tick % 150 == 140)) ext_fire_at_student(w, i);
        const BossInput in = scripted_input(w, tick);
        world_step_ex(w, &in, &ext, NULL);
    }
}

static void test_ext_replay_identical(void) {
    run_with_everything(&g_a, 20261006u);
    run_with_everything(&g_b, 20261006u);
    CHECK(same_world(&g_a, &g_b));
    CHECK(g_a.ext.perk_picks > 0);
    CHECK(g_a.students_deployed > 3u);
    World *c = &g_b;
    run_with_everything(c, 20261007u);
    CHECK(!same_world(&g_a, c));
}

/* 学生动作覆盖：mask 位为 1 的学生每 tick 直接采用外部动作；其余学生与脚本一致。 */
static void test_student_override(void) {
    DemoConfig cfg = ext_fixture();
    cfg.student_speed = 150.0f;
    CHECK(world_reset(&g_a, &cfg, 9u));
    CHECK(world_reset(&g_b, &cfg, 9u));
    DemoStudentOverride ov;
    memset(&ov, 0, sizeof(ov));
    ov.mask = 1u << 1; /* 只覆盖学生 1：每 tick 向右走 */
    ov.action[1].move_x = 1.0f;
    ov.action[1].move_y = 0.0f;
    const float x0 = g_b.students[1].x;
    const float y0 = g_b.students[1].y;
    for (int i = 0; i < 30; ++i) {
        world_step(&g_a, NULL);
        world_step_ex(&g_b, NULL, NULL, &ov);
        /* 每个 tick（不只是决策 tick）都在按外部动作移动 */
        const float expected = x0 + 150.0f / 60.0f * (float)(i + 1);
        const float max_x = cfg.field_w - cfg.student_radius;
        CHECK(fabsf(g_b.students[1].x - (expected < max_x ? expected : max_x)) < 0.01f);
        CHECK(g_b.students[1].y == y0);
    }
    /* 未被覆盖的学生与纯脚本世界完全一致（位置与脚本内部状态） */
    CHECK(g_a.students[0].x == g_b.students[0].x && g_a.students[0].y == g_b.students[0].y);
    CHECK(g_a.students[2].x == g_b.students[2].x && g_a.students[2].y == g_b.students[2].y);
    CHECK(memcmp(&g_a.bot[0], &g_b.bot[0], sizeof(StudentBotState)) == 0);
    CHECK(memcmp(&g_a.bot[2], &g_b.bot[2], sizeof(StudentBotState)) == 0);
    /* 覆盖只改动作，不消耗 RNG：三个既有流状态相同 */
    CHECK(memcmp(&g_a.world_rng, &g_b.world_rng, sizeof(Rng)) == 0);
    CHECK(memcmp(&g_a.bot_rng, &g_b.bot_rng, sizeof(Rng)) == 0);
    CHECK(memcmp(&g_a.explore_rng, &g_b.explore_rng, sizeof(Rng)) == 0);
    /* 非有限动作按不移动处理，不会写坏坐标 */
    ov.action[1].move_x = NAN;
    world_step_ex(&g_b, NULL, NULL, &ov);
    CHECK(isfinite(g_b.students[1].x) && isfinite(g_b.students[1].y));
    /* mask 超出学生数的位被忽略 */
    ov.mask = 0xFFFFFF00u;
    world_step_ex(&g_b, NULL, NULL, &ov);
    /* 默认配置不触碰 ext 的 RNG 之外任何流：perk_rng 未被推进 */
    Rng fresh;
    rng_seed(&fresh, 9u, 4u);
    CHECK(memcmp(&g_b.ext.perk_rng, &fresh, sizeof(Rng)) == 0);
}

/* 默认路径不消耗任何既有 RNG 的额外抽取：两个流在开启强化前后进度一致。 */
static void test_perk_rng_isolated(void) {
    DemoConfig base = ext_fixture();
    DemoConfig with = base;
    with.ext.perks_enabled = 1;
    CHECK(world_reset(&g_a, &base, 31u));
    CHECK(world_reset(&g_b, &with, 31u));
    for (int round = 0; round < 3; ++round) {
        ext_kill_all(&g_a, NULL);
        ext_kill_all(&g_b, NULL);
        /* g_b 有公开强化：选第 1 项后两边继续同步到下一波出生 */
        const DemoExtInput choose = {1, 0};
        world_step_ex(&g_b, NULL, &choose, NULL);
        world_step(&g_a, NULL);
        ext_step_n(&g_a, 200);
        ext_step_n(&g_b, 200);
    }
    CHECK(memcmp(&g_a.world_rng, &g_b.world_rng, sizeof(Rng)) == 0);
    CHECK(memcmp(&g_a.bot_rng, &g_b.bot_rng, sizeof(Rng)) == 0);
    CHECK(memcmp(&g_a.explore_rng, &g_b.explore_rng, sizeof(Rng)) == 0);
    CHECK(g_b.ext.perk_picks >= 1);
}

int main(void) {
    test_step_equivalence();
    test_zero_ext_is_noop();
    test_disabled_switches_ignore_ext_input();
    test_ext_replay_identical();
    test_student_override();
    test_perk_rng_isolated();
    return ext_test_finish("test_ext_step");
}
