/* param_table.c - 参数表、读写与配置哈希（最终冲刺契约 §3.2）
 *
 * 表项顺序即参数 ID：只允许在末尾追加，不得改名、重排或删除。
 * 硬边界选取原则（对默认 960x720 场地）：
 *   1) 任意取值组合写入后 demo_config_validate 仍通过（费用 <= energy.max 下界 100，
 *      课表弹墙半宽 <= 场宽/6 - 弹半径上界 12 = 148，课表通道 <= 1.5 倍列宽 - 弹墙上界）；
 *   2) 手动瞄准的出弹时刻表必然可排布：(wave_count-1)*wave_interval_sec*60 < active_ticks
 *      在各自硬边界的最坏组合下仍成立（见 params.md 的逐招验算）。
 *   几何是否可行（如学生贴脸）仍由出招时的纯 C 工厂裁决，属 rejected_geometry。
 * 本文件只依赖 demo_config_init/validate，不依赖 world，便于窄测试链接。
 */
#include "param_table.h"

#include <math.h>
#include <string.h>

typedef struct ParamEntry {
    DemoParamInfo info;
    size_t offset; /* 在 DemoConfig 内的字节偏移 */
} ParamEntry;

#define OFF(member) offsetof(DemoConfig, member)
#define PF(key, member, hmin, hmax, tmin, tmax) \
    {{key, 0, hmin, hmax, tmin, tmax}, OFF(member)}
#define PI(key, member, hmin, hmax, tmin, tmax) \
    {{key, 1, hmin, hmax, tmin, tmax}, OFF(member)}

static const ParamEntry k_params[] = {
    /* ---- 0 桃李苑 ring（0..7） */
    PI("ring.cost", patterns[0].cost, 10, 100, 15, 40),
    PI("ring.windup_ticks", patterns[0].windup_ticks, 6, 120, 12, 40),
    PI("ring.active_ticks", patterns[0].active_ticks, 90, 300, 90, 150),
    PF("ring.bullet_speed", patterns[0].bullet_speed, 200.0f, 600.0f, 280.0f, 440.0f),
    PI("ring.wave_count", patterns[0].wave_count, 1, 4, 1, 3),
    PF("ring.wave_interval_sec", patterns[0].wave_interval_sec, 0.1f, 0.45f, 0.15f, 0.45f),
    PI("ring.manual_shots_per_wave", patterns[0].manual_shots_per_wave, 8, 48, 16, 36),
    PF("ring.manual_arc_span_deg", patterns[0].manual_arc_span_deg, 60.0f, 175.0f, 120.0f, 170.0f),
    /* ---- 1 选课系统 course（8..17） */
    PI("course.cost", patterns[1].cost, 10, 100, 35, 70),
    PI("course.windup_ticks", patterns[1].windup_ticks, 6, 180, 30, 90),
    PI("course.active_ticks", patterns[1].active_ticks, 240, 480, 240, 320),
    PF("course.bullet_speed", patterns[1].bullet_speed, 120.0f, 400.0f, 160.0f, 280.0f),
    PI("course.wave_count", patterns[1].wave_count, 1, 4, 1, 3),
    PF("course.wave_interval_sec", patterns[1].wave_interval_sec, 0.3f, 1.2f, 0.6f, 1.2f),
    PI("course.manual_shots_per_wave", patterns[1].manual_shots_per_wave, 4, 60, 16, 36),
    PF("course.corridor_width", patterns[1].corridor_width, 110.0f, 240.0f, 110.0f, 130.0f),
    PF("course.lane_spread_px", patterns[1].lane_spread_px, 40.0f, 148.0f, 100.0f, 148.0f),
    PF("course.manual_entry_inset_px", patterns[1].manual_entry_inset_px, 0.0f, 200.0f, 40.0f, 160.0f),
    /* ---- 2 一教金矿 mine（18..26） */
    PI("mine.cost", patterns[2].cost, 5, 60, 10, 35),
    PI("mine.windup_ticks", patterns[2].windup_ticks, 6, 120, 10, 36),
    PI("mine.active_ticks", patterns[2].active_ticks, 75, 240, 75, 120),
    PF("mine.bullet_speed", patterns[2].bullet_speed, 250.0f, 800.0f, 360.0f, 600.0f),
    PI("mine.wave_count", patterns[2].wave_count, 1, 5, 2, 4),
    PF("mine.wave_interval_sec", patterns[2].wave_interval_sec, 0.1f, 0.3f, 0.15f, 0.3f),
    PI("mine.manual_shots_per_wave", patterns[2].manual_shots_per_wave, 3, 24, 5, 13),
    PF("mine.manual_arc_span_deg", patterns[2].manual_arc_span_deg, 10.0f, 120.0f, 24.0f, 60.0f),
    PF("mine.spawn_safety_radius", patterns[2].spawn_safety_radius, 20.0f, 200.0f, 60.0f, 150.0f),
    /* ---- 3 期末总评 shower（27..35） */
    PI("shower.cost", patterns[3].cost, 30, 100, 60, 100),
    PI("shower.windup_ticks", patterns[3].windup_ticks, 6, 180, 45, 120),
    PI("shower.active_ticks", patterns[3].active_ticks, 330, 600, 330, 450),
    PF("shower.bullet_speed", patterns[3].bullet_speed, 120.0f, 500.0f, 180.0f, 320.0f),
    PI("shower.wave_count", patterns[3].wave_count, 1, 8, 3, 6),
    PF("shower.wave_interval_sec", patterns[3].wave_interval_sec, 0.1f, 0.6f, 0.2f, 0.6f),
    PF("shower.corridor_width", patterns[3].corridor_width, 100.0f, 240.0f, 100.0f, 160.0f),
    PF("shower.manual_density_pitch_px", patterns[3].manual_density_pitch_px, 30.0f, 90.0f, 40.0f, 70.0f),
    PF("shower.manual_entry_inset_px", patterns[3].manual_entry_inset_px, 0.0f, 200.0f, 40.0f, 160.0f),
    /* ---- 全局（36..46） */
    PI("boss.hp", boss_hp, 1, 20, 4, 10),
    PF("boss.speed", boss_speed, 100.0f, 500.0f, 200.0f, 320.0f),
    PI("boss.hurt_invuln_ticks", boss_hurt_invuln_ticks, 0, 180, 18, 72),
    PI("student.hp", student_hp, 1, 10, 2, 5),
    PF("student.speed", student_speed, 40.0f, 350.0f, 110.0f, 190.0f),
    PI("student.fire_interval_ticks", student_fire_interval_ticks, 20, 300, 50, 120),
    PF("student.bullet_speed", student_bullet_speed, 100.0f, 600.0f, 200.0f, 320.0f),
    PI("energy.max", energy_max, 100, 200, 100, 150),
    PI("energy.start", energy_start, 0, 100, 30, 100),
    PF("energy.regen_per_sec", energy_regen_per_sec, 2.0f, 40.0f, 6.0f, 16.0f),
    PF("boss_bullet.radius", boss_bullet_radius, 3.0f, 12.0f, 4.0f, 8.0f),
    /* ---- 强化幅度（47..58），顺序与强化 id 一致 */
    PF("perk.energy_regen.magnitude", ext.perk_magnitude[0], 0.0f, 1.0f, 0.1f, 0.4f),
    PF("perk.energy_max.magnitude", ext.perk_magnitude[1], 0.0f, 60.0f, 10.0f, 40.0f),
    PF("perk.boss_heal.magnitude", ext.perk_magnitude[2], 0.0f, 6.0f, 1.0f, 3.0f),
    PF("perk.quick_windup.magnitude", ext.perk_magnitude[3], 0.0f, 0.5f, 0.05f, 0.3f),
    PF("perk.ring_density.magnitude", ext.perk_magnitude[4], 0.0f, 12.0f, 2.0f, 8.0f),
    PF("perk.course_tight.magnitude", ext.perk_magnitude[5], 0.0f, 0.5f, 0.10f, 0.30f),
    PF("perk.mine_wave.magnitude", ext.perk_magnitude[6], 0.0f, 3.0f, 0.0f, 2.0f),
    PF("perk.shower_wave.magnitude", ext.perk_magnitude[7], 0.0f, 3.0f, 0.0f, 2.0f),
    PF("perk.bullet_speed.magnitude", ext.perk_magnitude[8], 0.0f, 0.5f, 0.05f, 0.2f),
    PF("perk.boss_speed.magnitude", ext.perk_magnitude[9], 0.0f, 0.5f, 0.05f, 0.2f),
    PF("perk.boss_invuln.magnitude", ext.perk_magnitude[10], 0.0f, 2.0f, 0.1f, 0.8f),
    PF("perk.kill_refund.magnitude", ext.perk_magnitude[11], 0.0f, 20.0f, 1.0f, 8.0f),
    /* ---- 强化节奏与 AI 难度（59..61） */
    PI("perk.first_wave", ext.perk_first_wave, 1, 10, 1, 3),
    PI("perk.every_waves", ext.perk_every_waves, 1, 6, 1, 4),
    PI("student.nn_mix_permille", ext.student_nn_mix_permille, 0, 1000, 0, 1000),
    /* ---- 经济系统 v2：技能递增费（62..66，economy-v2-spec.md §3）。
     * 用 econ. 前缀，避免被训练环境按 ring./course./mine./shower. 前缀自动纳入随机化。
     * 尾部哈希冻结规则：ID >= 62 的键默认值必须永远为 0。 */
    PI("econ.ring.escalation_permille", ext.cost_escalation_permille[0], 0, 1000, 0, 150),
    PI("econ.course.escalation_permille", ext.cost_escalation_permille[1], 0, 1000, 0, 150),
    PI("econ.mine.escalation_permille", ext.cost_escalation_permille[2], 0, 1000, 0, 150),
    PI("econ.shower.escalation_permille", ext.cost_escalation_permille[3], 0, 1000, 0, 150),
    /* 调参区间下界取 0（= 封顶即上限，v7 基线的取值），否则搜索表达不了基线本身（space.py 会把 0 夹到下界） */
    PI("econ.cost_cap_margin_permille", ext.cost_cap_margin_permille, 0, 700, 0, 300),
};

#define PARAM_COUNT ((uint32_t)(sizeof(k_params) / sizeof(k_params[0])))

uint32_t demo_param_count(void) { return PARAM_COUNT; }

const DemoParamInfo *demo_param_info(uint32_t index) {
    return index < PARAM_COUNT ? &k_params[index].info : NULL;
}

int32_t demo_param_find(const char *key) {
    if (key == NULL) return -1;
    for (uint32_t i = 0u; i < PARAM_COUNT; ++i) {
        if (strcmp(k_params[i].info.key, key) == 0) return (int32_t)i;
    }
    return -1;
}

float demo_param_get(const DemoConfig *cfg, uint32_t index) {
    if (cfg == NULL || index >= PARAM_COUNT) return 0.0f;
    const ParamEntry *e = &k_params[index];
    const unsigned char *base = (const unsigned char *)cfg + e->offset;
    if (e->info.is_int) {
        int32_t v;
        memcpy(&v, base, sizeof(v));
        return (float)v;
    }
    float v;
    memcpy(&v, base, sizeof(v));
    return v;
}

static void write_param(DemoConfig *cfg, const ParamEntry *e, float value) {
    unsigned char *base = (unsigned char *)cfg + e->offset;
    if (e->info.is_int) {
        int32_t v = (int32_t)value; /* 已四舍五入并在硬边界内 */
        memcpy(base, &v, sizeof(v));
    } else {
        memcpy(base, &value, sizeof(value));
    }
}

/* 写入副本并在配置原本合法时要求写入后仍合法，避免任何参数组合破坏 validate。 */
static bool commit_param(DemoConfig *cfg, const ParamEntry *e, float value) {
    DemoConfig candidate = *cfg;
    write_param(&candidate, e, value);
    if (demo_config_validate(cfg, NULL, 0u) && !demo_config_validate(&candidate, NULL, 0u)) {
        return false;
    }
    write_param(cfg, e, value);
    return true;
}

bool demo_param_set(DemoConfig *cfg, uint32_t index, float value) {
    if (cfg == NULL || index >= PARAM_COUNT || !isfinite(value)) return false;
    const ParamEntry *e = &k_params[index];
    if (e->info.is_int) value = floorf(value + 0.5f);
    if (value < e->info.hard_min || value > e->info.hard_max) return false;
    return commit_param(cfg, e, value);
}

bool demo_param_set_clamped(DemoConfig *cfg, uint32_t index, float value) {
    if (cfg == NULL || index >= PARAM_COUNT || !isfinite(value)) return false;
    const ParamEntry *e = &k_params[index];
    if (e->info.is_int) value = floorf(value + 0.5f);
    if (value < e->info.hard_min) value = e->info.hard_min;
    if (value > e->info.hard_max) value = e->info.hard_max;
    return commit_param(cfg, e, value);
}

float demo_param_default(uint32_t index) {
    if (index >= PARAM_COUNT) return 0.0f;
    DemoConfig cfg;
    if (!demo_config_init(&cfg)) return 0.0f;
    return demo_param_get(&cfg, index);
}

/* ---------------------------------------------------------------- 配置哈希 */

/* v7 及以前的 62 键构成定长基础流，永不改变；ID >= 62 的键走尾部稀疏追加（economy-v2-spec.md §6）。 */
#define DEMO_PARAM_HASH_DENSE_COUNT 62u

#define FNV_OFFSET 2166136261u
#define FNV_PRIME 16777619u

static uint32_t fnv_u32(uint32_t h, uint32_t v) {
    for (int i = 0; i < 4; ++i) { /* 规范化小端字节序 */
        h ^= (uint32_t)((v >> (8 * i)) & 0xFFu);
        h *= FNV_PRIME;
    }
    return h;
}

static uint32_t fnv_f32(uint32_t h, float v) {
    uint32_t bits;
    if (v == 0.0f) v = 0.0f; /* -0 与 +0 同位模式 */
    memcpy(&bits, &v, sizeof(bits));
    return fnv_u32(h, bits);
}

uint32_t demo_config_hash(const DemoConfig *cfg) {
    if (cfg == NULL) return 0u;
    uint32_t h = FNV_OFFSET;
    h = fnv_u32(h, cfg->version);
    h = fnv_f32(h, cfg->field_w);
    h = fnv_f32(h, cfg->field_h);
    /* 不在参数表内的 ext 开关 */
    h = fnv_u32(h, (uint32_t)cfg->ext.student_policy);
    h = fnv_u32(h, (uint32_t)cfg->ext.perks_enabled);
    h = fnv_u32(h, (uint32_t)cfg->ext.reinforce_enabled);
    h = fnv_u32(h, (uint32_t)cfg->ext.perk_auto_pick_ticks);
    h = fnv_u32(h, (uint32_t)cfg->ext.reinforce_preview_ticks);
    /* 基础流：前 62 个参数当前值，整数按 int32 写入，浮点按位模式写入（与 v7 及以前逐字节相同） */
    for (uint32_t i = 0u; i < DEMO_PARAM_HASH_DENSE_COUNT && i < PARAM_COUNT; ++i) {
        const ParamEntry *e = &k_params[i];
        const unsigned char *base = (const unsigned char *)cfg + e->offset;
        if (e->info.is_int) {
            int32_t v;
            memcpy(&v, base, sizeof(v));
            h = fnv_u32(h, (uint32_t)v);
        } else {
            float v;
            memcpy(&v, base, sizeof(v));
            h = fnv_f32(h, v);
        }
    }
    /* 尾部：ID >= 62 的键只在取非零值时写入“键序号 + 值位模式”。默认（全 0）时字节流与 v7 相同，
     * 任一新键非零都进入哈希；基础流定长、尾部项自带序号，因此无歧义。 */
    for (uint32_t i = DEMO_PARAM_HASH_DENSE_COUNT; i < PARAM_COUNT; ++i) {
        const ParamEntry *e = &k_params[i];
        const unsigned char *base = (const unsigned char *)cfg + e->offset;
        uint32_t bits;
        if (e->info.is_int) {
            int32_t v;
            memcpy(&v, base, sizeof(v));
            bits = (uint32_t)v;
        } else {
            float v;
            memcpy(&v, base, sizeof(v));
            if (v == 0.0f) v = 0.0f; /* -0 归一为 +0 */
            memcpy(&bits, &v, sizeof(bits));
        }
        if (bits != 0u) {
            h = fnv_u32(h, i);
            h = fnv_u32(h, bits);
        }
    }
    return h;
}
