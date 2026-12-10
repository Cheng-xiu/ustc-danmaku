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

/* 任务 H2：按 perk_pref 选用的偏好表（下标 = BOSS_AI_PERK_PREF_*；0 即上面的原表）。
 * 进攻：快弹、深挖、加时、桃李满园、提前点名在前；生存：教学评估优秀（回血）、铁饭碗、教授步伐在前；
 * 经济：加课、挂科返点、扩招、调课（降课表费用）在前。 */
static const int32_t PERK_PREFERENCE_BY_PREF[BOSS_AI_PERK_PREF_COUNT][DEMO_PERK_COUNT] = {
    {2, 10, 0, 11, 8, 1, 3, 9, 4, 7, 6, 5},
    {8, 6, 7, 4, 3, 5, 0, 11, 1, 9, 10, 2},
    {2, 10, 9, 1, 0, 11, 3, 5, 8, 4, 6, 7},
    {0, 11, 1, 5, 3, 2, 10, 8, 9, 4, 6, 7},
};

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

static uint8_t pick_perk_table(const World *world, const int32_t *preference);

static uint8_t pick_perk(const World *world) {
    return pick_perk_table(world, PERK_PREFERENCE);
}

static uint8_t pick_perk_table(const World *world, const int32_t *preference) {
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
            if (preference[r] == id) {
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

static float move_position_cost(const World *world, int32_t cand, bool inertia, float cost, float pref_px);

/* 候选 cand（0..8）下的总代价，越小越好。pref_px 为与最近学生的期望距离（原脚本恒为 MOVE_PREF_DISTANCE_PX）。 */
static float move_cost(const World *world, int32_t cand, bool inertia, float pref_px) {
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
    return move_position_cost(world, cand, inertia, cost, pref_px);
}

/* move_cost 的后半段（任务 E2 拆出，运算顺序不变）：在已有的躲弹代价 cost 上依次累加
 * 终点贴墙惩罚、到最近学生的距离偏好与惯性奖励。任务 H2 把期望距离改为参数 pref_px（原脚本传常量 300，结果不变）。 */
static float move_position_cost(const World *world, int32_t cand, bool inertia, float cost, float pref_px) {
    const DemoConfig *cfg = &world->cfg;
    const float vx = MOVE_DIRS[cand][0] * cfg->boss_speed;
    const float vy = MOVE_DIRS[cand][1] * cfg->boss_speed;
    const float bx0 = world->boss.x;
    const float by0 = world->boss.y;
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
            float dev = d - pref_px;
            if (dev < 0.0f) {
                dev = -dev * 1.5f; /* 太近比太远更糟 */
            }
            cost += 0.35f * clampf(dev / pref_px, 0.0f, 1.5f);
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
        float cost = move_cost(world, c, c == previous, MOVE_PREF_DISTANCE_PX);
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

/* C8：净收益里的费用项（经济系统 v2，economy-v2-spec.md §8）。
 * 基础费部分 MU x c0 与改动前完全相同；递增费的溢价 (有效费用 − c0) 按能量稀缺度折算：
 *   溢价项 = MU x 溢价 x (上限 − 能量) / 上限。
 * 能量已满时继续攒能只会溢出，多付的溢价没有机会成本，折算为 0；能量越少越接近全额。
 * 若直接按有效费用全额计价，涨价后大量出招机会的净收益 <= 0，脚本 Boss 会在满能量、四招都付得起时
 * 长期空转，P2 评估测到的就成了“脚本拒绝出招”而不是经济规则本身。α=0 时溢价恒为 0，
 * 不进入分支，结果与改动前逐位相同。 */
static float attack_cost_term(const World *world, DemoPattern p) {
    const int32_t c0 = world->cfg.patterns[(int)p].cost;
    float term = ATTACK_MU * (float)c0;
    const int32_t premium = world_pattern_cost_now(world, p) - c0;
    if (premium > 0) {
        const int32_t emax = world_energy_max_now(world);
        int32_t room = emax - world->energy;
        if (room < 0) room = 0;
        if (emax > 0 && room > 0) {
            term += ATTACK_MU * (float)premium * ((float)room / (float)emax);
        }
    }
    return term;
}

/* 返回是否决定出招；*out_pattern 为 0..3，dir 为瞄准方向。
 * bias 为 NULL = 原脚本；非 NULL 时第 p 招的净收益为 bias[p] x S - MU x 费用（任务 H2 人格旋钮）。 */
static bool choose_attack_biased(const World *world, const float *bias, int32_t *out_pattern, float *out_dx,
                                 float *out_dy) {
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
        const float cost_term = attack_cost_term(world, (DemoPattern)p); /* C8 */
        for (uint32_t c = 0u; c < cand_n; ++c) {
            AttackPlan plan;
            DemoRejectReason reason = DEMO_REJECT_NONE;
            memset(&plan, 0, sizeof(plan));
            (void)attack_build_aim_plan(world, (DemoPattern)p, cand_x[c], cand_y[c], &plan, &reason);
            if (!plan.active) {
                continue; /* 几何不可行 */
            }
            const float gain = score_plan(world, &plan);
            const float value = (bias != NULL ? bias[p] * gain : gain) - cost_term;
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

static bool choose_attack(const World *world, int32_t *out_pattern, float *out_dx, float *out_dy) {
    return choose_attack_biased(world, NULL, out_pattern, out_dx, out_dy);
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

/* ================================================================ 可调强度（任务 E2，附加）
 *
 * 目的：学生训练只对原脚本 Boss 训练时，脚本 Boss 每 0.1 s 做一次完整的弹道外推躲避，学生直线弹几乎打不中
 * （AI 对局：脚本学生每 2 分钟 0.031 次），学生策略因此只学会躲。真人 Boss 远没有这么会躲，所以给脚本加几个
 * “拟人化”削弱旋钮，训练时按预设混合抽取对手。默认值 = 原脚本，boss_ai_choose 不受影响。
 *
 * 实现要点：
 *   - 默认 tuning 下与 decide_script 的随机数抽取完全相同（移动候选 9 次并列扰动），不多抽任何随机数；
 *     每个旋钮只在“偏离默认值”时才抽自己的随机数。test_ai_boss 逐 tick 对照 boss_ai_choose 与 _ex(默认)。
 *   - 只用 BossAiState.serial（SplitMix64），确定性不变；只用 + - * / 与 sqrtf，不用三角函数。
 */

#define BOSS_AI_PI 3.14159265358979f

void boss_ai_tuning_default(BossAiTuning *out) {
    if (out == NULL) {
        return;
    }
    out->dodge_prob = 1.0f;
    out->reaction_decisions = 0;
    out->aim_noise_deg = 0.0f;
    out->move_noise = 0.0f;
    out->attack_rate = 1.0f;
    for (int32_t p = 0; p < (int32_t)DEMO_PATTERN_COUNT; ++p) {
        out->skill_bias[p] = 1.0f;
    }
    out->perk_pref = BOSS_AI_PERK_PREF_DEFAULT;
    out->energy_gate = 0.0f;
    out->pref_distance_px = MOVE_PREF_DISTANCE_PX;
}

/* 夹紧到合法区间；NaN/Inf 当作默认值。in 为 NULL 时得到默认值。 */
static void tuning_sanitize(const BossAiTuning *in, BossAiTuning *out) {
    boss_ai_tuning_default(out);
    if (in == NULL) {
        return;
    }
    if (isfinite(in->dodge_prob)) {
        out->dodge_prob = clampf(in->dodge_prob, 0.0f, 1.0f);
    }
    out->reaction_decisions = in->reaction_decisions < 0 ? 0
                              : (in->reaction_decisions > BOSS_AI_MAX_REACTION ? BOSS_AI_MAX_REACTION
                                                                               : in->reaction_decisions);
    if (isfinite(in->aim_noise_deg)) {
        out->aim_noise_deg = clampf(in->aim_noise_deg, 0.0f, 90.0f);
    }
    if (isfinite(in->move_noise)) {
        out->move_noise = clampf(in->move_noise, 0.0f, 1.0f);
    }
    if (isfinite(in->attack_rate)) {
        out->attack_rate = clampf(in->attack_rate, 0.0f, 1.0f);
    }
    /* 任务 H2 附加字段 */
    for (int32_t p = 0; p < (int32_t)DEMO_PATTERN_COUNT; ++p) {
        if (isfinite(in->skill_bias[p])) {
            out->skill_bias[p] = clampf(in->skill_bias[p], 0.0f, BOSS_AI_SKILL_BIAS_MAX);
        }
    }
    out->perk_pref = (in->perk_pref >= 0 && in->perk_pref < BOSS_AI_PERK_PREF_COUNT) ? in->perk_pref
                                                                                       : BOSS_AI_PERK_PREF_DEFAULT;
    if (isfinite(in->energy_gate)) {
        out->energy_gate = clampf(in->energy_gate, 0.0f, 1.0f);
    }
    if (isfinite(in->pref_distance_px)) {
        out->pref_distance_px = clampf(in->pref_distance_px, 120.0f, 600.0f);
    }
}

/* 四招偏好乘子是否全为 1（全为 1 时出招评估走原路径）。 */
static bool skill_bias_is_default(const BossAiTuning *t) {
    for (int32_t p = 0; p < (int32_t)DEMO_PATTERN_COUNT; ++p) {
        if (t->skill_bias[p] != 1.0f) {
            return false;
        }
    }
    return true;
}

bool boss_ai_tuning_is_default(const BossAiTuning *tuning) {
    BossAiTuning t;
    tuning_sanitize(tuning, &t);
    return t.dodge_prob >= 1.0f && t.reaction_decisions == 0 && t.aim_noise_deg <= 0.0f &&
           t.move_noise <= 0.0f && t.attack_rate >= 1.0f && skill_bias_is_default(&t) &&
           t.perk_pref == BOSS_AI_PERK_PREF_DEFAULT && t.energy_gate <= 0.0f &&
           t.pref_distance_px == MOVE_PREF_DISTANCE_PX;
}

/* 预设表。意图：给学生训练一个“比原脚本更像真人”的 Boss 对手分布，覆盖从新手到原脚本的强度。
 * 数值是试验起点，按 AI 对局粗调（不是由真人数据拟合；没有真人 Boss 数据）：
 * 核心脚本学生（3 人首波）、默认配置、强化开、2 分钟截断、世界种子 2000001–2000064，
 * 每局 Boss 受击 / Boss 死亡局数（2026-12-09，danmaku_eval）：
 *   script  0.03 / 0     skilled 2.16 / 1     casual 4.48 / 17     novice 6.25 / 56（平均 79 s 死亡）
 *
 *   script  原脚本：每次决策都躲弹、无反应延迟、最优方向瞄准、可出招就评估。
 *   skilled 熟练玩家：97% 的决策做躲弹计算，瞄准偏差 ±6°，3% 决策乱走，
 *           可出招时每次决策 50% 概率出手（平均犹豫 0.1 s）。
 *   casual  普通玩家：93% 躲弹，±12°，6% 乱走，25% 出手（平均犹豫 0.3 s）。
 *   novice  新手：85% 躲弹，±20°，15% 乱走，12% 出手（平均犹豫约 0.7 s）。
 * “出手概率”是每 0.1 s 决策一次的伯努利概率：平均犹豫 = (1 - p) / p 个决策。
 * 反应延迟（reaction_decisions）预设里都是 0：粗调时单独设 1（0.1 s）就让脚本学生在 59/64 局打死 Boss，
 * 粒度太粗，只作为可调旋钮保留。躲弹概率也很敏感（单独 0.8 时 41/64 局 Boss 死亡），所以取值都靠近 1。 */
int32_t boss_ai_tuning_preset(int32_t id, BossAiTuning *out) {
    if (out == NULL) {
        return 0;
    }
    boss_ai_tuning_default(out);
    switch (id) {
        case BOSS_AI_PRESET_SCRIPT:
            return 1;
        case BOSS_AI_PRESET_SKILLED:
            out->dodge_prob = 0.97f;
            out->aim_noise_deg = 6.0f;
            out->move_noise = 0.03f;
            out->attack_rate = 0.5f;
            return 1;
        case BOSS_AI_PRESET_CASUAL:
            out->dodge_prob = 0.93f;
            out->aim_noise_deg = 12.0f;
            out->move_noise = 0.06f;
            out->attack_rate = 0.25f;
            return 1;
        case BOSS_AI_PRESET_NOVICE:
            out->dodge_prob = 0.85f;
            out->aim_noise_deg = 20.0f;
            out->move_noise = 0.15f;
            out->attack_rate = 0.12f;
            return 1;
        default:
            return 0;
    }
}

const char *boss_ai_tuning_preset_name(int32_t id) {
    static const char *const names[BOSS_AI_PRESET_COUNT] = {"script", "skilled", "casual", "novice"};
    return (id >= 0 && id < BOSS_AI_PRESET_COUNT) ? names[id] : NULL;
}

/* choose_move 的可调版：默认 tuning 下随机数抽取与 choose_move 完全相同。 */
static int32_t choose_move_tuned(const World *world, BossAiState *state, const BossAiTuning *t) {
    bool dodge = true;
    if (t->dodge_prob < 1.0f) {
        dodge = ai_rng_unit(state) < t->dodge_prob;
    }
    const int32_t previous = held_move_index(&state->held);
    int32_t best = 8;
    float best_cost = 0.0f;
    for (int32_t c = 0; c < 9; ++c) {
        float cost = dodge ? move_cost(world, c, c == previous, t->pref_distance_px)
                           : move_position_cost(world, c, c == previous, 0.0f, t->pref_distance_px); /* 不看学生弹 */
        cost += 0.002f * ai_rng_unit(state); /* 只用于打破并列 */
        if (c == 0 || cost < best_cost) {
            best = c;
            best_cost = cost;
        }
    }
    if (t->move_noise > 0.0f && ai_rng_unit(state) < t->move_noise) {
        best = (int32_t)(ai_rng_next(state) % 9u); /* 随机游走：9 选 1（含停） */
    }
    return best;
}

/* 反应延迟：把本次决定压入队列，返回 reaction_decisions 个决策之前的决定；队列未满时保持当前移动。 */
static int32_t delay_move(BossAiState *state, const BossAiTuning *t, int32_t move) {
    const int32_t r = t->reaction_decisions;
    if (r <= 0) {
        return move;
    }
    if (state->pending_count < 0 || state->pending_count > BOSS_AI_MAX_REACTION) {
        state->pending_count = 0;
    }
    int32_t applied = held_move_index(&state->held);
    while (state->pending_count >= r && state->pending_count > 0) {
        applied = state->pending_move[0];
        for (int32_t i = 1; i < state->pending_count; ++i) {
            state->pending_move[i - 1] = state->pending_move[i];
        }
        state->pending_count--;
    }
    state->pending_move[state->pending_count++] = (int8_t)move;
    if (applied < 0 || applied > 8) {
        applied = 8;
    }
    return applied;
}

/* 瞄准偏转：角度 a 在 ±aim_noise_deg 内均匀；用半角有理参数化 tan(a/2) ≈ a/2 构造精确的旋转
 * （实际转角 2·atan(a/2)，±20° 时约 ±19.8°），不调用三角函数。 */
static void perturb_aim(BossAiState *state, const BossAiTuning *t, float *dx, float *dy) {
    const float u = 2.0f * ai_rng_unit(state) - 1.0f;
    const float a = u * t->aim_noise_deg * (BOSS_AI_PI / 180.0f);
    const float h = 0.5f * a;
    const float den = 1.0f + h * h;
    const float c = (1.0f - h * h) / den;
    const float s = (2.0f * h) / den;
    const float x = *dx, y = *dy;
    *dx = c * x - s * y;
    *dy = s * x + c * y;
}

static void decide_script_tuned(const World *world, BossAiState *state, const BossAiTuning *t, BossInput *out) {
    int32_t move = choose_move_tuned(world, state, t);
    move = delay_move(state, t, move);
    boss_input_clear(out);
    out->move_x = MOVE_DIRS[move][0];
    out->move_y = MOVE_DIRS[move][1];
    bool consider = true;
    /* 任务 H2：能量门槛（不抽随机数）。未达门槛时本次决策不评估出招，也不抽出手签。 */
    if (t->energy_gate > 0.0f && (float)world->energy < t->energy_gate * (float)world_energy_max_now(world)) { /* E10 */
        consider = false;
    }
    if (consider && t->attack_rate < 1.0f) {
        bool any_available = false;
        for (int32_t p = 0; p < (int32_t)DEMO_PATTERN_COUNT; ++p) {
            if (world_pattern_available(world, (DemoPattern)p)) {
                any_available = true;
            }
        }
        /* 只在“有招可出”时抽签：犹豫从能出招的那一刻开始算 */
        consider = any_available && ai_rng_unit(state) < t->attack_rate;
    }
    int32_t pattern = 0;
    float dx = 0.0f, dy = 0.0f;
    const float *bias = skill_bias_is_default(t) ? NULL : t->skill_bias;
    if (consider && choose_attack_biased(world, bias, &pattern, &dx, &dy)) {
        if (t->aim_noise_deg > 0.0f) {
            perturb_aim(state, t, &dx, &dy);
        }
        out->attack_requested[pattern] = true;
        out->manual_aim = true;
        out->aim_dir_x = dx;
        out->aim_dir_y = dy;
    }
}

void boss_ai_choose_ex(const World *world, BossAiState *state, int32_t kind, const BossAiTuning *tuning,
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
    BossAiTuning t;
    tuning_sanitize(tuning, &t); /* 无副作用；提前到强化选择之前（任务 H2：强化偏好） */
    if (ext_out != NULL) {
        ext_out->perk_choice = t.perk_pref == BOSS_AI_PERK_PREF_DEFAULT
                                   ? pick_perk(world)
                                   : pick_perk_table(world, PERK_PREFERENCE_BY_PREF[t.perk_pref]);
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
        decide_script_tuned(world, state, &t, &decision);
    }
    *out = decision;
    /* 保持的只有移动；出招请求只在本决策 tick 发出一次。 */
    boss_input_clear(&state->held);
    state->held.move_x = decision.move_x;
    state->held.move_y = decision.move_y;
    state->cooldown = BOSS_AI_DECISION_TICKS - 1;
}

/* ================================================================ 人格预设（任务 H2，附加）
 *
 * 目的：让 AI Boss 对手在“风格”上可区分（出招组合、走位距离、强化取向），而不只是强弱不同。
 * 数值是试验起点，用 AI 对局的行为统计粗调（不是真人数据拟合）；统计表见 docs/final-sprint/ai-features.md。
 * skill_bias 顺序：桃李苑、课表、金矿、淋浴。 */
int32_t boss_ai_persona_preset(int32_t id, BossAiTuning *out) {
    if (out == NULL) {
        return 0;
    }
    boss_ai_tuning_default(out);
    switch (id) {
        case BOSS_AI_PERSONA_BRUTE:
            /* 莽夫：一有招就出、躲得少、贴近学生，偏便宜的桃李苑/金矿，强化选进攻。 */
            out->dodge_prob = 0.92f;
            out->aim_noise_deg = 10.0f;
            out->move_noise = 0.05f;
            out->attack_rate = 1.0f;
            out->skill_bias[DEMO_PATTERN_RING] = 2.0f;
            out->skill_bias[DEMO_PATTERN_COURSE] = 0.7f;
            out->skill_bias[DEMO_PATTERN_MINE] = 1.4f;
            out->skill_bias[DEMO_PATTERN_SHOWER] = 0.5f;
            out->perk_pref = BOSS_AI_PERK_PREF_OFFENSE;
            out->pref_distance_px = 190.0f;
            return 1;
        case BOSS_AI_PERSONA_CONTROL:
            /* 控场：偏课表封路与淋浴压场，中等躲避，保持中远距离。 */
            out->dodge_prob = 0.96f;
            out->aim_noise_deg = 6.0f;
            out->move_noise = 0.03f;
            out->attack_rate = 0.6f;
            out->skill_bias[DEMO_PATTERN_RING] = 0.5f;
            out->skill_bias[DEMO_PATTERN_COURSE] = 2.2f;
            out->skill_bias[DEMO_PATTERN_MINE] = 0.5f;
            out->skill_bias[DEMO_PATTERN_SHOWER] = 2.0f;
            out->pref_distance_px = 340.0f;
            return 1;
        case BOSS_AI_PERSONA_ACCOUNTANT:
            /* 精算：能量满才考虑出招、出手少而准，偏高费用高收益的淋浴/课表，强化选经济。 */
            out->dodge_prob = 0.97f;
            out->aim_noise_deg = 3.0f;
            out->move_noise = 0.02f;
            out->attack_rate = 0.5f;
            out->energy_gate = 1.0f;
            out->skill_bias[DEMO_PATTERN_RING] = 0.8f;
            out->skill_bias[DEMO_PATTERN_COURSE] = 1.3f;
            out->skill_bias[DEMO_PATTERN_MINE] = 0.6f;
            out->skill_bias[DEMO_PATTERN_SHOWER] = 1.6f;
            out->perk_pref = BOSS_AI_PERK_PREF_ECONOMY;
            return 1;
        case BOSS_AI_PERSONA_WELLNESS:
            /* 养生：每次都躲、远离学生、很少出手，强化选生存。 */
            out->dodge_prob = 1.0f;
            out->attack_rate = 0.2f;
            out->aim_noise_deg = 8.0f;
            out->perk_pref = BOSS_AI_PERK_PREF_SURVIVAL;
            out->pref_distance_px = 460.0f;
            return 1;
        case BOSS_AI_PERSONA_RING_FAN:
            /* 桃李控：几乎只放桃李苑，强化选进攻（含桃李满园）。 */
            out->dodge_prob = 0.95f;
            out->aim_noise_deg = 6.0f;
            out->move_noise = 0.03f;
            out->attack_rate = 0.7f;
            out->skill_bias[DEMO_PATTERN_RING] = 4.0f;
            out->skill_bias[DEMO_PATTERN_COURSE] = 0.3f;
            out->skill_bias[DEMO_PATTERN_MINE] = 0.3f;
            out->skill_bias[DEMO_PATTERN_SHOWER] = 0.3f;
            out->perk_pref = BOSS_AI_PERK_PREF_OFFENSE;
            out->pref_distance_px = 260.0f;
            return 1;
        case BOSS_AI_PERSONA_MINE_FAN:
            /* 金矿控：几乎只放金矿（追击），保持金矿安全距离以外的中距离。 */
            out->dodge_prob = 0.95f;
            out->aim_noise_deg = 6.0f;
            out->move_noise = 0.03f;
            out->attack_rate = 0.7f;
            out->skill_bias[DEMO_PATTERN_RING] = 0.3f;
            out->skill_bias[DEMO_PATTERN_COURSE] = 0.3f;
            out->skill_bias[DEMO_PATTERN_MINE] = 4.0f;
            out->skill_bias[DEMO_PATTERN_SHOWER] = 0.3f;
            out->pref_distance_px = 280.0f;
            return 1;
        case BOSS_AI_PERSONA_MASHER:
            /* 乱按：走位与瞄准都很随意，出手频繁但不讲究招式。 */
            out->dodge_prob = 0.95f;
            out->aim_noise_deg = 35.0f;
            out->move_noise = 0.3f;
            out->attack_rate = 0.6f;
            return 1;
        case BOSS_AI_PERSONA_BALANCED:
            /* 均衡：接近 skilled 强度预设，招式与强化都用原偏好。 */
            out->dodge_prob = 0.97f;
            out->aim_noise_deg = 6.0f;
            out->move_noise = 0.03f;
            out->attack_rate = 0.5f;
            return 1;
        default:
            return 0;
    }
}

const char *boss_ai_persona_name(int32_t id) {
    static const char *const names[BOSS_AI_PERSONA_COUNT] = {
        "brute", "control", "accountant", "wellness", "ring_fan", "mine_fan", "masher", "balanced"};
    return (id >= 0 && id < BOSS_AI_PERSONA_COUNT) ? names[id] : NULL;
}

const char *boss_ai_persona_label(int32_t id) {
    static const char *const labels[BOSS_AI_PERSONA_COUNT] = {
        "莽夫", "控场", "精算", "养生", "桃李控", "金矿控", "乱按", "均衡"};
    return (id >= 0 && id < BOSS_AI_PERSONA_COUNT) ? labels[id] : NULL;
}
