/* 原生扩展回放器：读取一份“回放任务”文件，经与 Wasm 相同的桥接导出（demo_ext_*）重放，
 * 并写出最终扩展状态缓冲与最终快照，供 tests/web/ext-native-compare.mjs 与 Wasm 结果对照。
 *
 * 任务文件（小端）：
 *   u32 magic 0x314A4455 ("UDJ1")
 *   u32 seedLo, seedHi, students; f32 fieldW, fieldH; u32 flags, patchVersion
 *   u32 nParams, nParams x { u32 index; f32 value }
 *   u32 nModels, nModels x { u32 slot; u32 size; u8 bytes[size] }
 *   u32 ticks, ticks x 20 字节记录（f32 moveX,moveY,aimX,aimY; u8 attacks,aimValid,perk,reinforce）
 * 输出文件：96 个字（384 字节）的扩展状态，随后 u32 快照字节数与快照。
 *
 * 用法：ext_native_replay <job-file> <out-file>
 * 失败返回非零：2 用法，3 文件，4 任务格式，5 设置被拒，6 重置失败，7 步进被拒。 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "demo_bridge.h"

typedef struct Reader { const uint8_t *data; size_t size, pos; int bad; } Reader;

static uint32_t rd_u32(Reader *r) {
    if (r->pos + 4u > r->size) { r->bad = 1; return 0u; }
    const uint8_t *p = r->data + r->pos;
    r->pos += 4u;
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static float rd_f32(Reader *r) {
    const uint32_t bits = rd_u32(r);
    float value;
    memcpy(&value, &bits, sizeof(value));
    return value;
}

static const uint8_t *rd_bytes(Reader *r, size_t n) {
    if (n > r->size - r->pos) { r->bad = 1; return NULL; }
    const uint8_t *p = r->data + r->pos;
    r->pos += n;
    return p;
}

static uint8_t *read_file(const char *path, size_t *size) {
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    const long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    if (n < 0) { fclose(f); return NULL; }
    uint8_t *data = (uint8_t *)malloc((size_t)n + 1u);
    if (!data || fread(data, 1, (size_t)n, f) != (size_t)n) { free(data); fclose(f); return NULL; }
    fclose(f);
    *size = (size_t)n;
    return data;
}

int main(int argc, char **argv) {
    if (argc != 3) { fprintf(stderr, "usage: ext_native_replay <job-file> <out-file>\n"); return 2; }
    size_t size = 0;
    uint8_t *job = read_file(argv[1], &size);
    if (!job) return 3;
    Reader r = { job, size, 0u, 0 };
    if (rd_u32(&r) != 0x314A4455u) return 4;
    const uint32_t seed_lo = rd_u32(&r), seed_hi = rd_u32(&r), students = rd_u32(&r);
    const float field_w = rd_f32(&r), field_h = rd_f32(&r);
    const uint32_t flags = rd_u32(&r), patch = rd_u32(&r);
    demo_ext_setup_clear();
    demo_ext_setup_flags(flags);
    demo_ext_setup_version(patch);
    const uint32_t n_params = rd_u32(&r);
    for (uint32_t i = 0u; i < n_params && !r.bad; ++i) {
        const uint32_t index = rd_u32(&r);
        const float value = rd_f32(&r);
        if (!r.bad && !demo_ext_setup_param(index, value)) { fprintf(stderr, "param %u rejected\n", index); return 5; }
    }
    const uint32_t n_models = rd_u32(&r);
    for (uint32_t i = 0u; i < n_models && !r.bad; ++i) {
        const uint32_t slot = rd_u32(&r), bytes = rd_u32(&r);
        const uint8_t *src = rd_bytes(&r, bytes);
        uint8_t *dst = demo_ext_model_buffer(slot, bytes);
        if (!r.bad && (dst == NULL || (memcpy(dst, src, bytes), !demo_ext_model_commit(slot, bytes)))) return 5;
    }
    const uint32_t ticks = rd_u32(&r);
    const uint8_t *records = rd_bytes(&r, (size_t)ticks * 20u);
    if (r.bad) return 4;
    if (!demo_reset_sized(seed_lo, seed_hi, students, field_w, field_h)) return 6;
    for (uint32_t t = 0u; t < ticks; ++t) {
        const uint8_t *rec = records + (size_t)t * 20u;
        float v[4];
        for (int k = 0; k < 4; ++k) {
            const uint32_t bits = (uint32_t)rec[4 * k] | ((uint32_t)rec[4 * k + 1] << 8) |
                                  ((uint32_t)rec[4 * k + 2] << 16) | ((uint32_t)rec[4 * k + 3] << 24);
            memcpy(&v[k], &bits, sizeof(float));
        }
        if (rec[18] != 0u || rec[19] != 0u) demo_ext_input(rec[18], rec[19]);
        const int advanced = rec[17]
            ? demo_step_aim(v[0], v[1], 0, 0.0f, 0.0f, rec[16], v[2], v[3])
            : demo_step(v[0], v[1], 0, 0.0f, 0.0f, rec[16]);
        if (!advanced) { fprintf(stderr, "step %u rejected\n", t); return 7; }
    }
    FILE *out = fopen(argv[2], "wb");
    if (!out) return 3;
    const uint8_t *ext = demo_ext_state();
    const uint8_t *snap = demo_snapshot();
    const uint32_t snap_size = demo_snapshot_size();
    int ok = ext && snap && fwrite(ext, 1, demo_ext_state_size(), out) == demo_ext_state_size() &&
             fwrite(&snap_size, 4, 1, out) == 1 && fwrite(snap, 1, snap_size, out) == snap_size;
    fclose(out);
    demo_dispose();
    free(job);
    return ok ? 0 : 3;
}
