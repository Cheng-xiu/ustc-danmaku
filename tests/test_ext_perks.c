/* 强化：公开、选择、超时、节奏、效果与回放一致性（契约 §3.4）。 */
#include "ext_test_util.h"

static World g_w, g_a, g_b;

static DemoConfig perk_fixture(void) {
    DemoConfig cfg = ext_fixture();
    cfg.ext.perks_enabled = 1;
    return cfg;
}

static void test_disabled_never_offers(void) {
    DemoConfig cfg = ext_fixture();
    CHECK(world_reset(&g_w, &cfg, 1u));
    for (int wave = 0; wave < 4; ++wave) {
        ext_kill_all(&g_w, NULL);
        CHECK(g_w.wave_phase == DEMO_STUDENT_WAVE_PREVIEW);
        CHECK(!perks_offer_pending(&g_w) && g_w.ext.perk_offer_count == 0);
        ext_step_n(&g_w, (uint32_t)cfg.wave_gap_ticks + 5u);
        CHECK(g_w.wave_phase == DEMO_STUDENT_WAVE_ACTIVE); /* 照常出生 */
    }
    CHECK(g_w.ext.perk_picks == 0);
}

static void test_offer_contents(void) {
    DemoConfig cfg = perk_fixture();
    for (uint64_t seed = 1; seed <= 20; ++seed) {
        CHECK(world_reset(&g_w, &cfg, seed));
        CHECK(!perks_offer_pending(&g_w));
        ext_kill_all(&g_w, NULL); /* 清完第 1 波 */
        CHECK(perks_offer_pending(&g_w));
        CHECK(g_w.ext.perk_offer_count == 3);
        CHECK(g_w.ext.perk_offer_remaining == 600);
        for (int i = 0; i < 3; ++i) {
            CHECK(g_w.ext.perk_offer[i] >= 0 && g_w.ext.perk_offer[i] < (int32_t)DEMO_PERK_COUNT);
            for (int j = 0; j < i; ++j) CHECK(g_w.ext.perk_offer[i] != g_w.ext.perk_offer[j]);
        }
    }
    /* 公开项只由种子决定：同种子相同；不同种子不全相同 */
    CHECK(world_reset(&g_a, &cfg, 99u) && world_reset(&g_b, &cfg, 99u));
    ext_kill_all(&g_a, NULL);
    ext_kill_all(&g_b, NULL);
    CHECK(memcmp(g_a.ext.perk_offer, g_b.ext.perk_offer, sizeof(g_a.ext.perk_offer)) == 0);
    unsigned differing = 0;
    for (uint64_t seed = 100; seed < 130; ++seed) {
        CHECK(world_reset(&g_b, &cfg, seed));
        ext_kill_all(&g_b, NULL);
        if (memcmp(g_a.ext.perk_offer, g_b.ext.perk_offer, sizeof(g_a.ext.perk_offer)) != 0) ++differing;
    }
    CHECK(differing > 15u);
}

static void test_blocks_spawn_until_chosen(void) {
    DemoConfig cfg = perk_fixture();
    CHECK(world_reset(&g_w, &cfg, 3u));
    ext_kill_all(&g_w, NULL);
    const int32_t original_spawn = g_w.wave_spawn_tick;
    ext_step_n(&g_w, 400); /* 远超 120 tick 的预告，但有未选强化 */
    CHECK(g_w.wave_phase == DEMO_STUDENT_WAVE_PREVIEW);
    CHECK(perks_offer_pending(&g_w));
    CHECK(g_w.ext.perk_offer_remaining < 600 && g_w.ext.perk_offer_remaining > 0);
    /* 无效选择：0、4、255 都不生效 */
    const DemoExtInput bad[] = {{0, 0}, {4, 0}, {255, 0}};
    for (size_t i = 0; i < 3; ++i) {
        world_step_ex(&g_w, NULL, &bad[i], NULL);
        CHECK(perks_offer_pending(&g_w) && g_w.ext.perk_picks == 0);
    }
    /* 选第 2 项：效果落地、等级加一、公开项清空，已过原出生时刻 => 60 tick 后出生 */
    const int32_t id = g_w.ext.perk_offer[1];
    const int32_t at = g_w.tick;
    const DemoExtInput pick = {2, 0};
    world_step_ex(&g_w, NULL, &pick, NULL);
    CHECK(!perks_offer_pending(&g_w));
    CHECK(g_w.ext.perk_picks == 1 && g_w.ext.perk_level[id] == 1);
    CHECK(g_w.ext.perk_offer[0] == -1 && g_w.ext.perk_offer_remaining == 0);
    CHECK(g_w.wave_spawn_tick == at + 1 + 60 && g_w.wave_spawn_tick > original_spawn);
    CHECK(g_w.wave_phase == DEMO_STUDENT_WAVE_PREVIEW);
    /* 选择后的下一个 tick 起再数 59 tick 仍未出生，第 60 个 tick 出生 */
    uint32_t guard = 0;
    while (g_w.wave_phase == DEMO_STUDENT_WAVE_PREVIEW && guard < 200u) {
        world_step(&g_w, NULL);
        ++guard;
    }
    CHECK(g_w.wave_phase == DEMO_STUDENT_WAVE_ACTIVE);
    CHECK(guard == 60u); /* 选择所在 tick 之后再走 60 个 tick 才出生（与预告同一计数约定） */
    CHECK(g_w.student_count == 4u);
    CHECK(g_w.wave_index == 2u);
    /* 选择发生得早（尚未到原出生时刻）则不延后 */
    CHECK(world_reset(&g_w, &cfg, 3u));
    ext_kill_all(&g_w, NULL);
    const int32_t early_spawn = g_w.wave_spawn_tick;
    const DemoExtInput first = {1, 0};
    world_step_ex(&g_w, NULL, &first, NULL);
    CHECK(g_w.wave_spawn_tick == early_spawn);
}

static void test_auto_pick_timeout(void) {
    DemoConfig cfg = perk_fixture();
    CHECK(world_reset(&g_w, &cfg, 8u));
    ext_kill_all(&g_w, NULL);
    const int32_t first_id = g_w.ext.perk_offer[0];
    const int32_t opened = g_w.tick;
    uint32_t steps = 0;
    while (perks_offer_pending(&g_w) && steps < 2000u) {
        world_step(&g_w, NULL);
        ++steps;
    }
    CHECK(steps == 600u); /* 恰好 perk_auto_pick_ticks 个 tick 之后自动选 */
    CHECK(g_w.tick - opened == 600);
    CHECK(g_w.ext.perk_picks == 1 && g_w.ext.perk_level[first_id] == 1); /* 选第 1 项 */
    CHECK(g_w.wave_spawn_tick == g_w.tick + 60); /* 选择发生在上一个 tick：(tick-1)+1+60 */
    /* 自定义超时 */
    cfg.ext.perk_auto_pick_ticks = 90;
    CHECK(world_reset(&g_w, &cfg, 8u));
    ext_kill_all(&g_w, NULL);
    steps = 0;
    while (perks_offer_pending(&g_w) && steps < 2000u) {
        world_step(&g_w, NULL);
        ++steps;
    }
    CHECK(steps == 90u);
}

static void test_schedule(void) {
    DemoConfig cfg = perk_fixture();
    cfg.ext.perk_first_wave = 2;
    cfg.ext.perk_every_waves = 3;
    CHECK(world_reset(&g_w, &cfg, 4u));
    /* 清波序号 1..8；只有 2、5、8 公开 */
    const bool expect[] = {false, true, false, false, true, false, false, true};
    for (int clear = 1; clear <= 8; ++clear) {
        ext_kill_all(&g_w, NULL);
        CHECK((int)g_w.waves_cleared == clear);
        CHECK(perks_offer_pending(&g_w) == expect[clear - 1]);
        if (perks_offer_pending(&g_w)) {
            const DemoExtInput pick = {1, 0};
            world_step_ex(&g_w, NULL, &pick, NULL);
        }
        ext_step_n(&g_w, 130);
        CHECK(g_w.wave_phase == DEMO_STUDENT_WAVE_ACTIVE);
    }
    CHECK(g_w.ext.perk_picks == 3);
}

static void test_level_cap_and_exhaustion(void) {
    DemoConfig cfg = perk_fixture();
    CHECK(world_reset(&g_w, &cfg, 6u));
    for (int i = 0; i < 6; ++i) CHECK(perks_apply(&g_w, DEMO_PERK_KILL_REFUND));
    CHECK(g_w.ext.perk_level[DEMO_PERK_KILL_REFUND] == DEMO_PERK_MAX_LEVEL);
    CHECK(!perks_apply(&g_w, 12u));
    /* 把除两个以外的强化全部升满：只公开 2 项，且不含满级项 */
    for (uint32_t id = 0; id < DEMO_PERK_COUNT; ++id)
        if (id != 3u && id != 7u) g_w.ext.perk_level[id] = DEMO_PERK_MAX_LEVEL;
    ext_kill_all(&g_w, NULL);
    CHECK(perks_offer_pending(&g_w) && g_w.ext.perk_offer_count == 2);
    CHECK((g_w.ext.perk_offer[0] == 3 && g_w.ext.perk_offer[1] == 7) ||
          (g_w.ext.perk_offer[0] == 7 && g_w.ext.perk_offer[1] == 3));
    CHECK(g_w.ext.perk_offer[2] == -1);
    const DemoExtInput third = {3, 0}; /* 空位不可选 */
    world_step_ex(&g_w, NULL, &third, NULL);
    CHECK(perks_offer_pending(&g_w));
    /* 全部满级：不再公开，照常出生 */
    CHECK(world_reset(&g_w, &cfg, 6u));
    for (uint32_t id = 0; id < DEMO_PERK_COUNT; ++id) g_w.ext.perk_level[id] = DEMO_PERK_MAX_LEVEL;
    ext_kill_all(&g_w, NULL);
    CHECK(!perks_offer_pending(&g_w));
    ext_step_n(&g_w, 130);
    CHECK(g_w.wave_phase == DEMO_STUDENT_WAVE_ACTIVE);
}

static void test_effects(void) {
    DemoConfig cfg; /* 用默认配置而非夹具：夹具的数值故意越过参数表硬边界 */
    CHECK(demo_config_init(&cfg));
    cfg.ext.perks_enabled = 1;
    CHECK(world_reset(&g_w, &cfg, 2u));
    const DemoConfig base = g_w.cfg;
    World *w = &g_w;
    /* 0 加课：回复 ×1.2 */
    CHECK(perks_apply(w, 0));
    CHECK(fabsf(w->cfg.energy_regen_per_sec - 12.0f) < 1e-4f);
    /* 1 扩招：上限 +20，立即回复 20（不超过上限） */
    w->energy = 70;
    CHECK(perks_apply(w, 1));
    CHECK(w->cfg.energy_max == 120 && w->energy == 90);
    /* 2 教学评估优秀：血量上限 +1，回复 1 点 */
    w->boss.hp = 3;
    CHECK(perks_apply(w, 2));
    CHECK(w->cfg.boss_hp == base.boss_hp + 1 && w->boss.hp_max == base.boss_hp + 1 && w->boss.hp == 4);
    /* 3 提前点名：四招预警 ×0.85，不低于 6 */
    CHECK(perks_apply(w, 3));
    CHECK(w->cfg.patterns[0].windup_ticks == 20 && w->cfg.patterns[1].windup_ticks == 51 &&
          w->cfg.patterns[2].windup_ticks == 15 && w->cfg.patterns[3].windup_ticks == 77);
    for (int i = 0; i < 40; ++i) (void)perks_apply(w, 3);
    for (int p = 0; p < 4; ++p) CHECK(w->cfg.patterns[p].windup_ticks == 6);
    /* 4 桃李满园：每波发数 +4 */
    CHECK(perks_apply(w, 4));
    CHECK(w->cfg.patterns[0].manual_shots_per_wave == base.patterns[0].manual_shots_per_wave + 4);
    /* 5 调课：课表费用 ×0.8 四舍五入（50 -> 40），通道几何不变 */
    CHECK(perks_apply(w, 5));
    CHECK(w->cfg.patterns[1].cost == 40);
    CHECK(w->cfg.patterns[1].corridor_width == base.patterns[1].corridor_width);
    CHECK(w->cfg.patterns[1].lane_spread_px == base.patterns[1].lane_spread_px);
    /* 6/7 波数 +1 */
    CHECK(perks_apply(w, 6) && perks_apply(w, 7));
    CHECK(w->cfg.patterns[2].wave_count == base.patterns[2].wave_count + 1);
    CHECK(w->cfg.patterns[3].wave_count == base.patterns[3].wave_count + 1);
    /* 8 快弹：四招弹速 ×1.1 */
    CHECK(perks_apply(w, 8));
    for (int p = 0; p < 4; ++p)
        CHECK(fabsf(w->cfg.patterns[p].bullet_speed - base.patterns[p].bullet_speed * 1.1f) < 1e-3f);
    /* 9 教授步伐：移速 ×1.1 */
    CHECK(perks_apply(w, 9));
    CHECK(fabsf(w->cfg.boss_speed - base.boss_speed * 1.1f) < 1e-3f);
    /* 10 铁饭碗：受击无敌 ×1.4 */
    CHECK(perks_apply(w, 10));
    CHECK(w->cfg.boss_hurt_invuln_ticks == 50);
    /* 全部强化叠到满级、各种幅度取极端：配置始终合法（硬边界夹紧） */
    CHECK(demo_config_validate(&w->cfg, NULL, 0u));
    for (int level = 0; level < 5; ++level)
        for (uint32_t id = 0; id < DEMO_PERK_COUNT; ++id) CHECK(perks_apply(w, id));
    CHECK(demo_config_validate(&w->cfg, NULL, 0u));
    for (uint32_t i = 0; i < demo_param_count(); ++i) {
        const DemoParamInfo *info = demo_param_info(i);
        const float v = demo_param_get(&w->cfg, i);
        CHECK(v >= info->hard_min && v <= info->hard_max);
    }
    /* 极端幅度 + 极端基础值也不会越过硬边界 */
    DemoConfig extreme;
    CHECK(demo_config_init(&extreme));
    extreme.ext.perks_enabled = 1;
    for (uint32_t id = 0; id < DEMO_PERK_COUNT; ++id) {
        char key[64];
        snprintf(key, sizeof(key), "perk.%s.magnitude", perk_key(id));
        const uint32_t index = (uint32_t)demo_param_find(key);
        CHECK(demo_param_set(&extreme, index, demo_param_info(index)->hard_max));
    }
    CHECK(world_reset(&g_w, &extreme, 2u));
    for (int level = 0; level < 3; ++level)
        for (uint32_t id = 0; id < DEMO_PERK_COUNT; ++id) CHECK(perks_apply(&g_w, id));
    CHECK(demo_config_validate(&g_w.cfg, NULL, 0u));
    ext_step_n(&g_w, 300); /* 仍能正常推进 */
}

static void test_kill_refund(void) {
    DemoConfig cfg = ext_fixture();
    cfg.energy_start = 0;
    CHECK(world_reset(&g_w, &cfg, 12u));
    CHECK(perks_apply(&g_w, DEMO_PERK_KILL_REFUND));
    CHECK(perks_apply(&g_w, DEMO_PERK_KILL_REFUND)); /* 2 级：每击倒返还 4×2 = 8 点 */
    CHECK(g_w.energy == 0);
    ext_kill_all(&g_w, NULL); /* 击倒 3 名学生 */
    CHECK(g_w.students_defeated == 3u);
    CHECK(g_w.energy == 24);
    /* 不超过上限 */
    g_w.energy = 95;
    ext_step_n(&g_w, 130);
    ext_kill_all(&g_w, NULL);
    CHECK(g_w.energy == g_w.cfg.energy_max);
    /* 未选该强化则无返还 */
    CHECK(world_reset(&g_w, &cfg, 12u));
    ext_kill_all(&g_w, NULL);
    CHECK(g_w.energy == 0);
}

/* 强化修改的是 world->cfg；已锁定的攻击计划不受影响。 */
static void test_locked_plan_unaffected(void) {
    DemoConfig cfg = ext_fixture();
    cfg.energy_start = 100;
    CHECK(world_reset(&g_w, &cfg, 14u));
    BossInput in;
    boss_input_clear(&in);
    in.manual_aim = true;
    in.aim_dir_x = 0.0f;
    in.aim_dir_y = -1.0f;
    in.attack_requested[DEMO_PATTERN_RING] = true;
    world_step(&g_w, &in);
    CHECK(g_w.attack_state == DEMO_ATTACK_WINDUP && g_w.plan.active);
    const AttackPlan locked = g_w.plan;
    CHECK(perks_apply(&g_w, DEMO_PERK_BULLET_SPEED));
    CHECK(perks_apply(&g_w, DEMO_PERK_QUICK_WINDUP));
    CHECK(perks_apply(&g_w, DEMO_PERK_RING_DENSITY));
    CHECK(memcmp(&locked, &g_w.plan, sizeof(locked)) == 0);
    world_step(&g_w, NULL);
    CHECK(memcmp(&locked, &g_w.plan, sizeof(locked)) == 0);
    /* 之后的新招式才读到新数值 */
    CHECK(g_w.cfg.patterns[0].bullet_speed > locked.lock_speed);
}

/* 调课新语义：费用 ×(1-m)，四舍五入，不低于 course.cost 硬下界 10。 */
static void test_course_tight_cost(void) {
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    cfg.ext.perks_enabled = 1;
    CHECK(cfg.ext.perk_magnitude[DEMO_PERK_COURSE_TIGHT] == 0.20f); /* 新默认 */
    CHECK(world_reset(&g_w, &cfg, 31u));
    const int32_t expect[] = {40, 32, 26}; /* 50*0.8=40, 40*0.8=32, 32*0.8=25.6->26 */
    for (int i = 0; i < 3; ++i) {
        CHECK(perks_would_change(&g_w, DEMO_PERK_COURSE_TIGHT));
        CHECK(perks_apply(&g_w, DEMO_PERK_COURSE_TIGHT));
        CHECK(g_w.cfg.patterns[DEMO_PATTERN_COURSE].cost == expect[i]);
        CHECK(g_w.ext.perk_level[DEMO_PERK_COURSE_TIGHT] == i + 1);
    }
    CHECK(!perks_would_change(&g_w, DEMO_PERK_COURSE_TIGHT)); /* 满级 */
    /* 其他招式费用不受影响 */
    for (uint32_t p = 0; p < DEMO_PATTERN_COUNT; ++p)
        if (p != DEMO_PATTERN_COURSE) CHECK(g_w.cfg.patterns[p].cost == cfg.patterns[p].cost);
    /* 硬下界与四舍五入：11*0.8=8.8 -> 夹到 10；10 -> 不变；13*0.98=12.74 -> 13 不变 */
    const int32_t cost_index = demo_param_find("course.cost");
    const int32_t mag_index = demo_param_find("perk.course_tight.magnitude");
    CHECK(cost_index >= 0 && mag_index >= 0);
    CHECK(demo_param_info((uint32_t)cost_index)->hard_min == 10.0f);
    const struct { float cost, m; int32_t after; bool change; } cases[] = {
        {11.0f, 0.20f, 10, true}, {12.0f, 0.20f, 10, true}, {10.0f, 0.20f, 10, false},
        {13.0f, 0.02f, 13, false}, {12.0f, 0.10f, 11, true}, {100.0f, 0.50f, 50, true},
        {50.0f, 0.0f, 50, false}};
    for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); ++i) {
        DemoConfig c;
        CHECK(demo_config_init(&c));
        c.ext.perks_enabled = 1;
        CHECK(demo_param_set(&c, (uint32_t)cost_index, cases[i].cost));
        CHECK(demo_param_set(&c, (uint32_t)mag_index, cases[i].m));
        CHECK(world_reset(&g_w, &c, 32u));
        CHECK(perks_would_change(&g_w, DEMO_PERK_COURSE_TIGHT) == cases[i].change);
        CHECK(perks_apply(&g_w, DEMO_PERK_COURSE_TIGHT));
        if (g_w.cfg.patterns[DEMO_PATTERN_COURSE].cost != cases[i].after)
            fprintf(stderr, "course_tight case %u: cost %d\n", (unsigned)i,
                    (int)g_w.cfg.patterns[DEMO_PATTERN_COURSE].cost);
        CHECK(g_w.cfg.patterns[DEMO_PATTERN_COURSE].cost == cases[i].after);
        CHECK(demo_config_validate(&g_w.cfg, NULL, 0u));
    }
}

/* 在参数表上把某键写到给定值（必须合法）。 */
static void set_key(DemoConfig *cfg, const char *key, float value) {
    const int32_t index = demo_param_find(key);
    CHECK(index >= 0);
    if (index < 0) return;
    const bool ok = demo_param_set(cfg, (uint32_t)index, value);
    if (!ok) fprintf(stderr, "set_key %s=%g rejected\n", key, (double)value);
    CHECK(ok);
}

static void set_key_max(DemoConfig *cfg, const char *key) {
    const int32_t index = demo_param_find(key);
    CHECK(index >= 0);
    if (index >= 0) set_key(cfg, key, demo_param_info((uint32_t)index)->hard_max);
}

static void set_perk_m(DemoConfig *cfg, uint32_t id, float m) {
    char key[64];
    snprintf(key, sizeof(key), "perk.%s.magnitude", perk_key(id));
    set_key(cfg, key, m);
}

/* 以夹具为底（1 血学生，便于驱动清波），把全部 12 个强化都推到“再选也无变化”的边界。 */
static DemoConfig all_exhausted_fixture(void) {
    DemoConfig cfg = perk_fixture();
    cfg.boss_hp = 10; /* 夹具的 100000 / 0 回复越过硬边界，先拉回表内 */
    cfg.energy_regen_per_sec = 10.0f;
    set_key_max(&cfg, "energy.regen_per_sec");            /* 0 加课 */
    set_key_max(&cfg, "energy.max");                      /* 1 扩招（另需 m=0：回能潜在量） */
    set_perk_m(&cfg, DEMO_PERK_ENERGY_MAX, 0.0f);
    set_key_max(&cfg, "boss.hp");                         /* 2 评估优秀（另需 m=0：回血潜在量） */
    set_perk_m(&cfg, DEMO_PERK_BOSS_HEAL, 0.0f);
    set_key(&cfg, "ring.windup_ticks", 6.0f);             /* 3 提前点名 */
    set_key(&cfg, "course.windup_ticks", 6.0f);
    set_key(&cfg, "mine.windup_ticks", 6.0f);
    set_key(&cfg, "shower.windup_ticks", 6.0f);
    set_key_max(&cfg, "ring.manual_shots_per_wave");      /* 4 桃李满园 */
    set_key(&cfg, "course.cost", 10.0f);                  /* 5 调课 */
    set_key_max(&cfg, "mine.wave_count");                 /* 6 深挖 */
    set_key_max(&cfg, "shower.wave_count");               /* 7 加时 */
    set_key_max(&cfg, "ring.bullet_speed");               /* 8 快弹 */
    set_key_max(&cfg, "course.bullet_speed");
    set_key_max(&cfg, "mine.bullet_speed");
    set_key_max(&cfg, "shower.bullet_speed");
    set_key_max(&cfg, "boss.speed");                      /* 9 教授步伐 */
    set_key_max(&cfg, "boss.hurt_invuln_ticks");          /* 10 铁饭碗 */
    set_perk_m(&cfg, DEMO_PERK_KILL_REFUND, 0.0f);        /* 11 挂科返点 */
    CHECK(demo_config_validate(&cfg, NULL, 0u));
    return cfg;
}

/* 逐个强化：边界上判定为“无变化”，离开边界一格则恢复为可选。 */
static void test_would_change_at_bounds(void) {
    const DemoConfig exhausted = all_exhausted_fixture();
    CHECK(world_reset(&g_w, &exhausted, 41u));
    for (uint32_t id = 0; id < DEMO_PERK_COUNT; ++id) {
        if (perks_would_change(&g_w, id)) fprintf(stderr, "perk %u still changes at bound\n", id);
        CHECK(!perks_would_change(&g_w, id));
    }
    /* 试应用不改变世界（纯函数、不推进 perk_rng） */
    memcpy(&g_a, &g_w, sizeof(World));
    for (uint32_t id = 0; id < DEMO_PERK_COUNT; ++id) (void)perks_would_change(&g_w, id);
    CHECK(memcmp(&g_a, &g_w, sizeof(World)) == 0);

    /* 每个强化单独离开边界：只有它变为可选 */
    for (uint32_t id = 0; id < DEMO_PERK_COUNT; ++id) {
        DemoConfig cfg = exhausted;
        switch ((DemoPerkId)id) {
            case DEMO_PERK_ENERGY_REGEN: set_key(&cfg, "energy.regen_per_sec", 30.0f); break;
            case DEMO_PERK_ENERGY_MAX: set_perk_m(&cfg, id, 20.0f); break; /* 上限已满，仍可回能 */
            case DEMO_PERK_BOSS_HEAL: set_perk_m(&cfg, id, 1.0f); break;   /* 上限已满，仍可回血 */
            case DEMO_PERK_QUICK_WINDUP: set_key(&cfg, "shower.windup_ticks", 8.0f); break;
            case DEMO_PERK_RING_DENSITY: set_key(&cfg, "ring.manual_shots_per_wave", 40.0f); break;
            case DEMO_PERK_COURSE_TIGHT: set_key(&cfg, "course.cost", 12.0f); break;
            case DEMO_PERK_MINE_WAVE: set_key(&cfg, "mine.wave_count", 4.0f); break;
            case DEMO_PERK_SHOWER_WAVE: set_key(&cfg, "shower.wave_count", 7.0f); break;
            case DEMO_PERK_BULLET_SPEED: set_key(&cfg, "mine.bullet_speed", 700.0f); break;
            case DEMO_PERK_BOSS_SPEED: set_key(&cfg, "boss.speed", 400.0f); break;
            case DEMO_PERK_BOSS_INVULN: set_key(&cfg, "boss.hurt_invuln_ticks", 100.0f); break;
            case DEMO_PERK_KILL_REFUND: set_perk_m(&cfg, id, 4.0f); break;
        }
        CHECK(world_reset(&g_w, &cfg, 41u));
        for (uint32_t other = 0; other < DEMO_PERK_COUNT; ++other) {
            const bool expect = other == id;
            if (perks_would_change(&g_w, other) != expect)
                fprintf(stderr, "unbound perk %u: perk %u would_change=%d\n", id, other, !expect);
            CHECK(perks_would_change(&g_w, other) == expect);
        }
    }

    /* 选择中途到达边界：深挖 4 -> 5 后即使等级未满也不再可选 */
    DemoConfig cfg = exhausted;
    set_key(&cfg, "mine.wave_count", 4.0f);
    CHECK(world_reset(&g_w, &cfg, 42u));
    CHECK(perks_would_change(&g_w, DEMO_PERK_MINE_WAVE));
    CHECK(perks_apply(&g_w, DEMO_PERK_MINE_WAVE));
    CHECK(g_w.cfg.patterns[DEMO_PATTERN_MINE].wave_count == 5);
    CHECK(g_w.ext.perk_level[DEMO_PERK_MINE_WAVE] == 1);
    CHECK(!perks_would_change(&g_w, DEMO_PERK_MINE_WAVE));
    /* 铁饭碗：无敌 0 tick 时乘法无变化 */
    cfg = exhausted;
    set_key(&cfg, "boss.hurt_invuln_ticks", 0.0f);
    CHECK(world_reset(&g_w, &cfg, 42u));
    CHECK(!perks_would_change(&g_w, DEMO_PERK_BOSS_INVULN));
    /* 挂科返点：m=0.3 时 0 级 -> 1 级返还都是 round(0.3)=0；1 级 -> 2 级变为 1 */
    cfg = exhausted;
    set_perk_m(&cfg, DEMO_PERK_KILL_REFUND, 0.3f);
    CHECK(world_reset(&g_w, &cfg, 42u));
    CHECK(!perks_would_change(&g_w, DEMO_PERK_KILL_REFUND));
    g_w.ext.perk_level[DEMO_PERK_KILL_REFUND] = 1;
    CHECK(perks_would_change(&g_w, DEMO_PERK_KILL_REFUND));
}

/* 可选强化不足 3 个：公开实际数量，多余槽位为 -1（扩展状态里按 u32 即 0xFFFFFFFF）。 */
static void test_offer_fewer_than_three(void) {
    const DemoConfig exhausted = all_exhausted_fixture();
    /* 只留 2 个：调课与加时 */
    DemoConfig cfg = exhausted;
    set_key(&cfg, "course.cost", 30.0f);
    set_key(&cfg, "shower.wave_count", 4.0f);
    for (uint64_t seed = 1; seed <= 8; ++seed) {
        CHECK(world_reset(&g_w, &cfg, seed));
        ext_kill_all(&g_w, NULL);
        CHECK(perks_offer_pending(&g_w) && g_w.ext.perk_offer_count == 2);
        CHECK((g_w.ext.perk_offer[0] == DEMO_PERK_COURSE_TIGHT && g_w.ext.perk_offer[1] == DEMO_PERK_SHOWER_WAVE) ||
              (g_w.ext.perk_offer[0] == DEMO_PERK_SHOWER_WAVE && g_w.ext.perk_offer[1] == DEMO_PERK_COURSE_TIGHT));
        CHECK(g_w.ext.perk_offer[2] == -1 && (uint32_t)g_w.ext.perk_offer[2] == 0xFFFFFFFFu);
        const DemoExtInput third = {3, 0}; /* 空槽不可选 */
        world_step_ex(&g_w, NULL, &third, NULL);
        CHECK(perks_offer_pending(&g_w) && g_w.ext.perk_picks == 0);
    }
    /* 只留 1 个：铁饭碗 */
    cfg = exhausted;
    set_key(&cfg, "boss.hurt_invuln_ticks", 36.0f);
    CHECK(world_reset(&g_w, &cfg, 5u));
    ext_kill_all(&g_w, NULL);
    CHECK(perks_offer_pending(&g_w) && g_w.ext.perk_offer_count == 1);
    CHECK(g_w.ext.perk_offer[0] == DEMO_PERK_BOSS_INVULN);
    CHECK(g_w.ext.perk_offer[1] == -1 && g_w.ext.perk_offer[2] == -1);
    const DemoExtInput second = {2, 0};
    world_step_ex(&g_w, NULL, &second, NULL);
    CHECK(perks_offer_pending(&g_w));
    const DemoExtInput first = {1, 0};
    world_step_ex(&g_w, NULL, &first, NULL);
    CHECK(!perks_offer_pending(&g_w) && g_w.ext.perk_level[DEMO_PERK_BOSS_INVULN] == 1);
    CHECK(g_w.cfg.boss_hurt_invuln_ticks == 50); /* 36*1.4=50.4 -> 50 */
}

/* 0 个可选：不公开、不阻塞出生，且与关闭强化的同种子对局逐字节一致（perk_rng 未被推进）。 */
static void test_offer_zero_does_not_block(void) {
    DemoConfig on = all_exhausted_fixture();
    DemoConfig off = on;
    off.ext.perks_enabled = 0;
    CHECK(world_reset(&g_a, &on, 77u) && world_reset(&g_b, &off, 77u));
    for (int wave = 0; wave < 4; ++wave) {
        ext_kill_all(&g_a, NULL);
        ext_kill_all(&g_b, NULL);
        CHECK(!perks_offer_pending(&g_a) && g_a.ext.perk_offer_count == 0);
        CHECK(g_a.wave_spawn_tick == g_b.wave_spawn_tick);
        ext_step_n(&g_a, (uint32_t)on.wave_gap_ticks + 5u);
        ext_step_n(&g_b, (uint32_t)on.wave_gap_ticks + 5u);
        CHECK(g_a.wave_phase == DEMO_STUDENT_WAVE_ACTIVE); /* 按原时刻出生 */
    }
    CHECK(g_a.ext.perk_picks == 0 && g_a.waves_cleared == 4u);
    g_b.cfg.ext.perks_enabled = 1;
    CHECK(memcmp(&g_a, &g_b, sizeof(World)) == 0);
}

/* 候选池随数值耗尽而缩小时仍可回放：同种子同输入两次逐字节一致；每次公开的都是可产生变化的强化。 */
static void drive_shrinking(World *w, uint64_t seed, unsigned *offers_below_three) {
    DemoConfig cfg = all_exhausted_fixture();
    set_key(&cfg, "course.cost", 13.0f);           /* 13*0.8=10.4->10：一级即到下界 */
    set_key(&cfg, "mine.wave_count", 4.0f);        /* 一级即到上界 */
    set_key(&cfg, "shower.wave_count", 6.0f);      /* 两级到上界 */
    set_key(&cfg, "boss.speed", 460.0f);           /* 460*1.1=506 -> 夹到 500：一级 */
    set_perk_m(&cfg, DEMO_PERK_KILL_REFUND, 4.0f); /* 可选满 3 级 */
    cfg.ext.perk_every_waves = 1;
    cfg.ext.perk_auto_pick_ticks = 40;
    CHECK(world_reset(w, &cfg, seed));
    for (int wave = 0; wave < 10; ++wave) {
        ext_kill_all(w, NULL);
        if (perks_offer_pending(w)) {
            if (w->ext.perk_offer_count < 3) ++*offers_below_three;
            for (int k = 0; k < w->ext.perk_offer_count; ++k) {
                CHECK(w->ext.perk_offer[k] >= 0);
                CHECK(perks_would_change(w, (uint32_t)w->ext.perk_offer[k]));
            }
            for (int k = w->ext.perk_offer_count; k < 3; ++k) CHECK(w->ext.perk_offer[k] == -1);
        }
        for (int t = 0; t < 30; ++t) {
            DemoExtInput in = {0, 0};
            if (t == 9 && perks_offer_pending(w) && wave % 2 == 0)
                in.perk_choice = (uint8_t)w->ext.perk_offer_count; /* 选最后一项 */
            world_step_ex(w, NULL, &in, NULL);
        }
        ext_step_n(w, 200); /* 未选的超时自动选第 1 项，然后出生 */
        CHECK(w->wave_phase == DEMO_STUDENT_WAVE_ACTIVE);
    }
}

static void test_replay_with_shrinking_pool(void) {
    unsigned below_a = 0, below_b = 0;
    drive_shrinking(&g_a, 20261209u, &below_a);
    drive_shrinking(&g_b, 20261209u, &below_b);
    CHECK(memcmp(&g_a, &g_b, sizeof(World)) == 0);
    CHECK(below_a == below_b);
    /* 可选级数共 8（调课 1、深挖 1、加时 2、步伐 1、返点 3）：10 次清波必然出现不足 3 个与 0 个 */
    CHECK(below_a >= 1u);
    CHECK(g_a.ext.perk_picks == 8);
    CHECK(g_a.cfg.patterns[DEMO_PATTERN_COURSE].cost == 10 &&
          g_a.cfg.patterns[DEMO_PATTERN_MINE].wave_count == 5 &&
          g_a.cfg.patterns[DEMO_PATTERN_SHOWER].wave_count == 8 && g_a.cfg.boss_speed == 500.0f &&
          g_a.ext.perk_level[DEMO_PERK_KILL_REFUND] == 3);
    printf("shrinking pool: %u offers with <3 options, %d picks\n", below_a, (int)g_a.ext.perk_picks);
}

/* 回放一致性：同种子同输入（含强化选择）两次运行逐字节相同；超时自动选亦然。 */
static void drive(World *w, uint64_t seed, bool use_choices) {
    DemoConfig cfg = perk_fixture();
    cfg.ext.perk_auto_pick_ticks = 150;
    CHECK(world_reset(w, &cfg, seed));
    for (int wave = 0; wave < 7; ++wave) {
        DemoExtInput none = {0, 0};
        ext_kill_all(w, &none);
        for (int t = 0; t < 90; ++t) {
            DemoExtInput in = {0, 0};
            if (use_choices && t == 17 && perks_offer_pending(w)) in.perk_choice = (uint8_t)(1 + wave % 3);
            world_step_ex(w, NULL, &in, NULL);
        }
        ext_step_n(w, 200); /* 未选的强化在这里超时自动选 */
    }
}

static void test_replay_identical(void) {
    for (int mode = 0; mode < 2; ++mode) {
        drive(&g_a, 20261006u, mode == 1);
        drive(&g_b, 20261006u, mode == 1);
        CHECK(memcmp(&g_a, &g_b, sizeof(World)) == 0);
        CHECK(g_a.ext.perk_picks >= 3);
    }
    drive(&g_a, 20261006u, true);
    drive(&g_b, 20261006u, false);
    CHECK(memcmp(&g_a, &g_b, sizeof(World)) != 0); /* 选择输入确实改变了世界 */
}

int main(void) {
    test_disabled_never_offers();
    test_offer_contents();
    test_blocks_spawn_until_chosen();
    test_auto_pick_timeout();
    test_schedule();
    test_level_cap_and_exhaustion();
    test_effects();
    test_kill_refund();
    test_locked_plan_unaffected();
    test_course_tight_cost();
    test_would_change_at_bounds();
    test_offer_fewer_than_three();
    test_offer_zero_does_not_block();
    test_replay_identical();
    test_replay_with_shrinking_pool();
    return ext_test_finish("test_ext_perks");
}
