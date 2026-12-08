/* 验证代理补充的边界检查（最终冲刺 A1）：
 *  1) 调参区间内的每个值写在 960x720 参考场地上后，仍能缩放到各种窗口场地（补丁的应用顺序）；
 *  2) 调课（费用折扣）在各种场地上都真正生效且与场地尺寸无关，课表通道不低于批准规则的 110 px；
 *  3) 全部 12 个强化各叠满 3 级，在各种场地上配置始终合法；
 *  4) 配置哈希对 -0 与 +0 一致；
 *  5) World 可整体 memcpy 克隆，克隆体在相同输入下逐字节继续一致（无指针、无隐藏状态）；
 *  6) 8 个槽位全部存活时增援一直等待。 */
#include "ext_test_util.h"

#include "field_config.h"

static World g_a, g_b;

static const float k_sizes[][2] = {
    {960.0f, 720.0f},          {650.0f, 1063.38464f}, {1280.0f, 540.0f}, {1120.0f, 617.1428833f},
    {900.0f, 900.0f},          {800.0f, 600.0f},      {1920.0f, 1080.0f}, {500.0f, 900.0f}};
#define SIZE_COUNT (sizeof(k_sizes) / sizeof(k_sizes[0]))

/* 补丁约定：参数先写在默认的 960x720 参考配置上，再整体缩放到窗口场地。
 * 调参区间（自动平衡会搜索的范围）两端都必须能缩放，否则网页开局会失败。 */
static void test_tune_range_survives_resize(void) {
    for (uint32_t i = 0; i < demo_param_count(); ++i) {
        const DemoParamInfo *info = demo_param_info(i);
        const float values[2] = {info->tune_min, info->tune_max};
        for (int v = 0; v < 2; ++v) {
            for (size_t s = 0; s < SIZE_COUNT; ++s) {
                DemoConfig cfg;
                CHECK(demo_config_init(&cfg));
                CHECK(demo_param_set(&cfg, i, values[v]));
                const bool resized = demo_config_set_field_size(&cfg, k_sizes[s][0], k_sizes[s][1]);
                if (!resized) fprintf(stderr, "resize failed: %s=%g size %gx%g\n", info->key, values[v],
                                      k_sizes[s][0], k_sizes[s][1]);
                CHECK(resized);
                CHECK(demo_config_validate(&cfg, NULL, 0u));
            }
        }
    }
}

/* 课表通道宽度的批准规则：手动出招路径之外的硬性下限 110 px（docs/demo-rules.md）。 */
static void test_course_corridor_rule(void) {
    const int32_t idx = demo_param_find("course.corridor_width");
    CHECK(idx >= 0);
    const DemoParamInfo *info = demo_param_info((uint32_t)idx);
    CHECK(info->hard_min >= 110.0f && info->tune_min >= 110.0f);
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    CHECK(!demo_param_set(&cfg, (uint32_t)idx, 100.0f));
    CHECK(demo_param_set(&cfg, (uint32_t)idx, 110.0f));
}

/* 调课（费用 ×(1-m)）与场地尺寸无关：各种场地上费用都 50 -> 40 -> 32 -> 26，
 * 通道几何（corridor_width / lane_spread_px）保持该场地缩放后的原值，配置始终合法。 */
static void test_course_tight_all_fields(void) {
    for (size_t s = 0; s < SIZE_COUNT; ++s) {
        DemoConfig cfg;
        CHECK(demo_config_init(&cfg));
        CHECK(demo_config_set_field_size(&cfg, k_sizes[s][0], k_sizes[s][1]));
        cfg.ext.perks_enabled = 1;
        CHECK(world_reset(&g_a, &cfg, 5u));
        const float lane0 = g_a.cfg.patterns[DEMO_PATTERN_COURSE].lane_spread_px;
        const float corridor0 = g_a.cfg.patterns[DEMO_PATTERN_COURSE].corridor_width;
        const int32_t expect[] = {40, 32, 26};
        for (int level = 0; level < 3; ++level) {
            CHECK(perks_apply(&g_a, DEMO_PERK_COURSE_TIGHT));
            const int32_t cost = g_a.cfg.patterns[DEMO_PATTERN_COURSE].cost;
            if (cost != expect[level])
                fprintf(stderr, "course_tight cost %d at %gx%g\n", (int)cost, k_sizes[s][0], k_sizes[s][1]);
            CHECK(cost == expect[level]);
            CHECK(demo_config_validate(&g_a.cfg, NULL, 0u));
        }
        CHECK(g_a.cfg.patterns[DEMO_PATTERN_COURSE].lane_spread_px == lane0);
        CHECK(g_a.cfg.patterns[DEMO_PATTERN_COURSE].corridor_width == corridor0);
        CHECK(g_a.cfg.patterns[DEMO_PATTERN_COURSE].corridor_width >= 110.0f);
    }
}

static void test_all_perks_all_fields_valid(void) {
    for (size_t s = 0; s < SIZE_COUNT; ++s) {
        DemoConfig cfg;
        CHECK(demo_config_init(&cfg));
        CHECK(demo_config_set_field_size(&cfg, k_sizes[s][0], k_sizes[s][1]));
        cfg.ext.perks_enabled = 1;
        CHECK(world_reset(&g_a, &cfg, 9u));
        for (int level = 0; level < 3; ++level) {
            for (uint32_t id = 0; id < DEMO_PERK_COUNT; ++id) {
                CHECK(perks_apply(&g_a, id));
                CHECK(demo_config_validate(&g_a.cfg, NULL, 0u));
            }
        }
        for (uint32_t id = 0; id < DEMO_PERK_COUNT; ++id) CHECK(g_a.ext.perk_level[id] == 3);
        /* 叠满之后世界仍能稳定推进，并且 Boss 受强化后的血量一致。 */
        CHECK(g_a.boss.hp <= g_a.boss.hp_max);
        ext_step_n(&g_a, 300);
    }
}

static void test_hash_negative_zero(void) {
    DemoConfig a, b;
    CHECK(demo_config_init(&a));
    CHECK(demo_config_init(&b));
    const int32_t idx = demo_param_find("perk.mine_wave.magnitude");
    CHECK(idx >= 0);
    a.ext.perk_magnitude[6] = 0.0f;
    b.ext.perk_magnitude[6] = -0.0f;
    CHECK(demo_config_hash(&a) == demo_config_hash(&b));
    /* 哈希确实对每个参数敏感：逐个把参数挪到另一合法值，哈希必须变。 */
    const uint32_t base = demo_config_hash(&a);
    for (uint32_t i = 0; i < demo_param_count(); ++i) {
        DemoConfig c = a;
        const DemoParamInfo *info = demo_param_info(i);
        const float cur = demo_param_get(&c, i);
        const float alt = (cur == info->hard_max) ? info->hard_min : info->hard_max;
        CHECK(demo_param_set(&c, i, alt));
        CHECK(demo_config_hash(&c) != base);
    }
}

static BossInput clone_input(int tick) {
    BossInput in;
    boss_input_clear(&in);
    in.move_x = (tick / 50) % 2 ? 1.0f : -1.0f;
    in.move_y = (tick / 70) % 2 ? 1.0f : -1.0f;
    if (tick % 90 == 3) in.attack_requested[(tick / 90) % 4] = true;
    return in;
}

static void test_clone_by_memcpy(void) {
    DemoConfig cfg = ext_fixture();
    cfg.boss_hp = 12;
    cfg.student_hp = 2;
    cfg.student_speed = 150.0f;
    cfg.energy_regen_per_sec = 12.0f;
    cfg.ext.perks_enabled = 1;
    cfg.ext.reinforce_enabled = 1;
    CHECK(world_reset(&g_a, &cfg, 424242u));
    for (int tick = 0; tick < 700; ++tick) {
        const BossInput in = clone_input(tick);
        DemoExtInput ext = {0, (uint8_t)(tick % 150 == 0 ? 2 : 0)};
        if (g_a.ext.perk_offer_open) ext.perk_choice = (uint8_t)(1 + tick % 3);
        world_step_ex(&g_a, &in, &ext, NULL);
    }
    memcpy(&g_b, &g_a, sizeof(World));
    for (int tick = 700; tick < 1500; ++tick) {
        const BossInput in = clone_input(tick);
        DemoExtInput ext = {0, (uint8_t)(tick % 150 == 0 ? 2 : 0)};
        if (g_a.ext.perk_offer_open) ext.perk_choice = (uint8_t)(1 + tick % 3);
        world_step_ex(&g_a, &in, &ext, NULL);
        world_step_ex(&g_b, &in, &ext, NULL);
        if (memcmp(&g_a, &g_b, sizeof(World)) != 0) {
            CHECK(false);
            break;
        }
    }
    CHECK(g_a.tick == g_b.tick && g_a.tick >= 1000);
}

/* 8 个槽位全部存活：增援一直等待（队列保留、不进入预告），远超预告时长也不出生。 */
static void test_reinforce_waits_when_full(void) {
    DemoConfig cfg = ext_fixture();
    cfg.student_count = 8u;
    cfg.ext.reinforce_enabled = 1;
    CHECK(demo_config_validate(&cfg, NULL, 0u));
    CHECK(world_reset(&g_a, &cfg, 77u));
    const DemoExtInput add = {0, 3};
    world_step_ex(&g_a, NULL, &add, NULL);
    ext_step_n(&g_a, 600);
    CHECK(g_a.student_count == 8u && g_a.ext.reinforce_queue == 3);
    CHECK(!g_a.ext.reinforce_preview_active && g_a.students_deployed == 8u);
    /* 只倒下一个：恰好一个增援出生，另两个仍排队。 */
    ext_fire_at_student(&g_a, 4u);
    world_step(&g_a, NULL);
    ext_step_n(&g_a, 125);
    CHECK(g_a.students[4].alive && g_a.ext.reinforce_queue == 2 && g_a.students_deployed == 9u);
    ext_step_n(&g_a, 600);
    CHECK(g_a.ext.reinforce_queue == 2 && !g_a.ext.reinforce_preview_active);
}

int main(void) {
    test_tune_range_survives_resize();
    test_course_corridor_rule();
    test_course_tight_all_fields();
    test_all_perks_all_fields_valid();
    test_hash_negative_zero();
    test_clone_by_memcpy();
    test_reinforce_waits_when_full();
    return ext_test_finish("test_ext_edges");
}
