/* boss_ai.c - 脚本 Boss（手动瞄准版）与 NN Boss（契约 §3.7）
 *
 * 脚本策略概要：
 *   移动：9 个候选（八方向 + 停），对每个候选在 0.6 s 的视野内按 3 tick 步长外推 Boss 与每发
 *         学生弹的位置，惩罚擦碰/命中；叠加贴墙惩罚、与最近学生的距离偏好（既要够近能打到，
 *         又要保持 >= 金矿的 120 px 安全距离）、继续同方向的微小惯性与一个来自 BossAiState
 *         的极小随机扰动（只用于打破并列）。Boss 当前处于受击无敌期内的采样点不计入惩罚。
 *   出招：只在空闲且至少有一招买得起时评估。候选方向 = 16 个网格方向 + 指向每名存活学生 +
 *         指向存活学生重心；对每个（招式，方向）调用核心的纯几何工厂 attack_build_aim_plan
 *         建计划（几何不可行直接淘汰；不论能量够不够都评估），再用 pattern_aim_emit 取出各波
 *         的弹，按直线外推估计每名学生被命中的波数（含逼近时间折扣）得到预期收益 S。
 *         每招取最优方向，净收益 N = S - MU x 费用。全局最优招买得起就出；买不起时，只有
 *         买得起的次优招 N >= RHO x 最优 N 才先出，否则等能量（高费用招因此会在目标密集时被攒出）。
 *   强化：按固定偏好顺序在公开项里选最靠前者。
 * 只用 + - * / 与 sqrtf，不用三角函数。
 */
#include "boss_ai.h"

#include <math.h>
#include <string.h>

#include "attack.h"
#include "pattern_aim.h"

/* ---------------------------------------------------------------- 常量 */

#define MOVE_HORIZON_TICKS 36
#define MOVE_SAMPLE_STEP 3
#define MOVE_DODGE_MARGIN_PX 8.0f
#define MOVE_WALL_MARGIN_PX 70.0f
#define MOVE_PREF_DISTANCE_PX 300.0f
#define MOVE_MIN_COMFORT_PX 150.0f
#define MOVE_INERTIA_BONUS 0.03f

#define ATTACK_CAND_DIRS (AI_BOSS_AIM_ACTIONS + DEMO_MAX_STUDENTS + 1u)
#ifndef ATTACK_MU
#define ATTACK_MU 0.025f                /* 每点能量折合的收益（预期“学生击倒进度”） */
#endif
#ifndef ATTACK_RHO
#define ATTACK_RHO 0.85f                /* 买不起最优招时，次优招至少要达到最优净收益的这一比例 */
#endif
#define ATTACK_ARRIVAL_DISCOUNT 0.30f   /* 命中到达时间（秒）折扣系数 */
#define ATTACK_KILL_BONUS 0.5f

/* 强化偏好：越靠前越想要。覆盖 12 个 id。 */
static const int32_t PERK_PREFERENCE[DEMO_PERK_COUNT] = {2, 10, 0, 11, 8, 1, 3, 9, 4, 7, 6, 5};

/* 8 方向与 student_bot 的 BOT_DIRS 同序（ai_boss_action_decode 的移动编码）。 */
static const float MOVE_DIRS[9][2] = {
    { 1.0f, 0.0f},
    { 0.70710678f, 0.70710678f},
    { 0.0f, 1.0f},
    {-0.70710678f, 0.70710678f},
    {-1.0f, 0.0f},
    {-0.70710678f, -0.70710678f},
    { 0.0f, -1.0f},
    { 0.70710678f, -0.70710678f},
    { 0.0f, 0.0f}
};

/* ---------------------------------------------------------------- RNG（SplitMix64） */

static uint64_t ai_rng_next(BossAiState *state) {
    uint64_t z = (state->serial += UINT64_C(0x9E3779B97F4A7C15));
    z = (z ^ (z >> 30)) * UINT64_C(0xBF58476D1CE4E5B9);
    z = (z ^ (z >> 27)) * UINT64_C(0x94D049BB133111EB);
    return z ^ (z >> 31);
}

static float ai_rng_unit(BossAiState *state) {
    return (float)(ai_rng_next(state) >> 40) * (1.0f / 16777216.0f); /* [0,1) */
}

void boss_ai_init(BossAiState *state, uint64_t seed) {
    if (state == NULL) {
        return;
    }
    memset(state, 0, sizeof(*state));
    boss_input_clear(&state->held);
    state->cooldown = 0;
    state->serial = seed;
}

/* ---------------------------------------------------------------- 工具 */

static float boss_hit_radius(const DemoConfig *cfg) {
    return cfg->boss_hit_radius_equals_body ? cfg->boss_radius : cfg->boss_hit_radius;
}

static float clampf(float v, float lo, float hi) {
    return v < lo ? lo : (v > hi ? hi : v);
}

/* ---------------------------------------------------------------- 强化选择 */

static uint8_t pick_perk(const World *world) {
    if (world->ext.perk_offer_open == 0) {
        return 0u;
    }
    int32_t best_rank = 1000;
    uint8_t best_choice = 0u;
    for (int32_t slot = 0; slot < (int32_t)DEMO_PERK_OFFER_SIZE; ++slot) {
        const int32_t id = world->ext.perk_offer[slot];
        if (id < 0 || id >= (int32_t)DEMO_PERK_COUNT) {
            continue;
        }
        int32_t rank = 999;
        for (int32_t r = 0; r < (int32_t)DEMO_PERK_COUNT; ++r) {
            if (PERK_PREFERENCE[r] == id) {
                rank = r;
                break;
            }
        }
        if (rank < best_rank) {
            best_rank = rank;
            best_choice = (uint8_t)(slot + 1);
        }
    }
    return best_choice != 0u ? best_choice : 1u;
}

/* ---------------------------------------------------------------- 移动 */

/* 候选 cand（0..8）下的总代价，越小越好。 */
static float move_cost(const World *world, int32_t cand, bool inertia) {
    const DemoConfig *cfg = &world->cfg;
    const float vx = MOVE_DIRS[cand][0] * cfg->boss_speed;
    const float vy = MOVE_DIRS[cand][1] * cfg->boss_speed;
    const float bx0 = world->boss.x;
    const float by0 = world->boss.y;
    const float hit_r = boss_hit_radius(cfg);
    const int32_t invuln = world->boss.invuln_ticks;
    float cost = 0.0f;

    for (uint32_t k = 0u; k < world->pool.capacity && k < DEMO_MAX_PROJECTILES; ++k) {
        const Projectile *p = &world->pool.items[k];
        if (!p->active || p->faction != DEMO_FACTION_STUDENT) {
            continue;
        }
        const float need = hit_r + p->radius + MOVE_DODGE_MARGIN_PX;
        const float hit_need = hit_r + p->radius;
        float worst = 0.0f;
        for (int32_t t_tick = 0; t_tick <= MOVE_HORIZON_TICKS; t_tick += MOVE_SAMPLE_STEP) {
            if (t_tick < invuln) {
                continue; /* 受击无敌期内的采样点不计 */
            }
            const float t = (float)t_tick / (float)DEMO_TICKS_PER_SECOND;
            const float bx = clampf(bx0 + vx * t, cfg->boss_move_min_x, cfg->boss_move_max_x);
            const float by = clampf(by0 + vy * t, cfg->boss_move_min_y, cfg->boss_move_max_y);
            const float dx = bx - (p->x + p->vx * t);
            const float dy = by - (p->y + p->vy * t);
            const float d2 = dx * dx + dy * dy;
            if (d2 >= need * need) {
                continue;
            }
            const float urgency = 1.2f - 0.6f * ((float)t_tick / (float)MOVE_HORIZON_TICKS);
            float severity;
            if (d2 < hit_need * hit_need) {
                severity = 4.0f * urgency;
            } else {
                const float d = sqrtf(d2);
                severity = urgency * (need - d) / (need - hit_need);
            }
            if (severity > worst) {
                worst = severity;
            }
        }
        cost += worst;
    }
    cost *= 10.0f;

    /* 终点（约 0.4 s 后）的位置：贴墙惩罚与到最近学生的距离偏好 */
    {
        const float t = 0.4f;
        const float ex = clampf(bx0 + vx * t, cfg->boss_move_min_x, cfg->boss_move_max_x);
        const float ey = clampf(by0 + vy * t, cfg->boss_move_min_y, cfg->boss_move_max_y);
        float wall = ex;
        if (cfg->field_w - ex < wall) {
            wall = cfg->field_w - ex;
        }
        if (ey < wall) {
            wall = ey;
        }
        if (cfg->field_h - ey < wall) {
            wall = cfg->field_h - ey;
        }
        if (wall < MOVE_WALL_MARGIN_PX) {
            cost += 0.8f * (MOVE_WALL_MARGIN_PX - wall) / MOVE_WALL_MARGIN_PX;
        }
        float best_d2 = -1.0f;
        for (uint32_t i = 0u; i < world->student_count && i < DEMO_MAX_STUDENTS; ++i) {
            if (!world->students[i].alive) {
                continue;
            }
            const float dx = world->students[i].x - ex;
            const float dy = world->students[i].y - ey;
            const float d2 = dx * dx + dy * dy;
            if (best_d2 < 0.0f || d2 < best_d2) {
                best_d2 = d2;
            }
        }
        if (best_d2 >= 0.0f) {
            const float d = sqrtf(best_d2);
            float dev = d - MOVE_PREF_DISTANCE_PX;
            if (dev < 0.0f) {
                dev = -dev * 1.5f; /* 太近比太远更糟 */
            }
            cost += 0.35f * clampf(dev / MOVE_PREF_DISTANCE_PX, 0.0f, 1.5f);
            if (d < MOVE_MIN_COMFORT_PX) {
                cost += 0.5f;
            }
        }
    }
    if (inertia) {
        cost -= MOVE_INERTIA_BONUS;
    }
    return cost;
}

static int32_t held_move_index(const BossInput *held) {
    for (int32_t i = 0; i < 9; ++i) {
        if (held->move_x == MOVE_DIRS[i][0] && held->move_y == MOVE_DIRS[i][1]) {
            return i;
        }
    }
    return 8;
}

static int32_t choose_move(const World *world, BossAiState *state) {
    const int32_t previous = held_move_index(&state->held);
    int32_t best = 8;
    float best_cost = 0.0f;
    for (int32_t c = 0; c < 9; ++c) {
        float cost = move_cost(world, c, c == previous);
        cost += 0.002f * ai_rng_unit(state); /* 只用于打破并列 */
        if (c == 0 || cost < best_cost) {
            best = c;
            best_cost = cost;
        }
    }
    return best;
}

/* ---------------------------------------------------------------- 出招评估 */

/* 一个计划对当前（静止近似的）学生分布的预期收益。 */
static float score_plan(const World *world, const AttackPlan *plan) {
    const DemoConfig *cfg = &world->cfg;
    ProjectileSpawnBuffer buf;
    float dmg[DEMO_MAX_STUDENTS];
    int32_t seen_due[32];
    int32_t seen = 0;
    memset(dmg, 0, sizeof(dmg));

    const int32_t waves = plan->wave_count < 32 ? plan->wave_count : 32;
    for (int32_t w = 0; w < waves; ++w) {
        const int32_t due = (int32_t)(plan->wave_tick[w] + 0.5f);
        bool duplicate = false;
        for (int32_t j = 0; j < seen; ++j) {
            if (seen_due[j] == due) {
                duplicate = true;
            }
        }
        if (duplicate || due < 0) {
            continue;
        }
        seen_due[seen++] = due;
        spawn_buffer_init(&buf);
        if (!pattern_aim_emit(plan, cfg, (uint32_t)due, &buf)) {
            continue;
        }
        int32_t life_ticks = plan->active_ticks - due; /* 攻击结束清弹 */
        if (cfg->boss_bullet_clear_on_attack_end <= 0 || life_ticks > plan->manual_bullet_lifetime_ticks) {
            life_ticks = plan->manual_bullet_lifetime_ticks;
        }
        if (life_ticks < 1) {
            life_ticks = 1;
        }
        const float life_s = (float)life_ticks / (float)DEMO_TICKS_PER_SECOND;
        for (uint32_t i = 0u; i < world->student_count && i < DEMO_MAX_STUDENTS; ++i) {
            const Actor *st = &world->students[i];
            if (!st->alive) {
                continue;
            }
            int32_t count = 0;
            float t_first = 1.0e9f;
            for (uint32_t b = 0u; b < buf.count; ++b) {
                const Projectile *p = &buf.spec[b];
                const float vv = p->vx * p->vx + p->vy * p->vy;
                if (!(vv > 1e-6f)) {
                    continue;
                }
                const float rx = st->x - p->x;
                const float ry = st->y - p->y;
                float t = (rx * p->vx + ry * p->vy) / vv;
                if (t < 0.0f) {
                    t = 0.0f;
                } else if (t > life_s) {
                    t = life_s;
                }
                const float mx = rx - p->vx * t;
                const float my = ry - p->vy * t;
                const float reach = st->radius + p->radius;
                if (mx * mx + my * my < reach * reach) {
                    ++count;
                    if (t < t_first) {
                        t_first = t;
                    }
                }
            }
            if (count > 0) {
                float weight = count >= 2 ? 1.0f : 0.5f;
                const float arrive = ((float)plan->windup_ticks + (float)due) /
                                         (float)DEMO_TICKS_PER_SECOND + t_first;
                weight /= 1.0f + ATTACK_ARRIVAL_DISCOUNT * arrive;
                dmg[i] += weight;
            }
        }
    }
    float score = 0.0f;
    for (uint32_t i = 0u; i < world->student_count && i < DEMO_MAX_STUDENTS; ++i) {
        const Actor *st = &world->students[i];
        if (!st->alive || st->hp <= 0) {
            continue;
        }
        const float hp = (float)st->hp;
        const float d = dmg[i] > hp ? hp : dmg[i];
        score += d / hp;
        if (dmg[i] >= 0.9f * hp) {
            score += ATTACK_KILL_BONUS;
        }
    }
    return score;
}

/* 返回是否决定出招；*out_pattern 为 0..3，dir 为瞄准方向。 */
static bool choose_attack(const World *world, int32_t *out_pattern, float *out_dx, float *out_dy) {
    const DemoConfig *cfg = &world->cfg;
    float cand_x[ATTACK_CAND_DIRS];
    float cand_y[ATTACK_CAND_DIRS];
    uint32_t cand_n = 0u;
    bool any_available = false;
    for (int32_t p = 0; p < (int32_t)DEMO_PATTERN_COUNT; ++p) {
        if (world_pattern_available(world, (DemoPattern)p)) {
            any_available = true;
        }
    }
    if (!any_available) {
        return false;
    }
    for (int32_t k = 0; k < AI_BOSS_AIM_ACTIONS; ++k) {
        ai_aim_direction(k, &cand_x[cand_n], &cand_y[cand_n]);
        ++cand_n;
    }
    float cx = 0.0f, cy = 0.0f;
    uint32_t alive = 0u;
    for (uint32_t i = 0u; i < world->student_count && i < DEMO_MAX_STUDENTS; ++i) {
        const Actor *st = &world->students[i];
        if (!st->alive) {
            continue;
        }
        ++alive;
        cx += st->x;
        cy += st->y;
        const float dx = st->x - world->boss.x;
        const float dy = st->y - world->boss.y;
        const float len = sqrtf(dx * dx + dy * dy);
        if (len > 1.0f) {
            cand_x[cand_n] = dx / len;
            cand_y[cand_n] = dy / len;
            ++cand_n;
        }
    }
    if (alive == 0u) {
        return false;
    }
    {
        const float dx = cx / (float)alive - world->boss.x;
        const float dy = cy / (float)alive - world->boss.y;
        const float len = sqrtf(dx * dx + dy * dy);
        if (len > 1.0f && cand_n < ATTACK_CAND_DIRS) {
            cand_x[cand_n] = dx / len;
            cand_y[cand_n] = dy / len;
            ++cand_n;
        }
    }

    /* 对每一招取最优方向（不论能量够不够：纯几何工厂只看几何），净收益 N = 预期收益 - MU x 费用。
     * 全局最优招若买得起就出；买不起时，只有“买得起的次优招净收益 >= RHO x 全局最优”才先出，
     * 否则等能量（这样淋浴/课表这类高费用招在目标密集时才会被攒出来）。 */
    float best_value[DEMO_PATTERN_COUNT];
    float best_dx[DEMO_PATTERN_COUNT], best_dy[DEMO_PATTERN_COUNT];
    bool has[DEMO_PATTERN_COUNT];
    for (int32_t p = 0; p < (int32_t)DEMO_PATTERN_COUNT; ++p) {
        has[p] = false;
        best_value[p] = 0.0f;
        best_dx[p] = best_dy[p] = 0.0f;
        const float cost_term = ATTACK_MU * (float)cfg->patterns[p].cost;
        for (uint32_t c = 0u; c < cand_n; ++c) {
            AttackPlan plan;
            DemoRejectReason reason = DEMO_REJECT_NONE;
            memset(&plan, 0, sizeof(plan));
            (void)attack_build_aim_plan(world, (DemoPattern)p, cand_x[c], cand_y[c], &plan, &reason);
            if (!plan.active) {
                continue; /* 几何不可行 */
            }
            const float value = score_plan(world, &plan) - cost_term;
            if (!has[p] || value > best_value[p]) {
                has[p] = true;
                best_value[p] = value;
                best_dx[p] = cand_x[c];
                best_dy[p] = cand_y[c];
            }
        }
    }
    int32_t top = -1;
    for (int32_t p = 0; p < (int32_t)DEMO_PATTERN_COUNT; ++p) {
        if (has[p] && best_value[p] > 0.0f && (top < 0 || best_value[p] > best_value[top])) {
            top = p;
        }
    }
    if (top < 0) {
        return false;
    }
    int32_t pick = -1;
    if (world_pattern_available(world, (DemoPattern)top)) {
        pick = top;
    } else {
        for (int32_t p = 0; p < (int32_t)DEMO_PATTERN_COUNT; ++p) {
            if (p != top && has[p] && world_pattern_available(world, (DemoPattern)p) &&
                best_value[p] >= ATTACK_RHO * best_value[top] &&
                (pick < 0 || best_value[p] > best_value[pick])) {
                pick = p;
            }
        }
    }
    if (pick < 0) {
        return false;
    }
    *out_pattern = pick;
    *out_dx = best_dx[pick];
    *out_dy = best_dy[pick];
    return true;
}

/* ---------------------------------------------------------------- 决策 */

static void decide_script(const World *world, BossAiState *state, BossInput *out) {
    const int32_t move = choose_move(world, state);
    boss_input_clear(out);
    out->move_x = MOVE_DIRS[move][0];
    out->move_y = MOVE_DIRS[move][1];
    int32_t pattern = 0;
    float dx = 0.0f, dy = 0.0f;
    if (choose_attack(world, &pattern, &dx, &dy)) {
        out->attack_requested[pattern] = true;
        out->manual_aim = true;
        out->aim_dir_x = dx;
        out->aim_dir_y = dy;
    }
}

static bool decide_nn(const World *world, BossInput *out) {
    float obs[AI_BOSS_OBS_DIM];
    float logits[AI_MODEL_MAX_LOGITS];
    uint8_t mask[AI_BOSS_SKILL_ACTIONS];
    if (!ai_model_ready(AI_MODEL_SLOT_BOSS) || ai_model_obs_dim(AI_MODEL_SLOT_BOSS) != AI_BOSS_OBS_DIM ||
        ai_model_logit_count(AI_MODEL_SLOT_BOSS) > AI_MODEL_MAX_LOGITS) {
        return false;
    }
    ai_boss_features(world, obs);
    if (!ai_model_forward(AI_MODEL_SLOT_BOSS, obs, logits)) {
        return false;
    }
    const int32_t move = ai_argmax(logits, AI_BOSS_MOVE_ACTIONS);
    /* 出招头：先按可用位屏蔽，再取 argmax（不出招恒可选，故总有结果） */
    ai_boss_skill_mask(world, mask);
    const float *skill_logits = logits + AI_BOSS_MOVE_ACTIONS;
    int32_t skill = 0; /* mask[0] 恒为 1，故不出招始终可选 */
    for (int32_t s = 1; s < AI_BOSS_SKILL_ACTIONS; ++s) {
        if (mask[s] != 0u && skill_logits[s] > skill_logits[skill]) {
            skill = s;
        }
    }
    const int32_t aim = ai_argmax(logits + AI_BOSS_MOVE_ACTIONS + AI_BOSS_SKILL_ACTIONS,
                                  AI_BOSS_AIM_ACTIONS);
    ai_boss_action_decode(move, skill, aim, out);
    return true;
}

void boss_ai_choose(const World *world, BossAiState *state, int32_t kind,
                    BossInput *out, DemoExtInput *ext_out) {
    if (ext_out != NULL) {
        memset(ext_out, 0, sizeof(*ext_out));
    }
    if (out == NULL) {
        return;
    }
    boss_input_clear(out);
    if (world == NULL || state == NULL) {
        return;
    }
    if (ext_out != NULL) {
        ext_out->perk_choice = pick_perk(world);
    }
    if (world->status != DEMO_STATUS_RUNNING) {
        return;
    }
    if (state->cooldown > 0) {
        state->cooldown--;
        out->move_x = state->held.move_x;
        out->move_y = state->held.move_y;
        return;
    }
    BossInput decision;
    boss_input_clear(&decision);
    if (!(kind == BOSS_AI_KIND_NN && decide_nn(world, &decision))) {
        decide_script(world, state, &decision);
    }
    *out = decision;
    /* 保持的只有移动；出招请求只在本决策 tick 发出一次。 */
    boss_input_clear(&state->held);
    state->held.move_x = decision.move_x;
    state->held.move_y = decision.move_y;
    state->cooldown = BOSS_AI_DECISION_TICKS - 1;
}
