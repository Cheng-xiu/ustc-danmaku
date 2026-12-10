/* Standalone native ABI/real-wave probe, no graphics or wall clock. */
#include "demo_bridge.h"
#include "field_config.h"
#include "param_table.h"
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static uint32_t u32(const uint8_t *bytes, uint32_t word) {
    const uint8_t *p = bytes + word * 4u;
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) |
           ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

#define CHECK(condition) do { if (!(condition)) { \
    fprintf(stderr, "bridge probe failed, line %d: %s\n", __LINE__, #condition); \
    return EXIT_FAILURE; } } while (0)

/* ---- Task H2: contract 3.2 patch order (write parameters on the 960x720 default, then scale). */
static const float k_fields[4][2] = {{650.0f, 1063.38464f}, {1280.0f, 540.0f}, {960.0f, 720.0f}, {1120.0f, 617.1428833f}};

/* Expected configuration built by hand in the contract order. */
static int contract_config(DemoConfig *cfg, uint32_t students, uint32_t flags, uint32_t version,
                           const uint32_t *index, const float *value, uint32_t n, float w, float h) {
    if (!demo_config_init(cfg)) return 0;
    cfg->student_count = students;
    cfg->ext.perks_enabled = (flags & 1u) != 0u;
    cfg->ext.reinforce_enabled = (flags & 2u) != 0u;
    cfg->ext.student_policy = (flags & 4u) != 0u ? (int32_t)DEMO_STUDENT_POLICY_NN : (int32_t)DEMO_STUDENT_POLICY_SCRIPT;
    if (version != 0u) cfg->version = version;
    for (uint32_t i = 0u; i < n; ++i) if (!demo_param_set(cfg, index[i], value[i])) return 0;
    return demo_config_set_field_size(cfg, w, h) ? 1 : 0;
}

static int probe_patch_order(void) {
    const int32_t lane = demo_param_find("course.lane_spread_px");
    CHECK(lane >= 0);
    /* Case A: only lane_spread_px at its tune maximum 148. Case B: every key at its tune maximum
     * that the pending setup accepts jointly (keys whose maximum clashes with earlier ones are skipped). */
    uint32_t index_b[128]; float value_b[128]; uint32_t n_b = 0u, skipped = 0u;
    /* 参数表超过 128 键时下面的循环会静默截断，因此先断言（v8 起 67 键）。 */
    CHECK(demo_param_count() <= 128u);
    demo_ext_setup_clear();
    for (uint32_t i = 0u; i < demo_param_count() && n_b < 128u; ++i) {
        const DemoParamInfo *info = demo_param_info(i);
        CHECK(info != NULL);
        if (demo_ext_setup_param(i, info->tune_max)) { index_b[n_b] = i; value_b[n_b] = info->tune_max; ++n_b; }
        else ++skipped;
    }
    for (int scenario = 0; scenario < 2; ++scenario) {
        const uint32_t index_a[1] = {(uint32_t)lane};
        const float value_a[1] = {148.0f};
        const uint32_t *index = scenario == 0 ? index_a : index_b;
        const float *value = scenario == 0 ? value_a : value_b;
        const uint32_t n = scenario == 0 ? 1u : n_b;
        demo_ext_setup_clear();
        demo_ext_setup_flags(1u);
        demo_ext_setup_version(7u);
        for (uint32_t i = 0u; i < n; ++i) CHECK(demo_ext_setup_param(index[i], value[i]) == 1);
        for (int f = 0; f < 4; ++f) {
            const float w = k_fields[f][0], h = k_fields[f][1];
            DemoConfig expected;
            const int buildable = contract_config(&expected, 3u, 1u, 7u, index, value, n, w, h);
            const int reset = demo_reset_sized(77u, 0u, 3u, w, h);
            CHECK(reset == buildable);
            if (scenario == 0 || f < 3) CHECK(reset == 1); /* acceptance fields must start */
            if (!reset) { printf("patch order: scenario %d field %gx%g not buildable in contract order either\n", scenario, w, h); continue; }
            const uint8_t *ext = demo_ext_state();
            CHECK(ext != NULL && u32(ext, 5u) == demo_config_hash(&expected));
            /* The old "scale first, then write" order, for the record. */
            DemoConfig old;
            int old_ok = demo_config_init(&old);
            old.student_count = 3u;
            old_ok = old_ok && demo_config_set_field_size(&old, w, h);
            for (uint32_t i = 0u; old_ok && i < n; ++i) old_ok = demo_param_set(&old, index[i], value[i]);
            printf("patch order: scenario %d (%u params) field %gx%g reset=OK hash=%u old_order=%s\n",
                   scenario, n, w, h, u32(ext, 5u), old_ok ? "accepted" : "REJECTED");
            CHECK(demo_step(0, 0, 0, 0, 0, 0) == 1);
        }
    }
    printf("patch order: %u keys jointly at tune max, %u skipped\n", n_b, skipped);
    /* Default path untouched: a fresh clear gives the cfg6 default hash at 960x720. */
    demo_ext_setup_clear();
    CHECK(demo_reset_sized(1u, 0u, 3u, 960.0f, 720.0f) == 1);
    DemoConfig def;
    CHECK(contract_config(&def, 3u, 0u, 0u, NULL, NULL, 0u, 960.0f, 720.0f));
    CHECK(u32(demo_ext_state(), 5u) == demo_config_hash(&def));
    puts("patch order (contract 3.2) PASS");
    return EXIT_SUCCESS;
}

/* ---- Task H2: Boss AI tuning exports. */
static int run_ai(uint32_t ticks, uint8_t *out, uint32_t *size) {
    CHECK(demo_reset_sized(4242u, 0u, 3u, 960.0f, 720.0f) == 1);
    for (uint32_t t = 0u; t < ticks; ++t) if (!demo_ext_step_ai(0u)) break;
    const uint8_t *snap = demo_snapshot();
    CHECK(snap != NULL);
    *size = demo_snapshot_size();
    memcpy(out, snap, *size);
    return EXIT_SUCCESS;
}

static uint8_t g_snap_a[1u << 20], g_snap_b[1u << 20];

static int probe_boss_tuning(void) {
    uint32_t size_a = 0u, size_b = 0u;
    demo_ext_setup_clear();
    CHECK(demo_ext_boss_preset_count(0u) == 4u && demo_ext_boss_preset_count(1u) == 8u && demo_ext_boss_preset_count(2u) == 0u);
    CHECK(strcmp(demo_ext_boss_preset_name(1u, 4u), "ring_fan") == 0 && demo_ext_boss_preset_name(1u, 8u) == NULL);
    CHECK(demo_ext_setup_boss_tuning(1u, 8u) == 0 && demo_ext_setup_boss_tuning(2u, 0u) == 0);
    /* Never set (after clear) vs explicit "script" strength preset: identical matches, legacy path. */
    if (run_ai(3000u, g_snap_a, &size_a) != EXIT_SUCCESS) return EXIT_FAILURE;
    CHECK(demo_ext_boss_tuned() == 0u);
    CHECK(demo_ext_setup_boss_tuning(0u, 0u) == 1);
    if (run_ai(3000u, g_snap_b, &size_b) != EXIT_SUCCESS) return EXIT_FAILURE;
    CHECK(demo_ext_boss_tuned() == 0u && size_a == size_b && memcmp(g_snap_a, g_snap_b, size_a) == 0);
    /* A persona is pending until the next reset, then active. */
    CHECK(demo_ext_setup_boss_tuning(1u, 4u) == 1);
    CHECK(demo_ext_boss_tuned() == 0u && demo_ext_boss_tuning_get(0u, 5u) == 4.0f && demo_ext_boss_tuning_get(1u, 5u) == 1.0f);
    if (run_ai(3000u, g_snap_b, &size_b) != EXIT_SUCCESS) return EXIT_FAILURE;
    CHECK(demo_ext_boss_tuned() == 1u && demo_ext_boss_tuning_get(1u, 5u) == 4.0f);
    CHECK(!(size_a == size_b && memcmp(g_snap_a, g_snap_b, size_a) == 0));
    /* Field writes */
    CHECK(demo_ext_setup_boss_tuning_field(12u, 1.0f) == 0 && demo_ext_setup_boss_tuning_field(0u, NAN) == 0);
    CHECK(demo_ext_setup_boss_tuning_field(9u, 2.0f) == 1 && demo_ext_boss_tuning_get(0u, 9u) == 2.0f);
    CHECK(demo_ext_setup_boss_tuning_field(1u, 99.0f) == 1 && demo_ext_boss_tuning_get(0u, 1u) == 8.0f);
    CHECK(isnan(demo_ext_boss_tuning_get(2u, 0u)) && isnan(demo_ext_boss_tuning_get(0u, 12u)));
    /* Clear returns to the legacy path. */
    demo_ext_setup_clear();
    if (run_ai(3000u, g_snap_b, &size_b) != EXIT_SUCCESS) return EXIT_FAILURE;
    CHECK(demo_ext_boss_tuned() == 0u && size_a == size_b && memcmp(g_snap_a, g_snap_b, size_a) == 0);
    puts("boss tuning exports PASS");
    return EXIT_SUCCESS;
}

int main(void) {
    CHECK(demo_reset(0xffffffffu, 0x12345678u, 8u) == 1);
    const uint8_t *bytes = demo_snapshot();
    CHECK(bytes != NULL && u32(bytes, 6u) == 8u);
    CHECK(u32(bytes, 20u) == 0xffffffffu && u32(bytes, 21u) == 0x12345678u);
    demo_dispose();
    CHECK(demo_snapshot() == NULL && demo_snapshot_size() == 0u);
    CHECK(demo_step(0, 0, 0, 0, 0, 0) == 0);

    for (uint32_t pattern = 0u; pattern < 4u; ++pattern) {
        CHECK(demo_reset(12345u, 0u, 3u) == 1);
        const uint32_t start_tick = pattern == 3u ? 240u : 120u;
        for (uint32_t tick = 0u; tick < start_tick; ++tick) {
            const uint32_t edge = (tick / 90u) % 4u;
            CHECK(demo_step(edge == 0u ? 1 : edge == 2u ? -1 : 0,
                           edge == 1u ? -1 : edge == 3u ? 1 : 0, 0, 0, 0, 0) == 1);
        }
        CHECK(demo_step(0, 0, 0, 0, 0, 1u << pattern) == 1);
        bytes = demo_snapshot();
        CHECK(bytes != NULL && u32(bytes, 22u) == 1u && u32(bytes, 8u) > 0u);
        CHECK(u32(bytes, 0u) == 0x55444331u && u32(bytes, 1u) == 5u);
        CHECK(u32(bytes, 2u) == demo_snapshot_size() && u32(bytes, 15u) == start_tick);
        uint32_t predicted[512] = {0};
        uint32_t count = u32(bytes, 8u), offset = u32(bytes, 42u) / 4u;
        for (uint32_t ray = 0u; ray < count; ++ray) {
            uint32_t spawn = u32(bytes, offset + ray * 8u + 5u);
            CHECK(spawn >= start_tick && spawn - start_tick < 512u);
            predicted[spawn - start_tick]++;
        }
        const uint32_t end = start_tick + u32(bytes, 16u) + u32(bytes, 17u);
        uint32_t actual = 0u, waves = 0u;
        while (u32(bytes, 3u) <= end + 1u && u32(bytes, 4u) == 0u) {
            const uint32_t edge = (u32(bytes, 3u) / 90u) % 4u;
            CHECK(demo_step(edge == 0u ? 1 : edge == 2u ? -1 : 0,
                           edge == 1u ? -1 : edge == 3u ? 1 : 0, 0, 0, 0, 0) == 1);
            bytes = demo_snapshot();
            CHECK(bytes != NULL && u32(bytes, 44u) == 0u && u32(bytes, 28u) == 0u);
            const uint32_t events = u32(bytes, 9u), event_offset = u32(bytes, 43u) / 4u;
            for (uint32_t ev = 0u; ev < events; ++ev) {
                const uint32_t word = event_offset + ev * 9u;
                if (u32(bytes, word) == 5u) {
                    const uint32_t tick = u32(bytes, word + 1u);
                    const uint32_t spawned = u32(bytes, word + 6u);
                    CHECK(tick >= start_tick && tick - start_tick < 512u);
                    CHECK(spawned == predicted[tick - start_tick]);
                    actual += spawned; waves++;
                }
            }
        }
        CHECK(waves > 0u && actual <= count);
        /* Death or a wave clear legitimately cancels the remaining plan. */
        if (u32(bytes, 4u) == 0u && u32(bytes, 46u) == 0u) CHECK(actual == count);
        printf("pattern=%u warnings=%u real_spawn=%u waves=%u late_start=%u OK\n",
               pattern, count, actual, waves, start_tick);
    }
    for (uint32_t pattern=0;pattern<4;pattern++) {
        CHECK(demo_reset(12345,0,3)==1);
        for(unsigned i=0;i<240;i++) CHECK(demo_step(0,0,0,0,0,0)==1);
        bytes=demo_snapshot(); const unsigned length=demo_snapshot_size();
        uint8_t *saved=malloc(length); CHECK(saved); memcpy(saved,bytes,length);
        const uint8_t *preview=demo_preview(pattern,0.70710677f,-0.70710677f);
        CHECK(preview && u32(preview,0)==0x55445031u && u32(preview,1)==1);
        CHECK(u32(preview,2)==demo_preview_size() && u32(preview,4)==1 && u32(preview,5)==0);
        const unsigned rays=u32(preview,10), ray_bytes=rays*32;
        uint8_t *saved_rays=malloc(ray_bytes); CHECK(saved_rays); memcpy(saved_rays,preview+64,ray_bytes);
        CHECK(length==demo_snapshot_size() && memcmp(saved,demo_snapshot(),length)==0);
        CHECK(demo_step_aim(1,0,0,0,0,1u<<pattern,0.70710677f,-0.70710677f)==1);
        bytes=demo_snapshot(); CHECK(u32(bytes,59)==1 && u32(bytes,22)==1 && u32(bytes,8)==rays);
        CHECK(memcmp(saved_rays,bytes+u32(bytes,42),ray_bytes)==0);
        preview=demo_preview(pattern,1,0); CHECK(preview && u32(preview,4)==0 && u32(preview,5)==2 && u32(preview,10)>0);
        printf("manual pattern=%u rays=%u pure_preview=OK locked_rays_byte_equal=OK busy_preview=OK\n",pattern,rays);
        free(saved_rays); free(saved);
    }
    CHECK(demo_reset(12345u, 0u, 3u) == 1);
    bytes = demo_snapshot();
    CHECK(bytes != NULL && u32(bytes, 3u) == 0u && u32(bytes, 8u) == 0u && u32(bytes, 22u) == 0u);
    CHECK(demo_step(1, 0, 0, 0, 0, 0) == 1);
    bytes = demo_snapshot();
    const uint32_t old_tick = u32(bytes, 3u), old_seed = u32(bytes, 20u);
    CHECK(demo_reset_sized(999u, 0u, 3u, NAN, 720.0f) == 0);
    CHECK(demo_reset_sized(999u, 0u, 3u, 1600.0f, 60.0f) == 0);
    bytes = demo_snapshot();
    CHECK(bytes != NULL && u32(bytes, 3u) == old_tick && u32(bytes, 20u) == old_seed);
    CHECK(demo_step(0, 0, 0, 0, 0, 0) == 1);
    puts("native bridge lifecycle, seed64, 8 students, all warnings vs real waves PASS");
    if (probe_patch_order() != EXIT_SUCCESS || probe_boss_tuning() != EXIT_SUCCESS) return EXIT_FAILURE;
    return EXIT_SUCCESS;
}
