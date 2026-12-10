/* test_ext_econ.c - 经济系统 v2：技能递增费（docs/final-sprint/economy-v2-spec.md §11 T1–T10）
 *
 * 只验证纯 C 核心。网页桥接（快照第 32+p 字、扩展状态字 9..11/88/89）与 demo_preview
 * 不在本测试链接范围内，由原生/Wasm 对照另行覆盖。
 * 末尾的 econ_smoke 打印 α>0 时若干完整对局的每招次数与最终有效费用（冒烟，不是平衡结论）。 */
#include "ext_test_util.h"

#include "ai_features.h"
#include "attack.h"
#include "boss_ai.h"

static World g_a, g_b, g_c;

/* v7 补丁的四招基础费（规格 §2.6 的计算依据） */
static const int32_t V7_COST[DEMO_PATTERN_COUNT] = {35, 54, 13, 82};

static void set_key(DemoConfig *cfg, const char *key, float value) {
    const int32_t idx = demo_param_find(key);
    CHECK(idx >= 0);
    if (idx >= 0) CHECK(demo_param_set(cfg, (uint32_t)idx, value));
}

static void set_v7_costs(DemoConfig *cfg) {
    set_key(cfg, "ring.cost", (float)V7_COST[0]);
    set_key(cfg, "course.cost", (float)V7_COST[1]);
    set_key(cfg, "mine.cost", (float)V7_COST[2]);
    set_key(cfg, "shower.cost", (float)V7_COST[3]);
}

/* ---------------------------------------------------------------- T1 参数表形状 */

/* 前 62 个参数表项的 FNV-1a 摘要：键名字节、is_int、四个边界与默认值的 float 位模式。 */
#define DENSE_TABLE_DIGEST_V7 1009750954u /* HEAD(62 键) 与本工作树前 62 项同值，临时程序实测 */
static uint32_t digest_bytes(uint32_t h, const void *data, size_t n) {
    const unsigned char *b = (const unsigned char *)data;
    for (size_t i = 0; i < n; ++i) h = (h ^ b[i]) * 16777619u;
    return h;
}
static uint32_t dense_table_digest(void) {
    uint32_t h = 2166136261u;
    for (uint32_t i = 0u; i < 62u; ++i) {
        const DemoParamInfo *info = demo_param_info(i);
        if (info == NULL) return 0u;
        const float vals[5] = {info->hard_min, info->hard_max, info->tune_min, info->tune_max, demo_param_default(i)};
        h = digest_bytes(h, info->key, strlen(info->key) + 1u);
        h = digest_bytes(h, &info->is_int, sizeof(info->is_int));
        h = digest_bytes(h, vals, sizeof(vals));
    }
    return h;
}

static void test_table_shape(void) {
    static const char *const keys[5] = {
        "econ.ring.escalation_permille", "econ.course.escalation_permille",
        "econ.mine.escalation_permille", "econ.shower.escalation_permille",
        "econ.cost_cap_margin_permille"};
    CHECK(demo_param_count() == 67u);
    for (uint32_t i = 0; i < 5u; ++i) {
        const DemoParamInfo *info = demo_param_info(62u + i);
        CHECK(info != NULL);
        if (info == NULL) continue;
        CHECK(strcmp(info->key, keys[i]) == 0);
        CHECK(demo_param_find(keys[i]) == (int32_t)(62u + i));
        CHECK(info->is_int == 1);
        CHECK(info->hard_min == 0.0f);
        if (i < 4u) {
            CHECK(info->hard_max == 1000.0f && info->tune_min == 0.0f && info->tune_max == 150.0f);
        } else {
            CHECK(info->hard_max == 700.0f && info->tune_min == 0.0f && info->tune_max == 300.0f);
        }
    }
    /* 尾部冻结规则：ID >= 62 的默认值永远为 0；目前尾部键全是整数键。
     * 以后若追加浮点尾部键，validate 必须拒绝非有限值（不同 NaN 位模式会得到不同哈希），并改这里的断言。 */
    for (uint32_t i = 62u; i < demo_param_count(); ++i) {
        CHECK(demo_param_default(i) == 0.0f);
        const DemoParamInfo *ti = demo_param_info(i);
        CHECK(ti != NULL && ti->is_int == 1);
    }
    /* 每个键的默认值都落在调参区间内（econ.cost_cap_margin_permille 的下界因此为 0） */
    for (uint32_t i = 0u; i < demo_param_count(); ++i) {
        const DemoParamInfo *ti = demo_param_info(i);
        const float d = demo_param_default(i);
        CHECK(ti != NULL && ti->tune_min <= d && d <= ti->tune_max);
    }
    /* 哈希基础流冻结：前 62 个表项（键名、类型、边界、默认值）永不改动。
     * 摘要常数取自 v7 参数表（本次改动只在表尾追加，前 62 项与 HEAD 逐字相同）。 */
    CHECK(dense_table_digest() == DENSE_TABLE_DIGEST_V7);
    /* 写入落点 */
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    set_key(&cfg, "econ.mine.escalation_permille", 80.0f);
    set_key(&cfg, "econ.cost_cap_margin_permille", 200.0f);
    CHECK(cfg.ext.cost_escalation_permille[2] == 80 && cfg.ext.cost_cap_margin_permille == 200);
    CHECK(!demo_param_set(&cfg, 62u, 1001.0f) && !demo_param_set(&cfg, 66u, 701.0f) &&
          !demo_param_set(&cfg, 62u, -1.0f));
    /* validate 范围比硬边界宽：0..1000 */
    cfg.ext.cost_cap_margin_permille = 1000;
    CHECK(demo_config_validate(&cfg, NULL, 0u));
    cfg.ext.cost_cap_margin_permille = 1001;
    CHECK(!demo_config_validate(&cfg, NULL, 0u));
    cfg.ext.cost_cap_margin_permille = 0;
    cfg.ext.cost_escalation_permille[3] = -1;
    CHECK(!demo_config_validate(&cfg, NULL, 0u));
}

/* ---------------------------------------------------------------- T2 配置哈希 */

static void test_hash(void) {
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    CHECK(demo_config_hash(&cfg) == 759189668u);
    DemoConfig a = cfg;
    set_key(&a, "econ.ring.escalation_permille", 50.0f);
    CHECK(demo_config_hash(&a) == 2263431304u);
    DemoConfig b = cfg;
    set_key(&b, "econ.cost_cap_margin_permille", 200.0f);
    CHECK(demo_config_hash(&b) == 1961329774u);
    DemoConfig c = cfg;
    set_key(&c, "econ.ring.escalation_permille", 50.0f);
    set_key(&c, "econ.mine.escalation_permille", 80.0f);
    set_key(&c, "econ.cost_cap_margin_permille", 200.0f);
    CHECK(demo_config_hash(&c) == 1905804242u);
    /* 每个新键非零即改哈希，写回 0 即复原；不同键同值不碰撞 */
    uint32_t seen[5];
    for (uint32_t i = 0; i < 5u; ++i) {
        DemoConfig t = cfg;
        CHECK(demo_param_set(&t, 62u + i, 7.0f));
        seen[i] = demo_config_hash(&t);
        CHECK(seen[i] != 759189668u);
        for (uint32_t j = 0; j < i; ++j) CHECK(seen[i] != seen[j]);
        CHECK(demo_param_set(&t, 62u + i, 0.0f));
        CHECK(demo_config_hash(&t) == 759189668u);
    }
}

/* ---------------------------------------------------------------- 公式 */

/* 规格 §2.2 的独立复写（只用于断言） */
static int32_t ref_cost(int32_t c0, int32_t a, uint32_t u, int32_t e, int32_t r) {
    if (a <= 0) return c0;
    const int64_t raw = (int64_t)c0 + ((int64_t)c0 * a * (int64_t)u) / 1000;
    int32_t cap = e - (int32_t)(((int64_t)e * r) / 1000);
    if (cap < c0) cap = c0;
    return raw < cap ? (int32_t)raw : cap;
}

static void test_formula_tables(void) {
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    set_v7_costs(&cfg);
    for (int p = 0; p < 4; ++p) cfg.ext.cost_escalation_permille[p] = 50;
    cfg.ext.cost_cap_margin_permille = 200;
    CHECK(world_reset(&g_a, &cfg, 1u));
    CHECK(world_energy_max_now(&g_a) == 100 && world_pattern_cost_cap_now(&g_a) == 80);
    static const int32_t expect[3][12] = {
        {35, 36, 38, 40, 42, 43, 45, 47, 49, 50, 52, 54},
        {54, 56, 59, 62, 64, 67, 70, 72, 75, 78, 80, 80},
        {13, 13, 14, 14, 15, 16, 16, 17, 18, 18, 19, 20}};
    for (int p = 0; p < 3; ++p) {
        for (uint32_t k = 0; k < 12u; ++k) {
            g_a.ext.pattern_uses[p] = k;
            CHECK(world_pattern_cost_now(&g_a, (DemoPattern)p) == expect[p][k]);
        }
    }
    /* 淋浴 82 > 封顶 80：恒 82 */
    for (uint32_t k = 0; k < 50u; ++k) {
        g_a.ext.pattern_uses[3] = k;
        CHECK(world_pattern_cost_now(&g_a, DEMO_PATTERN_SHOWER) == 82);
    }
    /* 越界与空指针 */
    CHECK(world_pattern_cost_now(NULL, DEMO_PATTERN_RING) == 0);
    CHECK(world_pattern_cost_now(&g_a, (DemoPattern)4) == 0);
    CHECK(world_energy_max_now(NULL) == 0 && world_pattern_cost_cap_now(NULL) == 0);
    /* u 饱和值不溢出 */
    g_a.ext.pattern_uses[0] = UINT32_MAX;
    g_a.cfg.ext.cost_escalation_permille[0] = 1000;
    CHECK(world_pattern_cost_now(&g_a, DEMO_PATTERN_RING) == 80);
}

/* T5 模糊：c0 <= cost <= max(c0, E)，且 cost <= E（c0 <= E 时）；与独立复写逐值相同 */
static void test_formula_fuzz(void) {
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    CHECK(world_reset(&g_a, &cfg, 2u));
    uint32_t s = 12345u;
    for (int it = 0; it < 200000; ++it) {
        s = s * 1664525u + 1013904223u; const int32_t c0 = 5 + (int32_t)((s >> 8) % 96u);
        s = s * 1664525u + 1013904223u; const int32_t a = (int32_t)((s >> 8) % 1001u);
        s = s * 1664525u + 1013904223u; const uint32_t u = (s >> 8) % 1000001u;
        s = s * 1664525u + 1013904223u; const int32_t e = c0 + (int32_t)((s >> 8) % (uint32_t)(201 - c0));
        s = s * 1664525u + 1013904223u; const int32_t r = (int32_t)((s >> 8) % 1001u);
        const int p = it & 3;
        g_a.cfg.patterns[p].cost = c0;
        g_a.cfg.ext.cost_escalation_permille[p] = a;
        g_a.cfg.ext.cost_cap_margin_permille = r;
        g_a.cfg.energy_max = e;
        g_a.ext.pattern_uses[p] = u;
        const int32_t got = world_pattern_cost_now(&g_a, (DemoPattern)p);
        CHECK(got >= c0 && got <= e);
        CHECK(got == ref_cost(c0, a, u, e, r));
        if (a == 0) CHECK(got == c0);
    }
}

/* ---------------------------------------------------------------- 夹具 */

static bool wait_for_target(World *w) {
    for (int i = 0; i < 600; ++i) {
        DemoEntityId id;
        float x, y;
        if (world_nearest_student(w, &id, &x, &y)) return true;
        world_step(w, NULL);
    }
    return false;
}

static BossInput aim_input(const World *w, DemoPattern p) {
    BossInput in;
    memset(&in, 0, sizeof(in));
    DemoEntityId id = 0u;
    float x = 0.0f, y = 0.0f;
    if (world_nearest_student(w, &id, &x, &y)) {
        in.manual_aim = true;
        in.aim_dir_x = x - w->boss.x;
        in.aim_dir_y = y - w->boss.y;
    }
    in.attack_requested[(int)p] = true;
    return in;
}

/* 把攻击状态复位到空闲（不让波次生成），能量补到当前上限。 */
static void force_idle_full(World *w) {
    w->attack_state = DEMO_ATTACK_IDLE;
    w->plan.active = false;
    w->energy = world_energy_max_now(w);
}

static int32_t windup_amount(const World *w, DemoPattern p) {
    for (uint32_t i = 0; i < w->events.count; ++i) {
        const StepEvent *ev = &w->events.items[i];
        if (ev->type == DEMO_EVENT_WINDUP_START && ev->pattern == p) return ev->amount;
    }
    return -1;
}

/* ---------------------------------------------------------------- T4 实付逐次核对（真实出招路径） */

static void test_paid_sequence(void) {
    DemoConfig cfg = ext_fixture();
    set_v7_costs(&cfg);
    for (int p = 0; p < 4; ++p) cfg.ext.cost_escalation_permille[p] = 50;
    cfg.ext.cost_cap_margin_permille = 200;
    CHECK(world_reset(&g_a, &cfg, 77u));
    CHECK(wait_for_target(&g_a));
    static const int32_t expect[3][12] = {
        {35, 36, 38, 40, 42, 43, 45, 47, 49, 50, 52, 54},
        {54, 56, 59, 62, 64, 67, 70, 72, 75, 78, 80, 80},
        {13, 13, 14, 14, 15, 16, 16, 17, 18, 18, 19, 20}};
    for (int p = 0; p < 3; ++p) {
        uint32_t paid_sum = 0u;
        for (uint32_t k = 0; k < 12u; ++k) {
            force_idle_full(&g_a);
            const int32_t before = g_a.energy;
            const BossInput in = aim_input(&g_a, (DemoPattern)p);
            world_step(&g_a, &in);
            const int32_t amount = windup_amount(&g_a, (DemoPattern)p);
            CHECK(amount == expect[p][k]);
            CHECK(before - g_a.energy == expect[p][k]); /* 零回能夹具 */
            CHECK(g_a.ext.pattern_uses[p] == k + 1u);
            paid_sum += (uint32_t)(amount > 0 ? amount : 0);
        }
        CHECK(g_a.ext.stats.pattern[p].accepted == 12u);
        CHECK(g_a.ext.stats.pattern[p].energy_spent == paid_sum);
    }
    /* 旧自动路径（无 manual_aim）同样计数与按有效费用扣费 */
    {
        const uint32_t u0 = g_a.ext.pattern_uses[2];
        force_idle_full(&g_a);
        const int32_t expected = world_pattern_cost_now(&g_a, DEMO_PATTERN_MINE);
        DemoRejectReason reason = DEMO_REJECT_NONE;
        const int32_t before = g_a.energy;
        CHECK(attack_try_request(&g_a, DEMO_PATTERN_MINE, &reason));
        CHECK(before - g_a.energy == expected);
        CHECK(g_a.ext.pattern_uses[2] == u0 + 1u);
        CHECK(windup_amount(&g_a, DEMO_PATTERN_MINE) == expected);
    }
}

/* ---------------------------------------------------------------- T7 只在接受时 +1 */

static void test_count_only_on_accept(void) {
    DemoConfig cfg = ext_fixture();
    for (int p = 0; p < 4; ++p) cfg.ext.cost_escalation_permille[p] = 100;
    CHECK(world_reset(&g_a, &cfg, 99u));
    CHECK(wait_for_target(&g_a));
    /* NO_ENERGY */
    force_idle_full(&g_a);
    g_a.energy = 0;
    BossInput in = aim_input(&g_a, DEMO_PATTERN_RING);
    world_step(&g_a, &in);
    CHECK(g_a.ext.pattern_uses[0] == 0u && g_a.ext.stats.pattern[0].rejected_no_energy == 1u);
    /* 纯几何工厂与预瞄（const World）：不改次数 */
    {
        force_idle_full(&g_a);
        AttackPlan plan;
        DemoRejectReason reason;
        memset(&plan, 0, sizeof(plan));
        (void)attack_build_aim_plan(&g_a, DEMO_PATTERN_RING, 1.0f, 0.0f, &plan, &reason);
        CHECK(g_a.ext.pattern_uses[0] == 0u);
    }
    /* 同 tick 两招：只受理 ID 小者，落选者不计数 */
    force_idle_full(&g_a);
    in = aim_input(&g_a, DEMO_PATTERN_RING);
    in.attack_requested[DEMO_PATTERN_MINE] = true;
    world_step(&g_a, &in);
    CHECK(g_a.ext.pattern_uses[0] == 1u && g_a.ext.pattern_uses[2] == 0u);
    /* BUSY：计划进行中再请求 */
    in = aim_input(&g_a, DEMO_PATTERN_MINE);
    g_a.energy = world_energy_max_now(&g_a);
    world_step(&g_a, &in);
    CHECK(g_a.attack_state != DEMO_ATTACK_IDLE);
    CHECK(g_a.ext.pattern_uses[2] == 0u && g_a.ext.stats.pattern[2].rejected_busy >= 1u);
    /* NO_TARGET：没有存活学生 */
    force_idle_full(&g_a);
    for (uint32_t i = 0; i < g_a.student_count; ++i) g_a.students[i].alive = false;
    DemoRejectReason reason = DEMO_REJECT_NONE;
    CHECK(!attack_try_request_aim(&g_a, DEMO_PATTERN_SHOWER, 1.0f, 0.0f, &reason));
    CHECK(reason == DEMO_REJECT_NO_TARGET);
    CHECK(!attack_try_request(&g_a, DEMO_PATTERN_SHOWER, &reason));
    CHECK(g_a.ext.pattern_uses[3] == 0u);
}

/* ---------------------------------------------------------------- T3 α=0 逐位相同 */

static void run_pair_script(World *a, World *b, int ticks, bool *all_same) {
    BossAiState sa, sb;
    boss_ai_init(&sa, 5u);
    boss_ai_init(&sb, 5u);
    for (int t = 0; t < ticks && a->status == DEMO_STATUS_RUNNING; ++t) {
        BossInput ia, ib;
        DemoExtInput ea, eb;
        boss_ai_choose(a, &sa, 0, &ia, &ea);
        boss_ai_choose(b, &sb, 0, &ib, &eb);
        world_step_ex(a, &ia, &ea, NULL);
        world_step_ex(b, &ib, &eb, NULL);
        /* 只抹平配置里的经济字段再逐字节比较 */
        g_c = *b;
        memcpy(g_c.cfg.ext.cost_escalation_permille, a->cfg.ext.cost_escalation_permille,
               sizeof(g_c.cfg.ext.cost_escalation_permille));
        g_c.cfg.ext.cost_cap_margin_permille = a->cfg.ext.cost_cap_margin_permille;
        if (memcmp(a, &g_c, sizeof(World)) != 0) {
            *all_same = false;
            return;
        }
    }
}

static void test_alpha_zero_bit_identical(void) {
    DemoConfig base;
    CHECK(demo_config_init(&base));
    base.ext.perks_enabled = 1;
    /* (a) 只改封顶余量（α 全 0） */
    DemoConfig other = base;
    other.ext.cost_cap_margin_permille = 300;
    CHECK(world_reset(&g_a, &base, 20261210u));
    CHECK(world_reset(&g_b, &other, 20261210u));
    bool same = true;
    run_pair_script(&g_a, &g_b, 7200, &same);
    CHECK(same);
    CHECK(g_a.tick > 1000);
    uint32_t used = 0u;
    for (int p = 0; p < 4; ++p) used += g_a.ext.pattern_uses[p];
    CHECK(used > 10u);
    /* pattern_uses 与统计一致（本局无丢事件时） */
    for (int p = 0; p < 4; ++p) CHECK(g_a.ext.pattern_uses[p] == g_a.ext.stats.pattern[p].accepted);
}

/* (b) 只给从未出过的招设 α：只出桃李苑的驱动，淋浴 α=1000 */
static void test_unused_pattern_alpha(void) {
    DemoConfig base = ext_fixture();
    base.energy_regen_per_sec = 10.0f;
    DemoConfig other = base;
    other.ext.cost_escalation_permille[DEMO_PATTERN_SHOWER] = 1000;
    other.ext.cost_cap_margin_permille = 200;
    CHECK(world_reset(&g_a, &base, 31u));
    CHECK(world_reset(&g_b, &other, 31u));
    bool same = true;
    for (int t = 0; t < 3600 && same; ++t) {
        const BossInput ia = aim_input(&g_a, DEMO_PATTERN_RING);
        const BossInput ib = aim_input(&g_b, DEMO_PATTERN_RING);
        world_step(&g_a, &ia);
        world_step(&g_b, &ib);
        g_c = g_b;
        g_c.cfg.ext.cost_escalation_permille[DEMO_PATTERN_SHOWER] = 0;
        g_c.cfg.ext.cost_cap_margin_permille = 0;
        same = memcmp(&g_a, &g_c, sizeof(World)) == 0;
    }
    CHECK(same);
    CHECK(g_a.ext.pattern_uses[0] > 3u && g_a.ext.pattern_uses[3] == 0u);
}

/* ---------------------------------------------------------------- T6 淋浴不卡死 */

static void test_no_lockout(void) {
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    cfg.boss_hp = 100000;
    cfg.ext.perks_enabled = 1;
    for (int p = 0; p < 4; ++p) cfg.ext.cost_escalation_permille[p] = 1000;
    cfg.ext.cost_cap_margin_permille = 0;
    CHECK(world_reset(&g_a, &cfg, 4242u));
    BossAiState st;
    boss_ai_init(&st, 9u);
    uint32_t full_checks = 0u, violations = 0u, shower_late = 0u, dropped = 0u;
    const int total = 36000;
    for (int t = 0; t < total && g_a.status == DEMO_STATUS_RUNNING; ++t) {
        DemoEntityId id;
        float x, y;
        if (g_a.energy >= world_energy_max_now(&g_a) && g_a.attack_state == DEMO_ATTACK_IDLE &&
            world_nearest_student(&g_a, &id, &x, &y)) {
            ++full_checks;
            for (int p = 0; p < 4; ++p)
                if (!world_pattern_available(&g_a, (DemoPattern)p)) ++violations;
        }
        for (int p = 0; p < 4; ++p) {
            const int32_t c = world_pattern_cost_now(&g_a, (DemoPattern)p);
            if (c < g_a.cfg.patterns[p].cost || c > world_energy_max_now(&g_a)) ++violations;
        }
        BossInput in;
        DemoExtInput ext;
        boss_ai_choose(&g_a, &st, 0, &in, &ext);
        /* 后 1/3 局：脚本 Boss 在全部顶到 100 时几乎不愿出招（净收益为负），
         * 因此改为“淋浴可出就请求”的驱动，验证淋浴确实还能被接受。 */
        if (t >= total * 2 / 3 && world_pattern_available(&g_a, DEMO_PATTERN_SHOWER)) {
            const BossInput forced = aim_input(&g_a, DEMO_PATTERN_SHOWER);
            in.manual_aim = forced.manual_aim;
            in.aim_dir_x = forced.aim_dir_x;
            in.aim_dir_y = forced.aim_dir_y;
            for (int p = 0; p < 4; ++p) in.attack_requested[p] = (p == DEMO_PATTERN_SHOWER);
        }
        const uint32_t before = g_a.ext.pattern_uses[3];
        world_step_ex(&g_a, &in, &ext, NULL);
        dropped += g_a.events.dropped;
        if (t >= total * 2 / 3 && g_a.ext.pattern_uses[3] > before) ++shower_late;
        if (t == total * 2 / 3 - 1) {
            printf("no_lockout(script part, first 2/3): idle_full_ticks=%u uses=[%u,%u,%u,%u]\n",
                   g_a.ext.stats.energy_full_idle_ticks, g_a.ext.pattern_uses[0], g_a.ext.pattern_uses[1],
                   g_a.ext.pattern_uses[2], g_a.ext.pattern_uses[3]);
        }
    }
    CHECK(g_a.tick == total);
    CHECK(full_checks > 0u && violations == 0u);
    printf("no_lockout: full_checks=%u shower_late=%u uses=[%u,%u,%u,%u] cost=[%d,%d,%d,%d]\n", full_checks,
           shower_late, g_a.ext.pattern_uses[0], g_a.ext.pattern_uses[1], g_a.ext.pattern_uses[2],
           g_a.ext.pattern_uses[3], world_pattern_cost_now(&g_a, 0), world_pattern_cost_now(&g_a, 1),
           world_pattern_cost_now(&g_a, 2), world_pattern_cost_now(&g_a, 3));
    CHECK(shower_late > 0u);
    if (dropped == 0u)
        for (int p = 0; p < 4; ++p) CHECK(g_a.ext.pattern_uses[p] == g_a.ext.stats.pattern[p].accepted);
}

/* ---------------------------------------------------------------- T8 与强化组合 */

static void test_perk_interactions(void) {
    DemoConfig cfg = ext_fixture();
    set_v7_costs(&cfg);
    for (int p = 0; p < 4; ++p) cfg.ext.cost_escalation_permille[p] = 50;
    cfg.ext.cost_cap_margin_permille = 200;
    cfg.ext.perk_magnitude[DEMO_PERK_COURSE_TIGHT] = 0.12f;
    cfg.ext.perk_magnitude[DEMO_PERK_ENERGY_MAX] = 32.0f;
    CHECK(world_reset(&g_a, &cfg, 5u));
    /* 调课：先强化后递增，54 -> 48 -> 42 -> 37 */
    static const int32_t c0s[4] = {54, 48, 42, 37};
    for (int lvl = 0; lvl < 4; ++lvl) {
        if (lvl > 0) CHECK(perks_apply(&g_a, DEMO_PERK_COURSE_TIGHT));
        CHECK(g_a.cfg.patterns[1].cost == c0s[lvl]);
        for (uint32_t u = 0; u < 30u; ++u) {
            g_a.ext.pattern_uses[1] = u;
            CHECK(world_pattern_cost_now(&g_a, DEMO_PATTERN_COURSE) == ref_cost(c0s[lvl], 50, u, 100, 200));
        }
    }
    /* 扩招：淋浴 82 在 E=132 时开始涨：82,86,90,94,98,102,106,106 */
    CHECK(world_reset(&g_a, &cfg, 5u));
    CHECK(perks_apply(&g_a, DEMO_PERK_ENERGY_MAX));
    CHECK(world_energy_max_now(&g_a) == 132 && world_pattern_cost_cap_now(&g_a) == 106);
    static const int32_t shower[8] = {82, 86, 90, 94, 98, 102, 106, 106};
    for (uint32_t u = 0; u < 8u; ++u) {
        g_a.ext.pattern_uses[3] = u;
        CHECK(world_pattern_cost_now(&g_a, DEMO_PATTERN_SHOWER) == shower[u]);
    }
    /* 扩招性质：选前付得起 => 选后仍付得起；费用增量 <= m */
    uint32_t s = 777u, checked = 0u;
    for (int it = 0; it < 3000; ++it) {
        DemoConfig c = cfg;
        s = s * 1664525u + 1013904223u; c.energy_max = 100 + (int32_t)((s >> 8) % 101u);
        s = s * 1664525u + 1013904223u; c.ext.cost_cap_margin_permille = (int32_t)((s >> 8) % 701u);
        s = s * 1664525u + 1013904223u; const int32_t m = (int32_t)((s >> 8) % 61u);
        c.ext.perk_magnitude[DEMO_PERK_ENERGY_MAX] = (float)m;
        for (int p = 0; p < 4; ++p) {
            s = s * 1664525u + 1013904223u; c.ext.cost_escalation_permille[p] = (int32_t)((s >> 8) % 1001u);
        }
        CHECK(world_reset(&g_b, &c, 1u));
        for (int p = 0; p < 4; ++p) {
            s = s * 1664525u + 1013904223u; g_b.ext.pattern_uses[p] = (s >> 8) % 200u;
        }
        s = s * 1664525u + 1013904223u; g_b.energy = (int32_t)((s >> 8) % (uint32_t)(c.energy_max + 1));
        int32_t before[4];
        bool afford[4];
        for (int p = 0; p < 4; ++p) {
            before[p] = world_pattern_cost_now(&g_b, (DemoPattern)p);
            afford[p] = g_b.energy >= before[p];
        }
        CHECK(perks_apply(&g_b, DEMO_PERK_ENERGY_MAX));
        for (int p = 0; p < 4; ++p) {
            const int32_t after = world_pattern_cost_now(&g_b, (DemoPattern)p);
            CHECK(after >= before[p] && after - before[p] <= m);
            if (afford[p]) CHECK(g_b.energy >= after);
            CHECK(g_b.energy <= world_energy_max_now(&g_b));
        }
        ++checked;
    }
    CHECK(checked == 3000u);
    /* 挂科返点：能量夹到当前上限，费用不变 */
    CHECK(world_reset(&g_a, &cfg, 5u));
    g_a.ext.perk_level[DEMO_PERK_KILL_REFUND] = 3;
    g_a.ext.pattern_uses[0] = 4;
    const int32_t ring_before = world_pattern_cost_now(&g_a, DEMO_PATTERN_RING);
    g_a.energy = world_energy_max_now(&g_a) - 1;
    perks_on_knockdown(&g_a);
    CHECK(g_a.energy == world_energy_max_now(&g_a));
    CHECK(world_pattern_cost_now(&g_a, DEMO_PATTERN_RING) == ring_before);
    /* 提前点名：不改费用 */
    int32_t costs[4];
    for (int p = 0; p < 4; ++p) costs[p] = world_pattern_cost_now(&g_a, (DemoPattern)p);
    CHECK(perks_apply(&g_a, DEMO_PERK_QUICK_WINDUP));
    for (int p = 0; p < 4; ++p) CHECK(world_pattern_cost_now(&g_a, (DemoPattern)p) == costs[p]);
}

/* ---------------------------------------------------------------- T9 重开清零、清波不清零 */

static void test_reset_and_wave(void) {
    DemoConfig cfg = ext_fixture();
    cfg.ext.perks_enabled = 1;
    for (int p = 0; p < 4; ++p) cfg.ext.cost_escalation_permille[p] = 100;
    CHECK(world_reset(&g_a, &cfg, 8u));
    CHECK(wait_for_target(&g_a));
    for (int k = 0; k < 3; ++k) {
        force_idle_full(&g_a);
        const BossInput in = aim_input(&g_a, DEMO_PATTERN_MINE);
        world_step(&g_a, &in);
    }
    CHECK(g_a.ext.pattern_uses[2] == 3u);
    force_idle_full(&g_a);
    const uint32_t cleared = g_a.waves_cleared;
    DemoExtInput none;
    memset(&none, 0, sizeof(none));
    ext_kill_all(&g_a, &none);
    ext_step_n(&g_a, 5);
    CHECK(g_a.waves_cleared == cleared + 1u);
    CHECK(g_a.ext.pattern_uses[2] == 3u);
    /* 选强化后仍不清零 */
    if (perks_offer_pending(&g_a)) {
        DemoExtInput pick;
        memset(&pick, 0, sizeof(pick));
        pick.perk_choice = 1u;
        world_step_ex(&g_a, NULL, &pick, NULL);
        CHECK(g_a.ext.perk_picks == 1);
    }
    CHECK(g_a.ext.pattern_uses[2] == 3u);
    /* 视图追加字段 */
    WorldView v;
    world_make_view(&g_a, &v);
    CHECK(v.pattern_uses[2] == 3u && v.energy_max == world_energy_max_now(&g_a));
    for (int p = 0; p < 4; ++p) CHECK(v.pattern_cost_now[p] == world_pattern_cost_now(&g_a, (DemoPattern)p));
    CHECK(v.pattern_cost_now[2] == 20 + (20 * 100 * 3) / 1000);
    /* 重开 */
    CHECK(world_reset(&g_a, &cfg, 8u));
    for (int p = 0; p < 4; ++p) {
        CHECK(g_a.ext.pattern_uses[p] == 0u);
        CHECK(world_pattern_cost_now(&g_a, (DemoPattern)p) == g_a.cfg.patterns[p].cost);
    }
}

/* ---------------------------------------------------------------- T10 AI 观测与掩码 */

static void test_ai_masks(void) {
    CHECK(AI_FEATURE_VERSION == 1u);
    CHECK(ai_student_obs_dim() == 140u && ai_boss_obs_dim() == 232u);
    DemoConfig cfg = ext_fixture();
    cfg.ext.cost_escalation_permille[DEMO_PATTERN_RING] = 1000;
    CHECK(world_reset(&g_a, &cfg, 12u));
    CHECK(wait_for_target(&g_a));
    force_idle_full(&g_a);
    g_a.ext.pattern_uses[0] = 2u; /* 25 -> 75 */
    CHECK(world_pattern_cost_now(&g_a, DEMO_PATTERN_RING) == 75);
    g_a.energy = 50; /* 介于基础费 25 与有效费用 75 之间 */
    static float obs[232];
    uint8_t mask[AI_BOSS_SKILL_ACTIONS];
    ai_boss_features(&g_a, obs);
    ai_boss_skill_mask(&g_a, mask);
    CHECK(!world_pattern_available(&g_a, DEMO_PATTERN_RING));
    CHECK(obs[17 + DEMO_PATTERN_RING] == 0.0f && mask[1 + DEMO_PATTERN_RING] == 0u);
    /* 对照：金矿（α=0，费用 20）可出 */
    CHECK(world_pattern_available(&g_a, DEMO_PATTERN_MINE));
    CHECK(obs[17 + DEMO_PATTERN_MINE] == 1.0f && mask[1 + DEMO_PATTERN_MINE] == 1u);
    /* 能量比例分母为当前上限 */
    CHECK(obs[4] == 50.0f / 100.0f);
}

/* ---------------------------------------------------------------- α>0 冒烟（打印，不是平衡结论） */

/* C8 回归（验收阻断项）：涨价后脚本 Boss 不应在满能量、四招都付得起时长期空转。
 * 改前（费用项按有效费用全额计价）同口径 8 种子：α=30‰ 满能量空转比 0.329、α=80‰ 0.623；
 * 改后溢价按能量稀缺度折算，满能量时只计基础费。这里取 2 个种子、α=80‰、r=200 断言空转比 < 0.05，
 * 并确认 NO_ENERGY 拒绝为 0（脚本只请求付得起的招）。 */
static void test_script_spends_at_full(void) {
    uint64_t idle = 0u, ticks = 0u, no_energy = 0u, uses = 0u;
    for (uint64_t seed = 1u; seed <= 2u; ++seed) {
        DemoConfig cfg;
        CHECK(demo_config_init(&cfg));
        set_v7_costs(&cfg);
        cfg.ext.perks_enabled = 1;
        for (int p = 0; p < 4; ++p) cfg.ext.cost_escalation_permille[p] = 80;
        cfg.ext.cost_cap_margin_permille = 200;
        CHECK(world_reset(&g_a, &cfg, seed * 1000003u));
        BossAiState st;
        boss_ai_init(&st, seed);
        for (int t = 0; t < 36000 && g_a.status == DEMO_STATUS_RUNNING; ++t) {
            BossInput in;
            DemoExtInput ext;
            boss_ai_choose(&g_a, &st, 0, &in, &ext);
            world_step_ex(&g_a, &in, &ext, NULL);
        }
        idle += g_a.ext.stats.energy_full_idle_ticks;
        ticks += (uint64_t)g_a.tick;
        for (int p = 0; p < 4; ++p) {
            no_energy += g_a.ext.stats.pattern[p].rejected_no_energy;
            uses += g_a.ext.pattern_uses[p];
        }
    }
    const double ratio = ticks > 0u ? (double)idle / (double)ticks : 1.0;
    printf("script_spends_at_full: alpha=80 r=200 seeds=2 idle_full_ratio=%.3f uses=%llu no_energy=%llu\n", ratio,
           (unsigned long long)uses, (unsigned long long)no_energy);
    CHECK(ratio < 0.05);
    CHECK(no_energy == 0u);
    CHECK(uses > 0u);
}

static void econ_smoke(void) {
    printf("econ_smoke: v7 costs 35/54/13/82, alpha=30 permille each, r=200, perks on, script boss kind 0, 36000 ticks\n");
    for (uint64_t seed = 1u; seed <= 4u; ++seed) {
        DemoConfig cfg;
        CHECK(demo_config_init(&cfg));
        set_v7_costs(&cfg);
        cfg.ext.perks_enabled = 1;
        for (int p = 0; p < 4; ++p) cfg.ext.cost_escalation_permille[p] = 30;
        cfg.ext.cost_cap_margin_permille = 200;
        CHECK(world_reset(&g_a, &cfg, seed * 1000003u));
        BossAiState st;
        boss_ai_init(&st, seed);
        int32_t shower_last = -1;
        uint32_t viol = 0u;
        for (int t = 0; t < 36000 && g_a.status == DEMO_STATUS_RUNNING; ++t) {
            BossInput in;
            DemoExtInput ext;
            boss_ai_choose(&g_a, &st, 0, &in, &ext);
            const uint32_t before = g_a.ext.pattern_uses[3];
            world_step_ex(&g_a, &in, &ext, NULL);
            if (g_a.ext.pattern_uses[3] > before) shower_last = g_a.tick;
            for (int p = 0; p < 4; ++p) {
                const int32_t c = world_pattern_cost_now(&g_a, (DemoPattern)p);
                if (c < g_a.cfg.patterns[p].cost || c > world_energy_max_now(&g_a)) ++viol;
            }
        }
        CHECK(viol == 0u);
        printf("  seed=%u ticks=%d status=%d kills=%u E=%d cap=%d uses=[%u,%u,%u,%u] base=[%d,%d,%d,%d] "
               "cost_now=[%d,%d,%d,%d] spent=[%u,%u,%u,%u] shower_last_tick=%d\n",
               (unsigned)seed, g_a.tick, (int)g_a.status, g_a.students_defeated,
               world_energy_max_now(&g_a), world_pattern_cost_cap_now(&g_a), g_a.ext.pattern_uses[0],
               g_a.ext.pattern_uses[1], g_a.ext.pattern_uses[2], g_a.ext.pattern_uses[3],
               g_a.cfg.patterns[0].cost, g_a.cfg.patterns[1].cost, g_a.cfg.patterns[2].cost,
               g_a.cfg.patterns[3].cost, world_pattern_cost_now(&g_a, 0), world_pattern_cost_now(&g_a, 1),
               world_pattern_cost_now(&g_a, 2), world_pattern_cost_now(&g_a, 3),
               g_a.ext.stats.pattern[0].energy_spent, g_a.ext.stats.pattern[1].energy_spent,
               g_a.ext.stats.pattern[2].energy_spent, g_a.ext.stats.pattern[3].energy_spent, shower_last);
    }
}

int main(void) {
    test_table_shape();
    test_hash();
    test_formula_tables();
    test_formula_fuzz();
    test_paid_sequence();
    test_count_only_on_accept();
    test_alpha_zero_bit_identical();
    test_unused_pattern_alpha();
    test_no_lockout();
    test_perk_interactions();
    test_reset_and_wave();
    test_ai_masks();
    test_script_spends_at_full();
    econ_smoke();
    return ext_test_finish("test_ext_econ");
}
