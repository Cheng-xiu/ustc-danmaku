/* test_ai_features.c - 特征维度与值域、只用公开信息、纯函数性质、动作解码与技能掩码（契约 §3.7） */
#include "ext_test_util.h"

#include "ai_features.h"
#include "boss_ai.h"

static World g_w, g_copy, g_other;

/* 全部特征必须有限且落在 [-1,1]。返回检查过的元素数。 */
static void check_range(const float *v, uint32_t n, const char *what) {
    for (uint32_t i = 0; i < n; ++i) {
        const bool ok = (v[i] - v[i]) == 0.0f && v[i] >= -1.0f && v[i] <= 1.0f;
        if (!ok) fprintf(stderr, "%s[%u] = %g out of range\n", what, i, (double)v[i]);
        CHECK(ok);
    }
}

static void test_dims_and_cond_keys(void) {
    CHECK(ai_student_obs_dim() == AI_STUDENT_OBS_DIM && ai_student_obs_dim() == 140u);
    CHECK(ai_boss_obs_dim() == AI_BOSS_OBS_DIM && ai_boss_obs_dim() == 232u);
    CHECK(AI_FEATURE_VERSION == 1u);
    /* 条件块的下标与键名必须与参数表一致（参数表只追加不重排；此处防止静默错位） */
    for (uint32_t i = 0; i < AI_COND_DIM; ++i) {
        const int32_t idx = ai_cond_param_index(i);
        const char *key = ai_cond_param_key(i);
        CHECK(idx >= 0 && key != NULL);
        const DemoParamInfo *info = demo_param_info((uint32_t)idx);
        CHECK(info != NULL && info->key != NULL && strcmp(info->key, key) == 0);
        CHECK(demo_param_find(key) == idx);
        CHECK(info != NULL && info->tune_max > info->tune_min);
    }
    CHECK(ai_cond_param_index(AI_COND_DIM) == -1 && ai_cond_param_key(AI_COND_DIM) == NULL);
}

static void test_cond_block_normalization(void) {
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    float c[AI_COND_DIM];
    for (uint32_t i = 0; i < AI_COND_DIM; ++i) {
        const uint32_t idx = (uint32_t)ai_cond_param_index(i);
        const DemoParamInfo *info = demo_param_info(idx);
        DemoConfig t = cfg;
        /* 下界 -> -1，上界 -> +1，中点 -> 0（经 demo_param_set 写入，整数参数会四舍五入） */
        CHECK(demo_param_set(&t, idx, info->tune_min));
        ai_cond_features(&t, c);
        CHECK(c[i] == -1.0f);
        CHECK(demo_param_set(&t, idx, info->tune_max));
        ai_cond_features(&t, c);
        CHECK(c[i] == 1.0f);
        const float mid = 0.5f * (info->tune_min + info->tune_max);
        CHECK(demo_param_set(&t, idx, mid));
        ai_cond_features(&t, c);
        const float expect = 2.0f * (demo_param_get(&t, idx) - info->tune_min) / (info->tune_max - info->tune_min) - 1.0f;
        CHECK(fabsf(c[i] - expect) < 1e-6f);
        /* 其余维度不受影响（每个键只出现一次） */
        DemoConfig base = cfg;
        float cb[AI_COND_DIM];
        ai_cond_features(&base, cb);
        for (uint32_t j = 0; j < AI_COND_DIM; ++j)
            if (j != i) CHECK(c[j] == cb[j]);
        /* 超出调参区间但在硬边界内：夹紧到 [-1,1] */
        if (info->hard_min < info->tune_min) {
            CHECK(demo_param_set(&t, idx, info->hard_min));
            ai_cond_features(&t, c);
            CHECK(c[i] == -1.0f);
        }
        if (info->hard_max > info->tune_max) {
            CHECK(demo_param_set(&t, idx, info->hard_max));
            ai_cond_features(&t, c);
            CHECK(c[i] == 1.0f);
        }
    }
    /* 条件块出现在学生/Boss 特征的末尾 16 维 */
    CHECK(world_reset(&g_w, &cfg, 5u));
    float s[AI_STUDENT_OBS_DIM], b[AI_BOSS_OBS_DIM];
    ai_student_features(&g_w, 0, s);
    ai_boss_features(&g_w, b);
    ai_cond_features(&cfg, c);
    for (uint32_t i = 0; i < AI_COND_DIM; ++i) {
        CHECK(s[AI_STUDENT_OBS_DIM - AI_COND_DIM + i] == c[i]);
        CHECK(b[AI_BOSS_OBS_DIM - AI_COND_DIM + i] == c[i]);
    }
    /* 改配置后条件块随之改变 */
    DemoConfig fast = cfg;
    CHECK(demo_param_set(&fast, (uint32_t)demo_param_find("student.speed"), 180.0f));
    CHECK(world_reset(&g_w, &fast, 5u));
    ai_student_features(&g_w, 0, s);
    CHECK(s[AI_STUDENT_OBS_DIM - AI_COND_DIM + 10] > c[10]);
}

static void test_values_over_whole_games(void) {
    unsigned threat_student = 0, threat_boss = 0, attack_seen = 0, preview_seen = 0;
    float min_seen = 0.0f, max_seen = 0.0f;
    for (uint64_t seed = 1; seed <= 4; ++seed) {
        DemoConfig cfg;
        CHECK(demo_config_init(&cfg));
        cfg.ext.perks_enabled = 1;
        CHECK(world_reset(&g_w, &cfg, seed));
        BossAiState st;
        boss_ai_init(&st, seed);
        for (int tick = 0; tick < 4000 && g_w.status == DEMO_STATUS_RUNNING; ++tick) {
            BossInput in;
            DemoExtInput ext;
            boss_ai_choose(&g_w, &st, BOSS_AI_KIND_SCRIPT, &in, &ext);
            if (tick % 5 == 0) {
                float b[AI_BOSS_OBS_DIM];
                ai_boss_features(&g_w, b);
                check_range(b, AI_BOSS_OBS_DIM, "boss");
                for (uint32_t i = 0; i < AI_BOSS_OBS_DIM; ++i) {
                    if (b[i] < min_seen) min_seen = b[i];
                    if (b[i] > max_seen) max_seen = b[i];
                }
                if (b[9 + 12 + 7 + 64] > 0.5f) ++threat_boss;      /* 第一发威胁弹的存在位 */
                if (b[9] < 0.5f) ++attack_seen;                     /* 非 IDLE 状态位 0 */
                if (b[9 + 12] > 0.5f) ++preview_seen;               /* 波次块第一位：预告 */
                for (uint32_t i = 0; i < g_w.student_count; ++i) {
                    float s[AI_STUDENT_OBS_DIM];
                    ai_student_features(&g_w, i, s);
                    check_range(s, AI_STUDENT_OBS_DIM, "student");
                    if (!g_w.students[i].alive) {
                        bool all_zero = true;
                        for (uint32_t k = 0; k < AI_STUDENT_OBS_DIM; ++k) if (s[k] != 0.0f) all_zero = false;
                        CHECK(all_zero);
                    } else if (s[10 + 9 + 12] > 0.5f) {
                        ++threat_student;
                    }
                }
            }
            world_step_ex(&g_w, &in, &ext, NULL);
        }
    }
    printf("feature coverage: boss threat ticks=%u student threat samples=%u attack ticks=%u preview ticks=%u range=[%g,%g]\n",
           threat_boss, threat_student, attack_seen, preview_seen, (double)min_seen, (double)max_seen);
    CHECK(threat_boss > 20u);
    CHECK(threat_student > 20u);
    CHECK(attack_seen > 20u);
    CHECK(preview_seen > 5u);
    CHECK(min_seen >= -1.0f && max_seen <= 1.0f);
}

static void test_pure_and_public_only(void) {
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    cfg.ext.perks_enabled = 1;
    CHECK(world_reset(&g_w, &cfg, 31u));
    BossAiState st;
    boss_ai_init(&st, 9u);
    for (int tick = 0; tick < 900; ++tick) {
        BossInput in;
        DemoExtInput ext;
        boss_ai_choose(&g_w, &st, BOSS_AI_KIND_SCRIPT, &in, &ext);
        world_step_ex(&g_w, &in, &ext, NULL);
    }
    g_copy = g_w;
    float s1[AI_STUDENT_OBS_DIM], s2[AI_STUDENT_OBS_DIM];
    float b1[AI_BOSS_OBS_DIM], b2[AI_BOSS_OBS_DIM];
    ai_student_features(&g_w, 0, s1);
    ai_boss_features(&g_w, b1);
    /* 纯函数：不写 World */
    CHECK(memcmp(&g_w, &g_copy, sizeof(World)) == 0);
    /* 重复调用结果相同 */
    ai_student_features(&g_w, 0, s2);
    ai_boss_features(&g_w, b2);
    CHECK(memcmp(s1, s2, sizeof(s1)) == 0 && memcmp(b1, b2, sizeof(b1)) == 0);
    /* 只用公开信息：打乱全部 RNG 流与学生脚本内部状态，特征不变 */
    g_other = g_w;
    g_other.world_rng.state ^= 0xDEADBEEFCAFEBABEull;
    g_other.bot_rng.state ^= 0x1234567890ABCDEFull;
    g_other.explore_rng.state ^= 0x0F0F0F0F0F0F0F0Full;
    g_other.ext.perk_rng.state ^= 0x5555555555555555ull;
    g_other.plan.geometry_seed ^= 0xFFFFull;
    for (uint32_t i = 0; i < DEMO_MAX_STUDENTS; ++i) {
        g_other.bot[i].choice_serial ^= 0x99u;
        g_other.bot[i].patrol_phase ^= 3u;
    }
    for (uint32_t i = 0; i < g_w.student_count; ++i) {
        ai_student_features(&g_w, i, s1);
        ai_student_features(&g_other, i, s2);
        CHECK(memcmp(s1, s2, sizeof(s1)) == 0);
    }
    ai_boss_features(&g_other, b2);
    CHECK(memcmp(b1, b2, sizeof(b1)) == 0);
    /* 越界下标与空指针不崩溃 */
    float z[AI_STUDENT_OBS_DIM];
    memset(z, 0x7F, sizeof(z));
    ai_student_features(&g_w, 99u, z);
    bool all_zero = true;
    for (uint32_t i = 0; i < AI_STUDENT_OBS_DIM; ++i) if (z[i] != 0.0f) all_zero = false;
    CHECK(all_zero);
    ai_student_features(NULL, 0u, z);
    ai_boss_features(NULL, b2);
    ai_student_features(&g_w, 0u, NULL);
    ai_boss_features(&g_w, NULL);
}

static void test_semantics_spot_checks(void) {
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    CHECK(world_reset(&g_w, &cfg, 3u));
    float s[AI_STUDENT_OBS_DIM], b[AI_BOSS_OBS_DIM];
    ai_student_features(&g_w, 0, s);
    /* 自身位置：x/field_w*2-1 */
    CHECK(fabsf(s[0] - (2.0f * g_w.students[0].x / cfg.field_w - 1.0f)) < 1e-6f);
    CHECK(fabsf(s[1] - (2.0f * g_w.students[0].y / cfg.field_h - 1.0f)) < 1e-6f);
    CHECK(s[2] == 1.0f);                 /* 满血 */
    /* Boss 块：相对位置与单位方向 */
    const float dx = g_w.boss.x - g_w.students[0].x, dy = g_w.boss.y - g_w.students[0].y;
    CHECK(fabsf(s[10] - dx / cfg.field_w) < 1e-6f && fabsf(s[11] - dy / cfg.field_h) < 1e-6f);
    CHECK(fabsf(s[13] * s[13] + s[14] * s[14] - 1.0f) < 1e-4f);
    /* 空闲 one-hot */
    CHECK(s[19] == 1.0f && s[20] == 0.0f && s[21] == 0.0f);
    ai_boss_features(&g_w, b);
    CHECK(fabsf(b[4] - (float)cfg.energy_start / (float)cfg.energy_max) < 1e-6f);
    CHECK(b[9] == 1.0f && b[10] == 0.0f && b[11] == 0.0f);
    /* 四招可用位：60 能量 -> 桃李苑 25、课表 50、金矿 20 可用，淋浴 100 不可用 */
    CHECK(b[9 + 8] == 1.0f && b[9 + 9] == 1.0f && b[9 + 10] == 1.0f && b[9 + 11] == 0.0f);
    /* 8 个学生槽中前 3 个存在、后 5 个全 0；按距离升序 */
    const uint32_t base = 9u + 12u + 7u;
    CHECK(b[base] == 1.0f && b[base + 8] == 1.0f && b[base + 16] == 1.0f && b[base + 24] == 0.0f);
    CHECK(b[base + 3] <= b[base + 8 + 3] && b[base + 8 + 3] <= b[base + 16 + 3]);

    /* 出招后：状态 one-hot、招式 one-hot 与进度 */
    BossInput in;
    boss_input_clear(&in);
    in.manual_aim = true;
    in.aim_dir_x = 1.0f;
    in.aim_dir_y = 0.0f;
    in.attack_requested[DEMO_PATTERN_COURSE] = true;
    world_step(&g_w, &in);
    CHECK(g_w.attack_state == DEMO_ATTACK_WINDUP);
    ai_boss_features(&g_w, b);
    CHECK(b[9] == 0.0f && b[10] == 1.0f && b[11] == 0.0f);   /* WINDUP */
    CHECK(b[12 + 1] == 1.0f && b[12] == 0.0f);               /* 招式 one-hot = 课表 */
    CHECK(b[16] >= 0.0f && b[16] <= 1.0f);                   /* 进度 */
    ai_student_features(&g_w, 0, s);
    CHECK(s[20] == 1.0f && s[19] == 0.0f);
    CHECK(fabsf(s[19 + 3 + 1] - 1.0f) < 1e-6f);              /* 学生侧同样看到招式 one-hot（课表） */
    CHECK(fabsf(s[19 + 3 + 4 + 1 + 2] - 1.0f) < 1e-6f);      /* 计划方向 x = 1 */
}

static void test_decode_and_mask(void) {
    static const float dirs[8][2] = {{1, 0}, {0.70710678f, 0.70710678f}, {0, 1}, {-0.70710678f, 0.70710678f},
                                     {-1, 0}, {-0.70710678f, -0.70710678f}, {0, -1}, {0.70710678f, -0.70710678f}};
    StudentAction a;
    for (int k = 0; k < 8; ++k) {
        ai_student_action_decode(k, &a);
        CHECK(a.move_x == dirs[k][0] && a.move_y == dirs[k][1] && a.request_fire);
    }
    ai_student_action_decode(8, &a);
    CHECK(a.move_x == 0.0f && a.move_y == 0.0f);
    ai_student_action_decode(-1, &a);
    CHECK(a.move_x == 0.0f && a.move_y == 0.0f);
    ai_student_action_decode(99, &a);
    CHECK(a.move_x == 0.0f && a.move_y == 0.0f);

    BossInput in;
    ai_boss_action_decode(2, 0, 5, &in);
    CHECK(in.move_x == 0.0f && in.move_y == 1.0f && !in.manual_aim);
    for (int p = 0; p < 4; ++p) CHECK(!in.attack_requested[p]);
    ai_boss_action_decode(8, 3, 4, &in); /* 停 + 金矿 + 向下 */
    CHECK(in.move_x == 0.0f && in.move_y == 0.0f && in.manual_aim);
    CHECK(in.attack_requested[2] && !in.attack_requested[0] && !in.attack_requested[1] && !in.attack_requested[3]);
    CHECK(in.aim_dir_x == 0.0f && in.aim_dir_y == 1.0f);
    for (int k = 0; k < AI_BOSS_AIM_ACTIONS; ++k) {
        float x, y;
        ai_aim_direction(k, &x, &y);
        CHECK(fabsf(x * x + y * y - 1.0f) < 1e-5f);
        /* 第 k 项方向角 = k x 22.5 度：与 (cos, sin) 的解析值吻合到 1e-6 */
        const float rad = (float)k * 22.5f * 0.017453292519943295f;
        CHECK(fabsf(x - cosf(rad)) < 1e-6f && fabsf(y - sinf(rad)) < 1e-6f);
    }
    ai_boss_action_decode(1, 4, 16, &in); /* aim 越界：不出招 */
    CHECK(!in.manual_aim && !in.attack_requested[3]);
    ai_boss_action_decode(1, 5, 0, &in);  /* skill 越界：不出招 */
    CHECK(!in.manual_aim);
    ai_boss_action_decode(-3, 1, 0, &in); /* 移动越界 = 停，但出招有效 */
    CHECK(in.move_x == 0.0f && in.move_y == 0.0f && in.attack_requested[0] && in.manual_aim);

    /* 技能掩码 */
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    CHECK(world_reset(&g_w, &cfg, 1u));
    uint8_t mask[AI_BOSS_SKILL_ACTIONS];
    ai_boss_skill_mask(&g_w, mask);
    CHECK(mask[0] == 1 && mask[1] == 1 && mask[2] == 1 && mask[3] == 1 && mask[4] == 0); /* 能量 60 */
    for (int p = 0; p < 4; ++p) CHECK((mask[p + 1] != 0) == world_pattern_available(&g_w, (DemoPattern)p));
    g_w.energy = 19;
    ai_boss_skill_mask(&g_w, mask);
    CHECK(mask[0] == 1 && mask[1] == 0 && mask[2] == 0 && mask[3] == 0 && mask[4] == 0);
    g_w.energy = 100;
    ai_boss_skill_mask(&g_w, mask);
    CHECK(mask[1] && mask[2] && mask[3] && mask[4]);
    boss_input_clear(&in);
    in.manual_aim = true;
    in.aim_dir_x = 1.0f;
    in.attack_requested[DEMO_PATTERN_MINE] = true;
    world_step(&g_w, &in);
    ai_boss_skill_mask(&g_w, mask); /* 忙碌：只剩“不出招” */
    CHECK(mask[0] == 1 && mask[1] == 0 && mask[2] == 0 && mask[3] == 0 && mask[4] == 0);
    ai_boss_skill_mask(NULL, mask);
    CHECK(mask[0] == 1 && mask[1] == 0);
}

/* 回归（验证代理发现的缺陷）：波次出生与增援出生发生在 tick 末尾。F1 之前核心不同步
 * student_prev_x/y，出生后的第一次取特征会读到上一波同下标学生的旧位置；F1 在
 * world_initialize_student 里同步 prev（根因修复），特征层的“超过 2 步记 0”兜底随之删除。
 * 这里每个 tick（含 reset 后、出生帧）断言：
 *   1) 特征速度分量模长 <= 1；
 *   2) Boss 与每名存活学生相对 prev 的位移不超过一步（speed/60），因此被删除的兜底分支
 *      在这些对局里从不触发，新旧实现逐位等价；
 *   3) 新出生（槽位 ID 变化）的学生 prev 恰为出生位置，速度为 0。 */
static void test_velocity_is_legal_on_spawn_frames(void) {
    unsigned spawn_frames = 0, reinforce_frames = 0, checked = 0;
    unsigned step_checks = 0, newborn_checks = 0;
    for (uint64_t seed = 1; seed <= 4; ++seed) {
        DemoConfig cfg;
        CHECK(demo_config_init(&cfg));
        cfg.ext.reinforce_enabled = (seed == 3) ? 1 : 0; /* 增援会拖住清波，所以只开一局 */
        cfg.ext.perks_enabled = (seed == 4) ? 1 : 0;     /* 覆盖“教授步伐”改 Boss 移速 */
        CHECK(world_reset(&g_w, &cfg, seed));
        BossAiState st;
        boss_ai_init(&st, seed);
        uint32_t last_wave = g_w.wave_index;
        uint32_t last_deployed = g_w.students_deployed;
        DemoEntityId last_id[DEMO_MAX_STUDENTS] = {0};
        for (int tick = -1; tick < 5000 && g_w.status == DEMO_STATUS_RUNNING; ++tick) {
            if (tick >= 0) { /* tick = -1：只检查 reset 后的初始状态 */
                BossInput in;
                DemoExtInput ext;
                boss_ai_choose(&g_w, &st, BOSS_AI_KIND_SCRIPT, &in, &ext);
                if (cfg.ext.reinforce_enabled && tick % 211 == 100) ext.reinforce_add = 1;
                world_step_ex(&g_w, &in, &ext, NULL);
            }
            /* 位移不超过一步：删除的兜底分支（> 2 步）从不触发 */
            {
                const float bstep = g_w.cfg.boss_speed / (float)DEMO_TICKS_PER_SECOND * 1.001f;
                const float bdx = g_w.boss.x - g_w.boss_prev_x, bdy = g_w.boss.y - g_w.boss_prev_y;
                CHECK(bdx * bdx + bdy * bdy <= bstep * bstep);
                const float sstep = g_w.cfg.student_speed / (float)DEMO_TICKS_PER_SECOND * 1.001f;
                for (uint32_t i = 0; i < g_w.student_count; ++i) {
                    const Actor *a = &g_w.students[i];
                    const float dx = a->x - g_w.student_prev_x[i], dy = a->y - g_w.student_prev_y[i];
                    if (a->alive) {
                        if (dx * dx + dy * dy > sstep * sstep)
                            fprintf(stderr, "tick %d student %u jump (%g,%g)\n", tick, i, (double)dx, (double)dy);
                        CHECK(dx * dx + dy * dy <= sstep * sstep);
                        ++step_checks;
                    }
                    if (a->id != last_id[i]) { /* 新出生：prev 恰为出生位置 */
                        CHECK(dx == 0.0f && dy == 0.0f);
                        ++newborn_checks;
                        last_id[i] = a->id;
                    }
                }
            }
            if (tick < 0) continue;
            const bool new_wave = g_w.wave_index != last_wave;
            const bool new_student = g_w.students_deployed != last_deployed;
            if (new_wave) ++spawn_frames;
            else if (new_student) ++reinforce_frames;
            last_wave = g_w.wave_index;
            last_deployed = g_w.students_deployed;
            float b[AI_BOSS_OBS_DIM];
            ai_boss_features(&g_w, b);
            for (uint32_t s = 0; s < AI_BOSS_STUDENT_SLOTS; ++s) {
                const float *slot = &b[28 + s * 8u];
                if (slot[0] < 0.5f) continue;
                const float vx = slot[5], vy = slot[6];
                const bool legal = vx * vx + vy * vy <= 1.001f * 1.001f;
                if (!legal) fprintf(stderr, "tick %d slot %u illegal velocity (%g,%g)\n", tick, s, (double)vx, (double)vy);
                CHECK(legal);
                ++checked;
            }
            /* 学生特征里的 Boss 速度（第 16、17 维）同理。 */
            for (uint32_t i = 0; i < g_w.student_count; ++i) {
                if (!g_w.students[i].alive) continue;
                float f[AI_STUDENT_OBS_DIM];
                ai_student_features(&g_w, i, f);
                CHECK(f[16] * f[16] + f[17] * f[17] <= 1.001f * 1.001f);
            }
        }
    }
    printf("spawn-frame velocity: %u wave-spawn frames, %u reinforce frames, %u slot samples, "
           "%u step checks, %u newborn checks\n",
           spawn_frames, reinforce_frames, checked, step_checks, newborn_checks);
    CHECK(step_checks > 10000u);
    CHECK(newborn_checks >= 20u);
    CHECK(spawn_frames >= 3u);
    CHECK(reinforce_frames >= 1u);
    CHECK(checked > 1000u);
}

int main(void) {
    test_dims_and_cond_keys();
    test_cond_block_normalization();
    test_values_over_whole_games();
    test_pure_and_public_only();
    test_semantics_spot_checks();
    test_velocity_is_legal_on_spawn_frames();
    test_decode_and_mask();
    return ext_test_finish("test_ai_features");
}
