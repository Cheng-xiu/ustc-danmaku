/* nn_policy.c - UDNN1 加载校验与前向（契约 §3.7）。见 nn_policy.h 的校验清单。
 *
 * 实现要点：
 *   - 全部解析用逐字节拼装，不依赖主机字节序与对齐；浮点位模式经 memcpy 还原；
 *   - 先完整校验（含权重有限性）再拷贝，失败不改动槽；
 *   - 前向累加顺序固定为 s = b[o]; for i in 0..in-1: s += W[o*in+i]*x[i]（单精度、无 FMA），
 *     与 tools/train/udnn.py 的 order="seq" 逐位对齐；
 *   - 静态存储：每槽最多 AI_MODEL_MAX_BYTES / 4 个 float，无动态内存。
 */
#include "nn_policy.h"

#include <string.h>

#include "ai_features.h"

#define UDNN_MAGIC 0x4E4E4455u
#define UDNN_VERSION 1u
#define UDNN_HEADER_U32 17u
#define UDNN_HEADER_BYTES (UDNN_HEADER_U32 * 4u)
#define SLOT_MAX_FLOATS AI_MODEL_MAX_FLOATS

/* 全局槽与调用方句柄是同一个结构（任务 E 附加句柄接口时由原 ModelSlot 改名并加 role 字段）。 */
typedef AiModel ModelSlot;

static ModelSlot g_slots[AI_MODEL_SLOT_COUNT];

static uint32_t read_u32(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static float u32_to_float(uint32_t bits) {
    float f;
    memcpy(&f, &bits, sizeof(f));
    return f;
}

static bool bits_finite(uint32_t bits) {
    return (bits & 0x7F800000u) != 0x7F800000u;
}

static bool is_finite_value(float v) {
    return (v - v) == 0.0f; /* NaN 与 Inf 都使差值为 NaN */
}

static uint32_t fnv1a(const uint8_t *bytes, uint32_t size) {
    uint32_t h = 2166136261u;
    for (uint32_t i = 0u; i < size; ++i) {
        h ^= bytes[i];
        h *= 16777619u;
    }
    return h;
}

/* 严格校验并装入 *m；slot 是期望的角色（0 学生 / 1 Boss）。失败返回 false 且 *m 不变。
 * 全局槽（ai_model_load）与调用方句柄（ai_model_parse）共用这一份实现。 */
static bool load_into(uint32_t slot, const uint8_t *bytes, uint32_t size, ModelSlot *m) {
    if (slot >= AI_MODEL_SLOT_COUNT || bytes == NULL || m == NULL) {
        return false;
    }
    if (size < UDNN_HEADER_BYTES || size > AI_MODEL_MAX_BYTES) {
        return false;
    }
    uint32_t h[UDNN_HEADER_U32];
    for (uint32_t i = 0u; i < UDNN_HEADER_U32; ++i) {
        h[i] = read_u32(bytes + 4u * i);
    }
    const uint32_t magic = h[0], version = h[1], role = h[2], fver = h[3], obs_dim = h[4];
    const uint32_t n_hidden = h[5];
    const uint32_t *hidden = &h[6];    /* 3 个 */
    const uint32_t n_heads = h[9];
    const uint32_t *heads = &h[10];    /* 3 个 */
    const uint32_t *reserved = &h[13]; /* 4 个 */
    if (magic != UDNN_MAGIC || version != UDNN_VERSION) {
        return false;
    }
    if (role != slot) { /* 学生槽 0 / Boss 槽 1，与 role 编码一致 */
        return false;
    }
    if (fver != AI_FEATURE_VERSION) {
        return false;
    }
    if (obs_dim != (slot == AI_MODEL_SLOT_STUDENT ? ai_student_obs_dim() : ai_boss_obs_dim())) {
        return false;
    }
    if (n_hidden < 1u || n_hidden > 3u || n_heads < 1u || n_heads > 3u) {
        return false;
    }
    for (uint32_t i = 0u; i < 4u; ++i) {
        if (reserved[i] != 0u) {
            return false;
        }
    }
    for (uint32_t i = 0u; i < 3u; ++i) {
        if (i < n_hidden) {
            if (hidden[i] < 1u || hidden[i] > AI_MODEL_MAX_HIDDEN) {
                return false;
            }
        } else if (hidden[i] != 0u) {
            return false;
        }
        if (i < n_heads) {
            if (heads[i] < 1u) {
                return false;
            }
        } else if (heads[i] != 0u) {
            return false;
        }
    }
    /* 输出头布局与角色一致 */
    if (slot == AI_MODEL_SLOT_STUDENT) {
        if (n_heads != 1u || heads[0] != (uint32_t)AI_STUDENT_ACTIONS) {
            return false;
        }
    } else {
        if (n_heads != 3u || heads[0] != (uint32_t)AI_BOSS_MOVE_ACTIONS ||
            heads[1] != (uint32_t)AI_BOSS_SKILL_ACTIONS ||
            heads[2] != (uint32_t)AI_BOSS_AIM_ACTIONS) {
            return false;
        }
    }
    /* 总长度：用 64 位累加避免溢出 */
    uint64_t floats = 0u;
    uint64_t prev = obs_dim;
    for (uint32_t i = 0u; i < n_hidden; ++i) {
        floats += (uint64_t)hidden[i] * prev + hidden[i];
        prev = hidden[i];
    }
    uint32_t logits = 0u;
    for (uint32_t i = 0u; i < n_heads; ++i) {
        floats += (uint64_t)heads[i] * prev + heads[i];
        logits += heads[i];
    }
    if (floats > SLOT_MAX_FLOATS || (uint64_t)UDNN_HEADER_BYTES + floats * 4u != (uint64_t)size) {
        return false;
    }
    /* 权重必须全部有限（先扫描再拷贝，失败不改槽） */
    const uint8_t *body = bytes + UDNN_HEADER_BYTES;
    for (uint64_t i = 0u; i < floats; ++i) {
        if (!bits_finite(read_u32(body + 4u * i))) {
            return false;
        }
    }
    m->ready = false;
    for (uint64_t i = 0u; i < floats; ++i) {
        m->weights[i] = u32_to_float(read_u32(body + 4u * i));
    }
    m->role = slot;
    m->hash = fnv1a(bytes, size);
    m->obs_dim = obs_dim;
    m->n_hidden = n_hidden;
    m->n_heads = n_heads;
    for (uint32_t i = 0u; i < 3u; ++i) {
        m->hidden[i] = hidden[i];
        m->heads[i] = heads[i];
    }
    m->logit_count = logits;
    m->float_count = (uint32_t)floats;
    m->ready = true;
    return true;
}

bool ai_model_load(uint32_t slot, const uint8_t *bytes, uint32_t size) {
    if (slot >= AI_MODEL_SLOT_COUNT) {
        return false;
    }
    return load_into(slot, bytes, size, &g_slots[slot]);
}

void ai_model_handle_clear(AiModel *model) {
    if (model == NULL) {
        return;
    }
    model->ready = false;
    model->role = 0u;
    model->hash = 0u;
    model->obs_dim = 0u;
    model->n_hidden = 0u;
    model->n_heads = 0u;
    for (uint32_t i = 0u; i < 3u; ++i) {
        model->hidden[i] = 0u;
        model->heads[i] = 0u;
    }
    model->logit_count = 0u;
    model->float_count = 0u;
}

bool ai_model_parse(const uint8_t *bytes, uint32_t size, AiModel *out) {
    if (bytes == NULL || out == NULL || size < UDNN_HEADER_BYTES) {
        return false;
    }
    const uint32_t role = read_u32(bytes + 8u); /* 头部第 3 个 u32 */
    if (role >= AI_MODEL_SLOT_COUNT) {
        return false;
    }
    return load_into(role, bytes, size, out);
}

void ai_model_clear(uint32_t slot) {
    if (slot >= AI_MODEL_SLOT_COUNT) {
        return;
    }
    g_slots[slot].ready = false;
    g_slots[slot].hash = 0u;
    g_slots[slot].obs_dim = 0u;
    g_slots[slot].logit_count = 0u;
    g_slots[slot].float_count = 0u;
}

bool ai_model_ready(uint32_t slot) {
    return slot < AI_MODEL_SLOT_COUNT && g_slots[slot].ready;
}

uint32_t ai_model_hash(uint32_t slot) {
    return ai_model_ready(slot) ? g_slots[slot].hash : 0u;
}

uint32_t ai_model_obs_dim(uint32_t slot) {
    return ai_model_ready(slot) ? g_slots[slot].obs_dim : 0u;
}

uint32_t ai_model_logit_count(uint32_t slot) {
    return ai_model_ready(slot) ? g_slots[slot].logit_count : 0u;
}

/* y[o] = b[o] + sum_i W[o*in+i]*x[i]；ReLU 可选。顺序固定，见文件头。 */
static void affine(const float *W, const float *b, const float *x, uint32_t in, uint32_t out,
                   bool relu, float *y) {
    for (uint32_t o = 0u; o < out; ++o) {
        float s = b[o];
        const float *row = W + (uint64_t)o * in;
        for (uint32_t i = 0u; i < in; ++i) {
            s += row[i] * x[i];
        }
        if (relu && !(s > 0.0f)) {
            s = 0.0f;
        }
        y[o] = s;
    }
}

bool ai_model_forward(uint32_t slot, const float *obs, float *logits_out) {
    if (!ai_model_ready(slot)) {
        return false;
    }
    return ai_model_forward_with(&g_slots[slot], obs, logits_out);
}

bool ai_model_forward_with(const AiModel *model, const float *obs, float *logits_out) {
    if (model == NULL || !model->ready || obs == NULL || logits_out == NULL) {
        return false;
    }
    const ModelSlot *m = model;
    for (uint32_t i = 0u; i < m->obs_dim; ++i) {
        if (!is_finite_value(obs[i])) {
            return false;
        }
    }
    float buf_a[AI_MODEL_MAX_HIDDEN];
    float buf_b[AI_MODEL_MAX_HIDDEN];
    const float *x = obs;
    uint32_t in = m->obs_dim;
    const float *w = m->weights;
    float *dst = buf_a;
    for (uint32_t layer = 0u; layer < m->n_hidden; ++layer) {
        const uint32_t out = m->hidden[layer];
        affine(w, w + (uint64_t)out * in, x, in, out, true, dst);
        w += (uint64_t)out * in + out;
        x = dst;
        in = out;
        dst = (dst == buf_a) ? buf_b : buf_a;
    }
    uint32_t cursor = 0u;
    for (uint32_t head = 0u; head < m->n_heads; ++head) {
        const uint32_t out = m->heads[head];
        affine(w, w + (uint64_t)out * in, x, in, out, false, logits_out + cursor);
        w += (uint64_t)out * in + out;
        cursor += out;
    }
    for (uint32_t i = 0u; i < cursor; ++i) {
        if (!is_finite_value(logits_out[i])) {
            return false;
        }
    }
    return true;
}

int32_t ai_argmax(const float *values, uint32_t n) {
    if (values == NULL || n == 0u) {
        return -1;
    }
    uint32_t best = 0u;
    for (uint32_t i = 1u; i < n; ++i) {
        if (values[i] > values[best]) { /* 严格大于：并列保留最小下标 */
            best = i;
        }
    }
    return (int32_t)best;
}
