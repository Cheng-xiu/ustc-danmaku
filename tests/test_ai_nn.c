/* test_ai_nn.c - UDNN1 加载校验、前向对 numpy 参考的一致性、模型槽语义与学生 NN 挂接（契约 §3.7）
 *
 * 数据：tests/data/ai 下的 .udnn 与 .vec 文件，由 tests/data/ai/gen_test_data.py 用 tools/train/udnn.py 生成；
 * 路径由 CMake 以 AI_TEST_DATA_DIR 宏传入（绝对路径，CTest 工作目录无关）。
 */
#include "ext_test_util.h"

#include "ai_features.h"
#include "nn_policy.h"

#ifndef AI_TEST_DATA_DIR
#error "AI_TEST_DATA_DIR must be defined by CMake"
#endif

static World g_a, g_b;

/* ---------------------------------------------------------------- 文件与小工具 */

static uint8_t *read_file(const char *name, uint32_t *size_out) {
    char path[1024];
    snprintf(path, sizeof(path), "%s/%s", AI_TEST_DATA_DIR, name);
    FILE *f = fopen(path, "rb");
    if (f == NULL) {
        fprintf(stderr, "cannot open %s\n", path);
        return NULL;
    }
    fseek(f, 0, SEEK_END);
    long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    uint8_t *buf = (uint8_t *)malloc((size_t)(n > 0 ? n : 1));
    if (buf != NULL && fread(buf, 1, (size_t)n, f) != (size_t)n) {
        free(buf);
        buf = NULL;
    }
    fclose(f);
    *size_out = (uint32_t)n;
    return buf;
}

static uint32_t rd32(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static void wr32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); p[2] = (uint8_t)(v >> 16); p[3] = (uint8_t)(v >> 24);
}

static float rdf(const uint8_t *p) {
    uint32_t u = rd32(p);
    float f;
    memcpy(&f, &u, 4);
    return f;
}

static uint32_t ref_fnv1a(const uint8_t *p, uint32_t n) {
    uint32_t h = 2166136261u;
    for (uint32_t i = 0; i < n; ++i) {
        h ^= p[i];
        h *= 16777619u;
    }
    return h;
}

/* 构造常数输出模型：隐藏层 1 个单元（权重全 0），各头权重 0、偏置 = bias。
 * 因此前向输出恒等于 bias，便于验证解码与挂接。返回字节数。 */
static uint32_t build_bias_model(uint8_t *buf, uint32_t role, const float *bias) {
    const uint32_t obs_dim = role == 0u ? AI_STUDENT_OBS_DIM : AI_BOSS_OBS_DIM;
    const uint32_t heads_student[1] = {9u};
    const uint32_t heads_boss[3] = {9u, 5u, 16u};
    const uint32_t n_heads = role == 0u ? 1u : 3u;
    const uint32_t *heads = role == 0u ? heads_student : heads_boss;
    uint32_t off = 0;
    wr32(buf + off, 0x4E4E4455u); off += 4;
    wr32(buf + off, 1u); off += 4;
    wr32(buf + off, role); off += 4;
    wr32(buf + off, AI_FEATURE_VERSION); off += 4;
    wr32(buf + off, obs_dim); off += 4;
    wr32(buf + off, 1u); off += 4;
    wr32(buf + off, 1u); off += 4; /* hidden[0] */
    wr32(buf + off, 0u); off += 4;
    wr32(buf + off, 0u); off += 4;
    wr32(buf + off, n_heads); off += 4;
    for (uint32_t i = 0; i < 3; ++i) { wr32(buf + off, i < n_heads ? heads[i] : 0u); off += 4; }
    for (uint32_t i = 0; i < 4; ++i) { wr32(buf + off, 0u); off += 4; }
    /* 隐藏层 W[1 x obs_dim] 与 b[1] 全 0 */
    for (uint32_t i = 0; i < obs_dim + 1u; ++i) { wr32(buf + off, 0u); off += 4; }
    uint32_t bi = 0;
    for (uint32_t h = 0; h < n_heads; ++h) {
        for (uint32_t i = 0; i < heads[h]; ++i) { wr32(buf + off, 0u); off += 4; } /* W[heads x 1] */
        for (uint32_t i = 0; i < heads[h]; ++i) {
            uint32_t bits;
            memcpy(&bits, &bias[bi++], 4);
            wr32(buf + off, bits);
            off += 4;
        }
    }
    return off;
}

/* ---------------------------------------------------------------- 与 numpy 对照 */

static void check_vectors(const char *model_name, const char *vec_name, uint32_t slot,
                          float *max_err_out) {
    uint32_t msize = 0, vsize = 0;
    uint8_t *model = read_file(model_name, &msize);
    uint8_t *vec = read_file(vec_name, &vsize);
    CHECK(model != NULL && vec != NULL);
    if (model == NULL || vec == NULL) {
        free(model);
        free(vec);
        return;
    }
    CHECK(ai_model_load(slot, model, msize));
    CHECK(ai_model_ready(slot));
    CHECK(ai_model_hash(slot) == ref_fnv1a(model, msize));
    const uint32_t n = rd32(vec + 8), obs_dim = rd32(vec + 12), total = rd32(vec + 16);
    CHECK(rd32(vec) == 0x56544455u && rd32(vec + 4) == 1u);
    CHECK(vsize == 20u + 4u * n * (obs_dim + total));
    CHECK(obs_dim == (slot == AI_MODEL_SLOT_STUDENT ? ai_student_obs_dim() : ai_boss_obs_dim()));
    CHECK(ai_model_obs_dim(slot) == obs_dim && ai_model_logit_count(slot) == total);
    float max_err = 0.0f;
    if (vsize == 20u + 4u * n * (obs_dim + total) && total <= AI_MODEL_MAX_LOGITS) {
        const uint8_t *obs_base = vec + 20;
        const uint8_t *logit_base = vec + 20 + 4u * n * obs_dim;
        for (uint32_t r = 0; r < n; ++r) {
            float obs[AI_BOSS_OBS_DIM];
            float got[AI_MODEL_MAX_LOGITS];
            for (uint32_t i = 0; i < obs_dim; ++i) obs[i] = rdf(obs_base + 4u * (r * obs_dim + i));
            CHECK(ai_model_forward(slot, obs, got));
            for (uint32_t i = 0; i < total; ++i) {
                const float want = rdf(logit_base + 4u * (r * total + i));
                float err = got[i] - want;
                if (err < 0) err = -err;
                if (err > max_err) max_err = err;
                CHECK(err < 1e-5f);
            }
            /* 各头 argmax：期望值差距足够大时必须一致 */
            uint32_t cursor = 0;
            const uint32_t head_dims_s[1] = {9u};
            const uint32_t head_dims_b[3] = {9u, 5u, 16u};
            const uint32_t nh = slot == AI_MODEL_SLOT_STUDENT ? 1u : 3u;
            const uint32_t *hd = slot == AI_MODEL_SLOT_STUDENT ? head_dims_s : head_dims_b;
            for (uint32_t h = 0; h < nh; ++h) {
                float want_head[16];
                for (uint32_t i = 0; i < hd[h]; ++i) want_head[i] = rdf(logit_base + 4u * (r * total + cursor + i));
                int32_t wa = ai_argmax(want_head, hd[h]);
                float second = -1e30f;
                for (uint32_t i = 0; i < hd[h]; ++i)
                    if ((int32_t)i != wa && want_head[i] > second) second = want_head[i];
                if (want_head[wa] - second > 1e-3f) CHECK(ai_argmax(got + cursor, hd[h]) == wa);
                cursor += hd[h];
            }
        }
    }
    *max_err_out = max_err;
    ai_model_clear(slot);
    free(model);
    free(vec);
}

static void test_forward_matches_numpy(void) {
    float e[4] = {0};
    check_vectors("student_a.udnn", "student_a.vec", AI_MODEL_SLOT_STUDENT, &e[0]);
    check_vectors("student_b.udnn", "student_b.vec", AI_MODEL_SLOT_STUDENT, &e[1]);
    check_vectors("boss_a.udnn", "boss_a.vec", AI_MODEL_SLOT_BOSS, &e[2]);
    check_vectors("boss_b.udnn", "boss_b.vec", AI_MODEL_SLOT_BOSS, &e[3]);
    printf("forward vs numpy max abs err: student_a=%g student_b=%g boss_a=%g boss_b=%g (limit 1e-5)\n",
           (double)e[0], (double)e[1], (double)e[2], (double)e[3]);
}

/* ---------------------------------------------------------------- 加载拒绝 */

static uint8_t g_mut[AI_MODEL_MAX_BYTES + 64u];

static void expect_rejected_unchanged(uint32_t slot, const uint8_t *bytes, uint32_t size,
                                      uint32_t good_hash, const char *what) {
    const bool loaded = ai_model_load(slot, bytes, size);
    if (loaded) fprintf(stderr, "case accepted unexpectedly: %s\n", what);
    CHECK(!loaded);
    CHECK(ai_model_ready(slot));              /* 失败不改动已有模型 */
    CHECK(ai_model_hash(slot) == good_hash);
}

static void test_invalid_models_rejected(void) {
    uint32_t ssize = 0, bsize = 0;
    uint8_t *sm = read_file("student_a.udnn", &ssize);
    uint8_t *bm = read_file("boss_a.udnn", &bsize);
    CHECK(sm != NULL && bm != NULL);
    if (sm == NULL || bm == NULL) return;
    CHECK(ai_model_load(AI_MODEL_SLOT_STUDENT, sm, ssize));
    const uint32_t good = ai_model_hash(AI_MODEL_SLOT_STUDENT);
    CHECK(good != 0u);
    CHECK(ai_model_hash(AI_MODEL_SLOT_BOSS) == 0u);

    /* 长度 */
    expect_rejected_unchanged(0u, sm, ssize - 4u, good, "truncated");
    memcpy(g_mut, sm, ssize); g_mut[ssize] = 0;
    expect_rejected_unchanged(0u, g_mut, ssize + 1u, good, "extra byte");
    expect_rejected_unchanged(0u, sm, 67u, good, "shorter than header");
    expect_rejected_unchanged(0u, sm, 0u, good, "size 0");
    expect_rejected_unchanged(0u, NULL, ssize, good, "null bytes");
    memset(g_mut, 0, sizeof(g_mut));
    expect_rejected_unchanged(0u, g_mut, AI_MODEL_MAX_BYTES + 4u, good, "over 1MiB");
    CHECK(!ai_model_load(7u, sm, ssize)); /* 槽号非法 */

    /* 头部字段（每项改一个） */
    struct { uint32_t word; uint32_t value; const char *what; } cases[] = {
        {0, 0x12345678u, "bad magic"}, {1, 2u, "bad version"}, {2, 1u, "role mismatch (boss in student slot)"},
        {2, 2u, "role out of range"}, {3, 2u, "feature_version mismatch"}, {4, AI_STUDENT_OBS_DIM + 1u, "obs_dim mismatch"},
        {5, 0u, "n_hidden 0"}, {5, 4u, "n_hidden 4"}, {6, 0u, "hidden[0] 0"}, {6, AI_MODEL_MAX_HIDDEN + 1u, "hidden too wide"},
        {7, 3u, "unused hidden slot nonzero"}, {9, 0u, "n_heads 0"}, {9, 3u, "student with 3 heads"},
        {10, 8u, "student head 8 dims"}, {11, 5u, "unused head slot nonzero"}, {13, 1u, "reserved[0]"}, {16, 1u, "reserved[3]"}};
    for (unsigned c = 0; c < sizeof(cases) / sizeof(cases[0]); ++c) {
        memcpy(g_mut, sm, ssize);
        wr32(g_mut + 4u * cases[c].word, cases[c].value);
        expect_rejected_unchanged(0u, g_mut, ssize, good, cases[c].what);
    }
    /* NaN / Inf 权重（头部之后第 3 个 float） */
    const uint32_t bad_bits[3] = {0x7FC00000u, 0x7F800000u, 0xFF800000u};
    for (int k = 0; k < 3; ++k) {
        memcpy(g_mut, sm, ssize);
        wr32(g_mut + 68u + 8u, bad_bits[k]);
        expect_rejected_unchanged(0u, g_mut, ssize, good, "non-finite weight");
    }
    /* 最后一个 float（输出头偏置）为 NaN */
    memcpy(g_mut, sm, ssize);
    wr32(g_mut + ssize - 4u, 0x7FC00001u);
    expect_rejected_unchanged(0u, g_mut, ssize, good, "NaN in last bias");

    /* Boss 槽：学生模型被拒、Boss 模型被学生槽拒；Boss 头布局检查 */
    CHECK(!ai_model_load(AI_MODEL_SLOT_BOSS, sm, ssize));
    CHECK(!ai_model_ready(AI_MODEL_SLOT_BOSS));
    CHECK(!ai_model_load(AI_MODEL_SLOT_STUDENT, bm, bsize));
    memcpy(g_mut, bm, bsize);
    wr32(g_mut + 4u * 12u, 17u); /* 第 3 个头 16 -> 17 维（长度也会不符） */
    CHECK(!ai_model_load(AI_MODEL_SLOT_BOSS, g_mut, bsize));
    memcpy(g_mut, bm, bsize);
    wr32(g_mut + 4u * 9u, 2u); /* 2 个头，且第 3 个头槽非零 */
    CHECK(!ai_model_load(AI_MODEL_SLOT_BOSS, g_mut, bsize));
    CHECK(ai_model_load(AI_MODEL_SLOT_BOSS, bm, bsize));
    CHECK(ai_model_ready(AI_MODEL_SLOT_BOSS));
    CHECK(ai_model_hash(AI_MODEL_SLOT_BOSS) == ref_fnv1a(bm, bsize));
    CHECK(ai_model_hash(AI_MODEL_SLOT_BOSS) != ai_model_hash(AI_MODEL_SLOT_STUDENT));

    /* 清除 */
    ai_model_clear(AI_MODEL_SLOT_STUDENT);
    CHECK(!ai_model_ready(AI_MODEL_SLOT_STUDENT) && ai_model_hash(AI_MODEL_SLOT_STUDENT) == 0u);
    CHECK(ai_model_ready(AI_MODEL_SLOT_BOSS)); /* 另一个槽不受影响 */
    float obs[AI_STUDENT_OBS_DIM] = {0}, logits[AI_MODEL_MAX_LOGITS];
    CHECK(!ai_model_forward(AI_MODEL_SLOT_STUDENT, obs, logits));
    ai_model_clear(AI_MODEL_SLOT_BOSS);
    CHECK(!ai_model_ready(AI_MODEL_SLOT_BOSS) && ai_model_hash(AI_MODEL_SLOT_BOSS) == 0u);
    free(sm);
    free(bm);
}

static void test_forward_guards_and_argmax(void) {
    uint32_t size = 0;
    uint8_t *m = read_file("student_a.udnn", &size);
    CHECK(m != NULL);
    if (m == NULL) return;
    CHECK(ai_model_load(AI_MODEL_SLOT_STUDENT, m, size));
    float obs[AI_STUDENT_OBS_DIM] = {0}, logits[AI_MODEL_MAX_LOGITS];
    CHECK(ai_model_forward(AI_MODEL_SLOT_STUDENT, obs, logits));
    CHECK(!ai_model_forward(AI_MODEL_SLOT_STUDENT, NULL, logits));
    CHECK(!ai_model_forward(AI_MODEL_SLOT_STUDENT, obs, NULL));
    obs[5] = NAN;
    CHECK(!ai_model_forward(AI_MODEL_SLOT_STUDENT, obs, logits));
    obs[5] = INFINITY;
    CHECK(!ai_model_forward(AI_MODEL_SLOT_STUDENT, obs, logits));
    CHECK(!ai_model_forward(9u, obs, logits));
    ai_model_clear(AI_MODEL_SLOT_STUDENT);
    free(m);

    const float tie[5] = {1.0f, 3.0f, 3.0f, 2.0f, 3.0f};
    CHECK(ai_argmax(tie, 5) == 1);
    const float neg[3] = {-5.0f, -5.0f, -7.0f};
    CHECK(ai_argmax(neg, 3) == 0);
    CHECK(ai_argmax(tie, 0) == -1 && ai_argmax(NULL, 3) == -1);
}

/* ---------------------------------------------------------------- 学生 NN 挂接 */

static void step_n(World *w, int n) {
    BossInput in;
    boss_input_clear(&in);
    for (int i = 0; i < n; ++i) world_step(w, &in);
}

static bool students_equal(const World *a, const World *b) {
    for (uint32_t i = 0; i < DEMO_MAX_STUDENTS; ++i)
        if (a->students[i].x != b->students[i].x || a->students[i].y != b->students[i].y) return false;
    return true;
}

static void test_student_hook(void) {
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    uint8_t buf[4096];
    float bias_right[9] = {5, 0, 0, 0, 0, 0, 0, 0, 0}; /* 恒选动作 0：+x */
    const uint32_t n = build_bias_model(buf, 0u, bias_right);
    CHECK(n < sizeof(buf));

    /* (a) 默认 SCRIPT：槽里有模型也不影响，且不抽取 bot_rng（逐位等同于无模型）。 */
    CHECK(world_reset(&g_a, &cfg, 777u));
    ai_model_clear(AI_MODEL_SLOT_STUDENT);
    step_n(&g_a, 900);
    CHECK(world_reset(&g_b, &cfg, 777u));
    CHECK(ai_model_load(AI_MODEL_SLOT_STUDENT, buf, n));
    step_n(&g_b, 900);
    CHECK(memcmp(&g_a, &g_b, sizeof(World)) == 0);

    /* (b) NN 策略但槽为空：回退脚本，且不抽 bot_rng。 */
    DemoConfig nn = cfg;
    nn.ext.student_policy = DEMO_STUDENT_POLICY_NN;
    nn.ext.student_nn_mix_permille = 1000;
    ai_model_clear(AI_MODEL_SLOT_STUDENT);
    CHECK(world_reset(&g_b, &nn, 777u));
    step_n(&g_b, 900);
    CHECK(students_equal(&g_a, &g_b));
    CHECK(g_b.bot_rng.state == g_a.bot_rng.state);

    /* (c) NN 策略、mix=0：每次决策都抽签但永远用脚本——学生轨迹与脚本相同，bot_rng 前进。 */
    CHECK(ai_model_load(AI_MODEL_SLOT_STUDENT, buf, n));
    nn.ext.student_nn_mix_permille = 0;
    CHECK(world_reset(&g_b, &nn, 777u));
    step_n(&g_b, 900);
    CHECK(students_equal(&g_a, &g_b));
    CHECK(g_b.bot_rng.state != g_a.bot_rng.state);

    /* (d) mix=1000：恒向 +x。学生很快贴右墙，x 远大于脚本版的位置分布。 */
    nn.ext.student_nn_mix_permille = 1000;
    CHECK(world_reset(&g_b, &nn, 777u));
    step_n(&g_b, 240);
    for (uint32_t i = 0; i < g_b.student_count; ++i) {
        if (!g_b.students[i].alive) continue;
        CHECK(g_b.students[i].x > cfg.student_spawn_x[i] + 100.0f ||
              g_b.students[i].x > cfg.field_w - cfg.student_radius - 1.0f);
        CHECK(g_b.students[i].y == cfg.student_spawn_y[i]);
    }
    /* 同种子同配置：重复运行逐位相同（回放可复算）。 */
    CHECK(world_reset(&g_a, &nn, 777u));
    step_n(&g_a, 240);
    CHECK(memcmp(&g_a, &g_b, sizeof(World)) == 0);

    /* (e) 0 < mix < 1000：确定性，且与纯脚本、纯 NN 都不同。 */
    DemoConfig half = nn;
    half.ext.student_nn_mix_permille = 500;
    CHECK(world_reset(&g_a, &half, 777u));
    CHECK(world_reset(&g_b, &half, 777u));
    step_n(&g_a, 600);
    step_n(&g_b, 600);
    CHECK(memcmp(&g_a, &g_b, sizeof(World)) == 0);
    CHECK(world_reset(&g_b, &nn, 777u));
    step_n(&g_b, 600);
    CHECK(!students_equal(&g_a, &g_b));

    /* (f) 外部动作覆盖优先：mask 位为 1 的学生不看策略。 */
    CHECK(world_reset(&g_a, &nn, 777u));
    DemoStudentOverride ov;
    memset(&ov, 0, sizeof(ov));
    ov.mask = 1u; /* 学生 0 站住不动 */
    BossInput in;
    boss_input_clear(&in);
    for (int i = 0; i < 120; ++i) world_step_ex(&g_a, &in, NULL, &ov);
    CHECK(g_a.students[0].x == cfg.student_spawn_x[0]);
    CHECK(g_a.students[1].x > cfg.student_spawn_x[1] + 50.0f);
    ai_model_clear(AI_MODEL_SLOT_STUDENT);
}

/* ---------------------------------------------------------------- 模型句柄（任务 E 附加） */

static AiModel g_handle;
static AiModel g_handle2;

/* 句柄前向与全局槽前向逐位一致；解析不触碰全局槽；失败不改句柄。 */
static void check_handle_vs_slot(const char *model_name, const char *vec_name, uint32_t slot,
                                 uint32_t *rows_out) {
    uint32_t msize = 0, vsize = 0;
    uint8_t *model = read_file(model_name, &msize);
    uint8_t *vec = read_file(vec_name, &vsize);
    CHECK(model != NULL && vec != NULL);
    if (model == NULL || vec == NULL) {
        free(model);
        free(vec);
        return;
    }
    ai_model_clear(AI_MODEL_SLOT_STUDENT);
    ai_model_clear(AI_MODEL_SLOT_BOSS);
    ai_model_handle_clear(&g_handle);
    CHECK(!g_handle.ready);
    CHECK(ai_model_parse(model, msize, &g_handle));
    CHECK(g_handle.ready && g_handle.role == slot);
    CHECK(g_handle.hash == ref_fnv1a(model, msize));
    /* 解析句柄不写全局槽 */
    CHECK(!ai_model_ready(AI_MODEL_SLOT_STUDENT) && !ai_model_ready(AI_MODEL_SLOT_BOSS));
    CHECK(ai_model_load(slot, model, msize));
    CHECK(ai_model_hash(slot) == g_handle.hash);
    CHECK(ai_model_obs_dim(slot) == g_handle.obs_dim && ai_model_logit_count(slot) == g_handle.logit_count);
    const uint32_t n = rd32(vec + 8), obs_dim = rd32(vec + 12), total = rd32(vec + 16);
    uint32_t rows = 0;
    if (vsize == 20u + 4u * n * (obs_dim + total) && total <= AI_MODEL_MAX_LOGITS) {
        const uint8_t *obs_base = vec + 20;
        for (uint32_t r = 0; r < n; ++r) {
            float obs[AI_BOSS_OBS_DIM];
            float a[AI_MODEL_MAX_LOGITS], b[AI_MODEL_MAX_LOGITS];
            memset(a, 0, sizeof(a));
            memset(b, 0, sizeof(b));
            for (uint32_t i = 0; i < obs_dim; ++i) obs[i] = rdf(obs_base + 4u * (r * obs_dim + i));
            CHECK(ai_model_forward(slot, obs, a));
            CHECK(ai_model_forward_with(&g_handle, obs, b));
            CHECK(memcmp(a, b, sizeof(float) * total) == 0); /* 逐位一致 */
            rows++;
        }
    } else {
        CHECK(0);
    }
    /* 失败的解析不改动已有句柄 */
    const uint32_t good_hash = g_handle.hash;
    memcpy(g_mut, model, msize);
    wr32(g_mut + 8, 2u); /* role 非法 */
    CHECK(!ai_model_parse(g_mut, msize, &g_handle));
    CHECK(g_handle.ready && g_handle.hash == good_hash);
    memcpy(g_mut, model, msize);
    CHECK(!ai_model_parse(g_mut, msize - 4u, &g_handle)); /* 长度不符 */
    wr32(g_mut + 8, slot == 0u ? 1u : 0u);                /* role 改成另一角色：头布局/维度对不上 */
    CHECK(!ai_model_parse(g_mut, msize, &g_handle));
    CHECK(!ai_model_parse(NULL, msize, &g_handle));
    CHECK(!ai_model_parse(model, 10u, &g_handle));
    CHECK(!ai_model_parse(model, msize, NULL));
    CHECK(g_handle.ready && g_handle.hash == good_hash);
    /* 句柄可整体 memcpy（无指针） */
    memcpy(&g_handle2, &g_handle, sizeof(AiModel));
    {
        float obs[AI_BOSS_OBS_DIM];
        float a[AI_MODEL_MAX_LOGITS], b[AI_MODEL_MAX_LOGITS];
        for (uint32_t i = 0; i < obs_dim; ++i) obs[i] = rdf(vec + 20 + 4u * i);
        CHECK(ai_model_forward_with(&g_handle, obs, a));
        CHECK(ai_model_forward_with(&g_handle2, obs, b));
        CHECK(memcmp(a, b, sizeof(float) * total) == 0);
        /* 守卫：空句柄 / 空指针 / 非有限输入 */
        CHECK(!ai_model_forward_with(NULL, obs, a));
        CHECK(!ai_model_forward_with(&g_handle, NULL, a));
        CHECK(!ai_model_forward_with(&g_handle, obs, NULL));
        obs[3] = NAN;
        CHECK(!ai_model_forward_with(&g_handle, obs, a));
        ai_model_handle_clear(&g_handle2);
        CHECK(!g_handle2.ready && g_handle2.hash == 0u);
        obs[3] = 0.0f;
        CHECK(!ai_model_forward_with(&g_handle2, obs, a));
    }
    /* 清空全局槽不影响句柄 */
    ai_model_clear(slot);
    CHECK(g_handle.ready);
    *rows_out = rows;
    free(model);
    free(vec);
}

static void test_handle_matches_slot(void) {
    uint32_t r[4] = {0};
    check_handle_vs_slot("student_a.udnn", "student_a.vec", AI_MODEL_SLOT_STUDENT, &r[0]);
    check_handle_vs_slot("student_b.udnn", "student_b.vec", AI_MODEL_SLOT_STUDENT, &r[1]);
    check_handle_vs_slot("boss_a.udnn", "boss_a.vec", AI_MODEL_SLOT_BOSS, &r[2]);
    check_handle_vs_slot("boss_b.udnn", "boss_b.vec", AI_MODEL_SLOT_BOSS, &r[3]);
    printf("handle vs slot bitwise-equal rows: %u %u %u %u\n", r[0], r[1], r[2], r[3]);
}

int main(void) {
    test_forward_matches_numpy();
    test_invalid_models_rejected();
    test_forward_guards_and_argmax();
    test_student_hook();
    test_handle_matches_slot();
    return ext_test_finish("test_ai_nn");
}
