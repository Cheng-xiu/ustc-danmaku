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

/* 只修改配置的那部分效果（不读写 world 的其他状态）。perks_apply 在此之上叠加
 * 即时效果（扩招回能、评估优秀回血）；公开候选时在配置副本上调用它判断“是否还有变化”。 */
static void apply_config_effect(DemoConfig *cfg, uint32_t id) {
    const float m = cfg->ext.perk_magnitude[id];
    switch ((DemoPerkId)id) {
        case DEMO_PERK_ENERGY_REGEN:
            (void)set_param(cfg, "energy.regen_per_sec", cfg->energy_regen_per_sec * (1.0f + m), +1);
            break;
        case DEMO_PERK_ENERGY_MAX:
            (void)set_param(cfg, "energy.max", (float)(cfg->energy_max + round_i32(m)), +1);
            break;
        case DEMO_PERK_BOSS_HEAL:
            (void)set_param(cfg, "boss.hp", (float)(cfg->boss_hp + 1), +1);
            break;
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
        case DEMO_PERK_COURSE_TIGHT:
            /* 调课（2026-12-09 母代理改定语义）：课表费用 ×(1-m)，四舍五入，
             * 不低于参数表 course.cost 的硬下界（set_param 夹紧）。与场地尺寸无关。 */
            (void)set_pattern_param(cfg, DEMO_PATTERN_COURSE, "cost",
                                    (float)cfg->patterns[DEMO_PATTERN_COURSE].cost * (1.0f - m), -1);
            break;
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
            break; /* 无配置字段：效果在击倒时按 m×等级 结算 */
    }
}

bool perks_apply(World *world, uint32_t id) {
    if (world == NULL || id >= DEMO_PERK_COUNT) return false;
    DemoConfig *cfg = &world->cfg;
    const float m = cfg->ext.perk_magnitude[id];
    const int32_t hp_before = cfg->boss_hp;
    apply_config_effect(cfg, id);
    if (id == DEMO_PERK_ENERGY_MAX) {
        world->energy += round_i32(m);
        const int32_t emax = world_energy_max_now(world); /* E5 */
        if (world->energy > emax) world->energy = emax;
    } else if (id == DEMO_PERK_BOSS_HEAL) {
        world->boss.hp_max += cfg->boss_hp - hp_before;
        if (world->boss.alive) {
            world->boss.hp += round_i32(m);
            if (world->boss.hp > world->boss.hp_max) world->boss.hp = world->boss.hp_max;
        }
    }
    if (world->ext.perk_level[id] < DEMO_PERK_MAX_LEVEL) world->ext.perk_level[id]++;
    return true;
}

bool perks_would_change(const World *world, uint32_t id) {
    if (world == NULL || id >= DEMO_PERK_COUNT) return false;
    const int32_t level = world->ext.perk_level[id];
    if (level >= DEMO_PERK_MAX_LEVEL) return false;
    const float m = world->cfg.ext.perk_magnitude[id];
    /* 即时效果：回能/回血的实际量取决于选择那一刻的能量与血量（最长 600 tick 后），
     * 因此按“潜在量是否非零”判断，不看公开时刻的瞬时状态。 */
    switch ((DemoPerkId)id) {
        case DEMO_PERK_ENERGY_MAX:
        case DEMO_PERK_BOSS_HEAL:
            if (round_i32(m) > 0) return true;
            break;
        case DEMO_PERK_KILL_REFUND:
            return round_i32(m * (float)(level + 1)) != round_i32(m * (float)level);
        default:
            break;
    }
    /* 配置效果：在副本上试应用，逐个比较参数表里的全部字段（-0 与 +0 视为相同）。 */
    DemoConfig trial = world->cfg;
    apply_config_effect(&trial, id);
    for (uint32_t i = 0u; i < demo_param_count(); ++i) {
        if (demo_param_get(&trial, i) != demo_param_get(&world->cfg, i)) return true;
    }
    return false;
}

void perks_on_knockdown(World *world) {
    if (world == NULL) return;
    const int32_t level = world->ext.perk_level[DEMO_PERK_KILL_REFUND];
    if (level <= 0) return;
    const int32_t refund = round_i32(world->cfg.ext.perk_magnitude[DEMO_PERK_KILL_REFUND] * (float)level);
    world->energy += refund;
    const int32_t emax = world_energy_max_now(world); /* E6 */
    if (world->energy > emax) world->energy = emax;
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
        /* 满级或再选一级也不会产生任何数值变化的强化不进入候选池。 */
        if (perks_would_change(world, id)) pool[pool_count++] = (int32_t)id;
    }
    if (pool_count == 0u) return; /* 没有可选强化：不公开，不阻塞出生 */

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
