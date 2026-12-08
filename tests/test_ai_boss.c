/* test_ai_boss.c - Boss AI：确定性、节奏、输入语义、NN 路径与回退、强化选择（契约 §3.7） */
#include "ext_test_util.h"

#include "ai_features.h"
#include "boss_ai.h"
#include "nn_policy.h"

static World g_a, g_b;

#define SEED 20261209u

typedef struct Step {
    BossInput in;
    DemoExtInput ext;
} Step;

static Step g_trace[6000];

/* 跑 ticks 个 tick，记录每步输出。 */
static void run_boss(World *w, uint64_t seed, int32_t kind, uint64_t ai_seed, int ticks, Step *trace) {
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    cfg.ext.perks_enabled = 1;
    CHECK(world_reset(w, &cfg, seed));
    BossAiState st;
    boss_ai_init(&st, ai_seed);
    for (int t = 0; t < ticks && w->status == DEMO_STATUS_RUNNING; ++t) {
        Step s;
        boss_ai_choose(w, &st, kind, &s.in, &s.ext);
        if (trace != NULL) trace[t] = s;
        world_step_ex(w, &s.in, &s.ext, NULL);
    }
}

static bool inputs_equal(const BossInput *a, const BossInput *b) {
    return memcmp(a, b, sizeof(*a)) == 0;
}

static void test_determinism_and_replay(void) {
    static Step trace_a[3000], trace_b[3000];
    run_boss(&g_a, SEED, BOSS_AI_KIND_SCRIPT, 77u, 3000, trace_a);
    run_boss(&g_b, SEED, BOSS_AI_KIND_SCRIPT, 77u, 3000, trace_b);
    CHECK(memcmp(&g_a, &g_b, sizeof(World)) == 0);
    int differing = 0;
    for (int t = 0; t < 3000; ++t)
        if (!inputs_equal(&trace_a[t].in, &trace_b[t].in) || memcmp(&trace_a[t].ext, &trace_b[t].ext, sizeof(DemoExtInput)) != 0)
            ++differing;
    CHECK(differing == 0);

    /* 回放：把记录的输入喂给新世界，结果逐位相同（Boss AI 没有任何 World 之外的隐藏输入）。 */
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    cfg.ext.perks_enabled = 1;
    CHECK(world_reset(&g_b, &cfg, SEED));
    for (int t = 0; t < 3000 && g_b.status == DEMO_STATUS_RUNNING; ++t)
        world_step_ex(&g_b, &trace_a[t].in, &trace_a[t].ext, NULL);
    CHECK(memcmp(&g_a, &g_b, sizeof(World)) == 0);

    /* 不同 Boss 种子：仍然确定，且（极大概率）移动序列有差异；游戏本身保持合法。 */
    static Step trace_c[3000];
    run_boss(&g_b, SEED, BOSS_AI_KIND_SCRIPT, 78u, 3000, trace_c);
    int diff_seed = 0;
    for (int t = 0; t < 3000; ++t)
        if (!inputs_equal(&trace_a[t].in, &trace_c[t].in)) ++diff_seed;
    printf("boss ai seed sensitivity: %d of 3000 ticks differ between ai seeds 77 and 78\n", diff_seed);
    CHECK(g_b.status == DEMO_STATUS_RUNNING || g_b.tick > 0);
}

static void test_does_not_touch_world(void) {
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    CHECK(world_reset(&g_a, &cfg, SEED));
    BossAiState st;
    boss_ai_init(&st, 1u);
    for (int t = 0; t < 600; ++t) {
        g_b = g_a;
        BossInput in;
        DemoExtInput ext;
        boss_ai_choose(&g_a, &st, BOSS_AI_KIND_SCRIPT, &in, &ext);
        CHECK(memcmp(&g_a, &g_b, sizeof(World)) == 0);
        world_step_ex(&g_a, &in, &ext, NULL);
    }
    /* ext_out 可为 NULL，out 为 NULL 不崩溃 */
    BossInput in;
    boss_ai_choose(&g_a, &st, BOSS_AI_KIND_SCRIPT, &in, NULL);
    boss_ai_choose(&g_a, &st, BOSS_AI_KIND_SCRIPT, NULL, NULL);
    boss_ai_choose(NULL, &st, BOSS_AI_KIND_SCRIPT, &in, NULL);
}

static void test_cadence_and_input_semantics(void) {
    run_boss(&g_a, SEED, BOSS_AI_KIND_SCRIPT, 5u, 3000, g_trace);
    int attacks = 0, decisions_seen = 0;
    float last_mx = 0.0f, last_my = 0.0f;
    uint32_t per_pattern[4] = {0};
    for (int t = 0; t < g_a.tick; ++t) {
        const BossInput *in = &g_trace[t].in;
        const bool decision_tick = (t % BOSS_AI_DECISION_TICKS) == 0;
        int requests = 0;
        for (int p = 0; p < 4; ++p) {
            if (in->attack_requested[p]) { ++requests; ++per_pattern[p]; }
        }
        CHECK(requests <= 1);
        if (requests > 0) {
            ++attacks;
            CHECK(decision_tick);                        /* 出招请求只在决策 tick */
            CHECK(in->manual_aim);                       /* 手动瞄准 */
            const float len2 = in->aim_dir_x * in->aim_dir_x + in->aim_dir_y * in->aim_dir_y;
            CHECK(fabsf(len2 - 1.0f) < 1e-4f);
        } else {
            CHECK(!in->manual_aim);
        }
        CHECK(!in->pointer_valid && !in->pause_requested && !in->restart_requested && !in->quit_requested);
        const float mag2 = in->move_x * in->move_x + in->move_y * in->move_y;
        CHECK(mag2 < 1.0001f);
        if (decision_tick) {
            ++decisions_seen;
        } else {
            CHECK(in->move_x == last_mx && in->move_y == last_my); /* 6 tick 内保持移动 */
        }
        last_mx = in->move_x;
        last_my = in->move_y;
        CHECK(g_trace[t].ext.reinforce_add == 0u);
    }
    printf("cadence: %d decisions, %d attacks (ring=%u course=%u mine=%u shower=%u) in %d ticks\n",
           decisions_seen, attacks, per_pattern[0], per_pattern[1], per_pattern[2], per_pattern[3], g_a.tick);
    CHECK(attacks >= 10);
    /* 出过的请求基本都被接受（出招前核心的纯几何工厂已确认可行；少数 tick 内状态变化可拒） */
    CHECK(g_a.attack_accept_count >= (uint32_t)attacks * 9u / 10u);
    CHECK(g_a.ext.stats.pattern[0].rejected_geometry + g_a.ext.stats.pattern[1].rejected_geometry +
              g_a.ext.stats.pattern[2].rejected_geometry + g_a.ext.stats.pattern[3].rejected_geometry <= (uint32_t)attacks / 10u + 1u);
}

static void test_script_dodges(void) {
    /* 在学生弹正对 Boss 飞来的局面下，脚本 Boss 的下一次决策必须离开弹道。 */
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    cfg.energy_start = 0;
    cfg.energy_regen_per_sec = 2.0f;
    CHECK(world_reset(&g_a, &cfg, SEED));
    g_a.boss.x = 480.0f;
    g_a.boss.y = 360.0f;
    /* 一发来自左侧、正对 Boss 的学生弹（260 px/s） */
    CHECK(pool_spawn(&g_a.pool, DEMO_FACTION_STUDENT, g_a.students[0].id, 0, DEMO_PATTERN_RING, 300.0f,
                     360.0f, 260.0f, 0.0f, 5.0f, 1.0f, 240, 1));
    BossAiState st;
    boss_ai_init(&st, 3u);
    BossInput in;
    DemoExtInput ext;
    boss_ai_choose(&g_a, &st, BOSS_AI_KIND_SCRIPT, &in, &ext);
    /* 沿弹道方向的移动（±x 且 y 分量为 0）都不合格：必须有纵向分量，且不迎着弹冲。 */
    CHECK(fabsf(in.move_y) > 0.5f);
}

/* ---------------------------------------------------------------- NN 路径 */

static uint32_t wr_bias_model(uint8_t *buf, const float *bias) {
    /* 复制 test_ai_nn.c 的构造：隐藏层 1 单元全 0 权重，各头偏置 = bias。 */
    const uint32_t obs_dim = AI_BOSS_OBS_DIM;
    const uint32_t heads[3] = {9u, 5u, 16u};
    uint32_t off = 0;
#define W32(v) do { uint32_t _v = (v); buf[off++] = (uint8_t)_v; buf[off++] = (uint8_t)(_v >> 8); buf[off++] = (uint8_t)(_v >> 16); buf[off++] = (uint8_t)(_v >> 24); } while (0)
    W32(0x4E4E4455u); W32(1u); W32(1u); W32(AI_FEATURE_VERSION); W32(obs_dim); W32(1u);
    W32(1u); W32(0u); W32(0u); W32(3u); W32(heads[0]); W32(heads[1]); W32(heads[2]);
    W32(0u); W32(0u); W32(0u); W32(0u);
    for (uint32_t i = 0; i < obs_dim + 1u; ++i) W32(0u);
    uint32_t bi = 0;
    for (uint32_t h = 0; h < 3; ++h) {
        for (uint32_t i = 0; i < heads[h]; ++i) W32(0u);
        for (uint32_t i = 0; i < heads[h]; ++i) { uint32_t bits; memcpy(&bits, &bias[bi++], 4); W32(bits); }
    }
#undef W32
    return off;
}

static void test_nn_kind_and_fallback(void) {
    /* 模型槽为空：kind 1 与 kind 0 输出完全相同（回退脚本）。 */
    ai_model_clear(AI_MODEL_SLOT_BOSS);
    static Step t0[1200], t1[1200];
    run_boss(&g_a, SEED, BOSS_AI_KIND_SCRIPT, 5u, 1200, t0);
    run_boss(&g_b, SEED, BOSS_AI_KIND_NN, 5u, 1200, t1);
    CHECK(memcmp(&g_a, &g_b, sizeof(World)) == 0);

    /* 偏置模型：移动恒选 6（-y，上），出招头偏好淋浴(4)>金矿(3)，瞄准恒选 4（+y，下）。 */
    float bias[30];
    memset(bias, 0, sizeof(bias));
    bias[6] = 5.0f;              /* move head */
    bias[9 + 3] = 4.0f;          /* skill head: 金矿 */
    bias[9 + 4] = 6.0f;          /* skill head: 淋浴 */
    bias[9 + 5 + 4] = 3.0f;      /* aim head: 方向 4 = (0,1) */
    uint8_t buf[8192];
    const uint32_t n = wr_bias_model(buf, bias);
    CHECK(ai_model_load(AI_MODEL_SLOT_BOSS, buf, n));
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    CHECK(world_reset(&g_a, &cfg, SEED));
    BossAiState st;
    boss_ai_init(&st, 1u);
    BossInput in;
    DemoExtInput ext;
    /* 能量 60：淋浴(100) 被掩码屏蔽，次优的金矿(20)生效 */
    boss_ai_choose(&g_a, &st, BOSS_AI_KIND_NN, &in, &ext);
    CHECK(in.move_x == 0.0f && in.move_y == -1.0f);
    CHECK(in.attack_requested[DEMO_PATTERN_MINE] && !in.attack_requested[DEMO_PATTERN_SHOWER]);
    CHECK(in.manual_aim && in.aim_dir_x == 0.0f && in.aim_dir_y == 1.0f);
    /* 后续 5 个 tick 只保持移动，不再发请求 */
    for (int t = 0; t < 5; ++t) {
        boss_ai_choose(&g_a, &st, BOSS_AI_KIND_NN, &in, &ext);
        CHECK(in.move_y == -1.0f);
        CHECK(!in.attack_requested[0] && !in.attack_requested[1] && !in.attack_requested[2] && !in.attack_requested[3]);
        CHECK(!in.manual_aim);
    }
    /* 能量 100：淋浴可用，得到淋浴 */
    g_a.energy = 100;
    boss_ai_choose(&g_a, &st, BOSS_AI_KIND_NN, &in, &ext);
    CHECK(in.attack_requested[DEMO_PATTERN_SHOWER] && !in.attack_requested[DEMO_PATTERN_MINE]);
    /* 能量 5：全部屏蔽 -> 不出招（skill 0），移动照旧 */
    g_a.energy = 5;
    for (int t = 0; t < 6; ++t) boss_ai_choose(&g_a, &st, BOSS_AI_KIND_NN, &in, &ext);
    CHECK(!in.manual_aim && in.move_y == -1.0f);
    /* kind 0 即使装了模型也始终走脚本：与空槽时的输出逐字节相同 */
    BossAiState sa, sb;
    BossInput ia, ib;
    DemoExtInput ea, eb;
    g_a.energy = 100;
    boss_ai_init(&sa, 9u);
    boss_ai_init(&sb, 9u);
    boss_ai_choose(&g_a, &sa, BOSS_AI_KIND_SCRIPT, &ia, &ea);
    ai_model_clear(AI_MODEL_SLOT_BOSS);
    boss_ai_choose(&g_a, &sb, BOSS_AI_KIND_SCRIPT, &ib, &eb);
    CHECK(inputs_equal(&ia, &ib) && memcmp(&ea, &eb, sizeof(ea)) == 0);
}

/* ---------------------------------------------------------------- 强化 */

static void test_perk_choice(void) {
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    cfg.ext.perks_enabled = 1;
    CHECK(world_reset(&g_a, &cfg, 99u));
    /* 没有公开强化时 perk_choice 恒为 0 */
    BossAiState st;
    boss_ai_init(&st, 1u);
    BossInput in;
    DemoExtInput ext;
    boss_ai_choose(&g_a, &st, BOSS_AI_KIND_SCRIPT, &in, &ext);
    CHECK(ext.perk_choice == 0u && ext.reinforce_add == 0u);

    /* 手工制造公开项并检查偏好：优先级 boss_heal(2) > boss_invuln(10) > energy_regen(0) > ... */
    const int32_t offers[][3] = {{5, 4, 2}, {6, 10, 1}, {7, 0, 3}, {5, 6, 4}, {9, 8, 3}};
    /* 期望值按偏好表独立重算（与 boss_ai.c 的 PERK_PREFERENCE 同序，越靠前越想要）。 */
    static const int32_t pref[DEMO_PERK_COUNT] = {2, 10, 0, 11, 8, 1, 3, 9, 4, 7, 6, 5};
    for (unsigned c = 0; c < sizeof(offers) / sizeof(offers[0]); ++c) {
        g_a.ext.perk_offer_open = 1;
        g_a.ext.perk_offer_count = 3;
        for (int i = 0; i < 3; ++i) g_a.ext.perk_offer[i] = offers[c][i];
        int best = 1000, want = 0;
        for (int i = 0; i < 3; ++i)
            for (int r = 0; r < (int)DEMO_PERK_COUNT; ++r)
                if (pref[r] == offers[c][i] && r < best) { best = r; want = i + 1; }
        boss_ai_choose(&g_a, &st, BOSS_AI_KIND_SCRIPT, &in, &ext);
        CHECK(ext.perk_choice == (uint8_t)want);
    }
    /* 公开项不足 3 个（空位为 -1）也能选到有效项 */
    g_a.ext.perk_offer_open = 1;
    g_a.ext.perk_offer_count = 1;
    g_a.ext.perk_offer[0] = 5;
    g_a.ext.perk_offer[1] = -1;
    g_a.ext.perk_offer[2] = -1;
    boss_ai_choose(&g_a, &st, BOSS_AI_KIND_SCRIPT, &in, &ext);
    CHECK(ext.perk_choice == 1u);

    /* 整局：脚本 Boss 在强化开启的局里立即选择——公开后同一个 tick 的输入就带选择，
     * 所以公开项存在的 tick 数极少（只有“公开的那一个 tick 到下次调用”之间）。 */
    CHECK(world_reset(&g_a, &cfg, 4242u));
    boss_ai_init(&st, 4242u);
    int open_ticks = 0;
    for (int t = 0; t < 7200 && g_a.status == DEMO_STATUS_RUNNING; ++t) {
        boss_ai_choose(&g_a, &st, BOSS_AI_KIND_SCRIPT, &in, &ext);
        if (g_a.ext.perk_offer_open != 0) {
            ++open_ticks;
            CHECK(ext.perk_choice >= 1u && ext.perk_choice <= 3u);
        } else {
            CHECK(ext.perk_choice == 0u);
        }
        world_step_ex(&g_a, &in, &ext, NULL);
    }
    printf("perks: picks=%d open_ticks=%d waves_cleared=%u kills=%u\n", g_a.ext.perk_picks, open_ticks,
           g_a.waves_cleared, g_a.students_defeated);
    CHECK(g_a.ext.perk_picks >= 2);
    CHECK((uint32_t)open_ticks <= (uint32_t)g_a.ext.perk_picks + 1u); /* 每次公开最多停留一个调用 */
}

int main(void) {
    test_determinism_and_replay();
    test_does_not_touch_world();
    test_cadence_and_input_semantics();
    test_script_dodges();
    test_nn_kind_and_fallback();
    test_perk_choice();
    return ext_test_finish("test_ai_boss");
}
