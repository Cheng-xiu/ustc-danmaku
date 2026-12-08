/* reinforce.c - 对决增援实现（最终冲刺契约 §3.5）
 * 全程不抽取任何 RNG：槽位与点位都是确定性的公开规则，预告点写入 ext 后即冻结。 */
#include "reinforce.h"

#include <string.h>

#include "world_internal.h"

#define DEMO_STUDENT_SPAWN_BOSS_MARGIN 60.0f /* 与 world.c 的出生预告保持一致 */
#define DEMO_STUDENT_SPAWN_PEER_MARGIN 20.0f

void reinforce_enqueue(World *world, uint32_t n) {
    if (world == NULL || !world->cfg.ext.reinforce_enabled || n == 0u) return;
    if (n > (uint32_t)DEMO_REINFORCE_ADD_MAX) n = (uint32_t)DEMO_REINFORCE_ADD_MAX;
    int32_t queue = world->ext.reinforce_queue + (int32_t)n;
    if (queue > DEMO_REINFORCE_QUEUE_MAX) queue = DEMO_REINFORCE_QUEUE_MAX;
    world->ext.reinforce_queue = queue;
}

void reinforce_cancel_preview(World *world) {
    if (world == NULL || !world->ext.reinforce_preview_active) return;
    world->ext.reinforce_preview_active = 0;
    world->ext.reinforce_spawn_tick = 0;
    world->ext.reinforce_slot = 0;
    world->ext.reinforce_point.x = 0.0f;
    world->ext.reinforce_point.y = 0.0f;
}

/* 空位：学生数不足 8 时追加新槽位，否则取第一个已倒下的槽位。无空位返回 false。 */
static bool find_slot(const World *world, uint32_t *slot) {
    if (world->student_count < DEMO_MAX_STUDENTS) {
        *slot = world->student_count;
        return true;
    }
    for (uint32_t i = 0u; i < world->student_count; ++i) {
        if (!world->students[i].alive) {
            *slot = i;
            return true;
        }
    }
    return false;
}

/* 与 world.c 的 choose_spawn_preview 同一套安全规则：先配置点，再 8x6 网格；远离 Boss，
 * 且与场上存活学生保持间距。第一个满足者胜出，不抽 RNG。 */
static bool pick_point(const World *world, Vec2 *out) {
    const DemoConfig *cfg = &world->cfg;
    const float boss_safe = cfg->student_radius + world->boss.radius + DEMO_STUDENT_SPAWN_BOSS_MARGIN;
    const float peer_safe = 2.0f * cfg->student_radius + DEMO_STUDENT_SPAWN_PEER_MARGIN;
    for (uint32_t c = 0u; c < DEMO_MAX_STUDENTS + 48u; ++c) {
        Vec2 point;
        if (c < DEMO_MAX_STUDENTS) {
            point.x = cfg->student_spawn_x[c];
            point.y = cfg->student_spawn_y[c];
        } else {
            const uint32_t g = c - DEMO_MAX_STUDENTS;
            const uint32_t gx = g % 8u;
            const uint32_t gy = g / 8u;
            point.x = cfg->student_radius +
                      (cfg->field_w - 2.0f * cfg->student_radius) * ((float)gx + 0.5f) / 8.0f;
            point.y = cfg->student_radius +
                      (cfg->field_h - 2.0f * cfg->student_radius) * ((float)gy + 0.5f) / 6.0f;
        }
        float dx = point.x - world->boss.x;
        float dy = point.y - world->boss.y;
        if (dx * dx + dy * dy < boss_safe * boss_safe) continue;
        bool separate = true;
        for (uint32_t k = 0u; k < world->student_count; ++k) {
            if (!world->students[k].alive) continue;
            dx = point.x - world->students[k].x;
            dy = point.y - world->students[k].y;
            if (dx * dx + dy * dy < peer_safe * peer_safe) {
                separate = false;
                break;
            }
        }
        if (!separate) continue;
        *out = point;
        return true;
    }
    return false;
}

void reinforce_step(World *world) {
    if (world == NULL || !world->cfg.ext.reinforce_enabled) return;
    WorldExt *ext = &world->ext;
    if (world->wave_phase != DEMO_STUDENT_WAVE_ACTIVE) return;

    if (!ext->reinforce_preview_active) {
        if (ext->reinforce_queue <= 0) return;
        uint32_t slot = 0u;
        Vec2 point;
        if (!find_slot(world, &slot) || !pick_point(world, &point)) return; /* 等待 */
        ext->reinforce_preview_active = 1;
        ext->reinforce_slot = (int32_t)slot;
        ext->reinforce_point = point;
        ext->reinforce_spawn_tick = world->tick + 1 + world->cfg.ext.reinforce_preview_ticks;
        return;
    }

    if (world->tick + 1 < ext->reinforce_spawn_tick) return;
    const uint32_t slot = (uint32_t)ext->reinforce_slot;
    const bool append = slot == world->student_count && slot < DEMO_MAX_STUDENTS;
    const bool reuse = slot < world->student_count && !world->students[slot].alive;
    if (!append && !reuse) { /* 槽位在预告期间失效（不应发生）：放弃本次预告，队列保留 */
        reinforce_cancel_preview(world);
        return;
    }
    world_initialize_student(world, slot, ext->reinforce_point.x, ext->reinforce_point.y, true);
    if (append) world->student_count++;
    if (ext->reinforce_queue > 0) ext->reinforce_queue--;
    reinforce_cancel_preview(world);
}
