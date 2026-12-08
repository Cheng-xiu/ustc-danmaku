/* nn_policy.h - 两个全局只读模型槽与 UDNN1 前向推理（契约 §3.7）
 *
 * UDNN1（小端）：u32 magic=0x4E4E4455、version=1、role(0 学生/1 Boss)、feature_version、
 * obs_dim、n_hidden(1..3)、hidden[3]、n_heads(1..3)、head_dim[3]、reserved[4]（共 17 个 u32）；
 * 随后依次为每个隐藏层的 W[out x in]（行主序 float32）与 b[out]，再依次为每个输出头的 W、b。
 * 隐藏层 ReLU，输出各头 logits。前向不调用 libm（只有乘加与比较），配合 -ffp-contract=off
 * 在原生/Wasm 上逐位一致。
 *
 * 加载之外不写全局状态：ai_model_forward 等查询函数可被多个线程并行调用，
 * 但 ai_model_load / ai_model_clear 不是线程安全的（应在训练/对局开始前完成）。
 *
 * 严格校验（任一不满足即 ai_model_load 返回 false 且槽保持原样）：
 *   - 大小在 [头部长度, AI_MODEL_MAX_BYTES(1 MiB)]，总长度与按头部推出的长度精确相等；
 *   - magic/version 正确，role 与槽位一致（学生槽 0、Boss 槽 1），feature_version 等于
 *     AI_FEATURE_VERSION，obs_dim 等于该角色的 ai_*_obs_dim()；
 *   - n_hidden/n_heads 在 1..3，未使用的 hidden/head_dim 槽与 reserved 全为 0，
 *     每个隐藏层宽度在 1..AI_MODEL_MAX_HIDDEN；
 *   - 输出头布局与角色一致：学生恰 1 个头、9 维；Boss 恰 3 个头、9/5/16 维；
 *   - 全部权重为有限数（拒绝 NaN/Inf）。
 */
#ifndef DEMO_NN_POLICY_H
#define DEMO_NN_POLICY_H

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define AI_MODEL_SLOT_STUDENT 0u
#define AI_MODEL_SLOT_BOSS 1u
#define AI_MODEL_SLOT_COUNT 2u
#define AI_MODEL_MAX_BYTES (1u << 20)
/* 单个隐藏层宽度上限：前向用栈上两块 AI_MODEL_MAX_HIDDEN 个 float 的临时缓冲。 */
#define AI_MODEL_MAX_HIDDEN 1024u
/* 各头 logits 拼接后的最大总长度（Boss 为 9+5+16 = 30）。 */
#define AI_MODEL_MAX_LOGITS 32u

bool ai_model_load(uint32_t slot, const uint8_t *bytes, uint32_t size);
void ai_model_clear(uint32_t slot);
bool ai_model_ready(uint32_t slot);
/* 模型字节的 FNV-1a 32 位哈希；空槽或槽号非法为 0。 */
uint32_t ai_model_hash(uint32_t slot);
/* 已加载模型的输入维度 / 全部输出头 logits 总数；空槽为 0。 */
uint32_t ai_model_obs_dim(uint32_t slot);
uint32_t ai_model_logit_count(uint32_t slot);
/* 前向：obs 为 ai_model_obs_dim(slot) 个 float；logits_out 需容纳 ai_model_logit_count(slot) 个
 * float（各头按顺序拼接，不超过 AI_MODEL_MAX_LOGITS）。槽未就绪、指针为空、obs 含非有限数
 * 或结果非有限时返回 false。 */
bool ai_model_forward(uint32_t slot, const float *obs, float *logits_out);
/* argmax，并列取最小下标；n 为 0 返回 -1。 */
int32_t ai_argmax(const float *values, uint32_t n);

/* ---------------------------------------------------------------- 模型句柄（任务 E 附加）
 *
 * 契约 §8：训练环境与评估器需要“逐环境不同的对手模型”，不能反复改写进程级全局槽。
 * 句柄 AiModel 由调用方持有（无指针、固定缓冲，可整体 memcpy；约 1 MiB，应放在堆或静态区，
 * 不要放栈上）。ai_model_parse 的校验与 ai_model_load 完全相同，只是 role 取自模型头部
 * （必须为 0 学生 / 1 Boss），而不是由槽号指定；失败返回 false 且 *out 不变。
 * ai_model_forward_with 与 ai_model_forward 是同一份实现：全局槽本身就是两个 AiModel，
 * ai_model_forward(slot, …) 等价于 ai_model_forward_with(&槽, …)，逐位一致。
 * 句柄函数只读写调用方传入的 AiModel，不触碰全局槽，可被多个线程对不同（或同一只读）句柄并行调用。 */
#define AI_MODEL_MAX_FLOATS (AI_MODEL_MAX_BYTES / 4u)

typedef struct AiModel {
    bool ready;
    uint32_t role;        /* 0 学生 / 1 Boss（与槽号编码一致） */
    uint32_t hash;        /* 模型字节的 FNV-1a 32 位 */
    uint32_t obs_dim;
    uint32_t n_hidden;
    uint32_t hidden[3];
    uint32_t n_heads;
    uint32_t heads[3];
    uint32_t logit_count;
    uint32_t float_count;
    float weights[AI_MODEL_MAX_FLOATS];
} AiModel;

/* 置为空句柄（ready = false，哈希 0）。 */
void ai_model_handle_clear(AiModel *model);
/* 解析并严格校验 UDNN1 字节到句柄；校验规则同 ai_model_load（role 取自头部）。 */
bool ai_model_parse(const uint8_t *bytes, uint32_t size, AiModel *out);
/* 前向：语义与返回值同 ai_model_forward。model 为 NULL 或未就绪返回 false。 */
bool ai_model_forward_with(const AiModel *model, const float *obs, float *logits_out);

#ifdef __cplusplus
}
#endif

#endif /* DEMO_NN_POLICY_H */
