/* run_stats.c - 对局统计实现：每 tick 末尾由事件缓冲与世界快照累加。 */
#include "run_stats.h"

#include <math.h>
#include <string.h>

void run_stats_reset(DemoRunStats *stats) {
    if (stats == NULL) return;
    memset(stats, 0, sizeof(*stats));
    stats->first_boss_hit_tick = -1;
    stats->last_knockdown_tick = -1;
}

static void add_u32(uint32_t *counter, uint32_t amount) {
    *counter = (UINT32_MAX - *counter < amount) ? UINT32_MAX : *counter + amount;
}

void run_stats_end_tick(World *world, bool boss_moving) {
    if (world == NULL) return;
    DemoRunStats *s = &world->ext.stats;

    for (uint32_t i = 0u; i < world->events.count && i < DEMO_MAX_STEP_EVENTS; ++i) {
        const StepEvent *ev = &world->events.items[i];
        const bool pattern_ok = (int)ev->pattern >= 0 && (int)ev->pattern < (int)DEMO_PATTERN_COUNT;
        DemoPatternStats *ps = pattern_ok ? &s->pattern[(int)ev->pattern] : NULL;
        switch (ev->type) {
            case DEMO_EVENT_ATTACK_ACCEPTED:
                if (ps) add_u32(&ps->accepted, 1u);
                break;
            case DEMO_EVENT_ATTACK_REJECTED:
                if (!ps) break;
                switch (ev->reject) {
                    case DEMO_REJECT_NO_ENERGY: add_u32(&ps->rejected_no_energy, 1u); break;
                    case DEMO_REJECT_BUSY: add_u32(&ps->rejected_busy, 1u); break;
                    case DEMO_REJECT_NO_TARGET: add_u32(&ps->rejected_no_target, 1u); break;
                    default: add_u32(&ps->rejected_geometry, 1u); break;
                }
                break;
            case DEMO_EVENT_WINDUP_START: /* amount = 本次实际扣除的能量 */
                if (ps && ev->amount > 0) add_u32(&ps->energy_spent, (uint32_t)ev->amount);
                break;
            case DEMO_EVENT_WAVE_SPAWN:
                if (ps && ev->amount > 0) add_u32(&ps->bullets, (uint32_t)ev->amount);
                break;
            case DEMO_EVENT_HIT:
                if (ev->source_id == world->boss.id) { /* Boss 弹命中学生 */
                    if (ps) add_u32(&ps->hits, 1u);
                } else if (ev->target_id == world->boss.id) { /* 学生弹命中 Boss */
                    add_u32(&s->boss_hits_taken, 1u);
                    if (s->first_boss_hit_tick < 0) s->first_boss_hit_tick = ev->tick;
                }
                break;
            case DEMO_EVENT_KNOCKDOWN:
                if (ev->source_id == world->boss.id) { /* 学生被击倒 */
                    if (ps) add_u32(&ps->kills, 1u);
                    s->last_knockdown_tick = ev->tick;
                }
                break;
            default:
                break;
        }
    }

    if (boss_moving) add_u32(&s->move_ticks, 1u);
    {
        const float dx = world->boss.x - world->boss_prev_x;
        const float dy = world->boss.y - world->boss_prev_y;
        s->boss_distance += (double)sqrtf(dx * dx + dy * dy);
    }
    if (world->energy >= world_energy_max_now(world) && world->attack_state == DEMO_ATTACK_IDLE) { /* E4 */
        add_u32(&s->energy_full_idle_ticks, 1u);
    }

    bool found = false;
    float best = 0.0f;
    for (uint32_t i = 0u; i < world->student_count; ++i) {
        if (!world->students[i].alive) continue;
        const float dx = world->students[i].x - world->boss.x;
        const float dy = world->students[i].y - world->boss.y;
        const float d = sqrtf(dx * dx + dy * dy);
        if (!found || d < best) {
            found = true;
            best = d;
        }
    }
    if (found) {
        s->nearest_dist_sum += (double)best;
        add_u32(&s->nearest_samples, 1u);
    }
}
