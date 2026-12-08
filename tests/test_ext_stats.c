/* 对局统计累加正确且只读（契约 §3.6）。 */
#include "ext_test_util.h"

static World g_a, g_b;

static BossInput player(const World *w, int tick, bool *moving) {
    BossInput in;
    boss_input_clear(&in);
    const int phase = (tick / 90) % 6;
    in.move_x = phase == 0 || phase == 1 ? 1.0f : phase == 3 ? -1.0f : 0.0f;
    in.move_y = phase == 2 ? -1.0f : phase == 4 ? 1.0f : 0.0f;
    *moving = in.move_x != 0.0f || in.move_y != 0.0f;
    if (tick % 40 == 3) {
        float x = 0.0f, y = 0.0f;
        DemoEntityId id = 0u;
        if (world_nearest_student(w, &id, &x, &y)) {
            in.manual_aim = true;
            in.aim_dir_x = x - w->boss.x;
            in.aim_dir_y = y - w->boss.y;
        } else {
            in.manual_aim = true;
            in.aim_dir_x = 0.0f;
            in.aim_dir_y = -1.0f;
        }
        in.attack_requested[(tick / 40) % 4] = true;
    }
    return in;
}

static DemoConfig play_config(void) {
    DemoConfig cfg;
    CHECK(demo_config_init(&cfg));
    cfg.boss_hp = 20;
    cfg.energy_start = 100;
    cfg.energy_regen_per_sec = 14.0f;
    return cfg;
}

static void test_counters_match_independent_tally(void) {
    DemoConfig cfg = play_config();
    CHECK(world_reset(&g_a, &cfg, 20261006u));
    CHECK(g_a.ext.stats.first_boss_hit_tick == -1 && g_a.ext.stats.last_knockdown_tick == -1);
    uint32_t accepted[4] = {0}, no_energy[4] = {0}, busy[4] = {0}, geometry[4] = {0}, no_target[4] = {0};
    uint32_t bullets[4] = {0}, hits[4] = {0}, kills[4] = {0}, spent[4] = {0};
    uint32_t move_ticks = 0, idle_full = 0, samples = 0, boss_hits = 0;
    int32_t first_hit = -1, last_kill = -1;
    double distance = 0.0, nearest_sum = 0.0;
    const int total = 6000;
    int ran = 0;
    for (int tick = 0; tick < total && g_a.status == DEMO_STATUS_RUNNING; ++tick) {
        bool moving = false;
        const BossInput in = player(&g_a, tick, &moving);
        const float bx = g_a.boss.x, by = g_a.boss.y;
        world_step(&g_a, &in);
        ++ran;
        if (moving) ++move_ticks;
        distance += (double)sqrtf((g_a.boss.x - bx) * (g_a.boss.x - bx) + (g_a.boss.y - by) * (g_a.boss.y - by));
        if (g_a.energy >= g_a.cfg.energy_max && g_a.attack_state == DEMO_ATTACK_IDLE) ++idle_full;
        float best = -1.0f;
        for (uint32_t i = 0; i < g_a.student_count; ++i) {
            if (!g_a.students[i].alive) continue;
            const float d = sqrtf((g_a.students[i].x - g_a.boss.x) * (g_a.students[i].x - g_a.boss.x) +
                                  (g_a.students[i].y - g_a.boss.y) * (g_a.students[i].y - g_a.boss.y));
            if (best < 0.0f || d < best) best = d;
        }
        if (best >= 0.0f) {
            nearest_sum += (double)best;
            ++samples;
        }
        for (uint32_t e = 0; e < g_a.events.count; ++e) {
            const StepEvent *ev = &g_a.events.items[e];
            const int p = (int)ev->pattern;
            switch (ev->type) {
                case DEMO_EVENT_ATTACK_ACCEPTED: ++accepted[p]; break;
                case DEMO_EVENT_ATTACK_REJECTED:
                    if (ev->reject == DEMO_REJECT_NO_ENERGY) ++no_energy[p];
                    else if (ev->reject == DEMO_REJECT_BUSY) ++busy[p];
                    else if (ev->reject == DEMO_REJECT_NO_TARGET) ++no_target[p];
                    else ++geometry[p];
                    break;
                case DEMO_EVENT_WINDUP_START: spent[p] += (uint32_t)ev->amount; break;
                case DEMO_EVENT_WAVE_SPAWN: bullets[p] += (uint32_t)ev->amount; break;
                case DEMO_EVENT_HIT:
                    if (ev->target_id == g_a.boss.id) {
                        ++boss_hits;
                        if (first_hit < 0) first_hit = ev->tick;
                    } else {
                        ++hits[p];
                    }
                    break;
                case DEMO_EVENT_KNOCKDOWN:
                    if (ev->target_id != g_a.boss.id) {
                        ++kills[p];
                        last_kill = ev->tick;
                    }
                    break;
                default: break;
            }
        }
    }
    CHECK(ran > 600);
    const DemoRunStats *s = &g_a.ext.stats;
    uint32_t total_accepted = 0, total_rejected = 0, total_bullets = 0, total_hits = 0, total_kills = 0;
    for (int p = 0; p < 4; ++p) {
        const DemoPatternStats *ps = &s->pattern[p];
        CHECK(ps->accepted == accepted[p] && ps->rejected_no_energy == no_energy[p] &&
              ps->rejected_busy == busy[p] && ps->rejected_geometry == geometry[p] &&
              ps->rejected_no_target == no_target[p]);
        CHECK(ps->bullets == bullets[p] && ps->hits == hits[p] && ps->kills == kills[p] &&
              ps->energy_spent == spent[p]);
        CHECK(ps->energy_spent == ps->accepted * (uint32_t)g_a.cfg.patterns[p].cost);
        total_accepted += ps->accepted;
        total_rejected += ps->rejected_no_energy + ps->rejected_busy + ps->rejected_geometry + ps->rejected_no_target;
        total_bullets += ps->bullets;
        total_hits += ps->hits;
        total_kills += ps->kills;
    }
    /* 与世界自带计数器交叉核对 */
    CHECK(total_accepted == g_a.attack_accept_count && total_accepted > 5u);
    CHECK(total_rejected == g_a.attack_reject_count && total_rejected > 5u);
    CHECK(total_bullets == g_a.boss_bullets_spawned && total_bullets > 50u);
    CHECK(total_hits == g_a.student_hits_taken);
    CHECK(total_kills == g_a.students_defeated);
    CHECK(s->boss_hits_taken == g_a.boss_hits_taken && s->boss_hits_taken == boss_hits);
    CHECK(s->first_boss_hit_tick == first_hit && s->last_knockdown_tick == last_kill);
    CHECK(s->move_ticks == move_ticks && move_ticks > 100u);
    CHECK(s->energy_full_idle_ticks == idle_full);
    CHECK(s->nearest_samples == samples);
    CHECK(fabs(s->boss_distance - distance) < 1e-6 && distance > 100.0);
    CHECK(fabs(s->nearest_dist_sum - nearest_sum) < 1e-6 && nearest_sum > 0.0);
    CHECK(s->first_boss_hit_tick == -1 || s->first_boss_hit_tick >= 60); /* 开局 60 tick 无敌，学生也尚未命中 */
}

/* 统计只读：每 tick 清零统计的世界，与正常世界在“统计字段之外”逐字节相同。 */
static void test_stats_do_not_affect_world(void) {
    DemoConfig cfg = play_config();
    CHECK(world_reset(&g_a, &cfg, 424242u));
    CHECK(world_reset(&g_b, &cfg, 424242u));
    for (int tick = 0; tick < 3000 && g_a.status == DEMO_STATUS_RUNNING; ++tick) {
        bool moving = false;
        const BossInput in = player(&g_a, tick, &moving);
        world_step(&g_a, &in);
        world_step(&g_b, &in);
        run_stats_reset(&g_b.ext.stats); /* 干扰统计，规则不应有任何变化 */
    }
    CHECK(g_a.tick > 300);
    World c = g_a;
    run_stats_reset(&c.ext.stats);
    run_stats_reset(&g_b.ext.stats);
    CHECK(memcmp(&c, &g_b, sizeof(World)) == 0);
}

/* 终局后不再累加。 */
static void test_stats_freeze_after_game_over(void) {
    DemoConfig cfg = play_config();
    cfg.boss_hp = 1;
    CHECK(world_reset(&g_a, &cfg, 11u));
    for (int tick = 0; tick < 6000 && g_a.status == DEMO_STATUS_RUNNING; ++tick) {
        bool moving = false;
        const BossInput in = player(&g_a, tick, &moving);
        world_step(&g_a, &in);
    }
    CHECK(g_a.status == DEMO_STATUS_BOSS_LOSE);
    const DemoRunStats frozen = g_a.ext.stats;
    ext_step_n(&g_a, 50);
    CHECK(memcmp(&frozen, &g_a.ext.stats, sizeof(frozen)) == 0);
}

int main(void) {
    test_counters_match_independent_tally();
    test_stats_do_not_affect_world();
    test_stats_freeze_after_game_over();
    return ext_test_finish("test_ext_stats");
}
