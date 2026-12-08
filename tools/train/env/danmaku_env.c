/* danmaku_env.c - 批量训练环境实现（契约 §8，任务 E）。接口与语义见 danmaku_env.h。
 *
 * 只调用核心与 AI 的公开函数（world_reset / world_step_ex / ai_* / boss_ai_choose / 参数表），
 * 不改变任何规则；模型推理用 nn_policy 的句柄接口，不写进程级全局模型槽。
 */
#include "danmaku_env.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _OPENMP
#include <omp.h>
#endif

#include "ai_features.h"
#include "boss_ai.h"
#include "field_config.h"
#include "nn_policy.h"
#include "param_table.h"

#define DMK_STUDENT_AGENTS 8
#define DMK_BOSS_LOGITS (AI_BOSS_MOVE_ACTIONS + AI_BOSS_SKILL_ACTIONS + AI_BOSS_AIM_ACTIONS)

/* ---------------------------------------------------------------- 指标 */

enum {
    M_KILLS = 0,
    M_TICKS,
    M_BOSS_DEAD,
    M_TRUNCATED,
    M_BOSS_HITS,
    M_STUDENT_HITS,
    M_GPA,
    M_DEPLOYED,
    M_PERK_PICKS,
    M_USE_RING,
    M_USE_COURSE,
    M_USE_MINE,
    M_USE_SHOWER,
    M_ENERGY_RING,
    M_ENERGY_COURSE,
    M_ENERGY_MINE,
    M_ENERGY_SHOWER,
    M_KILLS_PER_100_ENERGY,
    M_REJECT_RATE,
    M_BOSS_PRESET,
    DMK_METRIC_COUNT
};

static const char *const k_metric_names[DMK_METRIC_COUNT] = {
    "kills", "ticks", "boss_dead", "truncated", "boss_hits", "student_hits", "gpa", "deployed",
    "perk_picks", "use_ring", "use_course", "use_mine", "use_shower", "energy_ring",
    "energy_course", "energy_mine", "energy_shower", "kills_per_100_energy", "reject_rate", "boss_preset"};

/* ---------------------------------------------------------------- 状态 */

typedef struct EnvSlot {
    World world;
    BossAiState boss_ai;
    BossInput boss_held;      /* NN Boss（句柄）本决策的输入；只在第 1 tick 带出招 */
    int32_t boss_held_valid;  /* 0 = 本块回退脚本 */
    uint64_t rng;             /* SplitMix64：参数随机化与学生 NN 混合抽签 */
    uint64_t world_seed;
    uint32_t episode;
    int32_t opponent;         /* 模型表下标；-1 = 脚本 */
    int32_t mix_permille;
    uint8_t reported[DMK_STUDENT_AGENTS];
    uint32_t reported_id[DMK_STUDENT_AGENTS];
    int8_t agent_widx[DMK_STUDENT_AGENTS]; /* 智能体槽 -> 世界学生下标；-1 = 空 */
    uint32_t held_spawns;      /* 本局被暂扣过一个决策点的新学生次数 */
    uint32_t reuse_fallbacks;  /* 本局不得不复用刚死去学生的槽的次数 */
    int32_t steps;
    double ep_return;
    int32_t frozen;
    int32_t boss_preset;      /* 本局脚本 Boss 的强度预设（BOSS_AI_PRESET_*）；对手混合关闭时为 0 */
    int32_t boss_tuned;       /* 1 = 本局用 boss_ai_choose_ex（非默认 tuning） */
    BossAiTuning boss_tuning;
    DmkEpisodeStats last;
} EnvSlot;

typedef struct DmkEnv {
    DmkEnvConfig cfg;
    int32_t A, D, H, L;
    int32_t rand_count;
    int32_t rand_keys[DMK_MAX_RAND_KEYS];
    DemoConfig base_cfg;     /* 默认配置 + 学生数/开关/覆盖（960x720 参考值，尚未缩放） */
    DemoConfig fallback_cfg; /* base_cfg 缩放后：随机化后缩放失败时使用 */
    uint64_t seed;
    EnvSlot *slots;
    AiModel *models[DMK_MAX_MODELS];
    float *obs, *final_obs, *rewards, *metrics;
    uint8_t *alive, *final_alive, *mask, *dones, *truncated;
    /* 任务 E2：学生角色的脚本 Boss 对手混合（每局按权重抽一个强度预设）与接近塑形 */
    int32_t boss_mix_on;
    float boss_mix[BOSS_AI_PRESET_COUNT];
    float approach_w;        /* 势能 Φ = -approach_w × 学生到 Boss 距离 / 场地对角线；0 = 关 */
    float shaping_gamma;     /* 塑形奖励 γΦ' − Φ 的 γ（应等于训练的 gamma） */
} DmkEnv;

/* ---------------------------------------------------------------- 随机数 */

static uint64_t splitmix_next(uint64_t *s) {
    uint64_t z = (*s += 0x9E3779B97F4A7C15ull);
    z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ull;
    z = (z ^ (z >> 27)) * 0x94D049BB133111EBull;
    return z ^ (z >> 31);
}

static uint64_t mix3(uint64_t a, uint64_t b, uint64_t c) {
    uint64_t s = a;
    uint64_t x = splitmix_next(&s);
    s = x ^ (b * 0xD1B54A32D192ED03ull);
    x = splitmix_next(&s);
    s = x ^ (c * 0x8CB92BA72F3D8DD7ull);
    return splitmix_next(&s);
}

static double rng_unit(uint64_t *s) { /* [0,1)，53 位 */
    return (double)(splitmix_next(s) >> 11) * (1.0 / 9007199254740992.0);
}

static uint32_t rng_permille(uint64_t *s) {
    return (uint32_t)(splitmix_next(s) % 1000ull);
}

/* ---------------------------------------------------------------- 配置 */

void dmk_default_config(DmkEnvConfig *cfg, int32_t role) {
    if (cfg == NULL) return;
    memset(cfg, 0, sizeof(*cfg));
    cfg->role = role;
    cfg->num_envs = 1;
    cfg->num_threads = 0;
    cfg->frame_skip = BOSS_AI_DECISION_TICKS;
    cfg->max_ticks = 7200;
    cfg->field_w = 960.0f;
    cfg->field_h = 720.0f;
    cfg->student_count = 0;
    cfg->perks_enabled = 0;
    cfg->perk_pick = 1;
    cfg->student_mix_permille = 1000;
    cfg->auto_reset = 1;
    cfg->randomize = 0.0f;
    cfg->rand_key_count = -1;
    cfg->override_count = 0;
    DmkRewardWeights *r = &cfg->reward;
    r->s_alive_tick = 0.002f;
    r->s_hit_boss = 2.0f; /* 任务 E2：1.0 -> 2.0，理由见 README §4 */
    r->s_hit_taken = -0.5f;
    r->s_knockdown = -1.0f;
    r->s_boss_death = 3.0f;
    r->b_kill = 1.0f;
    r->b_hit_student = 0.2f;
    r->b_hit_taken = -0.5f;
    r->b_death = -3.0f;
    r->b_energy_waste = -0.002f;
    for (int i = 0; i < 4; ++i) r->b_use[i] = 0.0f;
    r->b_reject = -0.01f;
    r->b_alive_tick = 0.0f;
}

/* 任务 E2 的默认值（不在 DmkEnvConfig 里，保持结构体布局与 ABI 1 不变；用 dmk_set_* 修改）。 */
#define DMK_DEFAULT_APPROACH_W 0.25f
#define DMK_DEFAULT_SHAPING_GAMMA 0.99f

int32_t dmk_abi_version(void) { return DMK_ABI_VERSION; }
int32_t dmk_config_size(void) { return (int32_t)sizeof(DmkEnvConfig); }
int32_t dmk_feature_version(void) { return (int32_t)AI_FEATURE_VERSION; }
int32_t dmk_metric_count(void) { return DMK_METRIC_COUNT; }
const char *dmk_metric_name(int32_t i) {
    return (i >= 0 && i < DMK_METRIC_COUNT) ? k_metric_names[i] : NULL;
}
int32_t dmk_episode_stats_size(void) { return (int32_t)sizeof(DmkEpisodeStats); }
int32_t dmk_world_size(void) { return (int32_t)sizeof(World); }

int32_t dmk_param_count(void) { return (int32_t)demo_param_count(); }
const char *dmk_param_key(int32_t i) {
    const DemoParamInfo *info = (i >= 0) ? demo_param_info((uint32_t)i) : NULL;
    return info ? info->key : NULL;
}
float dmk_param_info(int32_t i, int32_t field) {
    const DemoParamInfo *info = (i >= 0) ? demo_param_info((uint32_t)i) : NULL;
    if (info == NULL) return 0.0f;
    switch (field) {
        case 0: return info->hard_min;
        case 1: return info->hard_max;
        case 2: return info->tune_min;
        case 3: return info->tune_max;
        case 4: return demo_param_default((uint32_t)i);
        case 5: return (float)info->is_int;
        default: return 0.0f;
    }
}
int32_t dmk_param_find(const char *key) { return key ? demo_param_find(key) : -1; }

int32_t dmk_gpa_hundredths(uint32_t kills) {
    DemoConfig cfg;
    demo_config_init(&cfg);
    return world_gpa_for_kills(&cfg, kills);
}

void dmk_sanitize_boss_input(BossInput *in) {
    if (in == NULL) return;
    BossInput out;
    boss_input_clear(&out);
    out.move_x = isfinite(in->move_x) ? in->move_x : 0.0f;
    out.move_y = isfinite(in->move_y) ? in->move_y : 0.0f;
    uint32_t attacks = 0u;
    for (uint32_t p = 0u; p < DEMO_PATTERN_COUNT; ++p) {
        if (in->attack_requested[p]) attacks |= 1u << p;
    }
    float ax = in->aim_dir_x, ay = in->aim_dir_y;
    int manual = 0;
    if (attacks != 0u && in->manual_aim && isfinite(ax) && isfinite(ay)) {
        const double length = hypot((double)ax, (double)ay);
        if (isfinite(length) && length >= 1.0e-6) {
            ax = (float)(ax / length);
            ay = (float)(ay / length);
            manual = 1;
        }
    }
    for (uint32_t p = 0u; p < DEMO_PATTERN_COUNT; ++p) {
        out.attack_requested[p] = (attacks & (1u << p)) != 0u;
    }
    out.manual_aim = manual != 0;
    out.aim_dir_x = manual ? ax : 0.0f;
    out.aim_dir_y = manual ? ay : 0.0f;
    *in = out;
}

/* 默认随机化键集：四招全部键（0..35）+ boss.speed、student.speed、student.bullet_speed、energy.regen_per_sec */
static int32_t default_rand_keys(int32_t *out) {
    int32_t n = 0;
    for (uint32_t i = 0u; i < demo_param_count() && n < DMK_MAX_RAND_KEYS; ++i) {
        const DemoParamInfo *info = demo_param_info(i);
        if (info == NULL) continue;
        const char *k = info->key;
        if (strncmp(k, "ring.", 5) == 0 || strncmp(k, "course.", 7) == 0 ||
            strncmp(k, "mine.", 5) == 0 || strncmp(k, "shower.", 7) == 0 ||
            strcmp(k, "boss.speed") == 0 || strcmp(k, "student.speed") == 0 ||
            strcmp(k, "student.bullet_speed") == 0 || strcmp(k, "energy.regen_per_sec") == 0) {
            out[n++] = (int32_t)i;
        }
    }
    return n;
}

/* 契约 §3.2：先写参数（960x720 参考值）、再缩放场地。 */
static void build_episode_config(const DmkEnv *env, EnvSlot *slot, DemoConfig *out) {
    *out = env->base_cfg;
    const float s = env->cfg.randomize;
    if (s > 0.0f) {
        for (int32_t k = 0; k < env->rand_count; ++k) {
            const uint32_t idx = (uint32_t)env->rand_keys[k];
            const DemoParamInfo *info = demo_param_info(idx);
            const double u = rng_unit(&slot->rng); /* 无论是否写入成功都抽一次，保持流对齐 */
            if (info == NULL) continue;
            const double base = demo_param_get(out, idx);
            const double lo = base + s * ((double)info->tune_min - base);
            const double hi = base + s * ((double)info->tune_max - base);
            const float v = (float)(lo + u * (hi - lo));
            (void)demo_param_set(out, idx, v); /* 被拒绝（组合不合法）则保持原值 */
        }
    }
    if (!demo_config_set_field_size(out, env->cfg.field_w, env->cfg.field_h)) {
        *out = env->fallback_cfg;
    }
}

/* ---------------------------------------------------------------- 观测与存活 */

/* 学生角色的“智能体槽 <-> 世界学生下标”映射（见 danmaku_env.h 的存活槽语义）。
 *
 * 输入是上一个**返回给训练器**的决策点的报告集合 S（slot->reported / reported_id / agent_widx）。
 *   1) 上次报告、此刻仍存活且 ID 相同的学生留在原槽；
 *   2) 新学生（按世界下标升序）放进“此刻空闲且不在 S 里”的槽，使死去学生的槽在下一决策点为空，
 *      训练器不会把死去学生的最后一步自举到新学生的价值上；
 *   3) 放不下的新学生本决策点不报告（暂扣，由调用方让其站住），下一决策点再分配；
 *   4) 若一个都报告不了而又有存活学生（S 占满 8 槽且全部刚死、新波次同时出生），退回为允许复用 S 里的槽
 *      （记一次 slot_reuse_fallbacks；极少见）。
 * 结果写入 rep/ids/widx；返回报告数，*held_out 为暂扣数。不修改 slot。 */
static int32_t assign_agents(const EnvSlot *slot, uint8_t rep[DMK_STUDENT_AGENTS],
                             uint32_t ids[DMK_STUDENT_AGENTS], int8_t widx[DMK_STUDENT_AGENTS],
                             int32_t *held_out, int32_t *fallback_out) {
    const World *w = &slot->world;
    uint8_t taken[DMK_STUDENT_AGENTS];
    memset(rep, 0, DMK_STUDENT_AGENTS);
    memset(ids, 0, sizeof(uint32_t) * DMK_STUDENT_AGENTS);
    memset(taken, 0, sizeof(taken));
    for (int32_t a = 0; a < DMK_STUDENT_AGENTS; ++a) widx[a] = -1;
    int32_t count = 0, held = 0, fallback = 0;
    for (int32_t a = 0; a < DMK_STUDENT_AGENTS; ++a) {
        if (!slot->reported[a]) continue;
        const int32_t wi = slot->agent_widx[a];
        if (wi >= 0 && (uint32_t)wi < w->student_count && w->students[wi].alive &&
            (uint32_t)w->students[wi].id == slot->reported_id[a]) {
            rep[a] = 1u;
            ids[a] = slot->reported_id[a];
            widx[a] = (int8_t)wi;
            taken[wi] = 1u;
            count++;
        }
    }
    int32_t pending[DMK_STUDENT_AGENTS];
    int32_t n_pending = 0;
    for (uint32_t wi = 0u; wi < w->student_count && wi < DMK_STUDENT_AGENTS; ++wi) {
        if (!w->students[wi].alive || taken[wi]) continue;
        int32_t target = -1;
        for (int32_t a = 0; a < DMK_STUDENT_AGENTS; ++a) {
            if (!rep[a] && !slot->reported[a]) {
                target = a;
                break;
            }
        }
        if (target < 0) {
            pending[n_pending++] = (int32_t)wi;
            continue;
        }
        rep[target] = 1u;
        ids[target] = (uint32_t)w->students[wi].id;
        widx[target] = (int8_t)wi;
        count++;
    }
    if (count == 0 && n_pending > 0) {
        for (int32_t k = 0; k < n_pending; ++k) {
            for (int32_t a = 0; a < DMK_STUDENT_AGENTS; ++a) {
                if (!rep[a]) {
                    rep[a] = 1u;
                    ids[a] = (uint32_t)w->students[pending[k]].id;
                    widx[a] = (int8_t)pending[k];
                    count++;
                    break;
                }
            }
        }
        fallback = n_pending;
        n_pending = 0;
    }
    held = n_pending;
    if (held_out) *held_out = held;
    if (fallback_out) *fallback_out = fallback;
    return count;
}

static void write_obs(const DmkEnv *env, const EnvSlot *slot, float *obs, uint8_t *alive,
                      uint8_t *mask) {
    const World *w = &slot->world;
    const int32_t A = env->A, D = env->D, L = env->L;
    if (env->cfg.role == DMK_ROLE_STUDENT) {
        for (int32_t i = 0; i < A; ++i) {
            float *o = obs + (size_t)i * D;
            if (slot->reported[i] && slot->agent_widx[i] >= 0) {
                ai_student_features(w, (uint32_t)slot->agent_widx[i], o);
                alive[i] = 1u;
            } else {
                memset(o, 0, sizeof(float) * (size_t)D);
                alive[i] = 0u;
            }
            if (mask) memset(mask + (size_t)i * L, 1, (size_t)L);
        }
    } else {
        ai_boss_features(w, obs);
        alive[0] = (w->status == DEMO_STATUS_RUNNING) ? 1u : 0u;
        if (mask) {
            uint8_t sm[AI_BOSS_SKILL_ACTIONS];
            ai_boss_skill_mask(w, sm);
            memset(mask, 1, (size_t)L);
            for (int32_t k = 0; k < AI_BOSS_SKILL_ACTIONS; ++k) {
                mask[AI_BOSS_MOVE_ACTIONS + k] = sm[k] ? 1u : 0u;
            }
        }
    }
}

/* ---------------------------------------------------------------- 对手推理 */

static int boss_nn_decide(const World *w, const AiModel *m, BossInput *out) {
    float obs[AI_BOSS_OBS_DIM];
    float logits[AI_MODEL_MAX_LOGITS];
    uint8_t mask[AI_BOSS_SKILL_ACTIONS];
    if (m == NULL || !m->ready || m->obs_dim != AI_BOSS_OBS_DIM ||
        m->logit_count != (uint32_t)DMK_BOSS_LOGITS) {
        return 0;
    }
    ai_boss_features(w, obs);
    if (!ai_model_forward_with(m, obs, logits)) return 0;
    /* 与 boss_ai.c 的 decide_nn 相同：移动/瞄准取 argmax，出招头先按可用位屏蔽 */
    const int32_t move = ai_argmax(logits, AI_BOSS_MOVE_ACTIONS);
    ai_boss_skill_mask(w, mask);
    const float *skill_logits = logits + AI_BOSS_MOVE_ACTIONS;
    int32_t skill = 0;
    for (int32_t s = 1; s < AI_BOSS_SKILL_ACTIONS; ++s) {
        if (mask[s] != 0u && skill_logits[s] > skill_logits[skill]) skill = s;
    }
    const int32_t aim = ai_argmax(logits + AI_BOSS_MOVE_ACTIONS + AI_BOSS_SKILL_ACTIONS,
                                  AI_BOSS_AIM_ACTIONS);
    ai_boss_action_decode(move, skill, aim, out);
    return 1;
}

static int student_nn_decide(const World *w, uint32_t index, const AiModel *m, StudentAction *out) {
    float obs[AI_STUDENT_OBS_DIM];
    float logits[AI_MODEL_MAX_LOGITS];
    if (m == NULL || !m->ready || m->obs_dim != AI_STUDENT_OBS_DIM ||
        m->logit_count != (uint32_t)AI_STUDENT_ACTIONS) {
        return 0;
    }
    ai_student_features(w, index, obs);
    if (!ai_model_forward_with(m, obs, logits)) return 0;
    ai_student_action_decode(ai_argmax(logits, (uint32_t)AI_STUDENT_ACTIONS), out);
    return 1;
}

/* 脚本偏好的强化选择：用一次性的 BossAiState（cooldown = 1，不触发昂贵的决策），只取 perk_choice。 */
static uint8_t script_perk_choice(const World *w) {
    if (!w->ext.perk_offer_open) return 0u;
    BossAiState dummy;
    memset(&dummy, 0, sizeof(dummy));
    dummy.cooldown = 1;
    BossInput tmp;
    DemoExtInput e;
    boss_ai_choose(w, &dummy, BOSS_AI_KIND_SCRIPT, &tmp, &e);
    return e.perk_choice;
}

/* 学生角色的脚本 Boss：对手混合关闭（或抽到 script 预设）时走原 boss_ai_choose，否则带本局的强度预设。 */
static void script_boss_choose(EnvSlot *slot, BossInput *in, DemoExtInput *ext) {
    if (slot->boss_tuned) {
        boss_ai_choose_ex(&slot->world, &slot->boss_ai, BOSS_AI_KIND_SCRIPT, &slot->boss_tuning, in, ext);
    } else {
        boss_ai_choose(&slot->world, &slot->boss_ai, BOSS_AI_KIND_SCRIPT, in, ext);
    }
}

/* 接近塑形的势能：Φ = -w × 学生到 Boss 距离 / 场地对角线；学生（按 ID）不在场或 Boss 已死时为 0（终止态）。 */
static float approach_phi(const World *w, uint32_t student_id, float weight) {
    if (w->status != DEMO_STATUS_RUNNING) return 0.0f;
    for (uint32_t i = 0u; i < w->student_count && i < DMK_STUDENT_AGENTS; ++i) {
        const Actor *s = &w->students[i];
        if (!s->alive || (uint32_t)s->id != student_id) continue;
        const float dx = s->x - w->boss.x;
        const float dy = s->y - w->boss.y;
        const float diag = sqrtf(w->cfg.field_w * w->cfg.field_w + w->cfg.field_h * w->cfg.field_h);
        if (!(diag > 0.0f)) return 0.0f;
        return -weight * sqrtf(dx * dx + dy * dy) / diag;
    }
    return 0.0f;
}

/* ---------------------------------------------------------------- 步进 */

static int world_done(const World *w) {
    return w->status != DEMO_STATUS_RUNNING || w->truncated;
}

/* 推进至多 frame_skip 个 tick。rew 按 start_rep/start_id（该决策步开始时报告存活的槽）累加。
 * boss_cmd：Boss 角色的外部输入（只在第 1 tick 带出招）；学生角色为 NULL。 */
static void run_chunk(const DmkEnv *env, EnvSlot *slot, const BossInput *boss_cmd,
                      const DemoStudentOverride *ov, const uint8_t *start_rep,
                      const uint32_t *start_id, float *rew) {
    World *w = &slot->world;
    const DmkRewardWeights *rw = &env->cfg.reward;
    const int role = env->cfg.role;
    const AiModel *opp = slot->opponent >= 0 ? env->models[slot->opponent] : NULL;

    /* 学生角色：外部动作只覆盖本块开始时就存活、且 ID 不变的学生；块内新出生的学生
     * （波间预告结束时出生、未必落在决策网格上）一律站住到下一个决策点，不交给核心脚本，
     * 也不沿用该下标上一名学生的旧动作。 */
    uint32_t cover_mask = 0u;
    uint32_t cover_id[DMK_STUDENT_AGENTS];
    memset(cover_id, 0, sizeof(cover_id));
    if (role == DMK_ROLE_STUDENT && ov != NULL) {
        for (uint32_t i = 0u; i < w->student_count && i < DMK_STUDENT_AGENTS; ++i) {
            if (((ov->mask >> i) & 1u) != 0u && w->students[i].alive) {
                cover_mask |= 1u << i;
                cover_id[i] = (uint32_t)w->students[i].id;
            }
        }
    }

    for (int32_t t = 0; t < env->cfg.frame_skip; ++t) {
        if (world_done(w)) break;
        DemoStudentOverride tick_ov;
        const DemoStudentOverride *step_ov = ov;
        if (role == DMK_ROLE_STUDENT) {
            memset(&tick_ov, 0, sizeof(tick_ov));
            for (uint32_t i = 0u; i < w->student_count && i < DMK_STUDENT_AGENTS; ++i) {
                if (!w->students[i].alive) continue;
                tick_ov.mask |= 1u << i;
                if (((cover_mask >> i) & 1u) != 0u && (uint32_t)w->students[i].id == cover_id[i]) {
                    tick_ov.action[i] = ov->action[i];
                } /* 否则全 0 = 站住 */
            }
            step_ov = &tick_ov;
        }
        BossInput in;
        DemoExtInput ext;
        boss_input_clear(&in);
        memset(&ext, 0, sizeof(ext));
        if (role == DMK_ROLE_STUDENT) {
            if (opp == NULL) {
                script_boss_choose(slot, &in, &ext);
            } else {
                if (t == 0) {
                    boss_input_clear(&slot->boss_held);
                    slot->boss_held_valid = boss_nn_decide(w, opp, &slot->boss_held);
                }
                if (slot->boss_held_valid) {
                    in = slot->boss_held;
                    if (t != 0) {
                        for (uint32_t p = 0u; p < DEMO_PATTERN_COUNT; ++p) in.attack_requested[p] = false;
                        in.manual_aim = false;
                        in.aim_dir_x = in.aim_dir_y = 0.0f;
                    }
                    ext.perk_choice = script_perk_choice(w);
                } else {
                    script_boss_choose(slot, &in, &ext);
                }
            }
        } else {
            in = *boss_cmd;
            if (t != 0) {
                for (uint32_t p = 0u; p < DEMO_PATTERN_COUNT; ++p) in.attack_requested[p] = false;
                in.manual_aim = false;
                in.aim_dir_x = in.aim_dir_y = 0.0f;
            }
            if (w->ext.perk_offer_open) {
                ext.perk_choice = env->cfg.perk_pick == 1 ? script_perk_choice(w) : 1u;
            }
        }
        dmk_sanitize_boss_input(&in);

        /* Boss 侧计数（步前） */
        const uint32_t kills0 = w->students_defeated;
        const uint32_t shits0 = w->student_hits_taken;
        const uint32_t bhits0 = w->boss_hits_taken;
        const uint32_t idle0 = w->ext.stats.energy_full_idle_ticks;
        uint32_t acc0[DEMO_PATTERN_COUNT], rej0[DEMO_PATTERN_COUNT];
        for (uint32_t p = 0u; p < DEMO_PATTERN_COUNT; ++p) {
            const DemoPatternStats *ps = &w->ext.stats.pattern[p];
            acc0[p] = ps->accepted;
            rej0[p] = ps->rejected_no_energy + ps->rejected_busy + ps->rejected_geometry +
                      ps->rejected_no_target;
        }

        world_step_ex(w, &in, &ext, step_ov);

        if (role == DMK_ROLE_STUDENT) {
            const DemoEntityId boss_id = w->boss.id;
            for (uint32_t e = 0u; e < w->events.count && e < DEMO_MAX_STEP_EVENTS; ++e) {
                const StepEvent *ev = &w->events.items[e];
                if (ev->type == DEMO_EVENT_HIT || ev->type == DEMO_EVENT_KNOCKDOWN) {
                    const int on_boss = ev->target_id == boss_id;
                    const uint32_t sid = on_boss ? (uint32_t)ev->source_id : (uint32_t)ev->target_id;
                    for (int32_t i = 0; i < DMK_STUDENT_AGENTS; ++i) {
                        if (!start_rep[i] || start_id[i] != sid) continue;
                        if (ev->type == DEMO_EVENT_HIT) {
                            rew[i] += on_boss ? rw->s_hit_boss : rw->s_hit_taken;
                        } else if (!on_boss) {
                            rew[i] += rw->s_knockdown;
                        }
                    }
                }
            }
            if (w->status == DEMO_STATUS_BOSS_LOSE) {
                for (int32_t i = 0; i < DMK_STUDENT_AGENTS; ++i) {
                    if (start_rep[i]) rew[i] += rw->s_boss_death;
                }
            }
            for (int32_t i = 0; i < DMK_STUDENT_AGENTS; ++i) {
                if (!start_rep[i]) continue;
                for (uint32_t wi = 0u; wi < w->student_count && wi < DMK_STUDENT_AGENTS; ++wi) {
                    if (w->students[wi].alive && (uint32_t)w->students[wi].id == start_id[i]) {
                        rew[i] += rw->s_alive_tick;
                        break;
                    }
                }
            }
        } else {
            float r = 0.0f;
            r += rw->b_kill * (float)(w->students_defeated - kills0);
            r += rw->b_hit_student * (float)(w->student_hits_taken - shits0);
            r += rw->b_hit_taken * (float)(w->boss_hits_taken - bhits0);
            r += rw->b_energy_waste * (float)(w->ext.stats.energy_full_idle_ticks - idle0);
            for (uint32_t p = 0u; p < DEMO_PATTERN_COUNT; ++p) {
                const DemoPatternStats *ps = &w->ext.stats.pattern[p];
                const uint32_t rej = ps->rejected_no_energy + ps->rejected_busy +
                                     ps->rejected_geometry + ps->rejected_no_target;
                r += rw->b_use[p] * (float)(ps->accepted - acc0[p]);
                r += rw->b_reject * (float)(rej - rej0[p]);
            }
            if (w->status == DEMO_STATUS_BOSS_LOSE) r += rw->b_death;
            else if (w->status == DEMO_STATUS_RUNNING) r += rw->b_alive_tick;
            rew[0] += r;
        }
    }
}

static void fill_episode_stats(const EnvSlot *slot, DmkEpisodeStats *st) {
    const World *w = &slot->world;
    memset(st, 0, sizeof(*st));
    st->valid = 1;
    st->terminated = w->status != DEMO_STATUS_RUNNING;
    st->truncated = (w->status == DEMO_STATUS_RUNNING && w->truncated) ? 1 : 0;
    st->ticks = w->tick;
    st->steps = slot->steps;
    st->kills = w->students_defeated;
    st->deployed = w->students_deployed;
    st->boss_hits_taken = w->boss_hits_taken;
    st->student_hits_taken = w->student_hits_taken;
    st->gpa_hundredths = world_gpa_for_kills(&w->cfg, w->students_defeated);
    st->perk_picks = (uint32_t)w->ext.perk_picks;
    st->config_hash = demo_config_hash(&w->cfg);
    st->episode_return = slot->ep_return;
    st->held_spawns = slot->held_spawns;
    st->slot_reuse_fallbacks = slot->reuse_fallbacks;
    st->stats = w->ext.stats;
    st->boss_preset = slot->opponent >= 0 ? -1 : slot->boss_preset;
}

static void fill_metrics(const DmkEpisodeStats *st, float *m) {
    double energy_total = 0.0;
    uint32_t attempts = 0u, rejects = 0u;
    for (uint32_t p = 0u; p < DEMO_PATTERN_COUNT; ++p) {
        const DemoPatternStats *ps = &st->stats.pattern[p];
        energy_total += ps->energy_spent;
        const uint32_t rej = ps->rejected_no_energy + ps->rejected_busy + ps->rejected_geometry +
                             ps->rejected_no_target;
        rejects += rej;
        attempts += rej + ps->accepted;
    }
    m[M_KILLS] = (float)st->kills;
    m[M_TICKS] = (float)st->ticks;
    m[M_BOSS_DEAD] = st->terminated ? 1.0f : 0.0f;
    m[M_TRUNCATED] = st->truncated ? 1.0f : 0.0f;
    m[M_BOSS_HITS] = (float)st->boss_hits_taken;
    m[M_STUDENT_HITS] = (float)st->student_hits_taken;
    m[M_GPA] = (float)st->gpa_hundredths / 100.0f;
    m[M_DEPLOYED] = (float)st->deployed;
    m[M_PERK_PICKS] = (float)st->perk_picks;
    for (uint32_t p = 0u; p < DEMO_PATTERN_COUNT; ++p) {
        const DemoPatternStats *ps = &st->stats.pattern[p];
        m[M_USE_RING + p] = (float)ps->accepted;
        m[M_ENERGY_RING + p] = energy_total > 0.0 ? (float)(ps->energy_spent / energy_total) : 0.0f;
    }
    m[M_KILLS_PER_100_ENERGY] = energy_total > 0.0 ? (float)(100.0 * st->kills / energy_total) : 0.0f;
    m[M_REJECT_RATE] = attempts > 0u ? (float)rejects / (float)attempts : 0.0f;
    m[M_BOSS_PRESET] = (float)st->boss_preset;
}

/* 对手混合：按世界种子派生的独立随机流抽本局的 Boss 强度预设（不动 slot->rng，
 * 因此参数随机化与学生混合抽签的流与未开混合时完全相同）。 */
static void pick_boss_preset(const DmkEnv *env, EnvSlot *slot) {
    slot->boss_preset = BOSS_AI_PRESET_SCRIPT;
    if (env->boss_mix_on) {
        float total = 0.0f;
        for (int32_t k = 0; k < BOSS_AI_PRESET_COUNT; ++k) total += env->boss_mix[k];
        uint64_t s = mix3(slot->world_seed, 0xB0557A11E5ull, 0x9E7ull);
        const double u = rng_unit(&s) * (double)total;
        double acc = 0.0;
        int32_t pick = -1;
        for (int32_t k = 0; k < BOSS_AI_PRESET_COUNT; ++k) {
            if (env->boss_mix[k] <= 0.0f) continue;
            acc += (double)env->boss_mix[k];
            pick = k;
            if (u < acc) break;
        }
        if (pick >= 0) slot->boss_preset = pick;
    }
    boss_ai_tuning_preset(slot->boss_preset, &slot->boss_tuning);
    slot->boss_tuned = boss_ai_tuning_is_default(&slot->boss_tuning) ? 0 : 1;
}

/* 开新局：world_seed 已写入 slot。返回 0 表示配置非法（不应发生） */
static int start_episode(DmkEnv *env, EnvSlot *slot) {
    DemoConfig cfg;
    build_episode_config(env, slot, &cfg);
    if (!world_reset(&slot->world, &cfg, slot->world_seed)) {
        if (!world_reset(&slot->world, &env->fallback_cfg, slot->world_seed)) return 0;
    }
    boss_ai_init(&slot->boss_ai, slot->world_seed);
    pick_boss_preset(env, slot);
    boss_input_clear(&slot->boss_held);
    slot->boss_held_valid = 0;
    memset(slot->reported, 0, sizeof(slot->reported));
    memset(slot->reported_id, 0, sizeof(slot->reported_id));
    for (int32_t a = 0; a < DMK_STUDENT_AGENTS; ++a) slot->agent_widx[a] = -1;
    slot->held_spawns = 0u;
    slot->reuse_fallbacks = 0u;
    slot->steps = 0;
    slot->ep_return = 0.0;
    slot->frozen = 0;
    return 1;
}

/* 学生角色：从当前时刻推进到下一个“至少一名学生可行动”的决策点（或局终），再提交报告集合。
 * 中途没有可行动学生（波间出生预告、强化待选、全部阵亡）时继续推进，这些中间时刻不返回训练器，
 * 因此 assign_agents 的比较基准 S 始终是上一个**返回过**的报告集合。 */
static void advance_to_decision(DmkEnv *env, EnvSlot *slot, const uint8_t *start_rep,
                                const uint32_t *start_id, float *rew) {
    for (;;) {
        uint8_t rep[DMK_STUDENT_AGENTS];
        uint32_t ids[DMK_STUDENT_AGENTS];
        int8_t widx[DMK_STUDENT_AGENTS];
        int32_t held = 0, fallback = 0;
        const int32_t n = assign_agents(slot, rep, ids, widx, &held, &fallback);
        if (n > 0 || world_done(&slot->world)) {
            memcpy(slot->reported, rep, sizeof(rep));
            memcpy(slot->reported_id, ids, sizeof(ids));
            memcpy(slot->agent_widx, widx, sizeof(widx));
            slot->held_spawns += (uint32_t)held;
            slot->reuse_fallbacks += (uint32_t)fallback;
            return;
        }
        /* 没有存活学生（n == 0 且无暂扣）：交给核心推进（波间预告、强化待选） */
        run_chunk(env, slot, NULL, NULL, start_rep, start_id, rew);
    }
}

static void reset_slot_outputs(DmkEnv *env, int32_t e) {
    EnvSlot *slot = &env->slots[e];
    const size_t AD = (size_t)env->A * env->D;
    if (env->cfg.role == DMK_ROLE_STUDENT) {
        uint8_t zero[DMK_STUDENT_AGENTS];
        uint32_t zid[DMK_STUDENT_AGENTS];
        memset(zero, 0, sizeof(zero));
        memset(zid, 0, sizeof(zid));
        float dummy[DMK_STUDENT_AGENTS];
        memset(dummy, 0, sizeof(dummy));
        advance_to_decision(env, slot, zero, zid, dummy);
    }
    write_obs(env, slot, env->obs + (size_t)e * AD, env->alive + (size_t)e * env->A,
              env->mask + (size_t)e * env->A * env->L);
}

static void step_one(DmkEnv *env, int32_t e, const int32_t *actions) {
    EnvSlot *slot = &env->slots[e];
    const int32_t A = env->A, D = env->D, H = env->H, L = env->L;
    const size_t AD = (size_t)A * D;
    float *rew = env->rewards + (size_t)e * A;
    memset(rew, 0, sizeof(float) * (size_t)A);
    env->dones[e] = 0u;
    env->truncated[e] = 0u;
    if (slot->frozen) return;
    World *w = &slot->world;
    const int32_t *act = actions + (size_t)e * A * H;
    const AiModel *opp = slot->opponent >= 0 ? env->models[slot->opponent] : NULL;

    if (env->cfg.role == DMK_ROLE_STUDENT) {
        uint8_t start_rep[DMK_STUDENT_AGENTS];
        uint32_t start_id[DMK_STUDENT_AGENTS];
        memcpy(start_rep, slot->reported, sizeof(start_rep));
        memcpy(start_id, slot->reported_id, sizeof(start_id));
        DemoStudentOverride ov;
        memset(&ov, 0, sizeof(ov));
        /* 全部存活学生都由外部控制；暂扣（未分配智能体槽）的新学生动作全 0 = 站住 */
        for (uint32_t i = 0u; i < w->student_count && i < DMK_STUDENT_AGENTS; ++i) {
            if (w->students[i].alive) ov.mask |= 1u << i;
        }
        for (int32_t a = 0; a < DMK_STUDENT_AGENTS; ++a) {
            const int32_t wi = slot->agent_widx[a];
            if (start_rep[a] && wi >= 0 && (uint32_t)wi < w->student_count && w->students[wi].alive &&
                (uint32_t)w->students[wi].id == start_id[a]) {
                ai_student_action_decode(act[a * H], &ov.action[wi]);
            }
        }
        /* 接近塑形（势能型）：每个步前报告存活的槽得 γΦ(s') − Φ(s)；学生在本步内倒下或 Boss 死亡时 Φ(s') = 0
         * （终止态），时限截断时用实际 Φ(s')（训练器对截断自举）。approach_w = 0 时完全不计算。
         * Φ(s') 按训练器视角取：ppo.compute_gae 只在“局未结束且该槽在 s' 仍报告存活”时延续自举，所以 s' 的势能
         * 取该槽在 s' 的报告占用者（slot->reported_id），不报告则为 0。正常情况下占用者就是步前那名学生；
         * 只有槽复用回退（slot_reuse_fallbacks：8 个槽同一步全倒、新波次同时出生）时槽会在同一步换成新学生，
         * 训练器把它当作延续，此时 Φ(s') 必须是新学生的势能，塑形才按训练器的轨迹逐项伸缩（任务 E2 验证修复）。 */
        const float aw = env->approach_w;
        float phi0[DMK_STUDENT_AGENTS];
        if (aw != 0.0f) {
            for (int32_t a = 0; a < DMK_STUDENT_AGENTS; ++a) {
                phi0[a] = start_rep[a] ? approach_phi(w, start_id[a], aw) : 0.0f;
            }
        }
        run_chunk(env, slot, NULL, &ov, start_rep, start_id, rew);
        advance_to_decision(env, slot, start_rep, start_id, rew);
        if (aw != 0.0f) {
            for (int32_t a = 0; a < DMK_STUDENT_AGENTS; ++a) {
                if (!start_rep[a]) continue;
                const float phi1 = slot->reported[a] ? approach_phi(w, slot->reported_id[a], aw) : 0.0f;
                rew[a] += env->shaping_gamma * phi1 - phi0[a];
            }
        }
    } else {
        BossInput cmd;
        ai_boss_action_decode(act[0], act[1], act[2], &cmd);
        DemoStudentOverride ov;
        memset(&ov, 0, sizeof(ov));
        if (opp != NULL) {
            for (uint32_t i = 0u; i < w->student_count && i < DMK_STUDENT_AGENTS; ++i) {
                if (!w->students[i].alive) continue;
                if ((int32_t)rng_permille(&slot->rng) >= slot->mix_permille) continue; /* 走核心脚本 */
                StudentAction sa;
                memset(&sa, 0, sizeof(sa));
                if (student_nn_decide(w, i, opp, &sa)) {
                    ov.mask |= 1u << i;
                    ov.action[i] = sa;
                }
            }
        }
        run_chunk(env, slot, &cmd, ov.mask ? &ov : NULL, NULL, NULL, rew);
    }
    slot->steps++;
    for (int32_t i = 0; i < A; ++i) slot->ep_return += rew[i];

    if (world_done(w)) {
        env->dones[e] = 1u;
        env->truncated[e] = (w->status == DEMO_STATUS_RUNNING && w->truncated) ? 1u : 0u;
        /* 局终观测与仍存活的槽 */
        write_obs(env, slot, env->final_obs + (size_t)e * AD, env->final_alive + (size_t)e * A, NULL);
        if (env->cfg.role == DMK_ROLE_BOSS) {
            env->final_alive[(size_t)e * A] = env->truncated[e] ? 1u : 0u;
        }
        fill_episode_stats(slot, &slot->last);
        fill_metrics(&slot->last, env->metrics + (size_t)e * DMK_METRIC_COUNT);
        if (env->cfg.auto_reset) {
            slot->episode++;
            slot->world_seed = mix3(env->seed, (uint64_t)e, slot->episode);
            slot->rng = mix3(env->seed ^ 0xA5A5A5A55A5A5A5Aull, (uint64_t)e, slot->episode);
            start_episode(env, slot);
            reset_slot_outputs(env, e);
        } else {
            slot->frozen = 1;
            memcpy(env->obs + (size_t)e * AD, env->final_obs + (size_t)e * AD, sizeof(float) * AD);
            memset(env->alive + (size_t)e * A, 0, (size_t)A);
        }
    } else {
        write_obs(env, slot, env->obs + (size_t)e * AD, env->alive + (size_t)e * A,
                  env->mask + (size_t)e * A * L);
    }
}

static int resolve_threads(const DmkEnv *env) {
#ifdef _OPENMP
    return env->cfg.num_threads > 0 ? env->cfg.num_threads : omp_get_max_threads();
#else
    (void)env;
    return 1;
#endif
}

/* ---------------------------------------------------------------- 生命周期 */

static void set_err(char *err, int32_t cap, const char *msg) {
    if (err != NULL && cap > 0) {
        snprintf(err, (size_t)cap, "%s", msg);
    }
}

void *dmk_create(const DmkEnvConfig *cfg_in, char *err, int32_t err_cap) {
    if (cfg_in == NULL) {
        set_err(err, err_cap, "cfg is NULL");
        return NULL;
    }
    const DmkEnvConfig *c = cfg_in;
    if (c->role != DMK_ROLE_STUDENT && c->role != DMK_ROLE_BOSS) {
        set_err(err, err_cap, "role must be 0 (student) or 1 (boss)");
        return NULL;
    }
    if (c->num_envs < 1 || c->num_envs > 65536) {
        set_err(err, err_cap, "num_envs out of range 1..65536");
        return NULL;
    }
    if (c->frame_skip < 1 || c->frame_skip > 600) {
        set_err(err, err_cap, "frame_skip out of range 1..600");
        return NULL;
    }
    if (c->max_ticks < 1) {
        set_err(err, err_cap, "max_ticks must be > 0");
        return NULL;
    }
    if (c->student_count < 0 || c->student_count > (int32_t)DEMO_MAX_STUDENTS) {
        set_err(err, err_cap, "student_count out of range 0..8");
        return NULL;
    }
    if (!(c->randomize >= 0.0f && c->randomize <= 1.0f)) {
        set_err(err, err_cap, "randomize must be in [0,1]");
        return NULL;
    }
    if (c->student_mix_permille < 0 || c->student_mix_permille > 1000) {
        set_err(err, err_cap, "student_mix_permille out of range 0..1000");
        return NULL;
    }
    if (c->override_count < 0 || c->override_count > DMK_MAX_OVERRIDES ||
        c->rand_key_count > DMK_MAX_RAND_KEYS) {
        set_err(err, err_cap, "override_count / rand_key_count too large");
        return NULL;
    }

    DmkEnv *env = (DmkEnv *)calloc(1, sizeof(DmkEnv));
    if (env == NULL) {
        set_err(err, err_cap, "out of memory");
        return NULL;
    }
    env->cfg = *c;
    env->A = c->role == DMK_ROLE_STUDENT ? DMK_STUDENT_AGENTS : 1;
    env->D = c->role == DMK_ROLE_STUDENT ? (int32_t)ai_student_obs_dim() : (int32_t)ai_boss_obs_dim();
    env->H = c->role == DMK_ROLE_STUDENT ? 1 : 3;
    env->L = c->role == DMK_ROLE_STUDENT ? AI_STUDENT_ACTIONS : DMK_BOSS_LOGITS;

    /* 基础配置：默认 -> 学生数/开关/截断 -> 覆盖参数（参考场地值）；随后才缩放（§3.2） */
    DemoConfig *b = &env->base_cfg;
    demo_config_init(b);
    if (c->student_count > 0) b->student_count = (uint32_t)c->student_count;
    b->ext.perks_enabled = c->perks_enabled ? 1 : 0;
    b->max_ticks = c->max_ticks;
    for (int32_t k = 0; k < c->override_count; ++k) {
        if (!demo_param_set(b, (uint32_t)c->override_index[k], c->override_value[k])) {
            char msg[128];
            snprintf(msg, sizeof(msg), "param override rejected: index %d value %g",
                     (int)c->override_index[k], (double)c->override_value[k]);
            set_err(err, err_cap, msg);
            free(env);
            return NULL;
        }
    }
    char verr[160];
    if (!demo_config_validate(b, verr, sizeof(verr))) {
        set_err(err, err_cap, verr);
        free(env);
        return NULL;
    }
    env->fallback_cfg = *b;
    if (!demo_config_set_field_size(&env->fallback_cfg, c->field_w, c->field_h)) {
        set_err(err, err_cap, "field size rejected for base config");
        free(env);
        return NULL;
    }
    if (c->rand_key_count < 0) {
        env->rand_count = default_rand_keys(env->rand_keys);
    } else {
        env->rand_count = c->rand_key_count;
        for (int32_t k = 0; k < c->rand_key_count; ++k) {
            if (demo_param_info((uint32_t)c->rand_keys[k]) == NULL || c->rand_keys[k] < 0) {
                set_err(err, err_cap, "rand_keys contains an invalid param index");
                free(env);
                return NULL;
            }
            env->rand_keys[k] = c->rand_keys[k];
        }
    }

    const size_t N = (size_t)c->num_envs, A = (size_t)env->A, D = (size_t)env->D, L = (size_t)env->L;
    env->slots = (EnvSlot *)calloc(N, sizeof(EnvSlot));
    env->obs = (float *)calloc(N * A * D, sizeof(float));
    env->final_obs = (float *)calloc(N * A * D, sizeof(float));
    env->rewards = (float *)calloc(N * A, sizeof(float));
    env->metrics = (float *)calloc(N * DMK_METRIC_COUNT, sizeof(float));
    env->alive = (uint8_t *)calloc(N * A, 1);
    env->final_alive = (uint8_t *)calloc(N * A, 1);
    env->mask = (uint8_t *)calloc(N * A * L, 1);
    env->dones = (uint8_t *)calloc(N, 1);
    env->truncated = (uint8_t *)calloc(N, 1);
    if (!env->slots || !env->obs || !env->final_obs || !env->rewards || !env->metrics || !env->alive ||
        !env->final_alive || !env->mask || !env->dones || !env->truncated) {
        set_err(err, err_cap, "out of memory");
        dmk_destroy(env);
        return NULL;
    }
    for (size_t e = 0; e < N; ++e) {
        env->slots[e].opponent = -1;
        env->slots[e].mix_permille = c->student_mix_permille;
    }
    env->boss_mix_on = 0;
    for (int32_t k = 0; k < BOSS_AI_PRESET_COUNT; ++k) env->boss_mix[k] = 0.0f;
    env->approach_w = c->role == DMK_ROLE_STUDENT ? DMK_DEFAULT_APPROACH_W : 0.0f;
    env->shaping_gamma = DMK_DEFAULT_SHAPING_GAMMA;
    dmk_reset(env, 0u);
    return env;
}

void dmk_destroy(void *p) {
    DmkEnv *env = (DmkEnv *)p;
    if (env == NULL) return;
    for (int i = 0; i < DMK_MAX_MODELS; ++i) free(env->models[i]);
    free(env->slots);
    free(env->obs);
    free(env->final_obs);
    free(env->rewards);
    free(env->metrics);
    free(env->alive);
    free(env->final_alive);
    free(env->mask);
    free(env->dones);
    free(env->truncated);
    free(env);
}

int32_t dmk_num_envs(const void *p) { return p ? ((const DmkEnv *)p)->cfg.num_envs : 0; }
int32_t dmk_max_agents(const void *p) { return p ? ((const DmkEnv *)p)->A : 0; }
int32_t dmk_obs_dim(const void *p) { return p ? ((const DmkEnv *)p)->D : 0; }
int32_t dmk_logit_count(const void *p) { return p ? ((const DmkEnv *)p)->L : 0; }

int32_t dmk_reset(void *p, uint64_t seed) {
    DmkEnv *env = (DmkEnv *)p;
    if (env == NULL) return 0;
    env->seed = seed;
    const int32_t N = env->cfg.num_envs;
    int ok = 1;
    memset(env->dones, 0, (size_t)N);
    memset(env->truncated, 0, (size_t)N);
    memset(env->rewards, 0, sizeof(float) * (size_t)N * env->A);
#pragma omp parallel for schedule(dynamic, 1) num_threads(resolve_threads(env)) reduction(&& : ok)
    for (int32_t e = 0; e < N; ++e) {
        EnvSlot *slot = &env->slots[e];
        slot->episode = 0u;
        slot->world_seed = mix3(seed, (uint64_t)e, 0u);
        slot->rng = mix3(seed ^ 0xA5A5A5A55A5A5A5Aull, (uint64_t)e, 0u);
        memset(&slot->last, 0, sizeof(slot->last));
        if (!start_episode(env, slot)) ok = 0;
        reset_slot_outputs(env, e);
    }
    return ok ? 1 : 0;
}

int32_t dmk_reset_one(void *p, int32_t i, uint64_t world_seed) {
    DmkEnv *env = (DmkEnv *)p;
    if (env == NULL || i < 0 || i >= env->cfg.num_envs) return 0;
    EnvSlot *slot = &env->slots[i];
    slot->episode = 0u;
    slot->world_seed = world_seed;
    slot->rng = mix3(world_seed ^ 0xA5A5A5A55A5A5A5Aull, 0x5EEDu, 0u);
    memset(&slot->last, 0, sizeof(slot->last));
    env->dones[i] = 0u;
    env->truncated[i] = 0u;
    if (!start_episode(env, slot)) return 0;
    reset_slot_outputs(env, i);
    return 1;
}

int32_t dmk_step(void *p, const int32_t *actions) {
    DmkEnv *env = (DmkEnv *)p;
    if (env == NULL || actions == NULL) return 0;
    const int32_t N = env->cfg.num_envs;
#pragma omp parallel for schedule(dynamic, 1) num_threads(resolve_threads(env))
    for (int32_t e = 0; e < N; ++e) {
        step_one(env, e, actions);
    }
    return 1;
}

const float *dmk_obs(const void *p) { return p ? ((const DmkEnv *)p)->obs : NULL; }
const uint8_t *dmk_alive(const void *p) { return p ? ((const DmkEnv *)p)->alive : NULL; }
const uint8_t *dmk_action_mask(const void *p) { return p ? ((const DmkEnv *)p)->mask : NULL; }
const float *dmk_rewards(const void *p) { return p ? ((const DmkEnv *)p)->rewards : NULL; }
const uint8_t *dmk_dones(const void *p) { return p ? ((const DmkEnv *)p)->dones : NULL; }
const uint8_t *dmk_truncated(const void *p) { return p ? ((const DmkEnv *)p)->truncated : NULL; }
const float *dmk_final_obs(const void *p) { return p ? ((const DmkEnv *)p)->final_obs : NULL; }
const uint8_t *dmk_final_alive(const void *p) { return p ? ((const DmkEnv *)p)->final_alive : NULL; }
const float *dmk_metrics(const void *p) { return p ? ((const DmkEnv *)p)->metrics : NULL; }

/* ---------------------------------------------------------------- 对手 */

static int models_equal(const AiModel *a, const AiModel *b) {
    return a->hash == b->hash && a->role == b->role && a->float_count == b->float_count &&
           a->obs_dim == b->obs_dim && a->logit_count == b->logit_count &&
           memcmp(a->hidden, b->hidden, sizeof(a->hidden)) == 0 &&
           memcmp(a->weights, b->weights, sizeof(float) * a->float_count) == 0;
}

int32_t dmk_set_opponent(void *p, const uint8_t *bytes, uint32_t size, const uint8_t *env_mask) {
    DmkEnv *env = (DmkEnv *)p;
    if (env == NULL) return 0;
    const int32_t N = env->cfg.num_envs;
    int32_t idx = -1;
    if (bytes != NULL) {
        AiModel *tmp = (AiModel *)malloc(sizeof(AiModel));
        if (tmp == NULL) return 0;
        ai_model_handle_clear(tmp);
        const uint32_t want_role = env->cfg.role == DMK_ROLE_STUDENT ? AI_MODEL_SLOT_BOSS : AI_MODEL_SLOT_STUDENT;
        if (!ai_model_parse(bytes, size, tmp) || tmp->role != want_role) {
            free(tmp);
            return 0;
        }
        for (int i = 0; i < DMK_MAX_MODELS; ++i) {
            if (env->models[i] != NULL && models_equal(env->models[i], tmp)) {
                idx = i;
                break;
            }
        }
        if (idx < 0) {
            /* 找空位：未被任何“不在本次改动范围内”的环境引用的表项 */
            int used[DMK_MAX_MODELS];
            memset(used, 0, sizeof(used));
            for (int32_t e = 0; e < N; ++e) {
                const int changing = env_mask == NULL || env_mask[e] != 0u;
                if (!changing && env->slots[e].opponent >= 0) used[env->slots[e].opponent] = 1;
            }
            for (int i = 0; i < DMK_MAX_MODELS; ++i) {
                if (!used[i]) {
                    idx = i;
                    break;
                }
            }
            if (idx < 0) {
                free(tmp);
                return 0;
            }
            /* 被替换的表项此刻没有任何环境在用（改动范围内的环境马上会改指向） */
            free(env->models[idx]);
            env->models[idx] = tmp;
            tmp = NULL;
        }
        free(tmp);
    }
    for (int32_t e = 0; e < N; ++e) {
        if (env_mask == NULL || env_mask[e] != 0u) {
            env->slots[e].opponent = idx;
            env->slots[e].boss_held_valid = 0;
        }
    }
    return 1;
}

int32_t dmk_set_env_mix(void *p, int32_t i, int32_t mix_permille) {
    DmkEnv *env = (DmkEnv *)p;
    if (env == NULL || i < 0 || i >= env->cfg.num_envs || mix_permille < 0 || mix_permille > 1000) return 0;
    env->slots[i].mix_permille = mix_permille;
    return 1;
}

/* ---------------------------------------------------------------- 任务 E2：对手混合与接近塑形 */

int32_t dmk_boss_preset_count(void) { return BOSS_AI_PRESET_COUNT; }
const char *dmk_boss_preset_name(int32_t id) { return boss_ai_tuning_preset_name(id); }

int32_t dmk_boss_preset_tuning(int32_t id, float *out5) {
    BossAiTuning t;
    const int32_t ok = boss_ai_tuning_preset(id, &t);
    if (out5 != NULL) {
        out5[0] = t.dodge_prob;
        out5[1] = (float)t.reaction_decisions;
        out5[2] = t.aim_noise_deg;
        out5[3] = t.move_noise;
        out5[4] = t.attack_rate;
    }
    return ok;
}

int32_t dmk_set_boss_mix(void *p, const float *weights, int32_t count) {
    DmkEnv *env = (DmkEnv *)p;
    if (env == NULL || count < 0 || count > BOSS_AI_PRESET_COUNT || (count > 0 && weights == NULL)) return 0;
    float w[BOSS_AI_PRESET_COUNT];
    float total = 0.0f;
    for (int32_t k = 0; k < BOSS_AI_PRESET_COUNT; ++k) {
        w[k] = k < count ? weights[k] : 0.0f;
        if (!isfinite(w[k]) || w[k] < 0.0f) return 0;
        total += w[k];
    }
    if (!isfinite(total)) return 0;
    for (int32_t k = 0; k < BOSS_AI_PRESET_COUNT; ++k) env->boss_mix[k] = w[k];
    env->boss_mix_on = total > 0.0f ? 1 : 0;
    return 1;
}

int32_t dmk_get_boss_mix(const void *p, float *out) {
    const DmkEnv *env = (const DmkEnv *)p;
    if (env == NULL || out == NULL) return 0;
    for (int32_t k = 0; k < BOSS_AI_PRESET_COUNT; ++k) out[k] = env->boss_mix_on ? env->boss_mix[k] : 0.0f;
    return env->boss_mix_on;
}

int32_t dmk_env_boss_preset(const void *p, int32_t i) {
    const DmkEnv *env = (const DmkEnv *)p;
    if (env == NULL || i < 0 || i >= env->cfg.num_envs) return -2;
    return env->slots[i].opponent >= 0 ? -1 : env->slots[i].boss_preset;
}

int32_t dmk_set_shaping(void *p, float approach_w, float gamma) {
    DmkEnv *env = (DmkEnv *)p;
    if (env == NULL || !isfinite(approach_w) || !(gamma > 0.0f && gamma <= 1.0f)) return 0;
    if (env->cfg.role != DMK_ROLE_STUDENT && approach_w != 0.0f) return 0;
    env->approach_w = approach_w;
    env->shaping_gamma = gamma;
    return 1;
}

int32_t dmk_get_shaping(const void *p, float *out2) {
    const DmkEnv *env = (const DmkEnv *)p;
    if (env == NULL || out2 == NULL) return 0;
    out2[0] = env->approach_w;
    out2[1] = env->shaping_gamma;
    return 1;
}

int32_t dmk_boss_debug(const void *p, int32_t i, float *xy2) {
    const DmkEnv *env = (const DmkEnv *)p;
    if (env == NULL || i < 0 || i >= env->cfg.num_envs) return -1;
    const World *w = &env->slots[i].world;
    if (xy2) {
        xy2[0] = w->boss.x;
        xy2[1] = w->boss.y;
    }
    return w->status == DEMO_STATUS_RUNNING ? 1 : 0;
}

int32_t dmk_episode_stats(const void *p, int32_t i, DmkEpisodeStats *out) {
    const DmkEnv *env = (const DmkEnv *)p;
    if (env == NULL || out == NULL || i < 0 || i >= env->cfg.num_envs) return 0;
    *out = env->slots[i].last;
    return 1;
}

const World *dmk_world(const void *p, int32_t i) {
    const DmkEnv *env = (const DmkEnv *)p;
    if (env == NULL || i < 0 || i >= env->cfg.num_envs) return NULL;
    return &env->slots[i].world;
}

int32_t dmk_agent_student(const void *p, int32_t i, int32_t a, int32_t *widx_out, uint32_t *id_out) {
    const DmkEnv *env = (const DmkEnv *)p;
    if (env == NULL || i < 0 || i >= env->cfg.num_envs || env->cfg.role != DMK_ROLE_STUDENT || a < 0 ||
        a >= DMK_STUDENT_AGENTS) {
        return 0;
    }
    const EnvSlot *slot = &env->slots[i];
    if (!env->alive[(size_t)i * env->A + (size_t)a] || slot->agent_widx[a] < 0) return 0;
    if (widx_out) *widx_out = slot->agent_widx[a];
    if (id_out) *id_out = slot->reported_id[a];
    return 1;
}

int32_t dmk_student_debug(const void *p, int32_t i, int32_t widx, float *xy4, uint32_t *id_out) {
    const DmkEnv *env = (const DmkEnv *)p;
    if (env == NULL || i < 0 || i >= env->cfg.num_envs || widx < 0 || widx >= (int32_t)DEMO_MAX_STUDENTS) {
        return -1;
    }
    const World *w = &env->slots[i].world;
    if ((uint32_t)widx >= w->student_count) return -1;
    const Actor *s = &w->students[widx];
    if (xy4) {
        xy4[0] = s->x;
        xy4[1] = s->y;
        xy4[2] = w->student_prev_x[widx];
        xy4[3] = w->student_prev_y[widx];
    }
    if (id_out) *id_out = (uint32_t)s->id;
    return s->alive ? 1 : 0;
}
