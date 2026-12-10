/* 参数表读写与边界、配置哈希稳定性（最终冲刺契约 §3.2）。 */
#include "ext_test_util.h"

#include "field_config.h"
#include "pattern_aim.h"

/* 确定性伪随机，仅用于模糊测试，不涉及核心 RNG。 */
static uint32_t lcg(uint32_t *state) {
    *state = *state * 1664525u + 1013904223u;
    return *state >> 8;
}

static float unit(uint32_t *state) { return (float)(lcg(state) & 0xFFFFu) / 65535.0f; }

static void test_table_shape(void) {
    const uint32_t count = demo_param_count();
    CHECK(count == 67u); /* 经济系统 v2 追加 ID 62..66 */
    CHECK(demo_param_info(count) == NULL);
    CHECK(demo_param_find("no.such.key") == -1);
    CHECK(demo_param_find(NULL) == -1);
    DemoConfig def;
    CHECK(demo_config_init(&def));
    for (uint32_t i = 0; i < count; ++i) {
        const DemoParamInfo *info = demo_param_info(i);
        CHECK(info != NULL && info->key != NULL);
        if (info == NULL) continue;
        CHECK(demo_param_find(info->key) == (int32_t)i);
        for (uint32_t j = 0; j < i; ++j) CHECK(strcmp(info->key, demo_param_info(j)->key) != 0);
        CHECK(info->hard_min <= info->tune_min && info->tune_min <= info->tune_max &&
              info->tune_max <= info->hard_max);
        const float d = demo_param_get(&def, i);
        CHECK(d >= info->hard_min && d <= info->hard_max);
        CHECK(d == demo_param_default(i));
        if (info->is_int) CHECK(d == floorf(d));
    }
    /* 契约要求登记的键必须存在。 */
    static const char *const required[] = {
        "ring.cost", "ring.windup_ticks", "ring.active_ticks", "ring.bullet_speed",
        "ring.wave_count", "ring.wave_interval_sec", "ring.manual_shots_per_wave",
        "ring.manual_arc_span_deg", "course.cost", "course.corridor_width", "course.lane_spread_px",
        "mine.cost", "mine.manual_arc_span_deg", "shower.cost", "shower.manual_density_pitch_px",
        "shower.corridor_width", "boss.hp", "boss.speed", "boss.hurt_invuln_ticks", "student.hp",
        "student.speed", "student.fire_interval_ticks", "student.bullet_speed", "energy.max",
        "energy.start", "energy.regen_per_sec", "boss_bullet.radius", "perk.first_wave",
        "perk.every_waves", "student.nn_mix_permille", "perk.energy_regen.magnitude",
        "perk.energy_max.magnitude", "perk.boss_heal.magnitude", "perk.quick_windup.magnitude",
        "perk.ring_density.magnitude", "perk.course_tight.magnitude", "perk.mine_wave.magnitude",
        "perk.shower_wave.magnitude", "perk.bullet_speed.magnitude", "perk.boss_speed.magnitude",
        "perk.boss_invuln.magnitude", "perk.kill_refund.magnitude"};
    for (size_t i = 0; i < sizeof(required) / sizeof(required[0]); ++i)
        CHECK(demo_param_find(required[i]) >= 0);
    /* 强化幅度的键序与强化 id 一致，默认值与契约表一致。 */
    for (uint32_t id = 0; id < DEMO_PERK_COUNT; ++id) {
        char key[64];
        snprintf(key, sizeof(key), "perk.%s.magnitude", perk_key(id));
        const int32_t index = demo_param_find(key);
        CHECK(index >= 0);
        if (index >= 0) CHECK(demo_param_get(&def, (uint32_t)index) == def.ext.perk_magnitude[id]);
    }
    CHECK(def.ext.perk_magnitude[0] == 0.20f && def.ext.perk_magnitude[1] == 20.0f &&
          def.ext.perk_magnitude[11] == 4.0f);
    /* 默认扩展配置：开关全 0，其余按契约填值。 */
    CHECK(def.ext.student_policy == 0 && def.ext.perks_enabled == 0 && def.ext.reinforce_enabled == 0);
    CHECK(def.ext.perk_first_wave == 1 && def.ext.perk_every_waves == 2 &&
          def.ext.perk_auto_pick_ticks == 600 && def.ext.reinforce_preview_ticks == 120);
    CHECK(def.version == 6u);
    CHECK(demo_config_validate(&def, NULL, 0u));
}

static void test_set_and_bounds(void) {
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    const int32_t cost = demo_param_find("ring.cost");
    const int32_t speed = demo_param_find("boss.speed");
    CHECK(cost >= 0 && speed >= 0);
    CHECK(demo_param_set(&cfg, (uint32_t)cost, 30.0f) && cfg.patterns[0].cost == 30);
    CHECK(demo_param_get(&cfg, (uint32_t)cost) == 30.0f);
    /* 整数参数四舍五入 */
    CHECK(demo_param_set(&cfg, (uint32_t)cost, 25.4f) && cfg.patterns[0].cost == 25);
    CHECK(demo_param_set(&cfg, (uint32_t)cost, 25.6f) && cfg.patterns[0].cost == 26);
    /* 越界返回 false 且配置一字节不变 */
    DemoConfig before = cfg;
    CHECK(!demo_param_set(&cfg, (uint32_t)cost, 9.4f));
    CHECK(!demo_param_set(&cfg, (uint32_t)cost, 100.6f));
    CHECK(!demo_param_set(&cfg, (uint32_t)speed, 99.0f));
    CHECK(!demo_param_set(&cfg, (uint32_t)speed, NAN));
    CHECK(!demo_param_set(&cfg, (uint32_t)speed, INFINITY));
    CHECK(!demo_param_set(&cfg, 9999u, 1.0f));
    CHECK(!demo_param_set(NULL, 0u, 1.0f));
    CHECK(memcmp(&cfg, &before, sizeof(cfg)) == 0);
    /* 边界值本身合法 */
    CHECK(demo_param_set(&cfg, (uint32_t)speed, 100.0f) && cfg.boss_speed == 100.0f);
    CHECK(demo_param_set(&cfg, (uint32_t)speed, 500.0f) && cfg.boss_speed == 500.0f);
    CHECK(demo_config_validate(&cfg, NULL, 0u));
    /* 夹紧写入：越界取边界，非有限值拒绝 */
    CHECK(demo_param_set_clamped(&cfg, (uint32_t)speed, 99999.0f) && cfg.boss_speed == 500.0f);
    CHECK(demo_param_set_clamped(&cfg, (uint32_t)speed, -5.0f) && cfg.boss_speed == 100.0f);
    CHECK(!demo_param_set_clamped(&cfg, (uint32_t)speed, NAN));
    /* 手动路径读取的字段写入后真的落在 cfg 对应成员 */
    CHECK(demo_param_set(&cfg, (uint32_t)demo_param_find("course.lane_spread_px"), 120.0f) &&
          cfg.patterns[DEMO_PATTERN_COURSE].lane_spread_px == 120.0f);
    CHECK(demo_param_set(&cfg, (uint32_t)demo_param_find("shower.manual_density_pitch_px"), 60.0f) &&
          cfg.patterns[DEMO_PATTERN_SHOWER].manual_density_pitch_px == 60.0f);
    CHECK(demo_param_set(&cfg, (uint32_t)demo_param_find("perk.kill_refund.magnitude"), 7.0f) &&
          cfg.ext.perk_magnitude[11] == 7.0f);
    CHECK(demo_param_set(&cfg, (uint32_t)demo_param_find("student.nn_mix_permille"), 250.0f) &&
          cfg.ext.student_nn_mix_permille == 250);
}

/* 每个键单独写入硬下界/硬上界：默认配置上必须全部成功，且 validate 仍通过。 */
static void test_every_bound_is_legal(void) {
    for (uint32_t i = 0; i < demo_param_count(); ++i) {
        const DemoParamInfo *info = demo_param_info(i);
        DemoConfig cfg;
        CHECK(demo_config_init(&cfg));
        CHECK(demo_param_set(&cfg, i, info->hard_min));
        CHECK(demo_config_validate(&cfg, NULL, 0u));
        CHECK(demo_config_init(&cfg));
        CHECK(demo_param_set(&cfg, i, info->hard_max));
        CHECK(demo_config_validate(&cfg, NULL, 0u));
    }
    /* 全部同时取下界/上界（逐个写入）仍然合法且无一被兜底拒绝。 */
    for (int corner = 0; corner < 2; ++corner) {
        DemoConfig cfg;
        CHECK(demo_config_init(&cfg));
        for (uint32_t i = 0; i < demo_param_count(); ++i) {
            const DemoParamInfo *info = demo_param_info(i);
            CHECK(demo_param_set(&cfg, i, corner == 0 ? info->hard_min : info->hard_max));
        }
        CHECK(demo_config_validate(&cfg, NULL, 0u));
        /* 极端配置也能开局并稳定推进。 */
        static World world;
        CHECK(world_reset(&world, &cfg, 7u));
        ext_step_n(&world, 120);
    }
}

/* 各招“波次数/间隔/时长”在硬边界最坏组合下仍能排出出弹时刻表，几何工厂接受（无学生贴脸）。 */
static bool plan_ok(const DemoConfig *cfg, DemoPattern pattern, float dx, float dy) {
    PatternRequest r;
    AttackPlan plan;
    memset(&r, 0, sizeof(r));
    memset(&plan, 0, sizeof(plan));
    r.manual_aim = true;
    r.pattern = pattern;
    r.aim_dir_x = dx;
    r.aim_dir_y = dy;
    r.origin_x = cfg->field_w * 0.5f;
    r.origin_y = cfg->field_h * 0.5f;
    r.field_w = cfg->field_w;
    r.field_h = cfg->field_h;
    r.student_radius = cfg->student_radius;
    return pattern_aim_make_plan(&r, cfg, &plan);
}

static void test_worst_case_schedules_are_plannable(void) {
    static const char *const prefix[4] = {"ring", "course", "mine", "shower"};
    static const float dirs[5][2] = {{0, 1}, {1, 0}, {0.7071068f, 0.7071068f}, {-0.9486833f, 0.3162278f}, {0, -1}};
    for (int p = 0; p < 4; ++p) {
        for (int corner = 0; corner < 3; ++corner) {
            DemoConfig cfg;
            CHECK(demo_config_init(&cfg));
            char key[64];
            /* corner 0：最多波次 + 最长间隔 + 最短时长；corner 1：所有本招键取硬下界；2：取硬上界 */
            for (uint32_t i = 0; i < demo_param_count(); ++i) {
                const DemoParamInfo *info = demo_param_info(i);
                const size_t n = strlen(prefix[p]);
                if (strncmp(info->key, prefix[p], n) != 0 || info->key[n] != '.') continue;
                const char *field = info->key + n + 1;
                float value = demo_param_get(&cfg, i);
                if (corner == 0) {
                    if (strcmp(field, "wave_count") == 0 || strcmp(field, "wave_interval_sec") == 0) value = info->hard_max;
                    if (strcmp(field, "active_ticks") == 0) value = info->hard_min;
                } else {
                    value = corner == 1 ? info->hard_min : info->hard_max;
                }
                CHECK(demo_param_set(&cfg, i, value));
            }
            if (corner == 2) { /* 最大弹半径：课表/淋浴的容量检查最紧 */
                snprintf(key, sizeof(key), "boss_bullet.radius");
                CHECK(demo_param_set(&cfg, (uint32_t)demo_param_find(key), 12.0f));
            }
            for (int d = 0; d < 5; ++d) CHECK(plan_ok(&cfg, (DemoPattern)p, dirs[d][0], dirs[d][1]));
        }
    }
}

/* 模糊：任意（含越界）写入序列后配置恒合法；默认场地与窄场地各来一遍。 */
static void test_fuzz_keeps_validate(void) {
    for (int variant = 0; variant < 2; ++variant) {
        DemoConfig cfg;
        CHECK(demo_config_init(&cfg));
        if (variant == 1) CHECK(demo_config_set_field_size(&cfg, 650.0f, 1063.38464f));
        CHECK(demo_config_validate(&cfg, NULL, 0u));
        uint32_t rng = 12345u + (uint32_t)variant;
        unsigned accepted = 0, rejected = 0;
        for (int n = 0; n < 20000; ++n) {
            const uint32_t i = lcg(&rng) % demo_param_count();
            const DemoParamInfo *info = demo_param_info(i);
            const float span = info->hard_max - info->hard_min;
            /* 取值范围略宽于硬边界，让越界写入也被覆盖 */
            const float value = info->hard_min - 0.1f * span + 1.2f * span * unit(&rng);
            if (demo_param_set(&cfg, i, value)) ++accepted; else ++rejected;
            if ((n % 97) == 0) CHECK(demo_config_validate(&cfg, NULL, 0u));
            if (n % 5 == 0) CHECK(demo_param_set_clamped(&cfg, i, value) || variant == 1);
        }
        CHECK(demo_config_validate(&cfg, NULL, 0u));
        CHECK(accepted > 5000u && rejected > 500u);
    }
}

static void test_hash(void) {
    DemoConfig a, b;
    CHECK(demo_config_init(&a));
    CHECK(demo_config_init(&b));
    const uint32_t base = demo_config_hash(&a);
    CHECK(base != 0u && base == demo_config_hash(&b));
    CHECK(demo_config_hash(NULL) == 0u);
    /* 回归锚点：默认配置的哈希必须稳定。原生、Wasm 与任何编译器上都应相同。 */
    CHECK(base == 759189668u); /* F1：调课默认 m 0.12 -> 0.20 后的新锚点（旧值 1770495432） */
    /* 任一参数改变都改变哈希 */
    for (uint32_t i = 0; i < demo_param_count(); ++i) {
        const DemoParamInfo *info = demo_param_info(i);
        DemoConfig c = a;
        const float other = demo_param_get(&a, i) == info->hard_max ? info->hard_min : info->hard_max;
        CHECK(demo_param_set(&c, i, other));
        CHECK(demo_config_hash(&c) != base);
    }
    /* ext 开关、场地与版本参与哈希 */
    DemoConfig c = a;
    c.ext.perks_enabled = 1;
    CHECK(demo_config_hash(&c) != base);
    c = a;
    c.ext.reinforce_enabled = 1;
    CHECK(demo_config_hash(&c) != base);
    c = a;
    c.ext.student_policy = DEMO_STUDENT_POLICY_NN;
    CHECK(demo_config_hash(&c) != base);
    c = a;
    c.version = 7u;
    CHECK(demo_config_hash(&c) != base);
    c = a;
    CHECK(demo_config_set_field_size(&c, 1280.0f, 540.0f));
    CHECK(demo_config_hash(&c) != base);
    /* 与结构体填充无关：翻转 bool 之后的填充字节，哈希不变。 */
    c = a;
    unsigned char *raw = (unsigned char *)&c;
    for (size_t off = offsetof(DemoConfig, boss_hit_radius_equals_body) + 1u;
         off < offsetof(DemoConfig, boss_hp); ++off)
        raw[off] ^= 0xA5u;
    CHECK(demo_config_hash(&c) == base);
    /* -0 与 +0 同哈希 */
    DemoConfig z1 = a, z2 = a;
    const uint32_t mag = (uint32_t)demo_param_find("perk.course_tight.magnitude");
    CHECK(demo_param_set(&z1, mag, 0.0f));
    CHECK(demo_param_set(&z2, mag, -0.0f));
    CHECK(demo_config_hash(&z1) == demo_config_hash(&z2));
    /* 参数写回原值后哈希复原 */
    c = a;
    const uint32_t cost = (uint32_t)demo_param_find("shower.cost");
    CHECK(demo_param_set(&c, cost, 80.0f));
    CHECK(demo_config_hash(&c) != base);
    CHECK(demo_param_set(&c, cost, 100.0f));
    CHECK(demo_config_hash(&c) == base);
}

static void test_validate_rejects_bad_ext(void) {
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    cfg.ext.student_nn_mix_permille = 1001;
    CHECK(!demo_config_validate(&cfg, NULL, 0u));
    CHECK(demo_config_init(&cfg));
    cfg.ext.perks_enabled = 2;
    CHECK(!demo_config_validate(&cfg, NULL, 0u));
    CHECK(demo_config_init(&cfg));
    cfg.ext.perks_enabled = 1;
    cfg.ext.perk_every_waves = 0;
    CHECK(!demo_config_validate(&cfg, NULL, 0u));
    CHECK(demo_config_init(&cfg));
    cfg.ext.perk_magnitude[3] = NAN;
    CHECK(!demo_config_validate(&cfg, NULL, 0u));
    CHECK(demo_config_init(&cfg));
    cfg.ext.student_policy = 5;
    CHECK(!demo_config_validate(&cfg, NULL, 0u));
}

int main(void) {
    test_table_shape();
    test_set_and_bounds();
    test_every_bound_is_legal();
    test_worst_case_schedules_are_plannable();
    test_fuzz_keeps_validate();
    test_hash();
    test_validate_rejects_bad_ext();
    return ext_test_finish("test_ext_params");
}
