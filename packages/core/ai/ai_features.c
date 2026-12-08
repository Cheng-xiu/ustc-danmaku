/* ai_features.c - 学生/Boss 特征提取与动作解码（契约 §3.7，AI_FEATURE_VERSION 1）
 *
 * 约束：
 *   - 只读公开信息；不读 world_rng/bot_rng/explore_rng/perk_rng，不读未来波次几何；
 *   - 纯函数，不写任何全局状态（可并行）；
 *   - 浮点只用 + - * / sqrtf fabsf，不用三角/指数函数；
 *   - 每个输出统一夹紧到 [-1,1]，NaN 视为 0。
 */
#include "ai_features.h"

#include <math.h>
#include <string.h>

#include "param_table.h"
#include "student_fire.h"

/* ---------------------------------------------------------------- 维度自检 */

#define S_SELF 10u
#define S_BOSS 9u
#define S_ATTACK 12u
#define S_PEERS 2u
#define S_PEER_STRIDE 3u
#define S_WORLD 3u
_Static_assert(S_SELF + S_BOSS + S_ATTACK + AI_STUDENT_THREAT_SLOTS * AI_THREAT_STRIDE +
                   S_PEERS * S_PEER_STRIDE + S_WORLD + AI_COND_DIM == AI_STUDENT_OBS_DIM,
               "student obs dim mismatch");

#define B_SELF 9u
#define B_ATTACK 12u
#define B_WAVE 7u
#define B_STUDENT_STRIDE 8u
#define B_PERKS DEMO_PERK_COUNT
_Static_assert(B_SELF + B_ATTACK + B_WAVE + AI_BOSS_STUDENT_SLOTS * B_STUDENT_STRIDE +
                   AI_BOSS_THREAT_SLOTS * AI_THREAT_STRIDE + B_PERKS + AI_COND_DIM ==
                   AI_BOSS_OBS_DIM,
               "boss obs dim mismatch");

/* 与 student_bot.c 的 BOT_DIRS 完全相同（0/45/.../315 度，常量表，避免三角函数）。 */
static const float AI_DIRS[8][2] = {
    { 1.0f, 0.0f},
    { 0.70710678f, 0.70710678f},
    { 0.0f, 1.0f},
    {-0.70710678f, 0.70710678f},
    {-1.0f, 0.0f},
    {-0.70710678f, -0.70710678f},
    { 0.0f, -1.0f},
    { 0.70710678f, -0.70710678f}
};

/* 22.5 度步进的 16 个瞄准方向（0 = +x，k 增大朝 +y）。 */
static const float AI_AIMS[AI_BOSS_AIM_ACTIONS][2] = {
    { 1.0f, 0.0f},
    { 0.92387953f, 0.38268343f},
    { 0.70710678f, 0.70710678f},
    { 0.38268343f, 0.92387953f},
    { 0.0f, 1.0f},
    {-0.38268343f, 0.92387953f},
    {-0.70710678f, 0.70710678f},
    {-0.92387953f, 0.38268343f},
    {-1.0f, 0.0f},
    {-0.92387953f, -0.38268343f},
    {-0.70710678f, -0.70710678f},
    {-0.38268343f, -0.92387953f},
    { 0.0f, -1.0f},
    { 0.38268343f, -0.92387953f},
    { 0.70710678f, -0.70710678f},
    { 0.92387953f, -0.38268343f}
};

/* 配置条件块使用的参数表下标。参数表“只追加不重排”，下标即 ID；
 * 键名同时记录，由 tests/test_ai_features.c 逐项核对，防止参数表变动后静默错位。 */
typedef struct CondParam {
    int32_t index;
    const char *key;
} CondParam;

static const CondParam COND_PARAMS[AI_COND_DIM] = {
    {3, "ring.bullet_speed"},
    {11, "course.bullet_speed"},
    {21, "mine.bullet_speed"},
    {30, "shower.bullet_speed"},
    {0, "ring.cost"},
    {8, "course.cost"},
    {18, "mine.cost"},
    {27, "shower.cost"},
    {37, "boss.speed"},
    {36, "boss.hp"},
    {40, "student.speed"},
    {39, "student.hp"},
    {41, "student.fire_interval_ticks"},
    {42, "student.bullet_speed"},
    {45, "energy.regen_per_sec"},
    {43, "energy.max"}
};

/* ---------------------------------------------------------------- 小工具 */

#define THREAT_MAX_TCA_SEC 2.0f      /* 只考虑 2 秒内逼近的弹 */
#define THREAT_MAX_MISS_PX 160.0f    /* 脱靶距离超过它的弹视为无威胁 */
#define THREAT_VEL_NORM 600.0f       /* 相对速度归一化（px/s），与参数表弹速上界同量级 */
#define WALL_NORM_PX 240.0f

static float clamp_unit(float v) {
    if (v != v) {
        return 0.0f;
    }
    if (v > 1.0f) {
        return 1.0f;
    }
    if (v < -1.0f) {
        return -1.0f;
    }
    return v;
}

static float ratio(float num, float den) {
    if (!(den > 1e-6f)) {
        return 0.0f;
    }
    return clamp_unit(num / den);
}

static void put(float *out, uint32_t *n, float v) {
    out[*n] = clamp_unit(v);
    *n += 1u;
}

/* 由“上一 tick 起点位置”推出的速度分量（归一化到 [-1,1]）。
 * 核心只在每个 tick 开头刷新 student_prev_x/y，而波次与增援出生发生在 tick 末尾，因此出生后的
 * 第一次取特征会读到该下标上一名学生的旧位置，得到远超一个 tick 最大步长的“位移”。
 * 合法位移不会超过 max_speed / 60（斜向已归一化）；超过 2 倍视为刚出生或传送，速度记 0。 */
static float step_velocity(float cur, float prev, float other_cur, float other_prev,
                           float max_speed, float tick_rate) {
    if (!(max_speed > 1e-6f)) {
        return 0.0f;
    }
    const float dx = cur - prev;
    const float dy = other_cur - other_prev;
    const float max_step = 2.0f * max_speed / tick_rate;
    if (dx * dx + dy * dy > max_step * max_step) {
        return 0.0f;
    }
    return dx * tick_rate / max_speed;
}

static uint32_t alive_count(const World *world) {
    uint32_t n = 0u;
    for (uint32_t i = 0u; i < world->student_count && i < DEMO_MAX_STUDENTS; ++i) {
        if (world->students[i].alive) {
            ++n;
        }
    }
    return n;
}

/* ---------------------------------------------------------------- 配置条件块 */

int32_t ai_cond_param_index(uint32_t i) {
    return i < AI_COND_DIM ? COND_PARAMS[i].index : -1;
}

const char *ai_cond_param_key(uint32_t i) {
    return i < AI_COND_DIM ? COND_PARAMS[i].key : NULL;
}

void ai_cond_features(const DemoConfig *cfg, float *out) {
    for (uint32_t i = 0u; i < AI_COND_DIM; ++i) {
        const DemoParamInfo *info = demo_param_info((uint32_t)COND_PARAMS[i].index);
        float v = 0.0f;
        if (cfg != NULL && info != NULL) {
            const float lo = info->tune_min;
            const float hi = info->tune_max;
            const float cur = demo_param_get(cfg, (uint32_t)COND_PARAMS[i].index);
            v = (hi > lo) ? 2.0f * (cur - lo) / (hi - lo) - 1.0f : 0.0f;
        }
        out[i] = clamp_unit(v);
    }
}

/* ---------------------------------------------------------------- 威胁弹 */

typedef struct Threat {
    float tca;  /* 最近逼近时间（秒） */
    float miss; /* 最近逼近时脱靶距离（px） */
    float rx, ry; /* 弹相对观察者的位置 */
    float vx, vy; /* 弹速度（px/s，目标静止） */
} Threat;

/* 按“最近逼近时间”升序保留前 cap 发正在逼近的指定阵营弹。同 tca 时先出现者在前
 * （弹池下标小者），因此结果完全由池内容决定。返回保留的数量。 */
static uint32_t collect_threats(const World *world, DemoFaction faction, float ox, float oy,
                                Threat *out, uint32_t cap) {
    uint32_t n = 0u;
    for (uint32_t k = 0u; k < world->pool.capacity && k < DEMO_MAX_PROJECTILES; ++k) {
        const Projectile *p = &world->pool.items[k];
        if (!p->active || p->faction != faction) {
            continue;
        }
        const float rx = p->x - ox;
        const float ry = p->y - oy;
        const float vv = p->vx * p->vx + p->vy * p->vy;
        if (!(vv > 1e-6f)) {
            continue;
        }
        const float rv = rx * p->vx + ry * p->vy;
        if (!(rv < 0.0f)) {
            continue; /* 已经在远离 */
        }
        const float tca = -rv / vv;
        if (!(tca <= THREAT_MAX_TCA_SEC)) {
            continue;
        }
        const float mx = rx + p->vx * tca;
        const float my = ry + p->vy * tca;
        const float miss = sqrtf(mx * mx + my * my);
        if (!(miss <= THREAT_MAX_MISS_PX)) {
            continue;
        }
        /* 插入有序数组（升序，稳定）。 */
        uint32_t pos = n;
        while (pos > 0u && out[pos - 1u].tca > tca) {
            --pos;
        }
        if (pos >= cap) {
            continue;
        }
        uint32_t last = (n < cap) ? n : cap - 1u;
        for (uint32_t j = last; j > pos; --j) {
            out[j] = out[j - 1u];
        }
        out[pos].tca = tca;
        out[pos].miss = miss;
        out[pos].rx = rx;
        out[pos].ry = ry;
        out[pos].vx = p->vx;
        out[pos].vy = p->vy;
        if (n < cap) {
            ++n;
        }
    }
    return n;
}

static void put_threats(const World *world, const Threat *th, uint32_t n, uint32_t slots,
                        float *out, uint32_t *cursor) {
    const float fw = world->cfg.field_w;
    const float fh = world->cfg.field_h;
    for (uint32_t s = 0u; s < slots; ++s) {
        if (s < n) {
            put(out, cursor, 1.0f);
            put(out, cursor, th[s].rx / fw);
            put(out, cursor, th[s].ry / fh);
            put(out, cursor, th[s].vx / THREAT_VEL_NORM);
            put(out, cursor, th[s].vy / THREAT_VEL_NORM);
            put(out, cursor, th[s].tca / THREAT_MAX_TCA_SEC);
            put(out, cursor, th[s].miss / THREAT_MAX_MISS_PX);
        } else {
            for (uint32_t j = 0u; j < AI_THREAT_STRIDE; ++j) {
                put(out, cursor, 0.0f);
            }
        }
    }
}

/* 攻击块（学生与 Boss 共用的前 8 维：状态 one-hot 3、招式 one-hot 4、进度 1）。 */
static void put_attack_core(const World *world, float *out, uint32_t *cursor) {
    const bool busy = (world->attack_state != DEMO_ATTACK_IDLE) && world->plan.active;
    const bool windup = busy && world->attack_state == DEMO_ATTACK_WINDUP;
    const bool active = busy && world->attack_state == DEMO_ATTACK_ACTIVE;
    put(out, cursor, busy ? 0.0f : 1.0f);
    put(out, cursor, windup ? 1.0f : 0.0f);
    put(out, cursor, active ? 1.0f : 0.0f);
    for (int32_t p = 0; p < (int32_t)DEMO_PATTERN_COUNT; ++p) {
        put(out, cursor, (busy && (int32_t)world->plan.pattern == p) ? 1.0f : 0.0f);
    }
    float progress = 0.0f;
    if (busy) {
        const float elapsed = (float)(world->tick - world->plan.start_tick);
        const float windup_ticks = (float)world->plan.windup_ticks;
        if (windup) {
            progress = ratio(elapsed, windup_ticks < 1.0f ? 1.0f : windup_ticks);
        } else {
            const float active_ticks = (float)world->plan.active_ticks;
            progress = ratio(elapsed - windup_ticks, active_ticks < 1.0f ? 1.0f : active_ticks);
        }
        if (progress < 0.0f) {
            progress = 0.0f;
        }
    }
    put(out, cursor, progress);
}

/* ---------------------------------------------------------------- 学生特征 */

uint32_t ai_student_obs_dim(void) {
    return AI_STUDENT_OBS_DIM;
}

uint32_t ai_boss_obs_dim(void) {
    return AI_BOSS_OBS_DIM;
}

void ai_student_features(const World *world, uint32_t index, float *out) {
    if (out == NULL) {
        return;
    }
    memset(out, 0, sizeof(float) * AI_STUDENT_OBS_DIM);
    if (world == NULL || index >= world->student_count || index >= DEMO_MAX_STUDENTS ||
        !world->students[index].alive) {
        return;
    }
    const DemoConfig *cfg = &world->cfg;
    const Actor *self = &world->students[index];
    const float fw = cfg->field_w;
    const float fh = cfg->field_h;
    const float diag = sqrtf(fw * fw + fh * fh);
    uint32_t n = 0u;

    /* 自身（10） */
    put(out, &n, 2.0f * self->x / fw - 1.0f);
    put(out, &n, 2.0f * self->y / fh - 1.0f);
    put(out, &n, ratio((float)self->hp, (float)self->hp_max));
    put(out, &n, ratio((float)self->invuln_ticks, (float)cfg->student_hurt_invuln_ticks));
    put(out, &n, ratio((float)world->bot[index].fire_cooldown_ticks,
                       (float)cfg->student_fire_interval_ticks));
    put(out, &n, student_fire_ready(self, world->bot[index].fire_cooldown_ticks) ? 1.0f : 0.0f);
    put(out, &n, ratio(self->x, WALL_NORM_PX));
    put(out, &n, ratio(fw - self->x, WALL_NORM_PX));
    put(out, &n, ratio(self->y, WALL_NORM_PX));
    put(out, &n, ratio(fh - self->y, WALL_NORM_PX));

    /* Boss（9） */
    {
        const float dx = world->boss.x - self->x;
        const float dy = world->boss.y - self->y;
        const float dist = sqrtf(dx * dx + dy * dy);
        const float tick_rate = (float)DEMO_TICKS_PER_SECOND;
        put(out, &n, dx / fw);
        put(out, &n, dy / fh);
        put(out, &n, dist / diag);
        put(out, &n, dist > 1e-3f ? dx / dist : 0.0f);
        put(out, &n, dist > 1e-3f ? dy / dist : 0.0f);
        put(out, &n, ratio((float)world->boss.hp, (float)world->boss.hp_max));
        put(out, &n, step_velocity(world->boss.x, world->boss_prev_x, world->boss.y,
                                   world->boss_prev_y, cfg->boss_speed, tick_rate));
        put(out, &n, step_velocity(world->boss.y, world->boss_prev_y, world->boss.x,
                                   world->boss_prev_x, cfg->boss_speed, tick_rate));
        put(out, &n, ratio((float)world->boss.invuln_ticks, (float)cfg->boss_hurt_invuln_ticks));
    }

    /* 攻击（12）：状态/招式/进度 8 维 + 计划原点相对位置 2 + 计划方向 2 */
    put_attack_core(world, out, &n);
    {
        const bool busy = (world->attack_state != DEMO_ATTACK_IDLE) && world->plan.active;
        put(out, &n, busy ? (world->plan.origin_x - self->x) / fw : 0.0f);
        put(out, &n, busy ? (world->plan.origin_y - self->y) / fh : 0.0f);
        put(out, &n, busy ? world->plan.aim_dir_x : 0.0f);
        put(out, &n, busy ? world->plan.aim_dir_y : 0.0f);
    }

    /* 威胁弹（12 x 7） */
    {
        Threat th[AI_STUDENT_THREAT_SLOTS];
        const uint32_t count = collect_threats(world, DEMO_FACTION_BOSS, self->x, self->y, th,
                                               AI_STUDENT_THREAT_SLOTS);
        put_threats(world, th, count, AI_STUDENT_THREAT_SLOTS, out, &n);
    }

    /* 最近 2 名同伴（2 x 3） */
    {
        uint32_t best[S_PEERS] = {0xFFFFFFFFu, 0xFFFFFFFFu};
        float best_d2[S_PEERS] = {0.0f, 0.0f};
        for (uint32_t j = 0u; j < world->student_count && j < DEMO_MAX_STUDENTS; ++j) {
            if (j == index || !world->students[j].alive) {
                continue;
            }
            const float dx = world->students[j].x - self->x;
            const float dy = world->students[j].y - self->y;
            const float d2 = dx * dx + dy * dy;
            if (best[0] == 0xFFFFFFFFu || d2 < best_d2[0]) {
                best[1] = best[0];
                best_d2[1] = best_d2[0];
                best[0] = j;
                best_d2[0] = d2;
            } else if (best[1] == 0xFFFFFFFFu || d2 < best_d2[1]) {
                best[1] = j;
                best_d2[1] = d2;
            }
        }
        for (uint32_t s = 0u; s < S_PEERS; ++s) {
            if (best[s] == 0xFFFFFFFFu) {
                put(out, &n, 0.0f);
                put(out, &n, 0.0f);
                put(out, &n, 0.0f);
            } else {
                put(out, &n, 1.0f);
                put(out, &n, (world->students[best[s]].x - self->x) / fw);
                put(out, &n, (world->students[best[s]].y - self->y) / fh);
            }
        }
    }

    /* 场面（3）：存活学生占比、是否处于出生预告、Boss 能量比例 */
    put(out, &n, ratio((float)alive_count(world), (float)DEMO_MAX_STUDENTS));
    put(out, &n, world->wave_phase == DEMO_STUDENT_WAVE_PREVIEW ? 1.0f : 0.0f);
    put(out, &n, ratio((float)world->energy, (float)cfg->energy_max));

    /* 配置条件块（16） */
    ai_cond_features(cfg, out + n);
    n += AI_COND_DIM;
}

/* ---------------------------------------------------------------- Boss 特征 */

void ai_boss_features(const World *world, float *out) {
    if (out == NULL) {
        return;
    }
    memset(out, 0, sizeof(float) * AI_BOSS_OBS_DIM);
    if (world == NULL) {
        return;
    }
    const DemoConfig *cfg = &world->cfg;
    const Actor *boss = &world->boss;
    const float fw = cfg->field_w;
    const float fh = cfg->field_h;
    const float diag = sqrtf(fw * fw + fh * fh);
    const float tick_rate = (float)DEMO_TICKS_PER_SECOND;
    uint32_t n = 0u;

    /* 自身（9） */
    put(out, &n, 2.0f * boss->x / fw - 1.0f);
    put(out, &n, 2.0f * boss->y / fh - 1.0f);
    put(out, &n, ratio((float)boss->hp, (float)boss->hp_max));
    put(out, &n, ratio((float)boss->invuln_ticks, (float)cfg->boss_hurt_invuln_ticks));
    put(out, &n, ratio((float)world->energy, (float)cfg->energy_max));
    put(out, &n, ratio(boss->x, WALL_NORM_PX));
    put(out, &n, ratio(fw - boss->x, WALL_NORM_PX));
    put(out, &n, ratio(boss->y, WALL_NORM_PX));
    put(out, &n, ratio(fh - boss->y, WALL_NORM_PX));

    /* 攻击（12）：状态/招式/进度 8 维 + 四招当前可出位 4 维 */
    put_attack_core(world, out, &n);
    for (int32_t p = 0; p < (int32_t)DEMO_PATTERN_COUNT; ++p) {
        put(out, &n, world_pattern_available(world, (DemoPattern)p) ? 1.0f : 0.0f);
    }

    /* 波次（7） */
    {
        const bool preview = world->wave_phase == DEMO_STUDENT_WAVE_PREVIEW;
        float to_spawn = 0.0f;
        if (preview) {
            to_spawn = ratio((float)(world->wave_spawn_tick - world->tick),
                             (float)(cfg->wave_gap_ticks > 1 ? cfg->wave_gap_ticks : 1));
            if (to_spawn < 0.0f) {
                to_spawn = 0.0f;
            }
        }
        put(out, &n, preview ? 1.0f : 0.0f);
        put(out, &n, to_spawn);
        put(out, &n, ratio((float)world->waves_cleared, 20.0f));
        put(out, &n, ratio((float)alive_count(world), (float)DEMO_MAX_STUDENTS));
        put(out, &n, ratio((float)world->students_defeated, 50.0f));
        put(out, &n, world->ext.perk_offer_open != 0 ? 1.0f : 0.0f);
        put(out, &n, ratio((float)world->pool.live_count, (float)DEMO_MAX_PROJECTILES));
    }

    /* 8 个学生槽：按到 Boss 的距离升序（同距取下标小者） */
    {
        uint32_t order[DEMO_MAX_STUDENTS];
        float d2s[DEMO_MAX_STUDENTS];
        uint32_t m = 0u;
        for (uint32_t j = 0u; j < world->student_count && j < DEMO_MAX_STUDENTS; ++j) {
            if (!world->students[j].alive) {
                continue;
            }
            const float dx = world->students[j].x - boss->x;
            const float dy = world->students[j].y - boss->y;
            const float d2 = dx * dx + dy * dy;
            uint32_t pos = m;
            while (pos > 0u && d2s[pos - 1u] > d2) {
                d2s[pos] = d2s[pos - 1u];
                order[pos] = order[pos - 1u];
                --pos;
            }
            d2s[pos] = d2;
            order[pos] = j;
            ++m;
        }
        for (uint32_t s = 0u; s < AI_BOSS_STUDENT_SLOTS; ++s) {
            if (s >= m) {
                for (uint32_t j = 0u; j < B_STUDENT_STRIDE; ++j) {
                    put(out, &n, 0.0f);
                }
                continue;
            }
            const uint32_t j = order[s];
            const Actor *st = &world->students[j];
            put(out, &n, 1.0f);
            put(out, &n, (st->x - boss->x) / fw);
            put(out, &n, (st->y - boss->y) / fh);
            put(out, &n, sqrtf(d2s[s]) / diag);
            put(out, &n, ratio((float)st->hp, (float)st->hp_max));
            put(out, &n, step_velocity(st->x, world->student_prev_x[j], st->y,
                                       world->student_prev_y[j], cfg->student_speed, tick_rate));
            put(out, &n, step_velocity(st->y, world->student_prev_y[j], st->x,
                                       world->student_prev_x[j], cfg->student_speed, tick_rate));
            put(out, &n, ratio((float)world->bot[j].fire_cooldown_ticks,
                               (float)cfg->student_fire_interval_ticks));
        }
    }

    /* 16 发最具威胁的学生弹（16 x 7） */
    {
        Threat th[AI_BOSS_THREAT_SLOTS];
        const uint32_t count = collect_threats(world, DEMO_FACTION_STUDENT, boss->x, boss->y,
                                               th, AI_BOSS_THREAT_SLOTS);
        put_threats(world, th, count, AI_BOSS_THREAT_SLOTS, out, &n);
    }

    /* 12 个强化等级 */
    for (uint32_t k = 0u; k < DEMO_PERK_COUNT; ++k) {
        put(out, &n, ratio((float)world->ext.perk_level[k], (float)DEMO_PERK_MAX_LEVEL));
    }

    /* 配置条件块（16） */
    ai_cond_features(cfg, out + n);
    n += AI_COND_DIM;
}

/* ---------------------------------------------------------------- 动作解码 */

void ai_student_action_decode(int32_t action, StudentAction *out) {
    if (out == NULL) {
        return;
    }
    memset(out, 0, sizeof(*out));
    if (action >= 0 && action < 8) {
        out->move_x = AI_DIRS[action][0];
        out->move_y = AI_DIRS[action][1];
    }
    out->request_fire = true; /* 开火由核心按冷却裁决 */
}

void ai_aim_direction(int32_t aim, float *dir_x, float *dir_y) {
    const int32_t k = (aim >= 0 && aim < AI_BOSS_AIM_ACTIONS) ? aim : 0;
    if (dir_x != NULL) {
        *dir_x = AI_AIMS[k][0];
    }
    if (dir_y != NULL) {
        *dir_y = AI_AIMS[k][1];
    }
}

void ai_boss_action_decode(int32_t move, int32_t skill, int32_t aim, BossInput *out) {
    if (out == NULL) {
        return;
    }
    boss_input_clear(out);
    if (move >= 0 && move < 8) {
        out->move_x = AI_DIRS[move][0];
        out->move_y = AI_DIRS[move][1];
    }
    if (skill >= 1 && skill <= AI_BOSS_SKILL_ACTIONS - 1 && aim >= 0 &&
        aim < AI_BOSS_AIM_ACTIONS) {
        out->attack_requested[skill - 1] = true;
        out->manual_aim = true;
        out->aim_dir_x = AI_AIMS[aim][0];
        out->aim_dir_y = AI_AIMS[aim][1];
    }
}

void ai_boss_skill_mask(const World *world, uint8_t mask[AI_BOSS_SKILL_ACTIONS]) {
    if (mask == NULL) {
        return;
    }
    mask[0] = 1u;
    for (int32_t p = 0; p < (int32_t)DEMO_PATTERN_COUNT; ++p) {
        mask[p + 1] = (world != NULL && world_pattern_available(world, (DemoPattern)p)) ? 1u : 0u;
    }
}
