/* 对决增援：排队、公开预告、复用槽位、清波取消（契约 §3.5）。 */
#include "ext_test_util.h"

static World g_w;

static DemoConfig rf_fixture(void) {
    DemoConfig cfg = ext_fixture();
    cfg.ext.reinforce_enabled = 1;
    return cfg;
}

static float dist(float ax, float ay, float bx, float by) {
    return sqrtf((ax - bx) * (ax - bx) + (ay - by) * (ay - by));
}

static void test_disabled_ignores(void) {
    DemoConfig cfg = ext_fixture();
    CHECK(world_reset(&g_w, &cfg, 1u));
    const DemoExtInput add = {0, 8};
    for (int i = 0; i < 300; ++i) world_step_ex(&g_w, NULL, &add, NULL);
    CHECK(g_w.ext.reinforce_queue == 0 && !g_w.ext.reinforce_preview_active);
    CHECK(g_w.student_count == 3u && g_w.students_deployed == 3u);
}

static void test_preview_then_spawn(void) {
    DemoConfig cfg = rf_fixture();
    CHECK(world_reset(&g_w, &cfg, 2u));
    const DemoExtInput add2 = {0, 2};
    world_step_ex(&g_w, NULL, &add2, NULL); /* tick 0：入队 2，同 tick 末尾开始公开预告 */
    CHECK(g_w.ext.reinforce_queue == 2);
    CHECK(g_w.ext.reinforce_preview_active == 1);
    CHECK(g_w.ext.reinforce_slot == 3); /* student_count < 8：追加新槽位 */
    CHECK(g_w.ext.reinforce_spawn_tick == 0 + 1 + 120);
    /* 预告点遵循出生安全规则：远离 Boss、远离存活学生 */
    const Vec2 p = g_w.ext.reinforce_point;
    const float boss_safe = cfg.student_radius + g_w.boss.radius + 60.0f;
    const float peer_safe = 2.0f * cfg.student_radius + 20.0f;
    CHECK(dist(p.x, p.y, g_w.boss.x, g_w.boss.y) >= boss_safe);
    for (uint32_t i = 0; i < 3; ++i) CHECK(dist(p.x, p.y, g_w.students[i].x, g_w.students[i].y) >= peer_safe);
    CHECK(g_w.student_count == 3u); /* 预告期间尚未出生 */
    /* 预告期间重复入队不改变这次预告 */
    ext_step_n(&g_w, 100);
    CHECK(g_w.student_count == 3u && g_w.ext.reinforce_preview_active == 1);
    ext_step_n(&g_w, 19); /* 共 120 个 tick（tick 0..119）：仍未出生 */
    CHECK(g_w.student_count == 3u && g_w.tick == 120);
    world_step(&g_w, NULL); /* tick 120：tick+1 >= 121 出生 */
    CHECK(g_w.student_count == 4u);
    CHECK(g_w.students_deployed == 4u);
    CHECK(g_w.ext.reinforce_queue == 1 && g_w.ext.reinforce_preview_active == 0);
    const Actor *s = &g_w.students[3];
    CHECK(s->alive && s->id == 103u && s->hp == cfg.student_hp);
    CHECK(s->x == p.x && s->y == p.y);
    CHECK(g_w.bot[3].fire_cooldown_ticks == cfg.student_fire_interval_ticks); /* 出生后先等射击间隔 */
    CHECK(g_w.wave_index == 1u && g_w.wave_phase == DEMO_STUDENT_WAVE_ACTIVE);
    /* 队列非空：下一 tick 起继续处理第二个增援，占用第 5 个槽位 */
    world_step(&g_w, NULL);
    CHECK(g_w.ext.reinforce_preview_active == 1 && g_w.ext.reinforce_slot == 4);
    ext_step_n(&g_w, 120);
    CHECK(g_w.student_count == 5u && g_w.ext.reinforce_queue == 0 && g_w.students_deployed == 5u);
    ext_step_n(&g_w, 300);
    CHECK(g_w.student_count == 5u && !g_w.ext.reinforce_preview_active); /* 队列空：不再出生 */
}

static void test_preview_ticks_param(void) {
    DemoConfig cfg = rf_fixture();
    cfg.ext.reinforce_preview_ticks = 30;
    CHECK(world_reset(&g_w, &cfg, 2u));
    const DemoExtInput add = {0, 1};
    world_step_ex(&g_w, NULL, &add, NULL);
    CHECK(g_w.ext.reinforce_spawn_tick == 31);
    ext_step_n(&g_w, 30);
    CHECK(g_w.student_count == 4u && g_w.tick == 31);
}

static void test_queue_cap(void) {
    DemoConfig cfg = rf_fixture();
    CHECK(world_reset(&g_w, &cfg, 3u));
    const DemoExtInput add8 = {0, 8};
    for (int i = 0; i < 6; ++i) world_step_ex(&g_w, NULL, &add8, NULL);
    CHECK(g_w.ext.reinforce_queue == DEMO_REINFORCE_QUEUE_MAX);
    const DemoExtInput add_more = {0, 200}; /* 单 tick 上限 8 */
    world_step_ex(&g_w, NULL, &add_more, NULL);
    CHECK(g_w.ext.reinforce_queue == DEMO_REINFORCE_QUEUE_MAX);
}

/* 已有 8 名存活学生时没有空位：排队等待；有学生倒下后复用第一个倒下的槽位并赋予新 ID。 */
static void test_reuse_dead_slot(void) {
    DemoConfig cfg = rf_fixture();
    cfg.student_count = 8u;
    CHECK(demo_config_validate(&cfg, NULL, 0u));
    CHECK(world_reset(&g_w, &cfg, 4u));
    CHECK(g_w.student_count == 8u && g_w.students_deployed == 8u);
    const DemoExtInput add = {0, 1};
    world_step_ex(&g_w, NULL, &add, NULL);
    ext_step_n(&g_w, 40);
    CHECK(g_w.ext.reinforce_queue == 1 && !g_w.ext.reinforce_preview_active); /* 没有空位：等待 */
    ext_fire_at_student(&g_w, 2u);
    ext_fire_at_student(&g_w, 5u);
    world_step(&g_w, NULL);
    CHECK(!g_w.students[2].alive && !g_w.students[5].alive && g_w.wave_phase == DEMO_STUDENT_WAVE_ACTIVE);
    world_step(&g_w, NULL);
    CHECK(g_w.ext.reinforce_preview_active == 1);
    CHECK(g_w.ext.reinforce_slot == 2); /* 第一个已倒下的槽位 */
    const int32_t due = g_w.ext.reinforce_spawn_tick;
    while (g_w.tick + 1 < due) world_step(&g_w, NULL);
    CHECK(!g_w.students[2].alive);
    world_step(&g_w, NULL);
    CHECK(g_w.students[2].alive && g_w.students[2].id == 108u); /* 新 ID，接在已出生的 100..107 之后 */
    CHECK(!g_w.students[5].alive);
    CHECK(g_w.student_count == 8u && g_w.students_deployed == 9u && g_w.ext.reinforce_queue == 0);
    CHECK(g_w.students_defeated == 2u); /* 复用不改写击倒累计 */
    /* 复用的学生是真实目标：再次击倒记入累计 */
    ext_fire_at_student(&g_w, 2u);
    world_step(&g_w, NULL);
    CHECK(!g_w.students[2].alive && g_w.students_defeated == 3u);
}

static void test_cancel_on_wave_clear(void) {
    DemoConfig cfg = rf_fixture();
    CHECK(world_reset(&g_w, &cfg, 5u));
    const DemoExtInput add = {0, 3};
    world_step_ex(&g_w, NULL, &add, NULL);
    ext_step_n(&g_w, 40);
    CHECK(g_w.ext.reinforce_preview_active == 1 && g_w.ext.reinforce_queue == 3);
    ext_kill_all(&g_w, NULL); /* 预告期间清波 */
    CHECK(g_w.wave_phase == DEMO_STUDENT_WAVE_PREVIEW);
    CHECK(g_w.ext.reinforce_preview_active == 0); /* 取消该次预告 */
    CHECK(g_w.ext.reinforce_queue == 3);          /* 队列保留 */
    CHECK(g_w.student_count == 3u);               /* 没有因为增援出生 */
    /* 出生预告阶段不处理增援 */
    ext_step_n(&g_w, 100);
    CHECK(g_w.wave_phase == DEMO_STUDENT_WAVE_PREVIEW && !g_w.ext.reinforce_preview_active);
    /* 下一波出生之后继续处理队列 */
    uint32_t guard = 0;
    while (g_w.wave_phase == DEMO_STUDENT_WAVE_PREVIEW && guard++ < 200u) world_step(&g_w, NULL);
    CHECK(g_w.wave_phase == DEMO_STUDENT_WAVE_ACTIVE && g_w.student_count == 4u);
    CHECK(!g_w.ext.reinforce_preview_active);
    world_step(&g_w, NULL);
    CHECK(g_w.ext.reinforce_preview_active == 1 && g_w.ext.reinforce_slot == 4);
    CHECK(g_w.ext.reinforce_queue == 3);
}

/* 增援出生后是真实学生：不击倒它就不能清波。 */
static void test_reinforcement_blocks_clear(void) {
    DemoConfig cfg = rf_fixture();
    CHECK(world_reset(&g_w, &cfg, 6u));
    const DemoExtInput add = {0, 1};
    world_step_ex(&g_w, NULL, &add, NULL);
    ext_step_n(&g_w, 125);
    CHECK(g_w.student_count == 4u);
    for (uint32_t i = 0; i < 3; ++i) ext_fire_at_student(&g_w, i);
    world_step(&g_w, NULL);
    CHECK(g_w.wave_phase == DEMO_STUDENT_WAVE_ACTIVE && g_w.students[3].alive);
    ext_kill_all(&g_w, NULL);
    CHECK(g_w.wave_phase == DEMO_STUDENT_WAVE_PREVIEW && g_w.students_defeated == 4u);
    /* 下一波人数规则不受增援影响：3 + 已清波数 */
    CHECK(g_w.next_wave_students == 4u);
}

/* 增援与强化可同时开启，回放一致（同种子同输入逐字节相同）。 */
static void test_reinforce_replay_identical(void) {
    static World a, b;
    for (int run = 0; run < 2; ++run) {
        World *w = run == 0 ? &a : &b;
        DemoConfig cfg = rf_fixture();
        cfg.ext.perks_enabled = 1;
        cfg.ext.reinforce_preview_ticks = 45;
        CHECK(world_reset(w, &cfg, 31u));
        for (int tick = 0; tick < 2500; ++tick) {
            DemoExtInput in = {0, 0};
            if (tick % 90 == 7) in.reinforce_add = (uint8_t)(1 + tick % 3);
            if (tick % 47 == 1) in.perk_choice = (uint8_t)(1 + tick % 3);
            if (tick % 260 == 250)
                for (uint32_t i = 0; i < w->student_count; ++i)
                    if (w->students[i].alive) ext_fire_at_student(w, i);
            world_step_ex(w, NULL, &in, NULL);
        }
    }
    CHECK(memcmp(&a, &b, sizeof(World)) == 0);
    CHECK(a.students_deployed > 8u);
}

int main(void) {
    test_disabled_ignores();
    test_preview_then_spawn();
    test_preview_ticks_param();
    test_queue_cap();
    test_reuse_dead_slot();
    test_cancel_on_wave_clear();
    test_reinforcement_blocks_clear();
    test_reinforce_replay_identical();
    return ext_test_finish("test_ext_reinforce");
}
