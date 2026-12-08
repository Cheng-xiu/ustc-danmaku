/* perks.c - 肉鸽强化实现（最终冲刺契约 §3.4）
 *
 * 所有数值修改都经参数表的“夹紧写入”完成：先夹到硬边界，再对副本做 demo_config_validate，
 * 因此强化永远不会让 world->cfg 变成非法配置。随机性只来自 world->ext.perk_rng，
 * 它由种子独立派生，公开选项只由种子与已选强化历史决定。
 */
#include "perks.h"

#include <math.h>
#include <stdio.h>
#include <string.h>

#include "param_table.h"

#define DEMO_RNG_STREAM_PERK 4u

static const char *const k_perk_keys[DEMO_PERK_COUNT] = {
    "energy_regen", "energy_max", "boss_heal",   "quick_windup", "ring_density", "course_tight",
    "mine_wave",    "shower_wave", "bullet_speed", "boss_speed",  "boss_invuln",  "kill_refund"};

static const char *const k_pattern_prefix[DEMO_PATTERN_COUNT] = {"ring", "course", "mine",
                                                                  "shower"};

const char *perk_key(uint32_t id) { return id < DEMO_PERK_COUNT ? k_perk_keys[id] : NULL; }

int32_t perk_id_from_key(const char *key) {
    if (key == NULL) return -1;
    for (uint32_t i = 0u; i < DEMO_PERK_COUNT; ++i) {
        if (strcmp(k_perk_keys[i], key) == 0) return (int32_t)i;
    }
    return -1;
}

void perks_reset(World *world) {
    if (world == NULL) return;
    /* 只播种独立流；不读取、不推进 world/bot/explore 三个既有流。 */
    rng_seed(&world->ext.perk_rng, world->seed, DEMO_RNG_STREAM_PERK);
    memset(world->ext.perk_level, 0, sizeof(world->ext.perk_level));
    world->ext.perk_offer_open = 0;
    world->ext.perk_offer_count = 0;
    for (uint32_t i = 0u; i < DEMO_PERK_OFFER_SIZE; ++i) world->ext.perk_offer[i] = -1;
    world->ext.perk_offer_remaining = 0;
    world->ext.perk_picks = 0;
}

/* ---------------------------------------------------------------- 参数写入 */

/* dir > 0：强化只会“抬高”该值；dir < 0：只会“降低”。若配置里的当前值本来就越过参数表硬边界
 * （例如测试夹具给了 100000 血），夹紧会朝反方向改动，此时跳过，绝不让强化起反作用。 */
static bool set_param(DemoConfig *cfg, const char *key, float value, int dir) {
    int32_t index = demo_param_find(key);
    if (index < 0) return false;
    const DemoParamInfo *info = demo_param_info((uint32_t)index);
    float clamped = info->is_int ? floorf(value + 0.5f) : value;
    if (clamped < info->hard_min) clamped = info->hard_min;
    if (clamped > info->hard_max) clamped = info->hard_max;
    const float old = demo_param_get(cfg, (uint32_t)index);
    if ((dir > 0 && clamped < old) || (dir < 0 && clamped > old)) return false;
    return demo_param_set_clamped(cfg, (uint32_t)index, clamped);
}

static bool set_pattern_param(DemoConfig *cfg, uint32_t pattern, const char *field, float value,
                              int dir) {
    char key[48];
    snprintf(key, sizeof(key), "%s.%s", k_pattern_prefix[pattern], field);
    return set_param(cfg, key, value, dir);
}

static float get_param(const DemoConfig *cfg, const char *key) {
    int32_t index = demo_param_find(key);
    return index >= 0 ? demo_param_get(cfg, (uint32_t)index) : 0.0f;
}

static float get_pattern_param(const DemoConfig *cfg, uint32_t pattern, const char *field) {
    char key[48];
    snprintf(key, sizeof(key), "%s.%s", k_pattern_prefix[pattern], field);
    return get_param(cfg, key);
}

static int32_t round_i32(float v) { return (int32_t)floorf(v + 0.5f); }

/* ---------------------------------------------------------------- 效果 */

bool perks_apply(World *world, uint32_t id) {
    if (world == NULL || id >= DEMO_PERK_COUNT) return false;
    DemoConfig *cfg = &world->cfg;
    const float m = cfg->ext.perk_magnitude[id];
    switch ((DemoPerkId)id) {
        case DEMO_PERK_ENERGY_REGEN:
            (void)set_param(cfg, "energy.regen_per_sec", cfg->energy_regen_per_sec * (1.0f + m), +1);
            break;
        case DEMO_PERK_ENERGY_MAX: {
            const int32_t add = round_i32(m);
            (void)set_param(cfg, "energy.max", (float)(cfg->energy_max + add), +1);
            world->energy += add;
            if (world->energy > cfg->energy_max) world->energy = cfg->energy_max;
            break;
        }
        case DEMO_PERK_BOSS_HEAL: {
            const int32_t before = cfg->boss_hp;
            (void)set_param(cfg, "boss.hp", (float)(before + 1), +1);
            world->boss.hp_max += cfg->boss_hp - before;
            if (world->boss.alive) {
                world->boss.hp += round_i32(m);
                if (world->boss.hp > world->boss.hp_max) world->boss.hp = world->boss.hp_max;
            }
            break;
        }
        case DEMO_PERK_QUICK_WINDUP:
            for (uint32_t p = 0u; p < DEMO_PATTERN_COUNT; ++p) {
                const float windup = (float)cfg->patterns[p].windup_ticks * (1.0f - m);
                (void)set_pattern_param(cfg, p, "windup_ticks", windup, -1); /* 硬下界 6 tick */
            }
            break;
        case DEMO_PERK_RING_DENSITY:
            (void)set_pattern_param(cfg, DEMO_PATTERN_RING, "manual_shots_per_wave",
                                    get_pattern_param(cfg, DEMO_PATTERN_RING,
                                                      "manual_shots_per_wave") + (float)round_i32(m), +1);
            break;
        case DEMO_PERK_COURSE_TIGHT: {
            /* 契约：课表通道宽度 ×(1-m)。手动路径里 corridor_width 只作可行性检查，真正决定
             * 可通行宽度的是弹墙半宽 lane_spread_px：开放通道 C = 2*(列宽-半宽)，按 C×(1-m)
             * 反推 lane' = lane + m*(列宽-lane)，再由参数表夹紧（硬上界 148）。 */
            const float lane = cfg->patterns[DEMO_PATTERN_COURSE].lane_spread_px;
            const float column = cfg->field_w / 3.0f;
            (void)set_pattern_param(cfg, DEMO_PATTERN_COURSE, "corridor_width",
                                    cfg->patterns[DEMO_PATTERN_COURSE].corridor_width * (1.0f - m), -1);
            /* 弹墙不得越出所在列（demo_config_validate）：上限随场宽缩放。参数表对 lane_spread_px
             * 的硬上界 148 是按 960 宽参考场地给的，set_field_size 会把 lane 按场宽等比缩放：
             * 窄场地直接写 148 会被校验拒绝（强化无效），宽场地的 lane 本来就已超过 148（按 148
             * 夹紧会反向变小被跳过）。因此上限取“硬上界按场宽缩放”与“本场地列内真实上限”的较小者，
             * 并对候选配置做完整校验后再提交；960 宽时与原先一致（<= 148）。 */
            float target = lane + m * (column - lane);
            const float column_cap = column * 0.5f - cfg->boss_bullet_radius;
            const int32_t lane_index = demo_param_find("course.lane_spread_px");
            float scaled_cap = column_cap;
            if (lane_index >= 0) {
                scaled_cap = demo_param_info((uint32_t)lane_index)->hard_max * cfg->field_w /
                             (float)DEMO_FIELD_WIDTH;
            }
            if (target > column_cap) target = column_cap;
            if (target > scaled_cap) target = scaled_cap;
            if (target > lane) {
                DemoConfig candidate = *cfg;
                candidate.patterns[DEMO_PATTERN_COURSE].lane_spread_px = target;
                if (demo_config_validate(&candidate, NULL, 0u)) {
                    cfg->patterns[DEMO_PATTERN_COURSE].lane_spread_px = target;
                }
            }
            break;
        }
        case DEMO_PERK_MINE_WAVE:
            (void)set_pattern_param(cfg, DEMO_PATTERN_MINE, "wave_count",
                                    (float)(cfg->patterns[DEMO_PATTERN_MINE].wave_count + round_i32(m)), +1);
            break;
        case DEMO_PERK_SHOWER_WAVE:
            (void)set_pattern_param(cfg, DEMO_PATTERN_SHOWER, "wave_count",
                                    (float)(cfg->patterns[DEMO_PATTERN_SHOWER].wave_count + round_i32(m)), +1);
            break;
        case DEMO_PERK_BULLET_SPEED:
            for (uint32_t p = 0u; p < DEMO_PATTERN_COUNT; ++p) {
                (void)set_pattern_param(cfg, p, "bullet_speed", cfg->patterns[p].bullet_speed * (1.0f + m), +1);
            }
            break;
        case DEMO_PERK_BOSS_SPEED:
            (void)set_param(cfg, "boss.speed", cfg->boss_speed * (1.0f + m), +1);
            break;
        case DEMO_PERK_BOSS_INVULN:
            (void)set_param(cfg, "boss.hurt_invuln_ticks",
                            (float)cfg->boss_hurt_invuln_ticks * (1.0f + m), +1);
            break;
        case DEMO_PERK_KILL_REFUND:
            break; /* 效果在击倒时按 m×等级 结算 */
    }
    if (world->ext.perk_level[id] < DEMO_PERK_MAX_LEVEL) world->ext.perk_level[id]++;
    return true;
}

void perks_on_knockdown(World *world) {
    if (world == NULL) return;
    const int32_t level = world->ext.perk_level[DEMO_PERK_KILL_REFUND];
    if (level <= 0) return;
    const int32_t refund = round_i32(world->cfg.ext.perk_magnitude[DEMO_PERK_KILL_REFUND] * (float)level);
    world->energy += refund;
    if (world->energy > world->cfg.energy_max) world->energy = world->cfg.energy_max;
}

/* ---------------------------------------------------------------- 公开与选择 */

bool perks_offer_pending(const World *world) {
    return world != NULL && world->ext.perk_offer_open != 0;
}

void perks_on_wave_cleared(World *world) {
    if (world == NULL || !world->cfg.ext.perks_enabled) return;
    const int32_t first = world->cfg.ext.perk_first_wave;
    const int32_t every = world->cfg.ext.perk_every_waves;
    const int32_t cleared = (int32_t)world->waves_cleared;
    if (cleared < first || every < 1 || (cleared - first) % every != 0) return;

    int32_t pool[DEMO_PERK_COUNT];
    uint32_t pool_count = 0u;
    for (uint32_t id = 0u; id < DEMO_PERK_COUNT; ++id) {
        if (world->ext.perk_level[id] < DEMO_PERK_MAX_LEVEL) pool[pool_count++] = (int32_t)id;
    }
    if (pool_count == 0u) return; /* 全部满级：不公开 */

    WorldExt *ext = &world->ext;
    uint32_t picked = 0u;
    for (uint32_t k = 0u; k < DEMO_PERK_OFFER_SIZE; ++k) ext->perk_offer[k] = -1;
    while (picked < DEMO_PERK_OFFER_SIZE && pool_count > 0u) {
        const uint32_t at = rng_below(&ext->perk_rng, pool_count);
        ext->perk_offer[picked++] = pool[at];
        pool[at] = pool[--pool_count]; /* 交换删除，保持确定性 */
    }
    ext->perk_offer_count = (int32_t)picked;
    ext->perk_offer_open = 1;
    ext->perk_offer_remaining = world->cfg.ext.perk_auto_pick_ticks;
}

bool perks_choose(World *world, uint32_t choice) {
    if (world == NULL || !world->ext.perk_offer_open || choice < 1u ||
        choice > DEMO_PERK_OFFER_SIZE) {
        return false;
    }
    WorldExt *ext = &world->ext;
    const int32_t id = ext->perk_offer[choice - 1u];
    if (id < 0) return false;
    ext->perk_offer_open = 0;
    ext->perk_offer_count = 0;
    for (uint32_t k = 0u; k < DEMO_PERK_OFFER_SIZE; ++k) ext->perk_offer[k] = -1;
    ext->perk_offer_remaining = 0;
    ext->perk_picks++;
    (void)perks_apply(world, (uint32_t)id);
    /* 选定后若已过原出生时刻，则延后到 60 tick 后出生；尚未到点则保持原时刻。 */
    if (world->wave_phase == DEMO_STUDENT_WAVE_PREVIEW &&
        world->tick + 1 >= world->wave_spawn_tick) {
        world->wave_spawn_tick = world->tick + 1 + DEMO_PERK_SPAWN_DELAY_TICKS;
    }
    return true;
}

void perks_tick(World *world) {
    if (world == NULL || !world->ext.perk_offer_open) return;
    if (world->ext.perk_offer_remaining > 0) world->ext.perk_offer_remaining--;
    if (world->ext.perk_offer_remaining <= 0) {
        (void)perks_choose(world, 1u); /* 超时自动选第 1 项 */
    }
}
