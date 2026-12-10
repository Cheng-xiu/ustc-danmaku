/* ABI v5: explicit manual aim and an independent, pure C preview buffer.
 * Final-sprint extension (demo_ext_*, contract section 4) is purely additive: the nine v5
 * exports and the v5 snapshot layout are unchanged, and a program that never calls any
 * demo_ext_setup_* function sees exactly the pre-extension behaviour. */
#include "demo_bridge.h"
#include "attack.h"
#include "boss_ai.h"
#include "field_config.h"
#include "nn_policy.h"
#include "param_table.h"
#include "patterns.h"
#include "world.h"

#include <limits.h>
#include <math.h>
#include <string.h>

#define HEADER_WORDS 64u
#define ACTOR_WORDS 10u
#define BULLET_WORDS 10u
#define WARNING_WORDS 8u
#define EVENT_WORDS 9u
#define WARNING_CAPACITY (32u * DEMO_MAX_ACTIVE_PLAN_PROJECTILES)
#define PREVIEW_HEADER_WORDS 16u
#define PREVIEW_WORDS (PREVIEW_HEADER_WORDS + WARNING_CAPACITY * WARNING_WORDS)
#define SNAPSHOT_WORDS (HEADER_WORDS + (DEMO_MAX_STUDENTS + 1u) * ACTOR_WORDS + \
    DEMO_MAX_PROJECTILES * BULLET_WORDS + WARNING_CAPACITY * WARNING_WORDS + \
    DEMO_MAX_STEP_EVENTS * EVENT_WORDS + DEMO_MAX_STUDENTS * 2u)

typedef struct PublicRay {
    float x, y, vx, vy, radius;
    int32_t spawn_tick;
    uint32_t wave, pattern;
} PublicRay;

_Static_assert(sizeof(float) == sizeof(uint32_t), "ABI requires 32-bit float");
static World g_world;
static int g_ready;
static uint8_t g_snapshot[SNAPSHOT_WORDS * 4u];
static uint32_t g_snapshot_size;
static uint8_t g_preview[PREVIEW_WORDS * 4u];
static uint32_t g_preview_size;
static PublicRay g_preview_rays[WARNING_CAPACITY];
static PublicRay g_rays[WARNING_CAPACITY];
static uint32_t g_ray_count;
static uint64_t g_ray_plan;
static int g_ray_valid;

static void write_u32(uint8_t *buffer, uint32_t word, uint32_t value) {
    uint8_t *p = buffer + word * 4u;
    p[0] = (uint8_t)value;
    p[1] = (uint8_t)(value >> 8);
    p[2] = (uint8_t)(value >> 16);
    p[3] = (uint8_t)(value >> 24);
}

static void put_u32(uint32_t word, uint32_t value) { write_u32(g_snapshot, word, value); }

static void write_f32(uint8_t *buffer, uint32_t word, float value) {
    uint32_t bits;
    memcpy(&bits, &value, sizeof(bits));
    write_u32(buffer, word, bits);
}

static void put_f32(uint32_t word, float value) {
    uint32_t bits;
    memcpy(&bits, &value, sizeof(bits));
    put_u32(word, bits);
}

static void put_u64(uint32_t word, uint64_t value) {
    put_u32(word, (uint32_t)value);
    put_u32(word + 1u, (uint32_t)(value >> 32));
}

/* Real emit functions read the accepted immutable plan and consume no RNG.
 * Geometry is cached once per plan, never reconstructed in TypeScript. */
static int project_plan_rays(const AttackPlan *plan, const DemoConfig *config,
                             PublicRay *rays, uint32_t *ray_count) {
    *ray_count = 0u;
    if (plan == NULL || config == NULL || rays == NULL || !plan->active ||
        pattern_vtable(plan->pattern) == NULL || plan->wave_count < 1 || plan->wave_count > 32) return 0;
    for (int32_t wave = 0; wave < plan->wave_count; ++wave) {
        const float due_f = plan->wave_tick[wave];
        if (!isfinite(due_f) || due_f < 0.0f || due_f >= (float)INT32_MAX) return 0;
        const int32_t due = (int32_t)lroundf(due_f);
        /* Multiple waves scheduled at one tick are emitted by one call. */
        int duplicate = 0;
        for (int32_t earlier = 0; earlier < wave; ++earlier)
            if ((int32_t)lroundf(plan->wave_tick[earlier]) == due) duplicate = 1;
        if (duplicate) continue;
        ProjectileSpawnBuffer output;
        spawn_buffer_init(&output);
        const int emitted = pattern_emit(plan, config, (uint32_t)due, NULL, &output);
        if (output.overflow != 0u || output.count > DEMO_MAX_ACTIVE_PLAN_PROJECTILES ||
            *ray_count > WARNING_CAPACITY - output.count) return 0;
        if (!emitted || output.count == 0u) return 0;
        const int64_t absolute = (int64_t)plan->start_tick + plan->windup_ticks + due;
        if (absolute < 0 || absolute > INT32_MAX) return 0;
        for (uint32_t i = 0u; i < output.count; ++i) {
            const Projectile *p = &output.spec[i];
            if (!isfinite(p->x) || !isfinite(p->y) || !isfinite(p->vx) || !isfinite(p->vy) ||
                !isfinite(p->radius) || p->radius <= 0.0f ||
                ((double)p->vx * p->vx + (double)p->vy * p->vy) <= 0.0) return 0;
            if (plan->manual_aim && (p->x < -64.0f || p->y < -64.0f ||
                p->x > plan->manual_field_w + 64.0f || p->y > plan->manual_field_h + 64.0f)) return 0;
            PublicRay *ray = &rays[(*ray_count)++];
            ray->x = p->x; ray->y = p->y; ray->vx = p->vx; ray->vy = p->vy;
            ray->radius = p->radius; ray->spawn_tick = (int32_t)absolute;
            ray->wave = (uint32_t)wave; ray->pattern = (uint32_t)plan->pattern;
        }
    }
    return 1;
}

static int project_rays(void) {
    const AttackPlan *plan = &g_world.plan;
    if (!plan->active) {
        g_ray_count = 0u; g_ray_plan = 0u; g_ray_valid = 0;
        return 1;
    }
    if (g_ray_plan == plan->plan_id && g_ray_valid) return 1;
    g_ray_plan = plan->plan_id; g_ray_valid = 0;
    if (!project_plan_rays(plan, &g_world.cfg, g_rays, &g_ray_count)) return 0;
    g_ray_valid = 1;
    return 1;
}

static int normalize_aim(float *x, float *y) {
    if (!isfinite(*x) || !isfinite(*y)) return 0;
    const double length = hypot((double)*x, (double)*y);
    if (!isfinite(length) || length < 1.0e-6) return 0;
    *x = (float)(*x / length); *y = (float)(*y / length);
    return 1;
}

/* ------------------------------------------------------------------ extension state
 * Pending setup (contract 4.1). It is only consulted by demo_reset*, and only when a
 * demo_ext_setup_* function has been called since process start. */
#define EXT_PARAM_LOG_MAX 512u
#define EXT_STATE_WORDS 96u
#define EXT_STATE_MAGIC 0x55445831u
#define EXT_RECORD_BYTES 20u
#define EXT_FLAG_PERKS 1u
#define EXT_FLAG_REINFORCE 2u
#define EXT_FLAG_STUDENT_NN 4u
#define EXT_FLAGS_MASK 7u
#define EXT_MIN_PATCH_VERSION 7u

typedef struct ParamLogEntry { uint32_t index; float value; } ParamLogEntry;
typedef struct ExtSetup {
    int used;              /* 0 until any demo_ext_setup_* call: the default path stays untouched */
    uint32_t flags;
    uint32_t version;      /* 0 = keep the cfg6 default */
    uint32_t log_count;
    ParamLogEntry log[EXT_PARAM_LOG_MAX]; /* applied in call order; same index overwrites in place */
} ExtSetup;

static ExtSetup g_setup;
static BossAiState g_boss_ai;
/* Boss AI tuning (task H2). Pending until the next successful reset; g_boss_tuned = 0 keeps the
 * legacy boss_ai_choose path in demo_ext_step_ai (never set, cleared, or set to a default tuning). */
static int g_boss_tuning_set;
static BossAiTuning g_boss_tuning_pending;
static BossAiTuning g_boss_tuning_active;
static int g_boss_tuned;
static uint8_t g_model_stage[AI_MODEL_MAX_BYTES];
static uint8_t g_latched_perk, g_latched_reinforce;
static uint8_t g_last_record[EXT_RECORD_BYTES];
static uint8_t g_ext_state[EXT_STATE_WORDS * 4u];

/* Build the match configuration. With no pending setup this is exactly the pre-extension
 * sequence (init, student count, field size). With a pending setup the contract 3.2 order is used:
 * extension flags, patch version and parameters are written on the 960x720 default configuration
 * first, and only then demo_config_set_field_size scales to the real field (task H2 fixed the
 * earlier "scale first, then write" order, which rejected e.g. course.lane_spread_px=148 on narrow
 * fields). Returns 0 on any rejection without side effects. */
static int build_config(DemoConfig *config, uint32_t students, float field_width, float field_height) {
    if (students == 0u) students = 3u;
    if (students > DEMO_MAX_STUDENTS || !demo_config_init(config)) return 0;
    config->student_count = students;
    if (g_setup.used) {
        config->ext.perks_enabled = (g_setup.flags & EXT_FLAG_PERKS) != 0u;
        config->ext.reinforce_enabled = (g_setup.flags & EXT_FLAG_REINFORCE) != 0u;
        config->ext.student_policy = (g_setup.flags & EXT_FLAG_STUDENT_NN) != 0u
            ? (int32_t)DEMO_STUDENT_POLICY_NN : (int32_t)DEMO_STUDENT_POLICY_SCRIPT;
        if (g_setup.version != 0u) config->version = g_setup.version;
        for (uint32_t i = 0u; i < g_setup.log_count; ++i)
            if (!demo_param_set(config, g_setup.log[i].index, g_setup.log[i].value)) return 0;
    }
    return demo_config_set_field_size(config, field_width, field_height) ? 1 : 0;
}

int demo_reset(uint32_t seed_lo, uint32_t seed_hi, uint32_t students) {
    return demo_reset_sized(seed_lo, seed_hi, students, DEMO_FIELD_WIDTH, DEMO_FIELD_HEIGHT);
}

int demo_reset_sized(uint32_t seed_lo, uint32_t seed_hi, uint32_t students,
                     float field_width, float field_height) {
    DemoConfig config;
    if (!build_config(&config, students, field_width, field_height)) return 0;
    const uint64_t seed = ((uint64_t)seed_hi << 32) | seed_lo;
    /* A rejected window size must leave the current match usable. */
    demo_dispose();
    g_ready = world_reset(&g_world, &config, seed) ? 1 : 0;
    if (g_ready) {
        boss_ai_init(&g_boss_ai, seed);
        /* Pending Boss AI tuning (task H2) takes effect here; never set = legacy boss_ai_choose. */
        g_boss_tuning_active = g_boss_tuning_pending;
        g_boss_tuned = g_boss_tuning_set && !boss_ai_tuning_is_default(&g_boss_tuning_pending);
    }
    return g_ready;
}

static void put_le32(uint8_t *p, uint32_t value) {
    p[0] = (uint8_t)value; p[1] = (uint8_t)(value >> 8);
    p[2] = (uint8_t)(value >> 16); p[3] = (uint8_t)(value >> 24);
}

static void put_le_f32(uint8_t *p, float value) {
    uint32_t bits;
    memcpy(&bits, &value, sizeof(bits));
    put_le32(p, bits);
}

/* Normalised input record in the replay body layout (contract 5):
 * f32 moveX, moveY, aimX, aimY, u8 attacks, aimValid, perkChoice, reinforceAdd. */
static void remember_record(float move_x, float move_y, float aim_x, float aim_y,
                            uint32_t attacks, int aim_valid, uint32_t perk, uint32_t reinforce) {
    put_le_f32(g_last_record, move_x); put_le_f32(g_last_record + 4u, move_y);
    put_le_f32(g_last_record + 8u, aim_valid ? aim_x : 0.0f);
    put_le_f32(g_last_record + 12u, aim_valid ? aim_y : 0.0f);
    g_last_record[16] = (uint8_t)attacks; g_last_record[17] = aim_valid ? 1u : 0u;
    g_last_record[18] = (uint8_t)perk; g_last_record[19] = (uint8_t)reinforce;
}

/* Consumes the latched extension input exactly once, when the world actually advances. */
static void step_world(const BossInput *input) {
    DemoExtInput ext;
    ext.perk_choice = g_latched_perk;
    ext.reinforce_add = g_latched_reinforce;
    g_latched_perk = 0u; g_latched_reinforce = 0u;
    if (ext.perk_choice != 0u || ext.reinforce_add != 0u) world_step_ex(&g_world, input, &ext, NULL);
    else world_step(&g_world, input);
    g_snapshot_size = 0u;
    g_preview_size = 0u;
}

/* raw_aim_* is what the caller passed (recorded verbatim); aim_dir_* is the normalised direction the
 * core consumes. Replaying the raw value through demo_step_aim reproduces the same normalised value. */
static int step_input(float move_x, float move_y, int pointer_valid, float pointer_x,
                      float pointer_y, uint32_t attack_mask, int manual_aim,
                      float aim_dir_x, float aim_dir_y, float raw_aim_x, float raw_aim_y) {
    if (!g_ready || g_world.status != DEMO_STATUS_RUNNING || g_world.truncated ||
        !isfinite(move_x) || !isfinite(move_y) || !isfinite(pointer_x) ||
        !isfinite(pointer_y) || (attack_mask & ~15u) != 0u) return 0;
    BossInput input;
    boss_input_clear(&input);
    input.move_x = move_x; input.move_y = move_y;
    input.pointer_valid = pointer_valid != 0;
    input.pointer_x = pointer_x; input.pointer_y = pointer_y;
    input.manual_aim = manual_aim != 0;
    input.aim_dir_x = aim_dir_x; input.aim_dir_y = aim_dir_y;
    for (uint32_t p = 0u; p < DEMO_PATTERN_COUNT; ++p)
        input.attack_requested[p] = (attack_mask & (1u << p)) != 0u;
    remember_record(move_x, move_y, raw_aim_x, raw_aim_y, attack_mask,
                    manual_aim != 0 && attack_mask != 0u, g_latched_perk, g_latched_reinforce);
    step_world(&input);
    return 1;
}

int demo_step(float move_x, float move_y, int pointer_valid, float pointer_x,
              float pointer_y, uint32_t attack_mask) {
    return step_input(move_x, move_y, pointer_valid, pointer_x, pointer_y, attack_mask, 0,
                      0.0f, 0.0f, 0.0f, 0.0f);
}

int demo_step_aim(float move_x, float move_y, int pointer_valid, float pointer_x,
                  float pointer_y, uint32_t attack_mask, float aim_dir_x, float aim_dir_y) {
    const float raw_x = aim_dir_x, raw_y = aim_dir_y;
    if (!normalize_aim(&aim_dir_x, &aim_dir_y)) return 0;
    return step_input(move_x, move_y, pointer_valid, pointer_x, pointer_y, attack_mask,
                      1, aim_dir_x, aim_dir_y, raw_x, raw_y);
}

const uint8_t *demo_preview(uint32_t pattern, float aim_dir_x, float aim_dir_y) {
    g_preview_size = 0u;
    if (!g_ready || pattern >= DEMO_PATTERN_COUNT || !normalize_aim(&aim_dir_x, &aim_dir_y)) return NULL;
    AttackPlan plan;
    memset(&plan, 0, sizeof(plan));
    DemoRejectReason reason = DEMO_REJECT_NONE;
    uint32_t count = 0u;
    const int geometry_valid = attack_build_aim_plan(&g_world, (DemoPattern)pattern,
                                                    aim_dir_x, aim_dir_y, &plan, &reason);
    if (geometry_valid) {
        if (!project_plan_rays(&plan, &g_world.cfg, g_preview_rays, &count)) return NULL;
    }
    const uint32_t bytes = (PREVIEW_HEADER_WORDS + count * WARNING_WORDS) * 4u;
    memset(g_preview, 0, PREVIEW_HEADER_WORDS * 4u);
    write_u32(g_preview, 0u, 0x55445031u); write_u32(g_preview, 1u, 1u);
    write_u32(g_preview, 2u, bytes); write_u32(g_preview, 3u, pattern);
    write_u32(g_preview, 4u, geometry_valid && reason == DEMO_REJECT_NONE ? 1u : 0u);
    write_u32(g_preview, 5u, (uint32_t)reason);
    write_f32(g_preview, 6u, g_world.boss.x); write_f32(g_preview, 7u, g_world.boss.y);
    write_f32(g_preview, 8u, geometry_valid ? plan.aim_dir_x : aim_dir_x);
    write_f32(g_preview, 9u, geometry_valid ? plan.aim_dir_y : aim_dir_y);
    write_u32(g_preview, 10u, count); write_u32(g_preview, 11u, PREVIEW_HEADER_WORDS * 4u);
    write_u32(g_preview, 12u, (uint32_t)g_world.tick);
    write_f32(g_preview, 13u, g_world.cfg.field_w); write_f32(g_preview, 14u, g_world.cfg.field_h);
    uint32_t cursor = PREVIEW_HEADER_WORDS;
    for (uint32_t i = 0u; i < count; ++i) {
        const PublicRay *ray = &g_preview_rays[i];
        write_f32(g_preview, cursor, ray->x); write_f32(g_preview, cursor + 1u, ray->y);
        write_f32(g_preview, cursor + 2u, ray->vx); write_f32(g_preview, cursor + 3u, ray->vy);
        write_f32(g_preview, cursor + 4u, ray->radius);
        write_u32(g_preview, cursor + 5u, (uint32_t)ray->spawn_tick);
        write_u32(g_preview, cursor + 6u, ray->wave); write_u32(g_preview, cursor + 7u, ray->pattern);
        cursor += WARNING_WORDS;
    }
    g_preview_size = bytes;
    return g_preview;
}

uint32_t demo_preview_size(void) { return g_preview_size; }

static uint32_t write_actor(uint32_t cursor, const Actor *actor, uint32_t faction) {
    put_u32(cursor, actor->id); put_u32(cursor + 1u, actor->alive ? 1u : 0u);
    put_f32(cursor + 2u, actor->x); put_f32(cursor + 3u, actor->y);
    put_f32(cursor + 4u, actor->radius); put_u32(cursor + 5u, (uint32_t)actor->hp);
    put_u32(cursor + 6u, (uint32_t)actor->hp_max);
    put_u32(cursor + 7u, (uint32_t)actor->invuln_ticks);
    put_u32(cursor + 8u, faction); put_u32(cursor + 9u, 0u);
    return cursor + ACTOR_WORDS;
}

const uint8_t *demo_snapshot(void) {
    g_snapshot_size = 0u;
    if (!g_ready || g_world.student_count > DEMO_MAX_STUDENTS ||
        g_world.pool.capacity > DEMO_MAX_PROJECTILES ||
        g_world.events.count > DEMO_MAX_STEP_EVENTS ||
        g_world.spawn_preview_count > DEMO_MAX_STUDENTS || !project_rays()) return NULL;
    memset(g_snapshot, 0, HEADER_WORDS * 4u);
    WorldView view;
    world_make_view(&g_world, &view);
    uint32_t cursor = HEADER_WORDS;
    put_u32(40u, cursor * 4u);
    cursor = write_actor(cursor, &g_world.boss, DEMO_FACTION_BOSS);
    for (uint32_t i = 0u; i < g_world.student_count; ++i)
        cursor = write_actor(cursor, &g_world.students[i], DEMO_FACTION_STUDENT);
    put_u32(41u, cursor * 4u);
    uint32_t bullets = 0u;
    for (uint32_t i = 0u; i < g_world.pool.capacity; ++i) {
        const Projectile *p = &g_world.pool.items[i];
        if (!p->active) continue;
        ++bullets;
        put_u64(cursor, p->id); put_u32(cursor + 2u, (uint32_t)p->faction);
        put_u32(cursor + 3u, (uint32_t)p->source_pattern);
        put_f32(cursor + 4u, p->x); put_f32(cursor + 5u, p->y);
        put_f32(cursor + 6u, p->vx); put_f32(cursor + 7u, p->vy);
        put_f32(cursor + 8u, p->radius); put_u32(cursor + 9u, p->source_id);
        cursor += BULLET_WORDS;
    }
    if (bullets != g_world.pool.live_count) return NULL;
    put_u32(42u, cursor * 4u);
    for (uint32_t i = 0u; i < g_ray_count; ++i) {
        const PublicRay *ray = &g_rays[i];
        put_f32(cursor, ray->x); put_f32(cursor + 1u, ray->y);
        put_f32(cursor + 2u, ray->vx); put_f32(cursor + 3u, ray->vy);
        put_f32(cursor + 4u, ray->radius);
        put_u32(cursor + 5u, (uint32_t)ray->spawn_tick);
        put_u32(cursor + 6u, ray->wave); put_u32(cursor + 7u, ray->pattern);
        cursor += WARNING_WORDS;
    }
    put_u32(43u, cursor * 4u);
    for (uint32_t i = 0u; i < g_world.events.count; ++i) {
        const StepEvent *event = &g_world.events.items[i];
        put_u32(cursor, (uint32_t)event->type); put_u32(cursor + 1u, (uint32_t)event->tick);
        put_u32(cursor + 2u, event->source_id); put_u32(cursor + 3u, event->target_id);
        put_u32(cursor + 4u, (uint32_t)event->pattern);
        put_u32(cursor + 5u, (uint32_t)event->reject);
        put_u32(cursor + 6u, (uint32_t)event->amount);
        put_f32(cursor + 7u, event->x); put_f32(cursor + 8u, event->y);
        cursor += EVENT_WORDS;
    }
    put_u32(54u, cursor * 4u);
    for (uint32_t i = 0u; i < g_world.spawn_preview_count; ++i) {
        put_f32(cursor, g_world.spawn_preview[i].x);
        put_f32(cursor + 1u, g_world.spawn_preview[i].y);
        cursor += 2u;
    }
    put_u32(0u, 0x55444331u); put_u32(1u, 5u); put_u32(2u, cursor * 4u);
    put_u32(3u, (uint32_t)g_world.tick); put_u32(4u, (uint32_t)g_world.status);
    put_u32(5u, g_world.cfg.version); put_u32(6u, g_world.student_count);
    put_u32(7u, bullets); put_u32(8u, g_ray_count); put_u32(9u, g_world.events.count);
    put_u32(10u, (uint32_t)g_world.energy); put_u32(11u, (uint32_t)world_energy_max_now(&g_world)); /* E3 */
    put_u32(12u, (uint32_t)g_world.attack_state);
    put_u32(13u, (uint32_t)g_world.plan.pattern); put_u32(14u, g_world.plan.target_id);
    put_u32(15u, (uint32_t)g_world.plan.start_tick);
    put_u32(16u, (uint32_t)g_world.plan.windup_ticks);
    put_u32(17u, (uint32_t)g_world.plan.active_ticks);
    put_u64(18u, g_world.plan.plan_id); put_u64(20u, g_world.seed);
    put_u32(22u, g_world.attack_accept_count); put_u32(23u, g_world.attack_reject_count);
    put_u32(24u, g_world.boss_hits_taken); put_u32(25u, g_world.student_hits_taken);
    put_u32(26u, g_world.boss_bullets_spawned); put_u32(27u, g_world.student_bullets_spawned);
    put_u32(28u, g_world.spawn_overflow_count);
    put_f32(29u, g_world.cfg.field_w); put_f32(30u, g_world.cfg.field_h);
    put_u32(31u, view.marked_target);
    for (uint32_t p = 0u; p < DEMO_PATTERN_COUNT; ++p) {
        /* C9：v5 第 32+p 字语义精确化为“当前有效费用”（α=0 时与基础费逐位相同） */
        put_u32(32u + p, (uint32_t)world_pattern_cost_now(&g_world, (DemoPattern)p));
        put_u32(36u + p, view.pattern_available[p] ? 1u : 0u);
    }
    put_u32(44u, g_world.events.dropped);
    put_u32(45u, g_world.wave_index); put_u32(46u, g_world.waves_cleared);
    put_u32(47u, (uint32_t)g_world.wave_phase); put_u32(48u, g_world.next_wave_students);
    put_u32(49u, (uint32_t)g_world.wave_spawn_tick);
    put_u32(50u, (uint32_t)g_world.gpa_hundredths);
    put_u32(51u, g_world.students_defeated); put_u32(52u, g_world.students_deployed);
    put_u32(53u, g_world.spawn_preview_count);
    put_u32(55u, g_world.cfg.gpa_half_saturation_kills);
    put_u32(56u, (uint32_t)g_world.cfg.gpa_max_hundredths);
    if (g_world.plan.active && g_world.plan.manual_aim) {
        put_f32(57u, g_world.plan.aim_dir_x); put_f32(58u, g_world.plan.aim_dir_y);
        put_u32(59u, 1u);
    }
    g_snapshot_size = cursor * 4u;
    return g_snapshot;
}

uint32_t demo_snapshot_size(void) { return g_snapshot_size; }

void demo_dispose(void) {
    g_ready = 0; g_snapshot_size = 0u; g_preview_size = 0u;
    g_ray_count = 0u; g_ray_plan = 0u; g_ray_valid = 0;
    memset(&g_world, 0, sizeof(g_world));
    memset(&g_boss_ai, 0, sizeof(g_boss_ai));
    g_latched_perk = 0u; g_latched_reinforce = 0u;
    memset(g_last_record, 0, sizeof(g_last_record));
}

/* ------------------------------------------------------------------ demo_ext_* exports */

uint32_t demo_ext_version(void) { return 1u; }

void demo_ext_setup_clear(void) {
    memset(&g_setup, 0, sizeof(g_setup));
    g_setup.used = 1; /* defaults, every extension off; same configuration as the untouched path */
    /* Task H2: the pending Boss AI tuning is part of the pending setup and returns to the legacy script. */
    g_boss_tuning_set = 0;
    boss_ai_tuning_default(&g_boss_tuning_pending);
}

int demo_ext_setup_param(uint32_t index, float value) {
    const DemoParamInfo *info = demo_param_info(index);
    if (info == NULL || !isfinite(value)) return 0;
    /* Validate against a scratch configuration built from the log so far plus this entry. */
    DemoConfig scratch;
    if (!demo_config_init(&scratch)) return 0;
    scratch.ext.perks_enabled = (g_setup.flags & EXT_FLAG_PERKS) != 0u;
    scratch.ext.reinforce_enabled = (g_setup.flags & EXT_FLAG_REINFORCE) != 0u;
    for (uint32_t i = 0u; i < g_setup.log_count; ++i)
        if (g_setup.log[i].index != index &&
            !demo_param_set(&scratch, g_setup.log[i].index, g_setup.log[i].value)) return 0;
    if (!demo_param_set(&scratch, index, value)) return 0;
    uint32_t slot = g_setup.log_count;
    for (uint32_t i = 0u; i < g_setup.log_count; ++i)
        if (g_setup.log[i].index == index) { slot = i; break; }
    if (slot == g_setup.log_count) {
        if (g_setup.log_count >= EXT_PARAM_LOG_MAX) return 0;
        ++g_setup.log_count;
    }
    g_setup.log[slot].index = index;
    g_setup.log[slot].value = demo_param_get(&scratch, index); /* stored after integer rounding */
    g_setup.used = 1;
    return 1;
}

void demo_ext_setup_version(uint32_t version) {
    /* Patch numbers start at 7; anything below keeps the cfg6 default. */
    g_setup.version = version >= EXT_MIN_PATCH_VERSION ? version : 0u;
    g_setup.used = 1;
}

void demo_ext_setup_flags(uint32_t flags) {
    g_setup.flags = flags & EXT_FLAGS_MASK;
    g_setup.used = 1;
}

uint32_t demo_ext_param_count(void) { return demo_param_count(); }

const char *demo_ext_param_key(uint32_t index) {
    const DemoParamInfo *info = demo_param_info(index);
    return info == NULL ? NULL : info->key;
}

float demo_ext_param_info(uint32_t index, uint32_t field) {
    const DemoParamInfo *info = demo_param_info(index);
    if (info == NULL) return NAN;
    switch (field) {
        case 0u: return info->hard_min;
        case 1u: return info->hard_max;
        case 2u: return info->tune_min;
        case 3u: return info->tune_max;
        case 4u: return demo_param_default(index);
        case 5u: return info->is_int ? 1.0f : 0.0f;
        case 6u: return g_ready ? demo_param_get(&g_world.cfg, index) : demo_param_default(index);
        default: return NAN;
    }
}

uint8_t *demo_ext_model_buffer(uint32_t slot, uint32_t size) {
    if (slot >= AI_MODEL_SLOT_COUNT || size == 0u || size > AI_MODEL_MAX_BYTES) return NULL;
    return g_model_stage;
}

int demo_ext_model_commit(uint32_t slot, uint32_t size) {
    if (slot >= AI_MODEL_SLOT_COUNT || size == 0u || size > AI_MODEL_MAX_BYTES) return 0;
    return ai_model_load(slot, g_model_stage, size) ? 1 : 0;
}

void demo_ext_model_clear(uint32_t slot) {
    if (slot < AI_MODEL_SLOT_COUNT) ai_model_clear(slot);
}

uint32_t demo_ext_model_hash(uint32_t slot) { return ai_model_hash(slot); }

void demo_ext_input(uint32_t perk_choice, uint32_t reinforce_add) {
    g_latched_perk = perk_choice <= DEMO_PERK_OFFER_SIZE ? (uint8_t)perk_choice : 0u;
    g_latched_reinforce = reinforce_add > DEMO_REINFORCE_ADD_MAX
        ? (uint8_t)DEMO_REINFORCE_ADD_MAX : (uint8_t)reinforce_add;
}

int demo_ext_step_ai(uint32_t kind) {
    if (!g_ready || g_world.status != DEMO_STATUS_RUNNING || g_world.truncated ||
        kind > (uint32_t)BOSS_AI_KIND_NN) return 0;
    BossInput input;
    DemoExtInput ext;
    if (g_boss_tuned) boss_ai_choose_ex(&g_world, &g_boss_ai, (int32_t)kind, &g_boss_tuning_active, &input, &ext);
    else boss_ai_choose(&g_world, &g_boss_ai, (int32_t)kind, &input, &ext);
    /* Sanitise exactly like the JS recorder: attacks only the low four bits, aim only with an attack. */
    const float move_x = isfinite(input.move_x) ? input.move_x : 0.0f;
    const float move_y = isfinite(input.move_y) ? input.move_y : 0.0f;
    uint32_t attacks = 0u;
    for (uint32_t p = 0u; p < DEMO_PATTERN_COUNT; ++p)
        if (input.attack_requested[p]) attacks |= 1u << p;
    const float raw_x = input.aim_dir_x, raw_y = input.aim_dir_y;
    float aim_x = raw_x, aim_y = raw_y;
    const int manual = attacks != 0u && input.manual_aim && normalize_aim(&aim_x, &aim_y);
    if (g_latched_perk == 0u && ext.perk_choice <= DEMO_PERK_OFFER_SIZE) g_latched_perk = ext.perk_choice;
    return step_input(move_x, move_y, 0, 0.0f, 0.0f, attacks, manual,
                      manual ? aim_x : 0.0f, manual ? aim_y : 0.0f,
                      manual ? raw_x : 0.0f, manual ? raw_y : 0.0f);
}

/* ------------------------------------------------------------------ Boss AI tuning (task H2)
 * Field order of demo_ext_setup_boss_tuning_field / demo_ext_boss_tuning_get:
 *   0 dodge_prob, 1 reaction_decisions, 2 aim_noise_deg, 3 move_noise, 4 attack_rate,
 *   5..8 skill_bias[ring, course, mine, shower], 9 perk_pref, 10 energy_gate, 11 pref_distance_px. */
#define BOSS_TUNING_FIELDS 12u
#define BOSS_PRESET_KIND_STRENGTH 0u
#define BOSS_PRESET_KIND_PERSONA 1u

int demo_ext_setup_boss_tuning(uint32_t preset_kind, uint32_t id) {
    BossAiTuning t;
    int ok = 0;
    if (preset_kind == BOSS_PRESET_KIND_STRENGTH && id < (uint32_t)BOSS_AI_PRESET_COUNT)
        ok = boss_ai_tuning_preset((int32_t)id, &t);
    else if (preset_kind == BOSS_PRESET_KIND_PERSONA && id < (uint32_t)BOSS_AI_PERSONA_COUNT)
        ok = boss_ai_persona_preset((int32_t)id, &t);
    if (!ok) return 0; /* unknown preset: pending tuning unchanged */
    g_boss_tuning_pending = t;
    g_boss_tuning_set = 1;
    return 1;
}

static float *boss_tuning_float_field(BossAiTuning *t, uint32_t field) {
    switch (field) {
        case 0u: return &t->dodge_prob;
        case 2u: return &t->aim_noise_deg;
        case 3u: return &t->move_noise;
        case 4u: return &t->attack_rate;
        case 5u: case 6u: case 7u: case 8u: return &t->skill_bias[field - 5u];
        case 10u: return &t->energy_gate;
        case 11u: return &t->pref_distance_px;
        default: return NULL;
    }
}

int demo_ext_setup_boss_tuning_field(uint32_t field, float value) {
    if (field >= BOSS_TUNING_FIELDS || !isfinite(value)) return 0;
    if (!g_boss_tuning_set) boss_ai_tuning_default(&g_boss_tuning_pending);
    float *slot = boss_tuning_float_field(&g_boss_tuning_pending, field);
    if (slot != NULL) {
        *slot = value; /* clamped by the core on use (boss_ai.h documents every range) */
    } else {
        /* integer fields: clamp in float first (out-of-range float->int is undefined) */
        const float lo = 0.0f, hi = field == 1u ? (float)BOSS_AI_MAX_REACTION : (float)(BOSS_AI_PERK_PREF_COUNT - 1);
        const int32_t v = (int32_t)(value < lo ? lo : value > hi ? hi : value);
        if (field == 1u) g_boss_tuning_pending.reaction_decisions = v;
        else g_boss_tuning_pending.perk_pref = v;
    }
    g_boss_tuning_set = 1;
    return 1;
}

float demo_ext_boss_tuning_get(uint32_t which, uint32_t field) {
    if (which > 1u || field >= BOSS_TUNING_FIELDS) return NAN;
    BossAiTuning t;
    if (which == 0u) {
        if (g_boss_tuning_set) t = g_boss_tuning_pending; else boss_ai_tuning_default(&t);
    } else {
        if (g_ready && g_boss_tuned) t = g_boss_tuning_active; else boss_ai_tuning_default(&t);
    }
    if (field == 1u) return (float)t.reaction_decisions;
    if (field == 9u) return (float)t.perk_pref;
    return *boss_tuning_float_field(&t, field);
}

uint32_t demo_ext_boss_tuned(void) { return g_ready && g_boss_tuned ? 1u : 0u; }

uint32_t demo_ext_boss_preset_count(uint32_t preset_kind) {
    return preset_kind == BOSS_PRESET_KIND_STRENGTH ? (uint32_t)BOSS_AI_PRESET_COUNT
         : preset_kind == BOSS_PRESET_KIND_PERSONA ? (uint32_t)BOSS_AI_PERSONA_COUNT : 0u;
}

const char *demo_ext_boss_preset_name(uint32_t preset_kind, uint32_t id) {
    if (id > (uint32_t)INT32_MAX) return NULL;
    if (preset_kind == BOSS_PRESET_KIND_STRENGTH) return boss_ai_tuning_preset_name((int32_t)id);
    if (preset_kind == BOSS_PRESET_KIND_PERSONA) return boss_ai_persona_name((int32_t)id);
    return NULL;
}

const uint8_t *demo_ext_last_input(void) { return g_last_record; }
uint32_t demo_ext_last_input_size(void) { return EXT_RECORD_BYTES; }

static void ext_put_u32(uint32_t word, uint32_t value) { write_u32(g_ext_state, word, value); }
static void ext_put_f32(uint32_t word, float value) { write_f32(g_ext_state, word, value); }

const uint8_t *demo_ext_state(void) {
    if (!g_ready) return NULL;
    const WorldExt *e = &g_world.ext;
    const DemoExtConfig *cfg = &g_world.cfg.ext;
    memset(g_ext_state, 0, sizeof(g_ext_state));
    ext_put_u32(0u, EXT_STATE_MAGIC); ext_put_u32(1u, 1u);
    ext_put_u32(2u, EXT_STATE_WORDS * 4u); ext_put_u32(3u, (uint32_t)g_world.tick);
    ext_put_u32(4u, (cfg->perks_enabled ? EXT_FLAG_PERKS : 0u) |
                    (cfg->reinforce_enabled ? EXT_FLAG_REINFORCE : 0u) |
                    (cfg->student_policy == (int32_t)DEMO_STUDENT_POLICY_NN ? EXT_FLAG_STUDENT_NN : 0u));
    ext_put_u32(5u, demo_config_hash(&g_world.cfg));
    ext_put_u32(6u, ai_model_hash(AI_MODEL_SLOT_STUDENT));
    ext_put_u32(7u, ai_model_hash(AI_MODEL_SLOT_BOSS));
    ext_put_u32(8u, e->perk_offer_open ? 1u : 0u);
    for (uint32_t i = 0u; i < DEMO_PERK_OFFER_SIZE; ++i)
        ext_put_u32(9u + i, e->perk_offer_open && e->perk_offer[i] >= 0
                    ? (uint32_t)e->perk_offer[i] : 0xFFFFFFFFu);
    ext_put_u32(12u, (uint32_t)e->perk_picks);
    ext_put_u32(13u, (uint32_t)e->reinforce_queue);
    ext_put_u32(14u, e->reinforce_preview_active ? 1u : 0u);
    if (e->reinforce_preview_active) {
        ext_put_u32(15u, (uint32_t)e->reinforce_spawn_tick);
        ext_put_f32(16u, e->reinforce_point.x); ext_put_f32(17u, e->reinforce_point.y);
    }
    for (uint32_t i = 0u; i < DEMO_PERK_COUNT; ++i) ext_put_u32(18u + i, (uint32_t)e->perk_level[i]);
    ext_put_u32(30u, e->perk_offer_open ? (uint32_t)e->perk_offer_remaining : 0u);
    for (uint32_t p = 0u; p < DEMO_PATTERN_COUNT; ++p) {
        const DemoPatternStats *s = &e->stats.pattern[p];
        const uint32_t base = 32u + 12u * p;
        ext_put_u32(base, s->accepted); ext_put_u32(base + 1u, s->rejected_no_energy);
        ext_put_u32(base + 2u, s->rejected_busy); ext_put_u32(base + 3u, s->rejected_geometry);
        ext_put_u32(base + 4u, s->bullets); ext_put_u32(base + 5u, s->hits);
        ext_put_u32(base + 6u, s->kills); ext_put_u32(base + 7u, s->energy_spent);
        ext_put_u32(base + 8u, s->rejected_no_target); /* contract word 8 is reserved; see ext-abi.md */
        /* 经济系统 v2（原保留字 9..11）：被接受次数、当前有效费用、强化后的基础费 */
        ext_put_u32(base + 9u, e->pattern_uses[p]);
        ext_put_u32(base + 10u, (uint32_t)world_pattern_cost_now(&g_world, (DemoPattern)p));
        ext_put_u32(base + 11u, (uint32_t)g_world.cfg.patterns[p].cost);
    }
    const DemoRunStats *r = &e->stats;
    ext_put_u32(80u, r->move_ticks); ext_put_u32(81u, r->energy_full_idle_ticks);
    ext_put_u32(82u, r->boss_hits_taken);
    ext_put_f32(83u, (float)r->boss_distance); ext_put_f32(84u, (float)r->nearest_dist_sum);
    ext_put_u32(85u, r->nearest_samples);
    ext_put_u32(86u, (uint32_t)r->first_boss_hit_tick); ext_put_u32(87u, (uint32_t)r->last_knockdown_tick);
    /* 经济系统 v2（原保留字 88、89）：当前有效上限与未与基础费取大的封顶 */
    ext_put_u32(88u, (uint32_t)world_energy_max_now(&g_world));
    ext_put_u32(89u, (uint32_t)world_pattern_cost_cap_now(&g_world));
    return g_ext_state;
}

uint32_t demo_ext_state_size(void) { return g_ready ? EXT_STATE_WORDS * 4u : 0u; }
